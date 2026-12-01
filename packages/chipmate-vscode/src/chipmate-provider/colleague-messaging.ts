import { createHash, randomUUID } from "node:crypto"
import { setTimeout as delay } from "node:timers/promises"
import * as vscode from "vscode"
import type { ChipmateColleagueArchiveData } from "@chipmate/sdk/v2/client"
import type { ChipMateConnectionService } from "../services/cli-backend/connection-service"
import { enterpriseLogin } from "../services/enterprise-login"
import { resolveChipmateServer } from "../services/chipmate-server"
import { sharedMarketplaceAuth } from "../services/marketplace/auth"
import type {
  ColleagueInbox,
  ColleagueRequest,
  ColleagueResponse,
  ColleagueShareState,
  ColleagueSnapshot,
  ColleagueManifest,
} from "../shared/colleague-messaging"
import { resolveTurnChangesDirectory } from "./turn-changes"

const CHUNK = 512 * 1024
const LIMIT = 64
const TIMEOUT = 120_000
const DRAFT_EXPIRY = 60 * 60_000
const KEY = /^[0-9a-f-]{36}$/u
const PEER = /^[0-9a-f]{32}$/u
const cancelled = Symbol("share cancelled")
type ArchiveInput<T = NonNullable<ChipmateColleagueArchiveData["body"]>> = T extends { owner: string }
  ? Omit<T, "owner">
  : never
type Draft = {
  id: string
  owner: string
  directory: string
  manifest: ColleagueManifest
  expires: number
  preview?: boolean
  messageID?: number
  volumes?: number
  deliveries: Map<string, string>
}
type ShareInfo =
  | { chunks: number; digest: string; version?: undefined }
  | (ColleagueManifest & { version: 2; id: number })

function checkedVersion<T extends { version: string }>(response: T) {
  if (!response || typeof response.version !== "string" || !response.version)
    throw new HttpError(502, "私聊响应缺少版本")
  return response
}

class HttpError extends Error {
  constructor(
    readonly status: number,
    message?: string,
    readonly shareState?: ColleagueShareState,
    readonly code?: string,
  ) {
    super(
      message ??
        (shareState === "expired"
          ? "分享已到期"
          : shareState === "revoked"
            ? "分享已撤回"
            : status === 410
              ? "分享已撤回或到期"
              : status === 429
                ? "服务繁忙，请稍后重试"
                : `请求失败（${status}）`),
    )
  }
}

function peerPath(peer: string) {
  if (!PEER.test(peer)) throw new Error("联系人编号无效")
  return `/threads/${peer}`
}

function messagePath(id: number, resource: "shares" | "images" = "shares") {
  if (!Number.isSafeInteger(id) || id < 1) throw new Error("消息编号无效")
  return `/${resource}/${id}`
}

export class ColleagueMessaging {
  private readonly work = new Map<string, AbortController>()
  private readonly drafts = new Map<string, Draft>()
  private readonly draftSweep = setInterval(() => {
    const now = Date.now()
    for (const draft of this.drafts.values()) {
      if (draft.expires <= now) void this.releaseDraft(draft)
    }
  }, 60_000).unref()
  private disposed = false
  private readonly loginSub = enterpriseLogin()?.onDidChange((state) => {
    if (state.authenticated && state.accountScope === this.account) return
    this.account = state.authenticated ? state.accountScope : undefined
    for (const pending of this.work.values()) pending.abort()
    this.clearDrafts()
    this.badge?.(0, false)
  })
  private account = enterpriseLogin()?.snapshot().accountScope

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly connection: ChipMateConnectionService,
    private readonly badge?: (value: number, available?: boolean) => void,
  ) {}

  dispose() {
    this.disposed = true
    clearInterval(this.draftSweep)
    this.loginSub?.dispose()
    for (const pending of this.work.values()) pending.abort()
    this.clearDrafts()
  }

  private clearDrafts() {
    for (const draft of this.drafts.values()) void this.releaseDraft(draft)
  }

  private activeDraft(id: string) {
    const draft = this.drafts.get(id)
    if (draft) draft.expires = Date.now() + DRAFT_EXPIRY
    return draft
  }

  private async releaseDraft(draft: Draft, keepPartial = false) {
    this.drafts.delete(draft.id)
    await this.connection
      .getClientAsync(draft.directory)
      .then((client) =>
        client.chipmate.colleagueArchive(
          {
            directory: draft.directory,
            body: { action: keepPartial ? "detach" : "drop", id: draft.id, owner: draft.owner },
          },
          { signal: AbortSignal.timeout(5_000) },
        ),
      )
      .catch((error) => console.warn("清理会话分享草稿失败", error instanceof Error ? error.name : "Error"))
  }

  async handle(
    request: ColleagueRequest,
    scope: unknown,
    directory: (session?: string) => string,
    visible: () => boolean,
    post: (message: ColleagueResponse) => void,
  ) {
    if (this.disposed || !KEY.test(request.id) || this.work.has(request.id)) return
    const controller = new AbortController()
    this.work.set(request.id, controller)
    const signal = controller.signal
    const timeout = setTimeout(() => controller.abort(), TIMEOUT)
    const progress = (done: number, total: number, phase?: "save") => {
      signal.throwIfAborted()
      timeout.refresh()
      post({ type: "colleagueResponse", id: request.id, progress: { done, total, ...(phase ? { phase } : {}) } })
    }
    const base = resolveChipmateServer().baseUrl
    const auth = sharedMarketplaceAuth(this.context.secrets, () => resolveChipmateServer().baseUrl)
    const current = () => {
      signal.throwIfAborted()
      const state = enterpriseLogin()?.snapshot()
      if (
        !state?.authenticated ||
        !state.accountScope ||
        scope !== state.accountScope ||
        base !== resolveChipmateServer().baseUrl
      )
        throw new Error("登录状态已切换")
      return state.accountScope
    }
    const remote = async <T>(path: string, method = "GET", body?: unknown): Promise<T> => {
      current()
      return auth.authorized(async (token) => {
        current()
        const response = await fetch(`${base}/api/v1/messaging${path}`, {
          method,
          signal,
          redirect: "error",
          headers: {
            authorization: `Bearer ${token}`,
            ...(body === undefined ? {} : { "content-type": "application/json" }),
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        })
        current()
        if (!response.ok) {
          const details = await response.json().catch(() => undefined)
          const state = details?.shareState
          const code = typeof details?.code === "string" ? details.code : undefined
          const reasons: Record<string, string> = {
            SHARE_TOO_LARGE: "分享归档和兼容卷超出单次上传额度",
            SHARE_ACCOUNT_QUOTA: "你的分享暂存额度已用完，请取消其他上传或稍后重试",
            SHARE_GLOBAL_QUOTA: "服务端分享暂存额度已用完，请稍后重试",
            SHARE_DISK_PRESSURE: "服务端磁盘空间不足，已保留上传断点",
            SHARE_ACCOUNTING_PENDING: "服务端正在核对已有上传，请稍后重试",
            SHARE_UPLOAD_CLOSED: "上传已取消，请重新打开分享",
          }
          const reason = code && Object.hasOwn(reasons, code) ? reasons[code] : undefined
          throw new HttpError(
            response.status,
            reason,
            state === "revoked" || state === "expired" ? state : undefined,
            code,
          )
        }
        if (response.status === 204) return undefined as T
        const value = (await response.json()) as T
        current()
        return value
      }, false)
    }
    const retry = async <T>(operation: () => Promise<T>): Promise<T> => {
      for (let pause = 250; ; pause = Math.min(pause * 2, 5_000)) {
        try {
          return await operation()
        } catch (error) {
          current()
          const transient = error instanceof TypeError || (error instanceof HttpError && error.status >= 500 && !error.code?.startsWith("SHARE_"))
          if (!transient) throw error
          await delay(pause, undefined, { signal })
        }
      }
    }
    const archiveOwner = () =>
      createHash("sha256")
        .update(JSON.stringify([base, current()]))
        .digest("hex")
    const local = async <T>(target: string, payload: ArchiveInput): Promise<T> => {
      const owner = archiveOwner()
      const client = await this.connection.getClientAsync(target)
      current()
      const response = await client.chipmate.colleagueArchive(
        { directory: target, body: { ...payload, owner } },
        { signal },
      )
      current()
      if (!response.response.ok)
        throw new HttpError(
          response.response.status,
          response.response.status === 409
            ? "会话仍在生成，完成后可以重试"
            : response.response.status === 404
              ? "分享草稿已关闭，请重新打开"
              : "无法准备或校验会话分享",
        )
      return response.data as T
    }
    const drop = async (draft: Draft) => {
      this.drafts.delete(draft.id)
      for (const request of draft.deliveries.values()) {
        await remote(`/uploads/${request}`, "DELETE").catch((error) => {
          if (!signal.aborted) console.warn("清理未发送的分享失败", error instanceof Error ? error.name : "Error")
        })
      }
      await this.releaseDraft(draft)
    }
    const prepare = async (sessionID: string) => {
      if (!/^ses[a-z0-9_]+$/iu.test(sessionID)) throw new Error("会话编号无效")
      const fallback = directory(sessionID)
      const client = await this.connection.getClientAsync(fallback)
      current()
      const target = await resolveTurnChangesDirectory(client, sessionID, fallback)
      const body = { action: "prepare-start" as const, id: request.id, sessionID }
      const owner = archiveOwner()
      type Result = { id: string; manifest: ColleagueManifest; volumes: number }
      let result: Result
      try {
        await local(target, body)
        let last = 0
        for (;;) {
          const value = await local<Result | { done: number }>(target, { action: "prepare-status", id: request.id })
          if ("manifest" in value) {
            result = value
            break
          }
          if (value.done > last) {
            last = value.done
            progress(last, 0)
          }
          await delay(400, undefined, { signal })
        }
      } catch (error) {
        // 取消时主请求的信号已结束，清理使用独立的短超时。
        void client.chipmate.colleagueArchive(
          { directory: target, body: { action: "prepare-cancel", owner, id: request.id } },
          { signal: AbortSignal.timeout(5_000) },
        ).catch(() => undefined)
        throw error
      }
      void client.chipmate.colleagueArchive(
        { directory: target, body: { action: "prepare-ack", owner, id: request.id } },
        { signal: AbortSignal.timeout(5_000) },
      ).catch(() => undefined)
      const draft: Draft = {
        ...result,
        directory: target,
        owner: archiveOwner(),
        deliveries: new Map(),
        expires: Date.now() + DRAFT_EXPIRY,
      }
      this.drafts.set(draft.id, draft)
      return { draft: draft.id, archive: { id: draft.id, title: draft.manifest.title, bytes: draft.manifest.bytes } }
    }

    const uploadDraft = async (draft: Draft, delivery: string, useArchive: boolean, volumes: ColleagueManifest[]) => {
      const upload = "/uploads/" + delivery
      const state = useArchive
        ? await retry(() => remote<{ next: number; published: boolean }>(upload))
        : { next: 0, published: false }
      const segments = useArchive
        ? [
            { manifest: draft.manifest, volume: undefined },
            ...volumes.map((manifest, volume) => ({ manifest, volume })),
          ]
        : [{ manifest: volumes[0]!, volume: 0 }]
      const total = segments.reduce((count, segment) => count + segment.manifest.chunks, 0)
      if (!Number.isSafeInteger(state.next) || state.next < 0 || state.next > total) throw new Error("分享断点无效")
      progress(state.published ? total : state.next, total)
      if (!state.published) {
        let offset = 0
        for (const segment of segments) {
          for (let index = Math.max(0, state.next - offset); index < segment.manifest.chunks; index++) {
            const { data } = await local<{ data: string }>(draft.directory, {
              action: "chunk",
              id: draft.id,
              index,
              ...(segment.volume === undefined ? {} : { volume: segment.volume }),
            })
            const endpoint = upload + "/" + (offset + index) + (useArchive ? "?v=2" : "")
            await retry(() => remote(endpoint, "PUT", { data }))
            draft.expires = Date.now() + DRAFT_EXPIRY
            progress(offset + index + 1, total)
          }
          offset += segment.manifest.chunks
        }
      }
    }

    const share = async (peer: string, id: string) => {
      const draft = this.activeDraft(id)
      if (!draft || draft.owner !== archiveOwner() || !draft.volumes) throw new Error("预览已关闭，请重新选择会话")
      const thread = peerPath(peer)
      let useArchive: boolean
      try {
        const protocol = await retry(() => remote<{ version: number; quota?: boolean }>("/share-protocol"))
        useArchive = protocol.version === 2 && protocol.quota === true
      } catch (error) {
        if (!(error instanceof HttpError) || error.status !== 404) throw error
        useArchive = false
      }
      const volumes: ColleagueManifest[] = []
      for (let index = 0; index < draft.volumes; index++) {
        volumes.push(await local<ColleagueManifest>(draft.directory, { action: "volume", id, index }))
        progress(0, draft.manifest.chunks)
      }
      if (!useArchive && volumes.length !== 1) throw new Error("当前私聊服务器尚未支持大会话分享，请先更新私聊服务")

      const delivery = draft.deliveries.get(peer) ?? randomUUID()
      draft.deliveries.set(peer, delivery)
      await uploadDraft(draft, delivery, useArchive, volumes)
      const published = useArchive
        ? await retry(() =>
            remote(thread + "/share-archives", "POST", {
              request: delivery,
              ...draft.manifest,
              volumes: volumes.map(({ chunks, digest }) => ({ chunks, digest })),
            }),
          )
        : await retry(() =>
            remote(thread + "/shares", "POST", {
              request: delivery,
              title: draft.manifest.title,
              chunks: volumes[0]!.chunks,
              digest: volumes[0]!.digest,
            }),
          )
      return published
    }

    const downloadLegacy = async (path: string, info: ShareInfo) => {
      if (!Number.isSafeInteger(info.chunks) || info.chunks < 1 || info.chunks > LIMIT)
        throw new Error("分享记录格式无效")
      const chunks: Buffer[] = []
      for (let index = 0; index < info.chunks; index++) {
        const { data } = await retry(() => remote<{ data: string }>(path + "/chunks/" + index))
        const bytes = Buffer.from(data, "base64")
        if (bytes.length > CHUNK) throw new Error("分享记录格式无效")
        chunks.push(bytes)
        progress(index + 1, info.chunks)
      }
      const payload = Buffer.concat(chunks)
      if (createHash("sha256").update(payload).digest("hex") !== info.digest) throw new Error("分享记录校验失败")
      const data = JSON.parse(payload.toString("utf8")) as ColleagueSnapshot
      if (
        data?.format !== 1 ||
        !Array.isArray(data.sessions) ||
        !Array.isArray(data.messages) ||
        !Array.isArray(data.parts)
      )
        throw new Error("分享记录格式无效")
      return data
    }

    const receive = async (endpoint: string, target: string, key: string, info: Extract<ShareInfo, { version: 2 }>) => {
      if (!Number.isSafeInteger(info.bytes) || info.bytes < 1 || Math.ceil(info.bytes / CHUNK) !== info.chunks)
        throw new Error("分享记录格式无效")
      const manifest = { title: info.title, bytes: info.bytes, chunks: info.chunks, digest: info.digest }
      const stage = await local<{ id: string; next: number }>(target, { action: "receive", key, manifest, consumer: request.id })
      const draft: Draft = this.activeDraft(stage.id) ?? {
        id: stage.id,
        directory: target,
        owner: archiveOwner(),
        manifest,
        messageID: info.id,
        deliveries: new Map(),
        expires: Date.now() + DRAFT_EXPIRY,
      }
      this.drafts.set(stage.id, draft)
      try {
        progress(stage.next, info.chunks)
        for (let index = stage.next; index < info.chunks; index++) {
          const { data } = await retry(() => remote<{ data: string }>(endpoint + "/chunks/" + index + "?v=2"))
          await retry(() => local(target, { action: "append", id: stage.id, index, data }))
          draft.expires = Date.now() + DRAFT_EXPIRY
          progress(index + 1, info.chunks)
        }
        await local(target, { action: "seal", id: stage.id })
        await remote(endpoint + "?v=2")
        return draft
      } catch (error) {
        if ((error instanceof HttpError && [400, 410].includes(error.status)) || signal.reason === cancelled)
          await this.releaseDraft(draft)
        else await this.releaseDraft(draft, true)
        throw error
      }
    }

    const importDraft = async (endpoint: string, target: string, draft: Draft) => {
      try {
        await local(target, { action: "import-start", id: draft.id })
        let processed = -1
        for (;;) {
          const state = await local<{ ready: boolean; done: number }>(target, { action: "import-status", id: draft.id })
          if (state.done > processed) {
            processed = state.done
            progress(processed, draft.manifest.bytes * 2, "save")
          }
          if (state.ready) break
          await delay(250, undefined, { signal })
        }
        await remote(endpoint + "?v=2")
        return await local<{ id: string }>(target, { action: "import-commit", id: draft.id })
      } catch (error) {
        await this.connection.getClientAsync(target).then((client) => client.chipmate.colleagueArchive(
          { directory: target, body: { action: "import-cancel", owner: draft.owner, id: draft.id } },
          { signal: AbortSignal.timeout(5_000) },
        )).catch(() => undefined)
        throw error
      }
    }

    const open = async (messageID: number, target: string, saving: boolean) => {
      const endpoint = messagePath(messageID)
      const info = await retry(() => remote<ShareInfo>(endpoint + "?v=2"))
      const key = createHash("sha256")
        .update(JSON.stringify([base, current(), info.version === 2 ? info.id : messageID, info.digest]))
        .digest("hex")
      const savedKey =
        "chipmate.colleagueSaved." +
        createHash("sha256")
          .update(JSON.stringify([key, target]))
          .digest("hex")
      const savedID = this.context.workspaceState.get<string>(savedKey)
      const client = await this.connection.getClientAsync(target)
      const linked =
        savedID &&
        (await client.session.get({ sessionID: savedID, directory: target }, { signal }).catch(() => undefined))
      const saved = linked && linked.data?.id === savedID && linked.data?.directory === target ? linked.data : undefined
      current()
      if (saving && saved) return saved

      if (info.version !== 2) {
        const data = await downloadLegacy(endpoint, info)
        await remote(endpoint)
        if (!saving) return { snapshot: data, ...(saved ? { saved: saved.id } : {}) }
        const response = await client.chipmate.colleagueImport({ key, snapshot: data, directory: target }, { signal })
        if (!response.response.ok || !response.data?.id)
          throw new HttpError(response.response.status, "无法保存分享会话")
        current()
        await this.context.workspaceState.update(savedKey, response.data.id)
        return response.data
      }

      const draft = await receive(endpoint, target, key, info)
      if (!saving) {
        draft.preview = true
        return {
          archive: { id: draft.id, title: info.title, bytes: info.bytes },
          ...(saved ? { saved: saved.id } : {}),
        }
      }
      try {
        const result = await importDraft(endpoint, target, draft)
        current()
        await this.context.workspaceState.update(savedKey, result.id)
        return result
      } finally {
        if (!draft.preview) await this.releaseDraft(draft)
      }
    }
    const inbox = async () => {
      try {
        const result = checkedVersion(await remote<ColleagueInbox>("/inbox?v=2"))
        if (!Array.isArray(result.rows) || !Number.isSafeInteger(result.unread))
          throw new HttpError(502, "私聊收件箱响应无效")
        this.badge?.(result.unread, true)
        return result
      } catch (error) {
        if (error instanceof HttpError && error.status === 404) this.badge?.(0, false)
        throw error
      }
    }

    const page = async (request: Extract<ColleagueRequest, { action: "page" }>) => {
      const draft = this.activeDraft(request.archive)
      if (!draft || draft.owner !== archiveOwner()) throw new HttpError(404, "分享草稿已关闭，请重新打开")
      if (draft.messageID) await remote(messagePath(draft.messageID) + "?v=2")
      return local(draft.directory, { action: "page", id: draft.id, cursor: request.cursor, mode: request.mode })
    }
    const messages = (request: Extract<ColleagueRequest, { action: "messages" }>) => {
      const params = new URLSearchParams({ v: "2" })
      if (request.before !== undefined) params.set("before", String(request.before))
      if (request.after !== undefined) params.set("after", String(request.after))
      return remote(`${peerPath(request.peer)}/messages?${params}`)
    }

    const execute = async () => {
      current()
      switch (request.action) {
        case "inbox":
          return inbox()
        case "updates":
          return checkedVersion(await remote<{ version: string }>(`/updates?version=${encodeURIComponent(request.version)}`))
        case "contacts":
          return remote(`/contacts?q=${encodeURIComponent(request.query)}`)
        case "messages":
          return messages(request)
        case "read":
          if (!visible() || !vscode.window.state.focused) throw new HttpError(409, "私聊当前未在前台显示")
          return remote(`${peerPath(request.peer)}/read?v=2`, "POST", { through: request.through })
        case "image":
          return remote(messagePath(request.messageID, "images"))
        case "send":
          return remote(`${peerPath(request.peer)}/messages`, "POST", { request: request.request, text: request.text, image: request.image })
        case "prepare":
          return prepare(request.sessionID)
        case "share":
          return share(request.peer, request.draft)
        case "page":
          return page(request)
        case "drop": {
          const draft = this.drafts.get(request.archive)
          if (draft?.owner === archiveOwner()) await drop(draft)
          return undefined
        }
        case "revoke":
          return remote(messagePath(request.messageID), "DELETE")
        case "shareStatus":
          await remote(messagePath(request.messageID))
          return undefined
        case "view":
          return open(request.messageID, directory(), false)
        case "import":
          return open(request.messageID, directory(), true)
      }
    }
    try {
      const value = await execute()
      current()
      post({ type: "colleagueResponse", id: request.id, ok: true, value })
    } catch (error) {
      if (!this.disposed)
        post({
          type: "colleagueResponse",
          id: request.id,
          ok: false,
          ...(error instanceof HttpError
            ? { status: error.status, shareState: error.shareState, error: error.message }
            : { error: error instanceof Error && !signal.aborted ? error.message : "操作失败，请重试" }),
        })
    } finally {
      clearTimeout(timeout)
      this.work.delete(request.id)
    }
  }

  cancel(id: string, keepPartial = false) {
    this.work.get(id)?.abort(keepPartial ? undefined : cancelled)
  }
}

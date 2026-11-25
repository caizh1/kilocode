import { createHash, randomUUID } from "node:crypto"
import { mkdir, mkdtemp, open, readdir, rm } from "node:fs/promises"
import path from "node:path"
import { Global } from "@opencode-ai/core/global"
import { Effect, Exit, Fiber, Schema, Semaphore } from "effect"
import { InstanceState } from "@/effect/instance-state"
import { WorkspaceRef } from "@/effect/instance-ref"
import { SessionID } from "@/session/schema"
import {
  archivePage,
  archiveSections,
  archiveTail,
  chunkBytes,
  makeLegacyVolumes,
  readBytes,
  readFrame,
  structuredSnapshot,
  volumeManifest,
  volumePath,
  writeBytes,
  type ShareManifest,
} from "./colleague-archive"
import { exportColleagueArchive } from "./colleague-export"
import { commitImport, leaveImport, startImport, stopImport, type ImportStage } from "./colleague-save"
import { Log } from "@opencode-ai/core/util/log"

const log = Log.create({ service: "colleague-share" })
const expiry = 60 * 60_000
const Hex = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u))
const ID = Schema.String.check(Schema.isPattern(/^[0-9a-f-]{36}$/u))
const Count = Schema.Number.check(Schema.isInt(), Schema.isBetween({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }))
const Owner = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256))
const Cursor = Schema.Struct({ offset: Count, skip: Count })
const Manifest = Schema.Struct({
  title: Schema.String.check(Schema.isMaxLength(500)),
  bytes: Count,
  chunks: Count,
  digest: Hex,
})
const fields = { owner: Owner, id: ID }

export const ColleagueArchiveInput = Schema.Union([
  Schema.Struct({ action: Schema.Literal("prepare"), owner: Owner, sessionID: SessionID }),
  Schema.Struct({ action: Schema.Literal("prepare-start"), ...fields, sessionID: SessionID }),
  Schema.Struct({ action: Schema.Literals(["prepare-status", "prepare-cancel", "prepare-ack"]), ...fields }),
  Schema.Struct({ action: Schema.Literal("receive"), owner: Owner, key: Hex, manifest: Manifest, consumer: Schema.optional(ID) }),
  Schema.Struct({
    action: Schema.Literal("append"),
    ...fields,
    index: Count,
    data: Schema.String.check(Schema.isMaxLength(Math.ceil(chunkBytes / 3) * 4)),
  }),
  Schema.Struct({ action: Schema.Literal("chunk"), ...fields, index: Count, volume: Schema.optional(Count) }),
  Schema.Struct({ action: Schema.Literal("volume"), ...fields, index: Count }),
  Schema.Struct({
    action: Schema.Literal("page"),
    ...fields,
    cursor: Cursor,
    mode: Schema.optional(Schema.Literals(["sections", "last"])),
  }),
  Schema.Struct({ action: Schema.Literals(["seal", "import", "import-start", "import-status", "import-cancel", "import-commit", "drop", "detach"]), ...fields }),
])
type Input = typeof ColleagueArchiveInput.Type

type Draft = {
  id: string
  owner: string
  folder: string
  file: string
  expires: number
  manifest: ShareManifest
  volumes?: number
  key?: string
  next: number
  sealed: boolean
  viewers: Map<string, { id: string; expires: number }>
  stage?: ImportStage
  legacy: number
  lock: Semaphore.Semaphore
}

const drafts = new Map<string, Draft>()
const receiving = new Map<string, string>()
const handles = new Map<string, { draft: Draft; consumer: string }>()
const createLock = Semaphore.makeUnsafe(1)
let timer: ReturnType<typeof setInterval> | undefined
let swept = false

const io = <T>(f: () => Promise<T>) =>
  Effect.tryPromise({
    try: f,
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  })

async function temporary() {
  const base = path.join(Global.Path.cache, "colleague-share")
  await mkdir(base, { recursive: true, mode: 0o700 })
  if (!swept) {
    swept = true
    for (const entry of await readdir(base, { withFileTypes: true })) {
      const match = /^archive-([1-9][0-9]*)-[a-z0-9]+$/iu.exec(entry.name)
      if (!entry.isDirectory() || !match) continue
      try {
        process.kill(Number(match[1]), 0)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ESRCH") {
          await rm(path.join(base, entry.name), { recursive: true, force: true }).catch((cause) => {
            log.warn("清理已退出进程的分享草稿失败", { cause })
          })
        }
      }
    }
  }
  return mkdtemp(path.join(base, `archive-${process.pid}-`))
}

function receiveKey(owner: string, key: string) {
  return JSON.stringify([owner, key])
}

async function remove(entry: Draft) {
  await rm(entry.folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  drafts.delete(entry.id)
  for (const viewer of entry.viewers.values()) handles.delete(viewer.id)
  entry.viewers.clear()
  if (entry.key) {
    const key = receiveKey(entry.owner, entry.key)
    if (receiving.get(key) === entry.id) receiving.delete(key)
  }
  if (!drafts.size && timer) {
    clearInterval(timer)
    timer = undefined
  }
}

function addDraft(input: Omit<Draft, "id" | "file" | "expires" | "lock" | "viewers" | "legacy">) {
  const entry = {
    ...input,
    id: randomUUID(),
    file: path.join(input.folder, "snapshot.bin"),
    expires: Date.now() + expiry,
    viewers: new Map(),
    legacy: 0,
    lock: Semaphore.makeUnsafe(1),
  }
  drafts.set(entry.id, entry)
  timer ??= setInterval(() => {
    for (const draft of drafts.values()) {
      const now = Date.now()
      if (draft.expires > now && [...draft.viewers.values()].every((viewer) => viewer.expires > now)) continue
      void Effect.runPromise(draft.lock.withPermits(1)(Effect.gen(function* () {
        if (!drafts.has(draft.id)) return
        for (const [consumer, viewer] of draft.viewers) {
          if (viewer.expires > Date.now()) continue
          yield* leaveImport(draft, viewer.id)
          handles.delete(viewer.id)
          draft.viewers.delete(consumer)
        }
        if (draft.expires <= Date.now()) {
          yield* stopImport(draft)
          yield* io(() => remove(draft))
        }
      }).pipe(Effect.uninterruptible))).catch((error) => log.warn("清理会话分享草稿失败", { error }))
    }
  }, 60_000).unref()
  return entry
}

const extract = Effect.fn("ChipMate.colleagueDraft")(function* (session: SessionID, owner?: string, progress?: (done: number) => void) {
  return yield* Effect.acquireUseRelease(
    io(temporary),
    (folder) =>
      Effect.gen(function* () {
        const file = path.join(folder, "snapshot.bin")
        let exported = 0
        const result = yield* Effect.acquireUseRelease(
          io(() => open(file, "wx", 0o600)),
          (handle) => exportColleagueArchive(session, file, handle, (bytes) => {
            exported = Math.max(exported, bytes)
            progress?.(exported)
          }),
          (handle) => io(() => handle.close()).pipe(Effect.ignore),
        )
        if (result.type !== "success") return result
        if (!owner) {
          if (result.manifest.bytes > 32 * 1024 * 1024) return { type: "legacy-large" } as const
          const snapshot = yield* Effect.acquireUseRelease(
            io(() => open(file, "r")),
            (handle) => io(() => structuredSnapshot(handle, result.manifest.bytes)),
            (handle) => io(() => handle.close()).pipe(Effect.ignore),
          )
          return { type: "legacy", snapshot } as const
        }
        const volumes = yield* Effect.tryPromise({
          try: (signal) => makeLegacyVolumes(folder, file, result.manifest, (bytes) => {
            signal.throwIfAborted()
            progress?.(exported + bytes)
          }),
          catch: (error) => new Error("无法生成旧版分享兼容卷", { cause: error }),
        })
        const entry = addDraft({
          owner,
          folder,
          manifest: result.manifest,
          next: result.manifest.chunks,
          sealed: true,
          volumes,
        })
        return { type: "draft", id: entry.id, manifest: entry.manifest, volumes } as const
      }),
    (folder, exit) =>
      exit._tag === "Success" && exit.value.type === "draft"
        ? Effect.void
        : io(() => rm(folder, { recursive: true, force: true })).pipe(Effect.ignore),
  )
})

type Preparation = {
  owner: string
  session: SessionID
  done: number
  timeout: ReturnType<typeof setTimeout>
  result?: Effect.Success<ReturnType<typeof extract>>
  failed?: boolean
  stop?: () => void
}
const preparations = new Map<string, Preparation>()

function cancelPreparation(id: string, job: Preparation) {
  preparations.delete(id)
  clearTimeout(job.timeout)
  job.stop?.()
  const idOfDraft = job.result?.type === "draft" ? job.result.id : undefined
  const draft = idOfDraft && drafts.get(idOfDraft)
  if (draft) void remove(draft).catch((cause) => log.warn("清理已取消的分享草稿失败", { cause }))
}

function addViewer(draft: Draft, consumer?: string) {
  if (!consumer) {
    // 旧调用没有独立编号。出现多个旧使用者时，保留草稿到空闲回收。
    draft.legacy = Math.min(2, draft.legacy + 1)
    return { id: draft.id, next: draft.next }
  }
  const viewer = draft.viewers.get(consumer) ?? { id: randomUUID(), expires: 0 }
  viewer.expires = Date.now() + expiry
  draft.viewers.set(consumer, viewer)
  handles.set(viewer.id, { draft, consumer })
  return { id: viewer.id, next: draft.next }
}

export const legacyColleagueSnapshot = (session: SessionID) => extract(session)

export const colleagueTransfer = Effect.fn("ChipMate.colleagueTransfer")(function* (input: Input) {
  const context = yield* InstanceState.context
  const workspace = yield* WorkspaceRef
  const owner = JSON.stringify([input.owner, context.project.id, context.directory, workspace])
  if (input.action === "prepare") return yield* extract(input.sessionID, owner)
  if (input.action === "prepare-start") {
    const previous = preparations.get(input.id)
    if (previous) return previous.owner === owner && previous.session === input.sessionID
      ? { id: input.id }
      : { type: "not-found" } as const
    if ([...preparations.values()].filter((job) => !job.result && !job.failed).length >= 16) return yield* Effect.fail(new Error("分享准备繁忙"))
    const job: Preparation = {
      owner, session: input.sessionID, done: 0,
      timeout: setTimeout(() => {
        if (job.result) preparations.delete(input.id)
        else cancelPreparation(input.id, job)
      }, 135_000).unref(),
    }
    preparations.set(input.id, job)
    const fiber = yield* extract(input.sessionID, owner, (done) => {
      job.done = Math.max(job.done, done)
    }).pipe(
      Effect.onExit((exit) => Effect.gen(function* () {
        job.stop = undefined
        if (Exit.isFailure(exit)) {
          job.failed = true
          return
        }
        job.result = exit.value
        if (!preparations.has(input.id) && exit.value.type === "draft") {
          const draft = drafts.get(exit.value.id)
          if (draft) yield* io(() => remove(draft)).pipe(Effect.ignore)
        }
      })),
      Effect.forkDetach,
    )
    if (!job.result && !job.failed) job.stop = () => { Effect.runFork(Fiber.interrupt(fiber)) }
    return { id: input.id }
  }
  if (input.action === "prepare-status" || input.action === "prepare-cancel" || input.action === "prepare-ack") {
    const job = preparations.get(input.id)
    if (!job || job.owner !== owner) return { type: "not-found" } as const
    if (input.action === "prepare-cancel") {
      cancelPreparation(input.id, job)
      return { ok: true }
    }
    if (input.action === "prepare-ack") {
      if (!job.result) return { type: "not-found" } as const
      preparations.delete(input.id)
      clearTimeout(job.timeout)
      return { ok: true }
    }
    job.timeout.refresh()
    if (job.failed) return yield* Effect.fail(new Error("无法准备会话分享"))
    if (job.result) return job.result
    return { done: job.done }
  }
  if (input.action === "receive") {
    const { manifest, key, consumer } = input
    if (!manifest.bytes || Math.ceil(manifest.bytes / chunkBytes) !== manifest.chunks)
      return yield* Effect.fail(new Error("分享长度无效"))
    return yield* createLock.withPermits(1)(
      Effect.gen(function* () {
        const id = receiving.get(receiveKey(owner, key))
        const existing = id && drafts.get(id)
        if (existing) {
          const viewer = yield* existing.lock.withPermits(1)(Effect.gen(function* () {
            if (drafts.get(existing.id) !== existing) return
            if (existing.expires <= Date.now()) {
              yield* stopImport(existing)
              yield* io(() => remove(existing))
              return
            }
            if (existing.manifest.digest !== manifest.digest || existing.manifest.bytes !== manifest.bytes)
              return yield* Effect.fail(new Error("分享内容已变更"))
            existing.expires = Date.now() + expiry
            return addViewer(existing, consumer)
          }))
          if (viewer) return viewer
        }
        const folder = yield* io(temporary)
        const draft = addDraft({ owner, folder, manifest, key, next: 0, sealed: false })
        receiving.set(receiveKey(owner, key), draft.id)
        return addViewer(draft, consumer)
      }).pipe(Effect.uninterruptible),
    )
  }
  const handle = handles.get(input.id)
  const draft = handle?.draft ?? drafts.get(input.id)
  if (!draft || draft.owner !== owner || draft.expires <= Date.now()) return { type: "not-found" } as const
  return yield* draft.lock.withPermits(1)(
    Effect.gen(function* () {
      if (!drafts.has(draft.id) || (handle && !handles.has(input.id))) return { type: "not-found" } as const
      const viewer = handle && draft.viewers.get(handle.consumer)
      if (viewer) {
        if (viewer.expires <= Date.now()) return { type: "not-found" } as const
        viewer.expires = Date.now() + expiry
      }
      draft.expires = Date.now() + expiry
      const { file, manifest } = draft
      switch (input.action) {
        case "detach":
        case "drop":
          yield* leaveImport(draft, input.id)
          if (handle) {
            handles.delete(input.id)
            draft.viewers.delete(handle.consumer)
          } else if (draft.legacy === 2) return { ok: true }
          else draft.legacy = 0
          if (input.action === "drop" && !draft.viewers.size && !draft.legacy) yield* io(() => remove(draft))
          return { ok: true }
        case "page":
          if (!draft.sealed) return yield* Effect.fail(new Error("分享还未下载完成"))
          if (input.mode === "sections") return yield* io(() => archiveSections(file, manifest.bytes, input.cursor))
          if (input.mode === "last")
            return yield* io(async () => {
              const cursor = await archiveTail(file, manifest.bytes)
              return { ...(await archivePage(file, manifest.bytes, cursor)), cursor }
            })
          return yield* io(() => archivePage(file, manifest.bytes, input.cursor))
        case "volume":
          if (input.index >= (draft.volumes ?? 0)) return { type: "not-found" } as const
          return yield* io(() => volumeManifest(draft.folder, input.index))
        case "chunk":
          if (draft.volumes === undefined || (input.volume !== undefined && input.volume >= draft.volumes))
            return { type: "not-found" } as const
          return yield* io(async () => {
            const handle = await open(input.volume === undefined ? file : volumePath(draft.folder, input.volume), "r")
            try {
              const { size } = await handle.stat()
              const offset = input.index * chunkBytes
              if (offset >= size) throw new Error("分享分块编号无效")
              return { data: (await readBytes(handle, offset, Math.min(chunkBytes, size - offset))).toString("base64") }
            } finally {
              await handle.close()
            }
          })
        case "append":
          if (!draft.key || input.index >= manifest.chunks || input.index > draft.next)
            return yield* Effect.fail(new Error("分享分块顺序无效"))
          return yield* io(async () => {
            const bytes = Buffer.from(input.data, "base64")
            const offset = input.index * chunkBytes
            if (
              bytes.length !== Math.min(chunkBytes, manifest.bytes - offset) ||
              bytes.toString("base64") !== input.data
            )
              throw new Error("分享分块长度无效")
            const handle = await open(file, draft.next === 0 ? "w+" : "r+", 0o600)
            try {
              if (input.index < draft.next) {
                if (!(await readBytes(handle, offset, bytes.length)).equals(bytes)) throw new Error("分享分块已变更")
              } else {
                await writeBytes(handle, bytes, offset)
                draft.next++
              }
              return { next: draft.next }
            } finally {
              await handle.close()
            }
          }).pipe(Effect.uninterruptible)
        case "seal":
          if (!draft.key || draft.next !== manifest.chunks) return yield* Effect.fail(new Error("分享分块缺失"))
          if (!draft.sealed)
            yield* io(async () => {
              const handle = await open(file, "r")
              try {
                const hash = createHash("sha256")
                for (let offset = 0; offset < manifest.bytes; offset += chunkBytes)
                  hash.update(await readBytes(handle, offset, Math.min(chunkBytes, manifest.bytes - offset)))
                if (hash.digest("hex") !== manifest.digest) throw new Error("分享记录校验失败")
                if ((await readFrame(handle, 0, manifest.bytes)).kind !== "sessions") throw new Error("分享没有根会话")
                draft.sealed = true
              } finally {
                await handle.close()
              }
            }).pipe(Effect.tapError(() => io(() => remove(draft)).pipe(Effect.ignore)))
          return { ok: true }
        case "import-status": {
          const stage = draft.stage
          if (!stage?.consumers.has(input.id)) return { type: "not-found" } as const
          if (stage.failed) return yield* Effect.fail(new Error("解析分享记录失败"))
          return { done: stage.done, ready: !!stage.root }
        }
        case "import-cancel":
          yield* leaveImport(draft, input.id)
          return { ok: true }
        case "import-commit":
          if (!draft.stage?.consumers.has(input.id)) return { type: "not-found" } as const
          return { id: (yield* commitImport(draft.stage)).id }
        case "import-start":
        case "import":
          if (!draft.key || !draft.sealed) return yield* Effect.fail(new Error("分享还未下载完成"))
          const stage = yield* startImport(draft, input.id)
          if (input.action === "import-start") return { ok: true }
          return yield* Effect.gen(function* () {
            while (!stage.root && !stage.failed) yield* Effect.sleep("40 millis")
            return { id: (yield* commitImport(stage)).id }
          }).pipe(Effect.onInterrupt(() => leaveImport(draft, input.id).pipe(Effect.ignore)))
      }
    }),
  )
})

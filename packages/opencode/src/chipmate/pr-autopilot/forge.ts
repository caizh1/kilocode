import { attribute, newest, workflowPath } from "./ci"
import { createHash } from "node:crypto"
import { z } from "zod"
import type { Branch, Feedback, FeedbackRef, Snapshot, Target } from "@opencode-ai/core/chipmate/pr-autopilot/types"

export const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex")
export function redact(text: string, secret?: string) {
  const visible = secret ? text.replaceAll(secret, "[凭证已隐藏]") : text
  return visible
    .replace(/(?:https?|ssh):\/\/[^\s/@]+:[^\s/@]+@/gi, "[凭证已隐藏]@")
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9_+/=.-]{12,}/gi, "$1 [凭证已隐藏]")
    .replace(/((?:token|password|secret|authorization|api[_-]?key)\s*[:=]\s*)[^\s,;]+/gi, "$1[凭证已隐藏]")
}
export const sha = z.string().regex(/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/)
const name = z
  .string()
  .regex(/^[a-zA-Z0-9_.-]+$/)
  .refine((value) => value !== "." && value !== "..")
export function targetFromURL(input: string, repository = false): Target {
  const url = new URL(input)
  const parts = /^\/(.*?)\/?$/.exec(url.pathname)?.[1].split("/") ?? []
  const number = repository && parts.length === 2 ? 0 : Number(parts[3])
  if (
    !(
      url.protocol === "https:" ||
      (url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))
    ) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !(
      (repository && parts.length === 2) ||
      (parts.length === 4 &&
        parts[2] === "pulls" &&
        /^\d+$/.test(parts[3]) &&
        Number.isSafeInteger(number) &&
        number > 0)
    )
  )
    throw new Error("需要有效的 Gitea PR 链接")
  return { origin: url.origin, owner: name.parse(parts[0]), repo: name.parse(parts[1]), number }
}
const user = z.object({ id: z.number().int(), login: z.string() })
const repository = z.object({ id: z.number().int(), name, owner: z.object({ login: name }) })
const branch = z.object({ ref: z.string().min(1), sha, repo: repository })
const pull = z.object({
  title: z.string(),
  state: z.enum(["open", "closed"]),
  merged: z.boolean().optional(),
  mergeable: z.boolean().nullable().optional(),
  head: branch,
  base: branch,
})
const comment = z.object({
  id: z.number().int(),
  body: z.string().nullish(),
  user: user.nullish(),
  html_url: z.string().optional(),
  updated_at: z.string().optional(),
  path: z.string().optional(),
  position: z.number().optional(),
  resolver: user.nullish(),
})
const review = comment.extend({ state: z.string(), submitted_at: z.string().optional() })
const action = z.object({
  id: z.number().int(),
  head_sha: sha,
  name: z.string().optional(),
  display_title: z.string().optional(),
  path: z.string().optional(),
  event: z.string().optional(),
  run_attempt: z.number().optional(),
  status: z.string(),
  conclusion: z.string().nullish(),
})
const job = z.object({
  id: z.number().int(),
  name: z.string(),
  status: z.string(),
  conclusion: z.string().nullish(),
  run_attempt: z.number().optional(),
})
const normalize = (value: z.infer<typeof branch>): Branch => ({
  repository: value.repo.id,
  owner: value.repo.owner.login,
  repo: value.repo.name,
  ref: value.ref,
  sha: value.sha,
})
export class ForgeError extends Error {
  constructor(readonly status: number) {
    super(`Gitea 请求失败（HTTP ${status}）`)
  }
}

export interface Forge {
  read(target: Target, signal: AbortSignal, evidence?: boolean): Promise<Snapshot>
  reply(target: Target, feedback: Feedback | undefined, body: string, signal: AbortSignal): Promise<void>
  hasReply(target: Target, feedback: FeedbackRef | undefined, marker: string, signal: AbortSignal): Promise<boolean>
  retry(target: Target, run: number, signal: AbortSignal): Promise<void>
}
export function gitea(token: string): Forge & { create: typeof create } {
  const request = async (target: Target, path: string, signal: AbortSignal, body?: object, limit = 8 * 1024 * 1024) => {
    const result = await fetch(`${target.origin}/api/v1${path}`, {
      redirect: "error",
      signal: AbortSignal.any([signal, AbortSignal.timeout(12_000)]),
      method: body ? "POST" : "GET",
      headers: { authorization: `token ${token}`, "content-type": "application/json" },
      body: body ? JSON.stringify(body) : undefined,
    })
    if (!result.ok) throw new ForgeError(result.status)
    const reader = result.body?.getReader()
    if (!reader) return ""
    const decoder = new TextDecoder()
    let size = 0
    let text = ""
    try {
      for (;;) {
        const part = await reader.read()
        if (part.done) return text + decoder.decode()
        size += part.value.length
        if (size > limit) throw new Error("Gitea 返回内容超出读取上限")
        text += decoder.decode(part.value, { stream: true })
      }
    } finally {
      await reader.cancel()
    }
  }
  const get = async (target: Target, path: string, signal: AbortSignal) =>
    JSON.parse(await request(target, path, signal))
  const root = (target: Target) => `/repos/${target.owner}/${target.repo}`
  const pr = (target: Target) => `${root(target)}/pulls/${target.number}`
  const discussion = (target: Target) => `${root(target)}/issues/${target.number}/comments`
  const page = async <T>(
    target: Target,
    path: string,
    signal: AbortSignal,
    decode: (raw: unknown) => T[],
    key: (item: T) => unknown,
  ) => {
    const values = new Map<unknown, T>()
    for (let index = 1; index <= 200; index++) {
      const items = decode(await get(target, `${path}${path.includes("?") ? "&" : "?"}page=${index}&limit=50`, signal))
      if (!items.length) return [...values.values()]
      let added = 0
      for (const item of items) {
        const id = key(item)
        if (!values.has(id)) added++
        values.set(id, item)
      }
      if (!added) throw new Error("Gitea 分页重复，无法确认结果完整")
    }
    throw new Error("Gitea 分页超出读取上限")
  }
  // Gitea 的单 Issue 评论和单 Review 行评论接口直接返回完整数组。
  const comments = async (target: Target, path: string, signal: AbortSignal) =>
    comment.array().parse(await get(target, path, signal))
  const entry = (prefix: string, value: z.infer<typeof comment>, review?: number): Feedback => {
    const author = value.user?.login ?? ""
    const authorID = value.user?.id
    const body = redact(value.body ?? "", token)
    const resolved = !!value.resolver
    const url =
      value.html_url?.startsWith("https://") || value.html_url?.startsWith("http://") ? value.html_url : undefined
    return {
      key: `${prefix}:${value.id}`,
      revision: digest([
        prefix,
        value.id,
        authorID,
        author,
        body,
        resolved,
        value.updated_at,
        value.path,
        value.position,
      ]),
      author,
      authorID,
      body,
      resolved,
      url,
      path: value.path,
      line: value.position,
      comment: prefix === "line" ? value.id : undefined,
      review,
    }
  }
  const checksAt = async (target: Target, commit: string, signal: AbortSignal, evidence: boolean) => {
    const checks: Snapshot["checks"] = []
    const runs = await page(
      target,
      `${root(target)}/actions/runs?head_sha=${commit}`,
      signal,
      (raw) => z.object({ workflow_runs: action.array() }).parse(raw).workflow_runs,
      (item) => item.id,
    )
    for (const item of runs.filter((item) => item.head_sha === commit)) {
      const jobs = await page(
        target,
        `${root(target)}/actions/runs/${item.id}/jobs`,
        signal,
        (raw) => z.object({ jobs: job.array() }).parse(raw).jobs,
        (value) => value.id,
      )
      const attempt = Math.max(item.run_attempt ?? 0, ...jobs.map((value) => value.run_attempt ?? 0))
      const results = await Promise.all(
        jobs
          .filter((value) => value.run_attempt === undefined || value.run_attempt === attempt)
          .map(async (value) => {
            const status = value.conclusion || value.status
            if (!evidence || status !== "failure") return { id: value.id, name: value.name, status }
            try {
              const raw = await request(
                target,
                `${root(target)}/actions/jobs/${value.id}/logs`,
                signal,
                undefined,
                2 * 1024 * 1024,
              )
              return {
                id: value.id,
                name: value.name,
                status,
                log: redact(raw, token).split("\n").slice(-80).join("\n").slice(-6000),
              }
            } catch (error) {
              signal.throwIfAborted()
              return { id: value.id, name: value.name, status, logUnavailable: true }
            }
          }),
      )
      checks.push({
        id: item.id,
        attempt,
        name: item.path || item.name || item.display_title || String(item.id),
        status: item.conclusion || item.status,
        workflow: workflowPath(item.path),
        trigger: item.event,
        jobs: results,
      })
    }
    return checks
  }
  const comparable = async (target: Target, file: string, head: string, base: string, signal: AbortSignal) => {
    // Gitea 1.26 在运行记录中只返回工作流文件名。存在多个同名定义时保留人工判断。
    const paths = file.includes("/") ? [file] : [`.gitea/workflows/${file}`, `.github/workflows/${file}`]
    const definition = async (commit: string) => {
      const matches = await Promise.all(
        paths.map(async (path) => {
          try {
            const item = z
              .object({ sha, type: z.literal("file") })
              .parse(
                await get(
                  target,
                  `${root(target)}/contents/${path.split("/").map(encodeURIComponent).join("/")}?ref=${commit}`,
                  signal,
                ),
              )
            return [path, item.sha]
          } catch (error) {
            if (!(error instanceof ForgeError) || error.status !== 404) throw error
          }
        }),
      )
      const found = matches.filter(Boolean)
      return found.length === 1 ? JSON.stringify(found[0]) : undefined
    }
    try {
      const [current, prior] = await Promise.all([definition(head), definition(base)])
      return current !== undefined && current === prior
    } catch {
      signal.throwIfAborted()
      return false
    }
  }
  const read = async (target: Target, signal: AbortSignal, evidence = false): Promise<Snapshot> => {
    const [raw, repo, info, me] = await Promise.all([
      get(target, pr(target), signal),
      get(target, root(target), signal),
      get(target, "/version", signal),
      get(target, "/user", signal),
    ])
    const value = pull.parse(raw)
    const project = repository
      .extend({
        allow_merge_commits: z.boolean().optional(),
        permissions: z.object({ push: z.boolean().optional() }).optional(),
      })
      .parse(repo)
    const head = normalize(value.head)
    const base = normalize(value.base)
    if (project.id !== base.repository) throw new Error("Gitea 目标仓库身份发生变化")
    const snapshot: Snapshot = {
      title: value.title,
      url: `${target.origin}/${target.owner}/${target.repo}/pulls/${target.number}`,
      state: value.merged ? "merged" : value.state,
      repository: project.id,
      head,
      base,
      version: z.object({ version: z.string() }).parse(info).version,
      actor: user.parse(me).login,
      actorID: user.parse(me).id,
      writable: head.repository === base.repository && project.permissions?.push === true,
      mergeAllowed: project.allow_merge_commits === true,
      conflict: value.mergeable === true ? "no" : value.mergeable === false ? "yes" : "unknown",
      feedback: [],
      checks: [],
      ci: "supported",
      at: Date.now(),
    }
    if (head.repository !== base.repository) {
      try {
        const source = await get(target, `/repos/${head.owner}/${head.repo}`, signal)
        snapshot.writable = source.id === head.repository && source.permissions?.push === true
      } catch (error) {
        if (!(error instanceof ForgeError) || ![403, 404].includes(error.status)) throw error
      }
    }
    snapshot.capabilities = {
      read: "available",
      push: snapshot.writable ? "available" : "unavailable",
      comment: "unknown",
      actions: "unknown",
    }
    if (snapshot.state !== "open") return snapshot
    const [reviews, notes] = await Promise.all([
      page(
        target,
        `${pr(target)}/reviews`,
        signal,
        (raw) => review.array().parse(raw),
        (item) => item.id,
      ),
      comments(target, discussion(target), signal),
    ])
    snapshot.feedback = notes.map((item) => entry("issue", item))
    for (const item of reviews) {
      if (["PENDING", "DISMISSED"].includes(item.state.toUpperCase())) continue
      snapshot.feedback.push(entry("review", item, item.id))
      for (const note of await comments(target, `${pr(target)}/reviews/${item.id}/comments`, signal))
        snapshot.feedback.push(entry("line", note, item.id))
    }
    try {
      snapshot.checks = await checksAt(target, head.sha, signal, evidence)
    } catch (error) {
      signal.throwIfAborted()
      snapshot.ci = error instanceof ForgeError && [404, 405, 501].includes(error.status) ? "unsupported" : "incomplete"
      snapshot.checks = []
    }
    const failed = newest(snapshot.checks).filter((check) => check.status === "failure")
    if (evidence && failed.length) {
      const baseline = await checksAt(target, base.sha, signal, true).catch(() => {
        signal.throwIfAborted()
        return []
      })
      snapshot.attribution = {}
      for (const check of failed) {
        const match =
          check.workflow &&
          check.trigger &&
          newest(baseline).find((base) => base.workflow === check.workflow && base.trigger === check.trigger)
        snapshot.attribution[check.id] = attribute(
          check,
          match || undefined,
          !!match && !!check.workflow && (await comparable(target, check.workflow, head.sha, base.sha, signal)),
        )
      }
    }
    const final = pull.parse(await get(target, pr(target), signal))
    if (
      final.head.sha !== head.sha ||
      final.base.sha !== base.sha ||
      final.state !== value.state ||
      final.head.ref !== head.ref ||
      final.base.ref !== base.ref ||
      final.head.repo.id !== head.repository
    )
      throw new Error("同步期间 PR 版本已变化")
    return snapshot
  }
  const create = async (
    target: Target,
    input: { head: string; base: string; title: string },
    marker: string,
    signal: AbortSignal,
  ) => {
    const route = `${root(target)}/pulls`
    const shape = z.object({
      number: z.number().int().positive(),
      body: z.string().nullish(),
      head: z.object({ ref: z.string(), repo: repository }),
      base: z.object({ ref: z.string(), repo: repository }),
    })
    const existing = async () => {
      const values = await page(
        target,
        `${route}?state=open`,
        signal,
        (raw) => shape.array().parse(raw),
        (item) => item.number,
      )
      return (
        values.find((item) => item.body?.includes(marker))?.number ??
        values.find(
          (item) =>
            item.head.ref === input.head && item.base.ref === input.base && item.head.repo.id === item.base.repo.id,
        )?.number
      )
    }
    const existingNumber = await existing()
    if (existingNumber) return existingNumber
    try {
      const result = await request(target, route, signal, { ...input, body: marker })
      return z.object({ number: z.number().int().positive() }).parse(JSON.parse(result)).number
    } catch (error) {
      signal.throwIfAborted()
      const created = await existing()
      if (created) return created
      throw error
    }
  }
  return {
    read,
    create,
    async reply(target, feedback, body, signal) {
      if (feedback?.comment) {
        try {
          await request(target, `${pr(target)}/comments/${feedback.comment}/replies`, signal, { body })
          return
        } catch (error) {
          if (!(error instanceof ForgeError) || ![404, 405, 501].includes(error.status)) throw error
        }
      }
      await request(target, discussion(target), signal, { body })
    },
    async hasReply(target, feedback, marker, signal) {
      const items = await comments(target, discussion(target), signal)
      const actor = user.parse(await get(target, "/user", signal))
      if (items.some((item) => item.user?.id === actor.id && item.body?.includes(marker))) return true
      if (!feedback?.comment) return false
      if (!feedback.review) return false
      const replies = await comments(target, `${pr(target)}/reviews/${feedback.review}/comments`, signal)
      return replies.some((item) => item.user?.id === actor.id && item.body?.includes(marker))
    },
    async retry(target, run, signal) {
      await request(target, `${root(target)}/actions/runs/${run}/rerun`, signal, {})
    },
  }
}

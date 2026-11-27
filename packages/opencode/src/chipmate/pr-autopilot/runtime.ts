import { randomUUID } from "node:crypto"
import { Effect } from "effect"
import { EffectFlock } from "@opencode-ai/core/util/effect-flock"
import { EffectBridge } from "@/effect/bridge"
import { Bus } from "@/bus"
import { Changed } from "./events"
import { provide } from "../instance"
import { AppRuntime } from "@/effect/app-runtime"
import { Question } from "@/question"
import { Permission } from "@/permission"
import { SessionID } from "@/session/schema"
import { Instance } from "@/chipmate/instance"
import { schedulerScope } from "../scheduler/context"
import { HistoryMigrationMaintenance } from "../history/maintenance"
import type { Binding, Run, Snapshot } from "@opencode-ai/core/chipmate/pr-autopilot/types"
import type { Scope } from "../scheduler/store"
import { candidate } from "./candidate"
import { digest, gitea, ForgeError, redact, targetFromURL } from "./forge"
import type { Request } from "./schema"
import { artifact, containsPublishedCommit, frozen, git, output, publishReady, push, verify } from "./workspace"
import { open, readFile } from "node:fs/promises"
import { makeStore } from "./store"
import { feedback, references, reviewWork } from "./review"
import { newest } from "./ci"
import { canReconcile } from "./recovery"

type Active = { waiting?: boolean; controller: AbortController; client: string; seen: number; run?: string }
const active = new Map<string, Active>()
const claiming = new Set<string>()
const openRun = (run: Run) => ["running", "approval", "decision", "publishing", "uncertain"].includes(run.status)
const safeError = (error: unknown, secret?: string) => {
  const text = error instanceof Error ? error.message : String(error)
  return redact(text, secret).slice(0, 2400)
}
const same = (a: Snapshot, b: Snapshot) =>
  digest([a.head, a.base, a.state, a.actor, a.writable]) === digest([b.head, b.base, b.state, b.actor, b.writable])
const refIdentity = (snapshot: Snapshot) =>
  digest([
    snapshot.repository,
    snapshot.actorID,
    snapshot.head.repository,
    snapshot.head.ref,
    snapshot.base.repository,
    snapshot.base.ref,
  ])
const current = (run: Run, value: Binding, snapshot: Snapshot) =>
  snapshot.state === "open" &&
  run.identity === refIdentity(snapshot) &&
  run.head === snapshot.head.sha &&
  run.base === snapshot.base.sha &&
  run.policyVersion === value.policyVersion &&
  references(run).every((ref) => feedback(snapshot, ref))
const changeKey = (snapshot: Snapshot) =>
  digest([
    snapshot.head,
    snapshot.base,
    snapshot.conflict,
    snapshot.feedback.map((item) => item.revision).sort(),
    snapshot.checks.map((item) => [item.id, item.attempt, item.status]).sort(),
    snapshot.attribution,
  ])

function next(
  binding: Binding,
): Pick<Run, "kind" | "key" | "revision" | "feedbackRefs" | "ciRun" | "ciAttempt" | "attribution"> | undefined {
  const { snapshot } = binding
  if (snapshot.conflict === "yes")
    return { kind: "conflict", key: `conflict:${snapshot.base.sha}`, revision: snapshot.head.sha }
  const review = reviewWork(binding)
  if (review) return review
  if (snapshot.ci === "unsupported") return
  const check = newest(snapshot.checks).find((item) => {
    return (
      item.status === "failure" &&
      !binding.runs.some((run) => run.ciRun === item.id && run.ciAttempt === item.attempt && run.rerun === "sent")
    )
  })
  if (!check) return
  const attribution = snapshot.attribution?.[check.id]
  return {
    kind: "ci",
    key: `ci:${digest([check.workflow ?? check.name, check.trigger, attribution?.signature])}`,
    revision: `${check.id}:${check.attempt}`,
    ciRun: check.id,
    ciAttempt: check.attempt,
    attribution,
  }
}

export const makeRuntime = Effect.gen(function* () {
  const store = yield* makeStore
  const flock = yield* EffectFlock.Service
  const bridge = yield* EffectBridge.make()
  const list = (scope: Scope) => bridge.promise(store.list(scope))
  const live = (id: string) => active.get(id)
  const mutation = async (scope: Scope, id: string, fn: (value: Binding) => Binding | undefined, owner?: string) => {
    const changed = await bridge.promise(store.change(scope, id, fn, owner))
    await Bus.publish(Instance.current, Changed, { id, version: changed.version })
    return changed
  }
  const reconcile = async (scope: Scope, value: Binding, input: Request, token: string) => {
    if (active.has(value.id)) return
    const owner = randomUUID()
    const state: Active = { controller: new AbortController(), client: input.client, seen: Date.now() }
    active.set(value.id, state)
    const controller = state.controller
    const signal = controller.signal
    let elapsed = value.runs.find((run) => run.status === "running")?.spent ?? 0
    let measured = Date.now()
    const forge = gitea(token)
    let watchdog: ReturnType<typeof setInterval> | undefined
    let binding: Binding | undefined
    const update = (fn: (value: Binding) => Binding | undefined) => mutation(scope, value.id, fn, owner)
    const patch = (id: string, patch: Partial<Run>) =>
      update((v) => {
        if (patch.phase) state.waiting = patch.phase === "waiting_input"
        const run = v.runs.find((item) => item.id === id)
        if (!run || !openRun(run)) throw new Error("轮次已结束")
        if (v.status !== "active" && ["publishing", "approval", "decision"].includes(patch.status ?? ""))
          throw new Error("维护已暂停")
        return {
          ...v,
          processed: patch.replies
            ? [
                ...new Set([
                  ...v.processed,
                  ...Object.keys(patch.replies).filter((key) => patch.replies?.[key] === "sent"),
                ]),
              ]
            : v.processed,
          runs: v.runs.map((item) =>
            item.id === id
              ? {
                  ...item,
                  ...patch,
                  ...(["done", "failed", "cancelled"].includes(patch.status ?? "") ? { pending: undefined } : {}),
                }
              : item,
          ),
          nextAt: patch.status === "publishing" ? Date.now() : v.nextAt,
        }
      })
    const progress = async (id: string, data: Partial<Run>) => {
      if (data.phase === "waiting_input") await bridge.promise(store.suspendModel(value.id, owner))
      if (state.waiting && data.phase === "investigating") {
        while (!(await bridge.promise(store.model(scope, value.id, owner)))) {
          signal.throwIfAborted()
          await new Promise((resolve) => setTimeout(resolve, 250))
        }
      }
      return patch(id, data)
    }
    try {
      binding = await bridge.promise(store.claim(scope, value.id, owner, input.device))
      if (!binding) return
      watchdog = setInterval(() => {
        const now = Date.now()
        const waiting = live(value.id)?.waiting
        if (!waiting) elapsed += now - measured
        if (state.run) void patch(state.run, { spent: elapsed }).catch(() => undefined)
        measured = now
        if (elapsed >= value.policy.minutes * 60_000) controller.abort(new Error("本轮执行预算已用完"))
        if (state.seen + 25_000 < Date.now()) controller.abort(new Error("执行窗口连接已超时"))
        else
          void bridge.promise(store.renew(value.id, owner)).then(
            (ok) => {
              if (!ok) controller.abort(new Error("执行租约已失效"))
            },
            () => controller.abort(new Error("执行租约续期失败")),
          )
      }, 4000)
      watchdog.unref()
      const snapshot = await forge.read(value.target, signal, binding.status === "active")
      await update((v) => ({ ...v, credentialState: "ready", error: undefined }))
      const merge = binding.runs.findLast(
        (run) => run.kind === "conflict" && run.commit === snapshot.head.sha && run.base === snapshot.base.sha,
      )
      if (
        merge?.workspace &&
        snapshot.conflict !== "no" &&
        (await git(merge.workspace, ["merge-base", "--is-ancestor", snapshot.base.sha, snapshot.head.sha], signal))
          .code === 0
      )
        snapshot.conflict = "no"
      if (snapshot.repository !== value.snapshot.repository) throw new Error("仓库身份已变化，请重新确认绑定")
      const now = Date.now()
      const changed = changeKey(snapshot) !== changeKey(binding.snapshot)
      binding = await update((v) => ({
        ...v,
        snapshot,
        error: undefined,
        status: snapshot.state === "open" || v.status === "ended" ? v.status : "closed",
        changedAt: changed ? now : v.changedAt,
        pendingSince: changed ? (v.pendingSince ?? now) : v.pendingSince,
        nextAt: Math.min(
          v.pendingSince === undefined || v.pendingSince + 30_000 <= now ? Infinity : v.pendingSince + 30_000,
          now + (now - v.changedAt > 900_000 ? 120_000 : 30_000) + Math.floor(Math.random() * 3000),
        ),
        runs: v.runs.map((run) => {
          if (snapshot.state !== "open" && openRun(run) && run.status !== "uncertain") {
            if (run.status === "publishing" && run.push === "uncertain") return { ...run, status: "uncertain" }
            return { ...run, status: "cancelled", pending: undefined, recovery: "PR 已结束，待执行操作已取消。" }
          }
          if (run.status === "running")
            return run.executor === 2
              ? { ...run, resume: true, summary: run.summary ?? "已同步远端，继续上次会话。" }
              : { ...run, status: "cancelled", summary: "旧执行中断，保留原记录。" }
          return run
        }),
      }))
      const selected = binding.runs.find(openRun)
      if (selected) {
        const run = selected
        state.run = run.id
        if (run.status === "running" && run.resume) {
          if (input.autonomous !== true) return
          if (!current(run, binding, snapshot)) {
            await patch(run.id, { status: "cancelled", summary: "PR 版本已变化，请重新调查。" })
            return
          }
          if (!(await bridge.promise(store.model(scope, value.id, owner)))) return
          await patch(run.id, { resume: false })
          await patch(
            run.id,
            await candidate(binding, run, token, signal, (data) => progress(run.id, data), input.client),
          )
          return
        }
        const refs = references(run).filter(
          (ref) => run.feedbackDecisions?.find((item) => item.revision === ref.revision)?.disposition !== "clarify",
        )
        const replies = { ...run.replies }
        const marker = (key: string) =>
          run.feedbackRefs
            ? `<!-- chipmate-pr:${run.id}:${digest(key).slice(0, 16)} -->`
            : `<!-- chipmate-pr:${run.id} -->`
        const sameIdentity = run.identity === refIdentity(snapshot)
        const recoverable = run.status === "uncertain" || run.status === "publishing"
        const terminal = binding.status === "closed" || binding.status === "ended"
        const unresolved = (recovery: string) =>
          patch(run.id, {
            status: terminal ? "failed" : "uncertain",
            recovery: terminal ? `维护已结束。 ${recovery}` : recovery,
          })
        const posted = refs.length === 1 && run.reply === "uncertain" ? refs[0].revision : undefined
        if (posted) replies[posted] ??= "uncertain"
        if (recoverable && !sameIdentity) {
          await unresolved("远端身份或凭证账号已变化，需人工核对发布结果。")
          return
        }
        if (run.rerun === "uncertain") {
          if (snapshot.checks.some((check) => check.id === run.ciRun && check.attempt > (run.ciAttempt ?? 0))) {
            await patch(run.id, { status: "done", rerun: "sent", recovery: undefined })
          } else {
            await unresolved("尚无 Gitea 重跑确认，请核对工作流执行记录。")
          }
          return
        }
        for (const ref of refs.filter((item) => replies[item.revision] === "uncertain")) {
          const anchor = ref.review ? ref : (snapshot.feedback.find((item) => item.key === ref.key) ?? ref)
          if (!(await forge.hasReply(value.target, anchor, marker(ref.key), signal))) {
            await unresolved("远端尚未确认其中一条反馈回写。请核对原讨论后再决定是否转人工。")
            return
          }
          replies[ref.revision] = "sent"
          await patch(run.id, { replies: { ...replies }, reply: "sent", recovery: undefined })
        }
        const attemptedPush =
          !!run.commit && (run.push !== undefined || run.status === "uncertain" || run.reply !== undefined)
        const published =
          recoverable &&
          run.commit &&
          (snapshot.head.sha === run.commit ||
            (attemptedPush &&
              snapshot.head.sha !== run.head &&
              (await containsPublishedCommit(binding, run.commit, token, signal))))
        if (published && run.push !== "sent") await patch(run.id, { push: "sent", recovery: undefined })
        if (recoverable && ((published && run.commit) || (!run.commit && refs.length && run.accepted))) {
          if (binding.status !== "active") {
            if (terminal || !refs.length || refs.every((ref) => replies[ref.revision] === "sent")) {
              const remaining = refs.filter((ref) => !replies[ref.revision])
              for (const ref of remaining) replies[ref.revision] = "skipped"
              await patch(run.id, {
                status: "done",
                replies,
                recovery: remaining.length ? "维护已结束，未发出的反馈回写已取消。" : undefined,
              })
            } else {
              await patch(run.id, { recovery: "发布结果已核对。暂停期间保留尚未回写的反馈。" })
            }
            return
          }
          for (const ref of refs) {
            if (replies[ref.revision]) continue
            const latest = await forge.read(value.target, signal)
            if (latest.state !== "open" || refIdentity(latest) !== run.identity) {
              await patch(run.id, { status: "uncertain", recovery: "远端 PR 已变化，停止回写。" })
              return
            }
            if (
              published &&
              run.commit &&
              !(await containsPublishedCommit({ ...binding, snapshot: latest }, run.commit, token, signal))
            ) {
              await patch(run.id, { status: "uncertain", recovery: "当前源分支已不包含候选提交，停止回写。" })
              return
            }
            if (!published && !current(run, binding, latest)) {
              await patch(run.id, { status: "cancelled", recovery: undefined, summary: "回写前反馈或分支版本已更新。" })
              return
            }
            const note = feedback(latest, ref)
            if (!note) {
              replies[ref.revision] = "skipped"
              continue
            }
            await patch(run.id, { status: "uncertain", replies: { ...replies, [ref.revision]: "uncertain" } })
            if (!(await bridge.promise(store.renew(value.id, owner, true)))) throw new Error("反馈回写资格已失效")
            signal.throwIfAborted()
            const summary =
              run.feedbackDecisions?.find((item) => item.revision === ref.revision)?.summary ?? run.summary ?? ""
            const receipt = published ? `\n\n提交：\`${run.commit}\`，本地验证通过，等待 CI / 复核。` : ""
            await forge.reply(value.target, note, `${summary}${receipt}\n\n${marker(ref.key)}`, signal)
            replies[ref.revision] = "sent"
            await patch(run.id, { replies: { ...replies }, reply: "sent" })
          }
          await update((v) => ({
            ...v,
            processed: [
              ...new Set([
                ...v.processed,
                ...refs.filter((ref) => replies[ref.revision] === "sent").map((ref) => ref.revision),
              ]),
            ],
            runs: v.runs.map((item) =>
              item.id === run.id ? { ...item, status: "done", replies, recovery: undefined } : item,
            ),
          }))
          return
        }
        if (run.status === "uncertain" || (attemptedPush && snapshot.head.sha !== run.head)) {
          if (
            attemptedPush &&
            run.push !== "sent" &&
            (run.pushAttempts ?? 1) < 2 &&
            binding.status === "active" &&
            snapshot.state === "open" &&
            current(run, binding, snapshot)
          ) {
            await patch(run.id, {
              status: "publishing",
              recovery: "源分支仍是原提交，将使用预期 SHA 再核对并重试一次。",
            })
          } else {
            await unresolved("当前远端状态无法确认先前发布。请核对源分支后转人工。")
          }
          return
        }
        if (binding.status !== "active") return
        if (!current(run, binding, snapshot)) {
          await patch(run.id, { status: "cancelled", summary: "PR、反馈或策略已变化，旧候选失效。" })
          return
        }
        if (run.status !== "publishing") return
        if (run.commit && run.workspace && run.tree) {
          try {
            const tree = await output(run.workspace, ["rev-parse", `${run.commit}^{tree}`], signal)
            if (tree !== run.tree) throw new Error("候选内容指纹已变化，需要重新生成验证与批准")
            await publishReady(binding, run.workspace, run.commit, signal)
          } catch (error) {
            signal.throwIfAborted()
            await patch(run.id, {
              status: "running",
              resume: true,
              phase: "investigating",
              accepted: false,
              checks: undefined,
              summary: `发布前本地 Git 状态需要继续处理：${safeError(error, token)}`,
            })
            return
          }
          const rewritten =
            (await git(run.workspace, ["merge-base", "--is-ancestor", run.head, run.commit], signal)).code !== 0
          if (rewritten && run.historyRewritten !== true) {
            await patch(run.id, {
              historyRewritten: true,
              accepted: false,
              status: "approval",
              summary: `${run.summary ?? "候选已生成"}\n候选重写了原提交序列，请核对完整差异后重新批准。`,
            })
            return
          }
          if (run.historyRewritten && !run.accepted) {
            await patch(run.id, { status: "approval", summary: "请核对重写后的提交序列与完整候选差异。" })
            return
          }
        }
        if (run.validationRequired) {
          if (!run.accepted || !run.workspace || !run.commit) throw new Error("高风险候选缺少有效批准")
          try {
            const checks = await verify(binding, run.workspace, run.commit, signal)
            await patch(run.id, { validationRequired: false, checks })
          } catch (error) {
            const failures = (run.validationFailures ?? 0) + 1
            await patch(run.id, {
              status: signal.aborted ? "cancelled" : failures < 2 ? "running" : "decision",
              resume: !signal.aborted && failures < 2,
              accepted: false,
              checks: undefined,
              validationFailures: failures,
              summary: safeError(error, token),
            })
          }
          return
        }
        const latest = await forge.read(value.target, signal, run.kind === "ci")
        const attribution = run.ciRun === undefined ? undefined : latest.attribution?.[run.ciRun]
        const ciStillFailing =
          run.kind !== "ci" ||
          (latest.ci === "supported" &&
            !!attribution &&
            !!run.attribution &&
            digest(attribution) === digest(run.attribution) &&
            (run.commit ? attribution.kind !== "infrastructure" : attribution.kind === "infrastructure") &&
            newest(latest.checks).some(
              (check) => check.id === run.ciRun && check.attempt === run.ciAttempt && check.status === "failure",
            ))
        if (!same(binding.snapshot, latest) || !current(run, binding, latest) || !ciStillFailing) {
          await patch(run.id, { status: "cancelled", summary: "发布前检查发现远端版本或 CI 归因已变化。" })
          return
        }
        if (!(await bridge.promise(store.renew(value.id, owner, true)))) throw new Error("发布资格已失效")
        signal.throwIfAborted()
        if (run.commit && run.workspace) {
          await patch(run.id, { status: "uncertain", push: "uncertain", pushAttempts: (run.pushAttempts ?? 0) + 1 })
          if (!(await bridge.promise(store.renew(value.id, owner, true)))) throw new Error("发布资格已失效")
          signal.throwIfAborted()
          await push(binding, run.workspace, run.commit, token, signal)
          await patch(run.id, { push: "sent", recovery: undefined })
          await update((v) => ({ ...v, nextAt: Date.now() }))
        } else if (run.rerun === "pending" && run.ciRun) {
          await patch(run.id, { status: "uncertain", rerun: "uncertain" })
          if (!(await bridge.promise(store.renew(value.id, owner, true)))) throw new Error("重跑资格已失效")
          signal.throwIfAborted()
          await forge.retry(value.target, run.ciRun, signal)
          await patch(run.id, { status: "done", rerun: "sent" })
        }
        return
      }
      if (
        binding.status !== "active" ||
        binding.policy.mode === "observe" ||
        HistoryMigrationMaintenance.blocked() ||
        (binding.pendingSince !== undefined && binding.pendingSince + 30_000 > now)
      )
        return
      if (input.autonomous !== true) return
      const work = next(binding)
      if (!work) return
      if (
        work.kind === "ci" &&
        snapshot.checks.some(
          (check) => check.status === "queued" || check.status === "in_progress" || check.status === "running",
        )
      )
        return
      const rootAttempts = binding.runs.filter(
        (run) =>
          work.kind !== "review" &&
          run.key === work.key &&
          (run.status !== "cancelled" || !!run.session) &&
          run.at > now - 86_400_000,
      )
      if (
        rootAttempts.length >= 2 ||
        binding.runs.filter((run) => run.at > now - 86_400_000).length >= binding.policy.daily
      ) {
        await update((v) => ({ ...v, error: "本轮达到执行预算，查看历史并转人工处理。" }))
        return
      }
      const infrastructure = work.attribution?.kind === "infrastructure"
      if (!infrastructure && !(await bridge.promise(store.model(scope, value.id, owner)))) return
      const run: Run = {
        ...work,
        id: randomUUID(),
        head: snapshot.head.sha,
        base: snapshot.base.sha,
        identity: refIdentity(snapshot),
        policyVersion: binding.policyVersion,
        at: now,
        status: "running",
        executor: 2,
      }
      state.run = run.id
      binding = await update((v) => {
        if (v.status !== "active" || v.policyVersion !== run.policyVersion) throw new Error("PR 维护策略已变化")
        return { ...v, runs: [...v.runs, run], pendingSince: undefined }
      })
      const result = infrastructure
        ? ({
            status:
              binding.policy.mode === "auto" && binding.policy.rerun && !rootAttempts.length
                ? "publishing"
                : "decision",
            rerun: "pending",
            summary: work.attribution?.reason,
          } as const)
        : await candidate(binding, run, token, signal, (data) => progress(run.id, data), input.client)
      signal.throwIfAborted()
      await patch(run.id, result)
    } catch (error) {
      if (binding)
        await update((v) => ({
          ...v,
          credentialState: error instanceof ForgeError && error.status === 401 ? "invalid" : v.credentialState,
          error: safeError(signal.aborted ? signal.reason : error, token),
          nextAt: Date.now() + 60_000,
          runs: v.runs.map((run) =>
            run.id === state.run && run.status === "running"
              ? {
                  ...run,
                  status: signal.aborted && /预算/.test(String(signal.reason)) ? "decision" : "running",
                  resume: true,
                  summary: safeError(signal.aborted ? signal.reason : error, token),
                }
              : run,
          ),
        })).catch(() => undefined)
    } finally {
      if (watchdog) clearInterval(watchdog)
      if (binding) await bridge.promise(store.release(value.id, owner)).catch(() => undefined)
      if (active.get(value.id) === state) active.delete(value.id)
    }
  }

  const handle = async (input: Request) => {
    const scope = schedulerScope(input.profile, Instance.directory)
    const rows = await list(scope)
    if (input.op === "tick" || input.op === "disconnect" || input.op === "list") {
      for (const row of rows) {
        const running = live(row.id)
        if (running?.client === input.client) {
          if (input.op === "disconnect") running.controller.abort(new Error("执行窗口已断开"))
          else if (
            input.op === "tick" &&
            input.tokens?.[row.connection ?? row.target.origin] &&
            row.device === input.device
          )
            running.seen = Date.now()
        }
        const token = input.tokens?.[row.connection ?? row.target.origin]
        if (input.op === "tick" && !token && canReconcile(row) && row.credentialState !== "required") {
          await mutation(scope, row.id, (v) => ({
            ...v,
            credentialState: "required",
            error: "需要连接 Gitea，请检查代码托管连接。",
          }))
        }
        if (
          input.op === "tick" &&
          token &&
          row.device === input.device &&
          canReconcile(row) &&
          row.nextAt <= Date.now() &&
          !running &&
          !claiming.has(row.id) &&
          !HistoryMigrationMaintenance.blocked()
        ) {
          claiming.add(row.id)
          void bridge
            .promise(
              flock.withLock(
                Effect.promise(bridge.bind(() => reconcile(scope, row, input, token))),
                `pr-autopilot:${row.id}`,
              ),
            )
            .catch((error) => console.warn("PR 同步任务结束", safeError(error, token)))
            .finally(() => claiming.delete(row.id))
        }
      }
      return { bindings: rows }
    }
    const duplicate = rows.find(
      (row) => row.id === input.id && row.device === input.device && input.key && row.operations.includes(input.key),
    )
    if (duplicate) return { bindings: rows, selected: duplicate.id }
    if (input.op === "connection-check") {
      if (!input.url || !input.token) throw new Error("请提供服务器和凭证")
      const origin = new URL(input.url).origin
      targetFromURL(`${origin}/connection/check`, true)
      const response = await fetch(`${origin}/api/v1/user`, {
        redirect: "error",
        headers: { authorization: `token ${input.token}` },
        signal: AbortSignal.timeout(12_000),
      })
      if (!response.ok)
        throw new Error(
          response.status === 401 ? "Gitea 凭证无效或已撤销" : `Gitea 连接检查失败（HTTP ${response.status}）`,
        )
      const account = (await response.json()) as { id: number; login: string }
      if (!Number.isSafeInteger(account.id) || typeof account.login !== "string")
        throw new Error("Gitea 账号返回格式无效")
      return { bindings: rows, account: { id: account.id, login: account.login } }
    }
    if (input.op === "export" || input.op === "diff") {
      const binding = rows.find((row) => row.id === input.id && row.version === input.version)
      const run = binding?.runs.find((item) => item.id === input.run)
      if (!run?.workspace || !run.commit) throw new Error("当前候选不可导出或版本已变化")
      const file = await artifact(
        run.workspace,
        run.commit,
        ["diff", "--no-ext-diff", "--no-textconv", "--binary", run.head, run.commit, "--"],
        AbortSignal.timeout(30_000),
      )
      if (input.op === "export" && input.offset === undefined)
        return { bindings: rows, patch: await readFile(file, "utf8") }
      const handle = await open(file, "r")
      try {
        const size = (await handle.stat()).size
        const offset = input.offset ?? 0
        if (offset > size) throw new Error("补丁读取位置超出范围")
        const buffer = Buffer.alloc(Math.min(64 * 1024 + 4, size - offset))
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, offset)
        let length = Math.min(64 * 1024, bytesRead)
        if (input.op === "diff") while (length < bytesRead && (buffer[length] & 0xc0) === 0x80) length++
        return {
          bindings: rows,
          patch: buffer.subarray(0, length).toString("base64"),
          encoding: "base64",
          offset: offset + length,
          size,
          commit: run.commit,
        }
      } finally {
        await handle.close()
      }
    }
    if (["bind", "preview", "create"].includes(input.op)) {
      if (!input.url || !input.token) throw new Error("缺少 Gitea PR 链接或访问凭证")
      const target = targetFromURL(input.url, input.op === "create")
      const signal = AbortSignal.timeout(35_000)
      const forge = gitea(input.token)
      if (input.op === "create") {
        if (!input.create || !input.policy || !input.key) throw new Error("缺少创建参数")
        const prior = rows.find((row) => row.operations.includes(input.key!) && row.target.origin === target.origin)
        if (prior) return { bindings: rows, selected: prior.id }
        target.number = await forge.create(target, input.create, `<!-- chipmate-create:${input.key} -->`, signal)
      }
      const snapshot = await forge.read(target, signal)
      if (input.op === "preview") return { bindings: rows, preview: snapshot }
      if (!input.policy || !input.key || snapshot.state !== "open") throw new Error("请指定维护策略并选择开放的 PR")
      const value: Binding = {
        id: randomUUID(),
        directory: scope.directory,
        target,
        connection: input.connection,
        credentialState: "ready",
        snapshot,
        policy: input.policy,
        policyVersion: 1,
        version: 1,
        status: "active",
        device: input.device,
        source: input.source,
        nextAt: Date.now(),
        changedAt: Date.now(),
        runs: [],
        processed: [],
        operations: [input.key],
      }
      await bridge.promise(
        store.insert(scope, JSON.stringify([target.origin, snapshot.repository, target.number]), value),
      )
      const bindings = await list(scope)
      const selected = bindings.find(
        (row) =>
          row.target.origin === target.origin &&
          row.snapshot.repository === snapshot.repository &&
          row.target.number === target.number,
      )?.id
      if (!selected) throw new Error("该 PR 已由另一个项目或配置接管")
      return { bindings, selected }
    }
    if (!input.id || !input.key || !input.version) throw new Error("缺少 PR 操作版本")
    if (input.op === "tool-approve" || input.op === "tool-reject") {
      const value = rows.find((row) => row.id === input.id)
      const run = value?.runs.find((item) => item.id === input.run)
      const session = run?.pending?.session ?? run?.session
      const directory = run?.pending?.directory ?? run?.workspace
      if (value?.operations.includes(input.key)) return { bindings: rows, selected: value.id }
      if (
        !value ||
        value.version !== input.version ||
        value.device !== input.device ||
        value.status !== "active" ||
        !directory ||
        !session ||
        !run ||
        ![run.session, run.preparationSession].includes(session) ||
        ![run.workspace, run.preparationDirectory].includes(directory) ||
        run.pending?.kind !== "permission" ||
        !current(run, value, value.snapshot) ||
        !live(value.id)
      )
        throw new Error("工具权限请求已变化，请刷新后重试")
      await provide({
        directory,
        fn: () =>
          AppRuntime.runPromise(
            Effect.gen(function* () {
              const permissions = yield* Permission.Service
              const pending = (yield* permissions.list()).find(
                (item) => item.sessionID === SessionID.make(session) && item.tool?.callID === run.pending?.call,
              )
              if (!pending) throw new Error("工具权限请求已结束")
              yield* permissions.reply({
                requestID: pending.id,
                reply: input.op === "tool-approve" ? "once" : "reject",
              })
            }),
          ),
      })
      await mutation(scope, value.id, (latest) => ({
        ...latest,
        operations: [...latest.operations.slice(-299), input.key!],
      }))
      return { bindings: await list(scope), selected: value.id }
    }
    if (input.op === "answer") {
      const value = rows.find((row) => row.id === input.id)
      const run = value?.runs.find((item) => item.id === input.run)
      const session = run?.pending?.session ?? run?.session
      const directory = run?.pending?.directory ?? run?.workspace
      if (
        value?.version === input.version &&
        value.status === "active" &&
        run?.pending?.kind === "question" &&
        session &&
        directory &&
        [run.session, run.preparationSession].includes(session) &&
        [run.workspace, run.preparationDirectory].includes(directory) &&
        input.answer &&
        value.device === input.device &&
        current(run, value, value.snapshot) &&
        live(value.id)
      ) {
        if (value.operations.includes(input.key)) return { bindings: rows, selected: value.id }
        await provide({
          directory,
          fn: () =>
            AppRuntime.runPromise(
              Effect.gen(function* () {
                const questions = yield* Question.Service
                const pending = (yield* questions.list()).find(
                  (item) => item.sessionID === SessionID.make(session) && item.tool?.callID === run.pending?.call,
                )
                if (!pending) throw new Error("问题已变化，请打开维护会话重新查看")
                yield* questions.reply({ requestID: pending.id, answers: pending.questions.map(() => [input.answer!]) })
              }),
            ),
        })
        await mutation(scope, value.id, (latest) => ({
          ...latest,
          operations: [...latest.operations.slice(-299), input.key!],
        }))
        return { bindings: await list(scope), selected: value.id }
      }
    }
    const original = rows.find((row) => row.id === input.id)
    if (!original || original.device !== input.device) throw new Error("当前设备没有该 PR 的执行权")
    if (input.op === "policy" && !input.policy) throw new Error("缺少维护策略")
    if (input.op === "connection") {
      if (!input.connection || !input.token) throw new Error("请选择可用的 Gitea 连接")
      const verified = await gitea(input.token).read(original.target, AbortSignal.timeout(35_000))
      if (verified.actorID !== original.snapshot.actorID)
        throw new Error("该连接属于其他账号，请结束原维护后使用新账号接管")
    }
    const changed = await mutation(scope, input.id, (v) => {
      if (v.operations.includes(input.key!)) return
      if (v.version !== input.version) throw new Error("PR 状态已更新，请核对后重试")
      if (v.status === "closed" || v.status === "ended") throw new Error("维护已结束")
      const status =
        input.op === "pause" || input.op === "stop"
          ? "paused"
          : input.op === "end"
            ? "ended"
            : input.op === "resume"
              ? "active"
              : v.status
      const policy = input.op === "policy" && input.policy ? input.policy : v.policy
      const run = v.runs.find((item) => item.id === input.run)
      if (["approve", "answer", "manual"].includes(input.op) && (!run || !openRun(run)))
        throw new Error("决策请求已失效")
      if (
        input.op === "approve" &&
        (v.status !== "active" ||
          v.policy.mode === "observe" ||
          !(run?.status === "approval" || (run?.status === "decision" && run.rerun === "pending")) ||
          !current(run, v, v.snapshot) ||
          (!!run?.commit && (!v.snapshot.writable || (!run.validationRequired && run.checks === undefined))))
      )
        throw new Error("候选已变化，请重新核对")
      if (
        input.op === "answer" &&
        (v.status !== "active" ||
          !(run?.status === "decision" || (run?.status === "running" && run.pending)) ||
          !input.answer ||
          !current(run, v, v.snapshot))
      )
        throw new Error("当前轮次不接受此回答")
      if (policy !== v.policy && v.runs.some((item) => item.status === "uncertain" || item.status === "publishing"))
        throw new Error("请先核对在途发布结果")
      return {
        ...v,
        connection: input.op === "connection" ? input.connection : v.connection,
        credentialState: input.op === "connection" ? "ready" : v.credentialState,
        status,
        policy,
        policyVersion: v.policyVersion + Number(policy !== v.policy),
        nextAt: Date.now(),
        operations: [...v.operations.slice(-299), input.key!],
        runs: v.runs.map((item) => {
          if (input.op === "approve" && item.id === run?.id) return { ...item, status: "publishing", accepted: true }
          if (input.op === "pause" && item.id === run?.id && item.status === "running") return { ...item, resume: true }
          if (input.op === "answer" && item.id === run?.id)
            return { ...item, status: "running", resume: true, decision: input.answer }
          if (input.op === "manual" && item.id === run?.id) return { ...item, status: "done", decision: "已转人工" }
          if (input.op === "end" && item.status === "publishing")
            return { ...item, status: item.push === "uncertain" ? "uncertain" : "cancelled" }
          if (
            (input.op === "stop" || input.op === "end" || policy !== v.policy) &&
            ["running", "approval", "decision"].includes(item.status)
          )
            return { ...item, status: "cancelled", pending: undefined }
          return item
        }),
        processed:
          input.op === "manual" && run
            ? [...new Set([...v.processed, ...references(run).map((ref) => ref.revision)])]
            : v.processed,
      }
    })
    if (["pause", "end", "stop", "policy", "manual", "connection"].includes(input.op))
      live(changed.id)?.controller.abort()
    return { bindings: await list(scope), selected: changed.id }
  }
  return { handle: bridge.bind(handle) }
})

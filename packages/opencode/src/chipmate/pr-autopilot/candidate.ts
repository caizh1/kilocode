import { mkdir } from "node:fs/promises"
import { randomUUID } from "node:crypto"
import { maintenanceDirectory } from "./workspace-path"
import type { Binding, Run } from "@opencode-ai/core/chipmate/pr-autopilot/types"
import {
  allowed,
  committedLines,
  difference,
  file,
  fingerprint,
  git,
  gitState,
  output,
  prepare,
  sensitive,
  verify,
} from "./workspace"
import { worker } from "./worker"
import { feedback, references } from "./review"

const names = (text: string) => text.split("\0").filter(Boolean)
export async function candidate(
  binding: Binding,
  run: Run,
  token: string,
  signal: AbortSignal,
  update: (patch: Partial<Run>) => Promise<unknown>,
  client?: string,
): Promise<Partial<Run>> {
  const persist = update
  update = async (patch) => {
    run = { ...run, ...patch }
    return persist(patch)
  }
  let cwd = run.workspace
  while (!cwd) {
    try {
      await update({ phase: "preparing" })
      cwd = await prepare(binding, run.id, token, signal)
    } catch (error) {
      signal.throwIfAborted()
      const directory = run.preparationDirectory ?? maintenanceDirectory(randomUUID())
      await mkdir(directory, { recursive: true })
      await output(directory, ["init"], signal)
      await update({ preparationDirectory: directory, phase: "preparing" })
      const diagnosis = await worker(
        directory,
        `PR #${binding.target.number} · 准备诊断`,
        {
          problem: error instanceof Error ? error.message : "准备失败",
          task: "调查工作区准备错误。可用工具检查环境、网络、源仓库和准确提交，修复可处理的问题。只有完成修正或核实可重试后返回 retryPreparation=true。权限或提交不确定时说明所需决定。",
          head: binding.snapshot.head,
          base: binding.snapshot.base,
          api: `${binding.target.origin}/api/v1/repos/${binding.target.owner}/${binding.target.repo}`,
        },
        signal,
        async (id) => {
          run.preparationSession = id
          await update({ preparationSession: id })
        },
        { binding, token, client, session: run.preparationSession, update },
      )
      if (!diagnosis.retryPreparation) return { status: "decision", phase: "preparing", summary: diagnosis.summary }
      run.preparationDirectory = directory
    }
  }
  run = { ...run, workspace: cwd }
  await update({
    workspace: cwd,
    ...(run.verificationMissing ? { summary: "继续处理原评论或 CI 问题，并报告实际验证结果。" } : {}),
    verificationMissing: undefined,
  })
  const { head, base } = binding.snapshot
  if (
    run.kind === "conflict" &&
    binding.policy.merge &&
    binding.snapshot.mergeAllowed &&
    !run.session &&
    (await git(cwd, ["merge-base", "--is-ancestor", base.sha, "HEAD"], signal)).code !== 0 &&
    (await git(cwd, ["rev-parse", "--verify", "MERGE_HEAD"], signal)).code !== 0
  ) {
    await git(
      cwd,
      ["-c", "user.name=ChipMate", "-c", "user.email=chipmate@localhost", "merge", "--no-ff", "--no-commit", base.sha],
      signal,
    )
  }
  const unresolved = names(await output(cwd, ["diff", "--name-only", "--diff-filter=U", "-z"], signal))
  const conflicts = [...new Set([...(run.conflictFiles ?? []), ...unresolved])]
  if (run.kind === "conflict" && run.conflictFiles === undefined) {
    run = { ...run, conflictFiles: conflicts }
    await update({ conflictFiles: conflicts })
  }
  const entries = (text: string) =>
    Object.fromEntries(
      names(text).flatMap((entry) => {
        const match = entry.match(/^([0-9]{6} [a-f0-9]+) 0\t(.+)$/s)
        return match ? [[match[2], match[1]]] : []
      }),
    )
  if (run.kind === "conflict" && !run.mergeEntries) {
    const staged = names(await output(cwd, ["diff", "--cached", "--name-only", "-z"], signal))
    run = {
      ...run,
      mergeEntries: staged.length
        ? entries(await output(cwd, ["--literal-pathspecs", "ls-files", "--stage", "-z", "--", ...staged], signal))
        : {},
    }
    await update({ mergeEntries: run.mergeEntries })
  }
  const changed = names(await output(cwd, ["diff", "--name-only", "-z", `${base.sha}...${head.sha}`], signal))
  const refs = references(run)
  const notes = refs.flatMap((ref) => feedback(binding.snapshot, ref) ?? [])
  if (notes.length !== refs.length) return { status: "cancelled", summary: "所选反馈版本已失效。" }
  const check = binding.snapshot.checks.find((item) => item.id === run.ciRun)
  const log = check?.jobs
    .filter((job) => job.status === "failure")
    .map((job) => job.log)
    .filter(Boolean)
    .join("\n")
  const paths = [...new Set([...notes.flatMap((note) => note.path ?? []), ...changed, ...conflicts])]
  const mergeHead =
    run.kind === "conflict" && (await git(cwd, ["rev-parse", "--verify", "MERGE_HEAD"], signal)).code === 0
  let session = run.session
  const checkpoint =
    run.phase === "validating" &&
    !run.validationFailures &&
    run.commit &&
    run.tree &&
    run.disposition &&
    (await output(cwd, ["rev-parse", "HEAD"], signal)) === run.commit &&
    (await fingerprint(cwd, signal, true)) === run.tree
  const evaluation = checkpoint
    ? {
        disposition: run.disposition!,
        summary: run.summary ?? "恢复已冻结候选",
        feedbackDecisions: run.feedbackDecisions,
        citations: run.citations,
      }
    : run.kind === "conflict" &&
        mergeHead &&
        !conflicts.length &&
        !run.session &&
        !run.resume &&
        !run.validationFailures
      ? {
          summary: "Git 已完成无冲突的目标分支同步。",
          disposition: "change" as const,
          feedbackDecisions: undefined,
        }
      : await worker(
          cwd,
          `PR #${binding.target.number} · ${run.kind}`,
          {
            kind: run.kind,
            paths: binding.policy.paths,
            feedback: notes.length
              ? notes.map(({ key, body, path, line }) => ({
                  key,
                  body,
                  path,
                  line,
                }))
              : undefined,
            attribution: run.attribution,
            log: log?.slice(-10000),
            validationFailure: run.validationFailures ? run.summary : undefined,
            resumeReason: run.resume ? run.summary : undefined,
            interruptedQuestion: run.pending?.kind === "question" ? run.pending.details : undefined,
            answer:
              run.decision ??
              binding.runs.findLast(
                (previous) =>
                  previous.key === run.key &&
                  previous.revision === run.revision &&
                  previous.head === run.head &&
                  previous.base === run.base &&
                  previous.policyVersion === run.policyVersion &&
                  previous.decision,
              )?.decision,
            files: paths,
            api: `${binding.target.origin}/api/v1/repos/${binding.target.owner}/${binding.target.repo}`,
            connection: binding.connection ?? binding.id,
            head: head.sha,
            base: base.sha,
            checks: binding.policy.checks,
            mergeAllowed: binding.policy.merge && binding.snapshot.mergeAllowed,
            git: await gitState(cwd, signal),
          },
          signal,
          async (id) => {
            session = id
            await update({ session: id, phase: "investigating", pending: undefined, executor: 2 })
          },
          { binding, token, session: run.session, update, client },
        )
  const { disposition, summary } = evaluation
  if (
    disposition !== "change" &&
    disposition !== "clarify" &&
    (mergeHead ||
      run.commit ||
      (await output(cwd, ["rev-parse", "HEAD"], signal)) !== head.sha ||
      (await output(cwd, ["status", "--porcelain", "--untracked-files=no"], signal)))
  )
    return candidate(
      binding,
      {
        ...run,
        workspace: cwd,
        session,
        resume: true,
        summary:
          "当前工作区已有修改或待完成的合并。请继续完成并验证这些修改，以 disposition=change 提交完整结果；仅更正证据时也需保留原修改决定。若应放弃修改，请明确说明原因并恢复对应文件。",
      },
      token,
      signal,
      update,
      client,
    )
  const decisions = evaluation.feedbackDecisions?.length
    ? evaluation.feedbackDecisions
    : refs.length === 1
      ? [{ key: refs[0].key, disposition, summary }]
      : []
  if (
    refs.length &&
    (decisions.length !== refs.length ||
      refs.some((ref) => decisions.filter((item) => item.key === ref.key).length !== 1) ||
      (disposition !== "clarify" &&
        (disposition === "change") !== decisions.some((item) => item.disposition === "change")))
  )
    return candidate(
      binding,
      {
        ...run,
        workspace: cwd,
        session,
        resume: true,
        summary: `请保留已有调查和修改，为每个反馈准确返回一次决定，使用这些 key：${refs.map((ref) => ref.key).join("、")}。顶层 disposition=change 表示包含代码修改。`,
      },
      token,
      signal,
      update,
      client,
    )
  const feedbackDecisions = refs.map((ref) => ({
    ...decisions.find((item) => item.key === ref.key)!,
    revision: ref.revision,
  }))
  const citations = "citations" in evaluation ? evaluation.citations?.map((citation) => ({ ...citation })) : undefined
  let invalidEvidence = ""
  for (const citation of citations ?? []) {
    if (/^[a-f0-9]{4,64}$/i.test(citation.commit)) {
      const resolved = await git(
        cwd,
        ["rev-parse", "--verify", "--end-of-options", `${citation.commit}^{commit}`],
        signal,
      )
      if (resolved.code === 0) citation.commit = resolved.text.trim()
    }
    if (
      ![head.sha, base.sha].includes(citation.commit) ||
      citation.path.split("/").some((part) => !part || part === "." || part === "..") ||
      citation.end < citation.start ||
      citation.end - citation.start > 300
    ) {
      invalidEvidence = `引用提交、文件或行范围不符合当前轮次。源提交为 ${head.sha}，目标提交为 ${base.sha}。请读取所引用提交的原始文件后更正引用。`
      break
    }
    const actual = await committedLines(
      cwd,
      `${citation.commit}:${citation.path}`,
      citation.start,
      citation.end,
      signal,
    )
    const quoted = citation.quote.replace(/\r\n/g, "\n")
    if (actual !== quoted && `${actual}\n` !== quoted) {
      invalidEvidence = `引用 ${citation.commit}:${citation.path}:${citation.start}-${citation.end} 与准确提交的原文不一致。以下为该位置的实际原文，请核对引用对象和行范围：\n${actual}`
      break
    }
  }
  if (invalidEvidence) {
    await update({ summary: invalidEvidence })
    return candidate(
      binding,
      { ...run, workspace: cwd, session, resume: true, summary: invalidEvidence },
      token,
      signal,
      update,
      client,
    )
  }
  await update({ citations })
  if (disposition !== "change")
    return {
      disposition,
      summary,
      feedbackDecisions,
      status: disposition === "clarify" || run.kind !== "review" ? "decision" : "approval",
    }
  signal.throwIfAborted()
  const state = await gitState(cwd, signal)
  const inProgress = state.operations.filter((name) => name !== "MERGE_HEAD")
  if (inProgress.length || state.unmerged || state.unstaged)
    return candidate(
      binding,
      {
        ...run,
        workspace: cwd,
        session,
        resume: true,
        summary: `继续当前 Git 操作并核对提交序列，准备本次交付。实际状态：${JSON.stringify(state)}。用普通工具完成或恢复操作，确认要交付的文件后暂存或提交。`,
      },
      token,
      signal,
      update,
      client,
    )
  const dirty = names(await output(cwd, ["ls-files", "--modified", "-z"], signal))
  const touched = [
    ...new Set([...dirty, ...names(await output(cwd, ["diff", "--cached", "--name-only", "-z"], signal))]),
  ]
  const unstaged = new Set(names(await output(cwd, ["diff", "--name-only", "-z"], signal)))
  const currentEntries = touched.length
    ? entries(await output(cwd, ["--literal-pathspecs", "ls-files", "--stage", "-z", "--", ...touched], signal))
    : {}
  if (
    touched.some(
      (name) =>
        !allowed(binding, name) &&
        (unstaged.has(name) || !run.mergeEntries?.[name] || run.mergeEntries[name] !== currentEntries[name]),
    )
  )
    return { status: "decision", summary: "候选包含授权范围之外的改动，请调整范围后继续。", feedbackDecisions }
  for (const relative of conflicts) {
    const { text } = await file(cwd, relative)
    if (/^(<{7}|>{7}|\|{7})(?: |$)/m.test(text))
      return { status: "decision", files: conflicts, summary: "仍有未解决或未经检查的冲突。" }
  }
  if (await output(cwd, ["diff", "--name-only", "--diff-filter=U"], signal))
    return { status: "decision", files: conflicts, summary: "Git 仍记录未合并文件。" }
  const merging = state.operations.includes("MERGE_HEAD")
  if (!merging && !state.staged && state.head === head.sha)
    return candidate(
      binding,
      {
        ...run,
        session,
        resume: true,
        summary: `尚未发现已暂存或已提交的修改。请核对实际 Git 状态后完成交付，新增文件需要明确暂存；若无需修改，请返回相应决定。实际状态：${JSON.stringify(state)}`,
      },
      token,
      signal,
      update,
      client,
    )
  if (merging || state.staged)
    await output(
      cwd,
      [
        "-c",
        "user.name=ChipMate",
        "-c",
        "user.email=chipmate@localhost",
        "-c",
        "commit.gpgsign=false",
        "commit",
        "--quiet",
        "-m",
        `fix: maintain PR #${binding.target.number} (${run.kind})`,
      ],
      signal,
    )
  const commit = await output(cwd, ["rev-parse", "HEAD"], signal)
  const historyRewritten = (await git(cwd, ["merge-base", "--is-ancestor", head.sha, commit], signal)).code !== 0
  const historyNotice = historyRewritten
    ? "候选包含本地重写后的提交序列，批准后将按原源分支 SHA 比较更新。请一并核对提交序列与完整差异。"
    : undefined
  const tree = await output(cwd, ["rev-parse", `${commit}^{tree}`], signal)
  await update({
    commit,
    tree,
    disposition,
    summary,
    historyRewritten,
    accepted: false,
    feedbackDecisions,
    verification: run.verification,
    phase: "validating",
  })
  const modified = names(await output(cwd, ["diff", "--name-only", "-z", head.sha, commit], signal))
  const { behaviorRisk, ...preview } = await difference(cwd, head.sha, commit, signal)
  await update({ ...preview, files: modified })
  const types = await output(cwd, ["diff", "--raw", "--no-renames", head.sha, commit], signal)
  if (/^:(?:120000|160000) |^:[0-9]{6} (?:120000|160000) /m.test(types))
    return { status: "decision", files: modified, summary: "候选涉及符号链接或子模块，请转人工核对。" }
  const validationRequired = modified.some((name) => sensitive(name) || !allowed(binding, name))
  const boardSensitive =
    modified.some((name) => /(?:^|\/)(?:boards?|drivers|hal|arch|dts)(?:\/|$)|\.(?:dts|dtsi|overlay)$/i.test(name)) ||
    (modified.some((name) => /\.(?:c|cc|cpp|h|hpp|S)$/.test(name)) && behaviorRisk)
  const highRisk =
    validationRequired ||
    boardSensitive ||
    conflicts.some((name) => /(?:migration|schema|thread|concurren|timing|hardware|firmware|include)/i.test(name))
  await update({
    commit,
    tree,
    ...preview,
    phase: "validating",
    files: modified,
  })
  if (validationRequired)
    return {
      commit,
      files: modified,
      ...preview,
      validationRequired: true,
      status: "approval",
      disposition,
      feedbackDecisions,
      historyRewritten,
      summary: [summary, historyNotice, "候选修改了验证或受限文件，请确认后运行必跑验证。"]
        .filter(Boolean)
        .join("\n\n"),
    }
  let checks: string[] | undefined
  {
    try {
      checks = await verify(binding, cwd, commit, signal)
    } catch (error) {
      signal.throwIfAborted()
      const failures = (run.validationFailures ?? 0) + 1
      await update({ validationFailures: failures, summary: error instanceof Error ? error.message : "验证失败" })
      if (failures < 2)
        return candidate(
          binding,
          {
            ...run,
            workspace: cwd,
            session,
            commit,
            summary: error instanceof Error ? error.message : "验证失败",
            validationFailures: failures,
          },
          token,
          signal,
          update,
          client,
        )
      return {
        status: "decision",
        commit,
        files: modified,
        summary: `验证仍未通过：${error instanceof Error ? error.message : "未知错误"}`,
      }
    }
  }
  return {
    commit,
    ...preview,
    validationRequired: false,
    files: modified,
    checks,
    summary: [
      summary,
      historyNotice,
      boardSensitive ? "候选涉及板卡、时序或并发路径，仍需核对相应验证与远端 CI。" : undefined,
    ]
      .filter(Boolean)
      .join("\n\n"),
    historyRewritten,
    disposition,
    feedbackDecisions,
    phase: !binding.snapshot.writable ? "waiting_permission" : undefined,
    status:
      binding.snapshot.writable &&
      binding.policy.mode === "auto" &&
      !highRisk &&
      !historyRewritten &&
      !conflicts.length &&
      feedbackDecisions.every((item) => ["change", "satisfied", "info"].includes(item.disposition))
        ? "publishing"
        : "approval",
  }
}

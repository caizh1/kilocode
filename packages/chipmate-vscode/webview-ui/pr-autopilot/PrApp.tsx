import { createEffect, createMemo, createSignal, For, onCleanup, onMount, Show } from "solid-js"
import { Button } from "@chipmate/chipmate-ui/button"
import type {
  Binding,
  Policy,
  Run,
  Snapshot,
  ForgeConnection,
  PrDraft,
} from "@opencode-ai/core/chipmate/pr-autopilot/types"
import { acquireAppearanceApi } from "../appearance/api"

type State = {
  directories: string[]
  bindings: Binding[]
  online: boolean
  enabled: boolean
  device: string
  selected?: string
}
type Tab = "review" | "ci" | "conflict"
const tabs = { review: "Review", ci: "CI", conflict: "冲突" }
const modes = { observe: "观察", candidate: "候选修复", auto: "自动维护" }
const statuses = { active: "维护中", paused: "已暂停", closed: "已关闭", ended: "已结束" }
const runs = {
  running: "处理中",
  approval: "候选待确认",
  decision: "需要处理",
  publishing: "等待发布或回写",
  uncertain: "正在核对远端结果",
  done: "已处理",
  failed: "未完成",
  cancelled: "已停止",
}
const checks: Record<string, string> = {
  failure: "失败",
  success: "通过",
  queued: "排队",
  pending: "等待",
  in_progress: "运行中",
  cancelled: "取消",
  skipped: "跳过",
  requested: "已请求",
}
const checkLabel = (status: string) => checks[status] ?? "待确认"
const causes = {
  regression: "当前提交新增失败",
  inherited: "目标提交已有失败",
  infrastructure: "运行环境故障",
  unknown: "归因待确认",
}
const dispositions = {
  change: "修改",
  explain: "解释",
  clarify: "需要澄清",
  disagree: "不同意见",
  satisfied: "已满足",
  info: "信息",
}
const capability = { available: "可用", unavailable: "不可用", unknown: "未确认" }
function ciSummary(item: Binding) {
  if (item.snapshot.ci === "unsupported") return "实例不支持"
  if (item.snapshot.ci === "incomplete") return "同步不完整"
  if (!item.snapshot.checks.length)
    return item.runs.some((run) => run.commit === item.snapshot.head.sha && run.status === "done")
      ? "等待新提交验证"
      : "暂无工作流结果"
  return [...new Set(item.snapshot.checks.map((check) => checkLabel(check.status)))].join(" / ")
}
const conflict = { yes: "存在冲突", no: "无冲突", unknown: "尚未确认" }
const stamp = (time: number) => new Date(time).toLocaleString([], { dateStyle: "short", timeStyle: "short" })
const initial: Policy = {
  mode: "observe",
  reviewers: [],
  paths: [],
  checks: [],
  merge: false,
  rerun: false,
  daily: 8,
  minutes: 30,
}
const Icon = (props: { name: string }) => <i aria-hidden="true" class={`codicon codicon-${props.name}`} />

export function PrApp() {
  const vscode = acquireAppearanceApi()
  const [state, setState] = createSignal<State>({
    directories: [],
    bindings: [],
    online: false,
    enabled: false,
    device: "",
  })
  const [selected, select] = createSignal<string>()
  const [project, setProject] = createSignal("")
  const [filter, setFilter] = createSignal("all")
  const [tab, setTab] = createSignal<Tab>("review")
  const [editor, setEditor] = createSignal<"bind" | "create" | "policy">()
  const [url, setURL] = createSignal("")
  const [title, setTitle] = createSignal("")
  const [source, setSource] = createSignal("")
  const [base, setBase] = createSignal("")
  const [directory, setDirectory] = createSignal("")
  const [policy, setPolicy] = createSignal(initial)
  const [reviewers, setReviewers] = createSignal("")
  const [paths, setPaths] = createSignal("")
  const [commands, setCommands] = createSignal("")
  const [preview, setPreview] = createSignal<Snapshot>()
  const [busy, setBusy] = createSignal(false)
  const [error, setError] = createSignal("")
  const [connections, setConnections] = createSignal<ForgeConnection[]>([])
  const [connection, setConnection] = createSignal("")
  const [showConnections, setShowConnections] = createSignal(false)
  const [answer, setAnswer] = createSignal("")
  const [draftReady, setDraftReady] = createSignal(false)
  const [diffPage, setDiffPage] = createSignal<{
    run: string
    commit: string
    offset: number
    next: number
    size: number
    text: string
    previous: number[]
  }>()
  const credentialMessage = (item?: Binding) => {
    if (!item?.credentialState || item.credentialState === "ready") return undefined
    return item.credentialState === "invalid" ? "需要更新 Gitea 凭证" : "需要连接 Gitea"
  }
  const binding = createMemo(() => state().bindings.find((item) => item.id === selected()))
  const visible = createMemo(() =>
    state().bindings.filter(
      (item) => (!project() || item.directory === project()) && (filter() === "all" || item.status === filter()),
    ),
  )
  const post = (message: object) => vscode?.postMessage(message)
  const command = (action: object) => {
    if (busy()) return
    setError("")
    setBusy(true)
    post({ type: "pr.action", action })
  }
  const act = (item: Binding, op: string, run?: Run, extra?: object) =>
    command({ directory: item.directory, id: item.id, version: item.version, op, run: run?.id, ...extra })
  const external = (url: string) => post({ type: "pr.external", url })
  const update = <K extends keyof Policy>(key: K, value: Policy[K]) => setPolicy((old) => ({ ...old, [key]: value }))
  const edit = (mode: "bind" | "create" | "policy", item?: Binding) => {
    const value = item?.policy ?? initial
    setEditor(mode)
    setPolicy(value)
    setURL(item?.snapshot.url ?? "")
    setPreview(item?.snapshot)
    setDirectory(item?.directory ?? project() ?? "")
    setReviewers(value.reviewers.join(", "))
    setPaths(value.paths.join("\n"))
    setCommands(value.checks.map((args) => JSON.stringify(args)).join("\n"))
    setError("")
  }
  const back = () => {
    setEditor(undefined)
    setError("")
    select(undefined)
  }
  createEffect(() => {
    if (!draftReady()) return
    const op = editor()
    const draft: PrDraft | undefined =
      op === "bind" || op === "create"
        ? {
            op,
            url: url(),
            directory: directory(),
            title: title(),
            head: source(),
            base: base(),
            reviewers: reviewers(),
            paths: paths(),
            commands: commands(),
            connection: connection(),
            policy: policy(),
          }
        : undefined
    post({ type: "pr.draft", draft })
  })
  const showDiff = (message: NonNullable<ReturnType<typeof diffPage>>) => {
    const current = diffPage()
    const previous =
      current?.run === message.run && current.commit === message.commit
        ? current.previous.filter((offset) => offset < message.offset)
        : []
    if (current && current.run === message.run && current.commit === message.commit && current.offset < message.offset)
      previous.push(current.offset)
    setDiffPage({ ...message, previous: [...new Set(previous)] })
  }
  const retainDiff = (bindings: Binding[]) => {
    const current = diffPage()
    if (
      current &&
      !bindings.some((item) => item.runs.some((run) => run.id === current.run && run.commit === current.commit))
    )
      setDiffPage(undefined)
  }
  onMount(() => {
    const preset = (value: {
      op?: string
      url?: string
      directory?: string
      create?: { head?: string; base?: string; title?: string }
    }) => {
      edit(value.op === "create" ? "create" : "bind")
      setURL(value.url ?? "")
      setDirectory(value.directory ?? "")
      setSource(value.create?.head ?? "")
      setBase(value.create?.base ?? "")
      setTitle(value.create?.title ?? "")
    }
    const listen = (event: MessageEvent) => {
      const message = event.data
      if (typeof message?.type !== "string") return
      if (message.type === "pr.draft") {
        const draft = message.draft as PrDraft | undefined
        if (draft && !editor()) {
          setEditor(draft.op)
          setURL(draft.url)
          setDirectory(draft.directory)
          setTitle(draft.title)
          setSource(draft.head)
          setBase(draft.base)
          setReviewers(draft.reviewers)
          setPaths(draft.paths)
          setCommands(draft.commands)
          setConnection(draft.connection)
          setPolicy(draft.policy)
        }
        setDraftReady(true)
        return
      }
      if (message.type === "pr.connections") {
        setConnections(message.connections)
        return
      }
      if (message.type === "pr.show-connections") {
        setShowConnections(true)
        return
      }
      if (message.type === "pr.diff") {
        showDiff(message)
      } else if (message.type === "pr.state") {
        retainDiff(message.bindings)
        setState(message as State)
        if (message.selected) {
          select(message.selected)
          setEditor(undefined)
        }
      } else if (message.type === "pr.error") {
        setError(message.message)
        setBusy(false)
      } else if (message.type === "pr.result") {
        if (message.preview) setPreview(message.preview)
        setBusy(false)
      } else if (message.type === "pr.preset" && message.value) {
        preset(message.value)
      }
    }
    window.addEventListener("message", listen)
    post({ type: "pr.ready" })
    onCleanup(() => window.removeEventListener("message", listen))
  })
  const submit = () => {
    try {
      const value: Policy = {
        ...policy(),
        reviewers: reviewers()
          .split(/[,，\n]/)
          .map((value) => value.trim())
          .filter(Boolean),
        paths: paths()
          .split("\n")
          .map((value) => value.trim())
          .filter(Boolean),
        checks: commands()
          .split("\n")
          .filter((value) => value.trim())
          .map((line) => {
            const args: unknown = JSON.parse(line)
            if (!Array.isArray(args) || !args.length || !args.every((arg) => typeof arg === "string"))
              throw new Error("每行验证命令应为一个 JSON 字符串数组")
            return args
          }),
      }
      const item = binding()
      if (editor() === "policy" && item) act(item, "policy", undefined, { policy: value })
      else
        command({
          op: editor(),
          connection: connection() || undefined,
          directory: directory() || state().directories[0],
          url: url().trim(),
          policy: value,
          ...(editor() === "create"
            ? { create: { head: source().trim(), base: base().trim(), title: title().trim() } }
            : {}),
        })
    } catch (error) {
      setError(error instanceof Error ? error.message : "验证命令格式错误")
    }
  }
  const controls = (item: Binding) => (
    <div class="pr-actions">
      <Button
        variant="secondary"
        disabled={busy()}
        onClick={() => {
          select(item.id)
          setTab("review")
        }}
      >
        查看详情
      </Button>
      <Show when={item.status === "active" || item.status === "paused"}>
        <Button
          variant="ghost"
          disabled={busy()}
          onClick={() => act(item, item.status === "active" ? "pause" : "resume")}
        >
          <Icon name={item.status === "active" ? "debug-pause" : "play"} />
          {item.status === "active" ? "暂停" : "恢复"}
        </Button>
      </Show>
    </div>
  )
  const canAnswer = (item: Binding, run: Run) =>
    item.status === "active" &&
    run.rerun !== "pending" &&
    (run.status === "decision" || run.pending?.kind === "question")
  const canApprove = (item: Binding, run: Run) =>
    item.status === "active" &&
    (!run.commit || item.snapshot.writable) &&
    (run.status === "approval" || (run.status === "decision" && run.rerun === "pending"))
  const approvalLabel = (run: Run) =>
    run.rerun === "pending"
      ? "确认重跑"
      : !run.commit
        ? "确认回复"
        : run.validationRequired
          ? "确认验证并推送"
          : "确认推送"
  const verificationCard = (run: Run) => (
    <>
      <For each={run.verification}>
        {(entry) => {
          const evidence = run.toolEvidence?.find((item) => item.call === entry.call)
          return (
            <div>
              <p>
                历史验证记录 · {entry.summary} · {entry.call}
              </p>
              <Show when={evidence}>
                <p class="pr-muted">
                  退出码 {evidence?.exit} · 代码树 {evidence?.tree.slice(0, 12)} ·{" "}
                  {evidence?.stable ? "执行期间代码一致" : "执行期间代码发生变化"}
                </p>
                <pre>{evidence?.command}</pre>
              </Show>
            </div>
          )
        }}
      </For>
      <Show when={run.diffTruncated}>
        <p>该补丁共 {run.diffBytes?.toLocaleString() ?? "未知"} 字节，页面显示预览。导出补丁可查看完整内容。</p>
      </Show>
    </>
  )
  const patchCard = (item: Binding, run: Run) => (
    <>
      <Show when={run.diff}>
        <details>
          <summary>查看补丁</summary>
          <pre>{diffPage()?.run === run.id ? diffPage()!.text : run.diff}</pre>
          <Show when={run.diffTruncated || diffPage()?.run === run.id}>
            <div class="pr-filters">
              <Button
                variant="secondary"
                disabled={busy() || diffPage()?.run !== run.id || diffPage()!.offset === 0}
                onClick={() => act(item, "diff", run, { offset: diffPage()?.previous.at(-1) ?? 0 })}
              >
                上一段
              </Button>
              <Button
                variant="secondary"
                disabled={busy() || (diffPage()?.run === run.id && diffPage()!.next >= diffPage()!.size)}
                onClick={() => act(item, "diff", run, { offset: diffPage()?.run === run.id ? diffPage()!.next : 0 })}
              >
                继续读取
              </Button>
              <Button variant="secondary" disabled={busy()} onClick={() => act(item, "export", run)}>
                导出完整补丁
              </Button>
            </div>
          </Show>
        </details>
      </Show>
    </>
  )
  const runCard = (item: Binding, run: Run) => (
    <article class="pr-box">
      <div class="pr-line">
        <strong>
          {tabs[run.kind]} · {runs[run.status]}
        </strong>
        <span class="pr-muted">{stamp(run.at)}</span>
      </div>
      <Show when={run.summary}>
        <p>{run.summary}</p>
      </Show>
      <Show when={run.recovery}>
        <p role="status">{run.recovery}</p>
      </Show>
      <For each={run.feedbackDecisions}>
        {(entry) => (
          <p>
            <strong>
              {entry.key} · {dispositions[entry.disposition]}
            </strong>{" "}
            {entry.summary}
            <Show when={run.replies?.[entry.revision] === "sent"}>{" · 已回写"}</Show>
            <Show when={run.replies?.[entry.revision] === "skipped"}>{" · 原反馈已变化"}</Show>
          </p>
        )}
      </For>
      <Show when={run.decision}>
        <p>用户决定：{run.decision}</p>
      </Show>
      <Show when={run.validationRequired}>
        <p class="pr-banner">候选触及验证或受限文件。确认后才执行验证，验证通过后推送源分支。</p>
      </Show>
      {verificationCard(run)}
      <Show when={run.commit}>
        <code>{run.commit}</code>
      </Show>
      <Show when={run.reply === "sent" && !run.feedbackDecisions?.length}>
        <span class="pr-badge" data-tone="success">
          已回写
        </span>
      </Show>
      {patchCard(item, run)}
      <Show when={run.files?.length}>
        <details>
          <summary>涉及文件</summary>
          <For each={run.files}>
            {(name) => (
              <div>
                <code>{name}</code>
              </div>
            )}
          </For>
        </details>
      </Show>
      <Show when={run.checks?.length}>
        <details open>
          <summary>验证结果</summary>
          <For each={run.checks}>{(check) => <pre>{check}</pre>}</For>
        </details>
      </Show>
      <Show when={canAnswer(item, run)}>
        <label class="pr-field">
          补充决定或范围
          <textarea value={answer()} onInput={(e) => setAnswer(e.currentTarget.value)} />
        </label>
      </Show>
      <Show when={run.pending}>
        <p class="pr-banner">等待{run.pending?.kind === "permission" ? "工具授权，请打开维护会话处理" : "用户回答"}</p>
        <pre>{JSON.stringify(run.pending?.details, null, 2)}</pre>
      </Show>
      <Show when={run.phase === "waiting_permission"}>
        <p class="pr-banner">候选已保留，等待源分支写权限。</p>
      </Show>
      <div class="pr-actions">
        <Show when={item.status === "active" && run.status === "running" && run.pending?.kind === "permission"}>
          <Button disabled={busy()} onClick={() => act(item, "tool-approve", run)}>
            允许本次工具操作
          </Button>
          <Button variant="secondary" disabled={busy()} onClick={() => act(item, "tool-reject", run)}>
            拒绝工具操作
          </Button>
        </Show>
        <Show when={run.commit}>
          <Button variant="secondary" disabled={busy()} onClick={() => act(item, "export", run)}>
            导出补丁
          </Button>
        </Show>
        <Show when={run.session || run.preparationSession}>
          <Button variant="secondary" disabled={busy()} onClick={() => act(item, "open-session", run)}>
            打开维护会话
          </Button>
        </Show>
        <Show when={canApprove(item, run)}>
          <Button variant="primary" disabled={busy()} onClick={() => act(item, "approve", run)}>
            {approvalLabel(run)}
          </Button>
        </Show>
        <Show
          when={
            item.status === "active" &&
            (run.status === "decision" || run.pending?.kind === "question") &&
            run.rerun !== "pending"
          }
        >
          <Button
            variant="primary"
            disabled={busy() || !answer().trim()}
            onClick={() => {
              act(item, "answer", run, { answer: answer().trim() })
              setAnswer("")
            }}
          >
            提交回答
          </Button>
        </Show>
        <Show
          when={
            ["approval", "decision", "uncertain"].includes(run.status) &&
            item.status !== "closed" &&
            item.status !== "ended"
          }
        >
          <Button variant="ghost" disabled={busy()} onClick={() => act(item, "manual", run)}>
            转人工
          </Button>
        </Show>
      </div>
    </article>
  )
  return (
    <main data-component="pr-autopilot">
      <header class="pr-header">
        <div class="pr-line">
          <Show when={selected() || editor()}>
            <Button variant="secondary" onClick={back}>
              <Icon name="arrow-left" />
              我的 PR
            </Button>
          </Show>
          <Icon name="git-pull-request" />
          <h1>
            {editor() === "create"
              ? "创建 PR 并维护"
              : editor() === "policy"
                ? "维护策略"
                : editor() === "bind"
                  ? "接管 PR"
                  : binding()
                    ? `#${binding()!.target.number} ${binding()!.snapshot.title}`
                    : "我的 PR"}
          </h1>
        </div>
        <Show when={!editor() && !binding() && state().enabled}>
          <div class="pr-actions">
            <Button variant="secondary" onClick={() => setShowConnections(!showConnections())}>
              代码托管连接
            </Button>
            <Button variant="secondary" onClick={() => edit("create")}>
              创建 PR
            </Button>
            <Button variant="primary" onClick={() => edit("bind")}>
              <Icon name="add" />
              接管 PR
            </Button>
          </div>
        </Show>
      </header>
      <div class="pr-content" aria-busy={busy()}>
        <Show when={showConnections()}>
          <section class="pr-box" aria-label="代码托管连接">
            <div class="pr-actions">
              <h2>代码托管连接</h2>
              <Button onClick={() => post({ type: "pr.connection", action: { op: "add" } })}>添加连接</Button>
            </div>
            <For each={connections()}>
              {(item) => (
                <div class="pr-box">
                  <strong>{item.origin}</strong>
                  <p>
                    {item.account} · {state().device} · {stamp(item.checkedAt)}
                  </p>
                  <p>
                    {item.status === "connected" ? "已连接" : item.status === "invalid" ? "需要更新凭证" : "连接待检查"}
                  </p>
                  <Show when={item.error}>
                    <p role="alert">{item.error}</p>
                  </Show>
                  <div class="pr-actions">
                    <For
                      each={[
                        ["check", "检查连接"],
                        ["replace", "更换凭证"],
                        ["remove", "移除"],
                      ]}
                    >
                      {([op, label]) => (
                        <Button
                          variant="secondary"
                          onClick={() => post({ type: "pr.connection", action: { op, connection: item.id } })}
                        >
                          {label}
                        </Button>
                      )}
                    </For>
                  </div>
                </div>
              )}
            </For>
            <Show when={!connections().length}>
              <p>添加 Gitea 账号后可用于接管与持续维护。</p>
            </Show>
          </section>
        </Show>
        <Show when={credentialMessage(binding())}>
          {(message) => (
            <p class="pr-banner" role="status">
              {message()}。请打开代码托管连接检查账号。
              <Button variant="secondary" disabled={busy()} onClick={() => act(binding()!, "connection")}>
                选择已有连接
              </Button>
            </p>
          )}
        </Show>
        <Show when={error()}>
          <p class="pr-banner" role="alert">
            {error()}
          </p>
        </Show>
        <Show
          when={state().enabled}
          fallback={<p class="pr-box">在 VS Code 设置中启用“PR 自动维护”后，打开受信任的项目。</p>}
        >
          <Show
            when={editor()}
            fallback={
              <Show
                when={binding()}
                fallback={
                  <>
                    <div class="pr-filters">
                      <label class="pr-field">
                        项目
                        <select value={project()} onChange={(e) => setProject(e.currentTarget.value)}>
                          <option value="">全部项目</option>
                          <For each={state().directories}>{(dir) => <option value={dir}>{dir}</option>}</For>
                        </select>
                      </label>
                      <label class="pr-field">
                        维护状态
                        <select value={filter()} onChange={(e) => setFilter(e.currentTarget.value)}>
                          <option value="all">全部</option>
                          <For each={Object.entries(statuses)}>
                            {([status, label]) => <option value={status}>{label}</option>}
                          </For>
                        </select>
                      </label>
                    </div>
                    <div class="pr-table" aria-label="PR 列表">
                      <div class="pr-row pr-columns">
                        <span>PR</span>
                        <span>维护模式</span>
                        <span>Review / CI / 冲突</span>
                        <span>最后同步</span>
                        <span>操作</span>
                      </div>
                      <For each={visible()} fallback={<p class="pr-empty">当前筛选下没有启用维护的 PR。</p>}>
                        {(current) => (
                          <article class="pr-row">
                            <div>
                              <strong>
                                #{current.target.number} {current.snapshot.title}
                              </strong>
                              <p>{current.snapshot.head.ref}</p>
                            </div>
                            <div>
                              <span class="pr-badge" data-tone={current.status === "active" ? "success" : "warning"}>
                                {statuses[current.status]}
                              </span>
                              <p>{modes[current.policy.mode]}</p>
                            </div>
                            <div>
                              <p>
                                {current.snapshot.feedback.filter((note) => note.body && !note.resolved).length} 条反馈
                              </p>
                              <p>CI · {ciSummary(current)}</p>
                              <p>{conflict[current.snapshot.conflict]}</p>
                            </div>
                            <div>
                              <p>{stamp(current.snapshot.at)}</p>
                              <Show when={current.error}>
                                <span class="pr-badge" data-tone="warning">
                                  需要核对
                                </span>
                              </Show>
                            </div>
                            {controls(current)}
                          </article>
                        )}
                      </For>
                    </div>
                    <p class="pr-box pr-line">
                      <Icon name="server-environment" />
                      {state().online ? `执行端在线 · ${state().device}` : "正在等待本地执行端"}
                    </p>
                  </>
                }
              >
                {(current) => (
                  <>
                    <div class="pr-detail-head">
                      <div class="pr-line">
                        <span class="pr-badge" data-tone="success">
                          {statuses[current().status]}
                        </span>
                        <code>{current().snapshot.head.ref}</code>
                        <Icon name="arrow-right" />
                        <code>{current().snapshot.base.ref}</code>
                      </div>
                      <div class="pr-actions">
                        <Button variant="secondary" onClick={() => external(current().snapshot.url)}>
                          打开 Gitea
                        </Button>
                        <Show when={current().status === "active" || current().status === "paused"}>
                          <Button
                            variant="secondary"
                            disabled={busy()}
                            onClick={() => act(current(), current().status === "active" ? "pause" : "resume")}
                          >
                            {current().status === "active" ? "暂停" : "恢复"}
                          </Button>
                          <Button variant="secondary" disabled={busy()} onClick={() => edit("policy", current())}>
                            维护策略
                          </Button>
                          <Button variant="ghost" disabled={busy()} onClick={() => act(current(), "end")}>
                            结束维护
                          </Button>
                        </Show>
                        <Show when={current().status === "active"}>
                          <Button variant="secondary" disabled={busy()} onClick={() => act(current(), "sync")}>
                            立即同步
                          </Button>
                          <Show when={current().runs.some((run) => run.status === "running")}>
                            <Button variant="ghost" disabled={busy()} onClick={() => act(current(), "stop")}>
                              停止本轮
                            </Button>
                          </Show>
                        </Show>
                      </div>
                    </div>
                    <Show when={current().error}>
                      <p class="pr-banner" role="status">
                        {current().error}
                      </p>
                    </Show>
                    <section class="pr-box" aria-label="连接权限">
                      <div class="pr-actions">
                        <strong>连接权限</strong>
                        <For
                          each={
                            [
                              ["read", "读取"],
                              ["push", "推送"],
                              ["comment", "评论"],
                              ["actions", "Actions"],
                            ] as const
                          }
                        >
                          {([key, label]) => (
                            <span>
                              {label} · {capability[current().snapshot.capabilities?.[key] ?? "unknown"]}
                            </span>
                          )}
                        </For>
                        <Button variant="secondary" disabled={busy()} onClick={() => act(current(), "sync")}>
                          重新检查权限
                        </Button>
                      </div>
                    </section>
                    <nav class="pr-tabs" aria-label="PR 详情">
                      <For each={Object.keys(tabs) as Tab[]}>
                        {(value) => (
                          <Button
                            variant="ghost"
                            aria-pressed={tab() === value}
                            onClick={() => {
                              setTab(value)
                              setAnswer("")
                            }}
                          >
                            {tabs[value]}
                          </Button>
                        )}
                      </For>
                    </nav>
                    <Show when={tab() === "review"}>
                      <section class="pr-box">
                        <h2>审查反馈</h2>
                        <For
                          each={current().snapshot.feedback.filter((note) => note.body)}
                          fallback={<p>没有可显示的反馈。</p>}
                        >
                          {(note) => (
                            <div class="pr-note">
                              <div class="pr-line">
                                <strong>{note.author || "未知作者"}</strong>
                                <Show when={note.path}>
                                  <code>
                                    {note.path}
                                    {note.line ? `:${note.line}` : ""}
                                  </code>
                                </Show>
                                <Show when={note.resolved}>
                                  <span class="pr-badge" data-tone="success">
                                    已解决
                                  </span>
                                </Show>
                              </div>
                              <p>{note.body}</p>
                              <Show when={note.url}>
                                <Button variant="ghost" onClick={() => external(note.url!)}>
                                  查看原评论
                                </Button>
                              </Show>
                            </div>
                          )}
                        </For>
                      </section>
                    </Show>
                    <Show when={tab() === "ci"}>
                      <section class="pr-box">
                        <h2>Gitea Actions</h2>
                        <p>
                          当前提交 <code>{current().snapshot.head.sha.slice(0, 12)}</code>
                        </p>
                        <Show when={current().snapshot.ci !== "supported"}>
                          <p>此实例的 Actions 数据{current().snapshot.ci === "unsupported" ? "不可用" : "不完整"}。</p>
                        </Show>
                        <For each={current().snapshot.checks} fallback={<p>{ciSummary(current())}</p>}>
                          {(check) => (
                            <div class="pr-note">
                              <div class="pr-line">
                                <strong>{check.name}</strong>
                                <span class="pr-badge" data-tone={check.status === "success" ? "success" : "warning"}>
                                  {checkLabel(check.status)}
                                </span>
                                <span>
                                  #{check.id} · 尝试 {check.attempt || "—"}
                                </span>
                              </div>
                              <Show when={current().snapshot.attribution?.[check.id]}>
                                {(cause) => (
                                  <p>
                                    <strong>{causes[cause().kind]}</strong>
                                    {" · "}
                                    {cause().reason}
                                    <Show when={cause().baseRun}>
                                      {" · 目标工作流 #"}
                                      {cause().baseRun}
                                      {" · 尝试 "}
                                      {cause().baseAttempt || "—"}
                                    </Show>
                                  </p>
                                )}
                              </Show>
                              <For each={check.jobs}>
                                {(job) => (
                                  <details>
                                    <summary>
                                      {job.name} · {checkLabel(job.status)}
                                    </summary>
                                    <pre>{job.log ?? (job.logUnavailable ? "日志不可用" : "暂无日志摘要")}</pre>
                                  </details>
                                )}
                              </For>
                            </div>
                          )}
                        </For>
                      </section>
                    </Show>
                    <Show when={tab() === "conflict"}>
                      <section class="pr-box">
                        <h2>{conflict[current().snapshot.conflict]}</h2>
                        <p>
                          {current().snapshot.head.ref} → {current().snapshot.base.ref}
                        </p>
                      </section>
                    </Show>
                    <For
                      each={current()
                        .runs.filter((run) => run.kind === tab())
                        .slice()
                        .reverse()}
                    >
                      {(run) => runCard(current(), run)}
                    </For>
                  </>
                )}
              </Show>
            }
          >
            <form
              class="pr-editor"
              onSubmit={(e) => {
                e.preventDefault()
                submit()
              }}
            >
              <div class="pr-edit-main">
                <section class="pr-box">
                  <h2>PR 信息</h2>
                  <label class="pr-field">
                    项目
                    <select
                      value={directory() || state().directories[0] || ""}
                      onChange={(e) => {
                        setDirectory(e.currentTarget.value)
                        setPreview(undefined)
                      }}
                      disabled={editor() === "policy"}
                    >
                      <For each={state().directories}>{(dir) => <option value={dir}>{dir}</option>}</For>
                    </select>
                  </label>
                  <label class="pr-field">
                    {editor() === "create" ? "Gitea 仓库链接" : "Gitea PR 链接"}
                    <input
                      required
                      value={url()}
                      disabled={editor() === "policy"}
                      onInput={(e) => {
                        setURL(e.currentTarget.value)
                        setPreview(undefined)
                      }}
                    />
                  </label>
                  <Show when={editor() === "bind"}>
                    <Button
                      type="button"
                      variant="secondary"
                      disabled={busy() || !url().trim()}
                      onClick={() =>
                        command({
                          op: "preview",
                          directory: directory() || state().directories[0],
                          url: url().trim(),
                          connection: connection() || undefined,
                        })
                      }
                    >
                      校验 PR
                    </Button>
                  </Show>
                  <Show when={editor() === "create"}>
                    <label class="pr-field">
                      标题
                      <input required value={title()} onInput={(e) => setTitle(e.currentTarget.value)} />
                    </label>
                    <label class="pr-field">
                      源分支
                      <input required value={source()} onInput={(e) => setSource(e.currentTarget.value)} />
                    </label>
                    <label class="pr-field">
                      目标分支
                      <input required value={base()} onInput={(e) => setBase(e.currentTarget.value)} />
                    </label>
                  </Show>
                </section>
                <section class="pr-box">
                  <h2>维护策略</h2>
                  <label class="pr-field">
                    维护模式
                    <select
                      value={policy().mode}
                      onChange={(e) => update("mode", e.currentTarget.value as Policy["mode"])}
                    >
                      <For each={Object.entries(modes)}>
                        {([value, label]) => <option value={value}>{label}</option>}
                      </For>
                    </select>
                  </label>
                  <label class="pr-field">
                    允许的 Reviewer（用户名，逗号分隔）
                    <input value={reviewers()} onInput={(e) => setReviewers(e.currentTarget.value)} />
                  </label>
                  <label class="pr-field">
                    可修改的文件或目录（每行一个）
                    <textarea value={paths()} onInput={(e) => setPaths(e.currentTarget.value)} />
                  </label>
                  <label class="pr-field">
                    附加本地验证（可选，每行一个命令参数数组）
                    <textarea
                      placeholder={'["bun", "run", "typecheck"]'}
                      value={commands()}
                      onInput={(e) => setCommands(e.currentTarget.value)}
                    />
                  </label>
                  <label class="pr-line">
                    <input
                      type="checkbox"
                      checked={policy().merge}
                      onChange={(e) => update("merge", e.currentTarget.checked)}
                    />
                    允许用合并提交同步目标分支
                  </label>
                  <label class="pr-line">
                    <input
                      type="checkbox"
                      checked={policy().rerun}
                      onChange={(e) => update("rerun", e.currentTarget.checked)}
                    />
                    允许有限重跑 Gitea Actions
                  </label>
                  <div class="pr-filters">
                    <label class="pr-field">
                      每日轮次
                      <input
                        type="number"
                        min="1"
                        max="8"
                        required
                        value={policy().daily}
                        onInput={(e) => update("daily", e.currentTarget.valueAsNumber)}
                      />
                    </label>
                    <label class="pr-field">
                      执行时限（分钟）
                      <input
                        type="number"
                        min="1"
                        max="60"
                        required
                        value={policy().minutes}
                        onInput={(e) => update("minutes", e.currentTarget.valueAsNumber)}
                      />
                    </label>
                  </div>
                  <Show when={policy().mode === "auto"}>
                    <p class="pr-banner">
                      自动维护会运行已配置的本机验证，并在通过后更新 PR 源分支。请仅为可信仓库启用。
                    </p>
                  </Show>
                </section>
              </div>
              <aside class="pr-box">
                <h2>仓库与执行端</h2>
                <label class="pr-field">
                  代码托管连接
                  <select value={connection()} onChange={(e) => setConnection(e.currentTarget.value)}>
                    <option value="">接管时选择账号</option>
                    <For each={connections()}>
                      {(item) => (
                        <option value={item.id}>
                          {item.account} · {item.origin}
                        </option>
                      )}
                    </For>
                  </select>
                </label>
                <Button
                  type="button"
                  variant="secondary"
                  onClick={() => {
                    setShowConnections(true)
                    post({ type: "pr.connection", action: { op: "add" } })
                  }}
                >
                  添加连接
                </Button>
                <p>{state().device || "本机"}</p>
                <Show when={preview()} fallback={<p>校验 PR 后显示分支、权限与 CI 能力。</p>}>
                  {(value) => (
                    <>
                      <p>{value().title}</p>
                      <p>
                        {value().head.ref} → {value().base.ref}
                      </p>
                      <p>Gitea {value().version}</p>
                      <p>{value().writable ? "源分支可写" : "仅观察或需要额外权限"}</p>
                      <p>Gitea Actions · {value().ci === "supported" ? "可读取" : "未确认"}</p>
                    </>
                  )}
                </Show>
              </aside>
              <footer class="pr-actions pr-footer">
                <Button type="button" variant="secondary" disabled={busy()} onClick={() => setEditor(undefined)}>
                  取消
                </Button>
                <Button type="submit" variant="primary" disabled={busy() || !state().directories.length}>
                  {editor() === "policy" ? "保存" : editor() === "create" ? "创建并维护" : "接管 PR"}
                </Button>
              </footer>
            </form>
          </Show>
        </Show>
      </div>
    </main>
  )
}

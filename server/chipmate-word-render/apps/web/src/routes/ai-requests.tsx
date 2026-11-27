import { ArrowClockwise, CaretDown, DownloadSimple, Funnel, LockKey, MagnifyingGlass } from "@phosphor-icons/react"
import { useState, type FormEvent } from "react"
import type { MarketUser } from "@chipmate/market-contracts"
import { InlineError, Skeleton, useApi } from "../shared"
import "../data-pages.css"

type Row = {
  source: "client" | "gateway"
  installation_id: string | null
  received_at: number | null
  unknown_reason: string | null
  duration_ms: number | null
  provider: string | null
  id: string
  user_id: string | null
  user_name: string | null
  feature: string
  model: string | null
  operation_id: string | null
  session_id: string | null
  root_session_id: string | null
  parent_session_id: string | null
  attempt: number | null
  started_at: number
  finished_at: number | null
  outcome: string
  http_status: number | null
  input_tokens: number | null
  output_tokens: number | null
  upstream_request_id: string | null
}
type Summary = {
  category: string | null
  requests: number
  success: number
  failed: number
  cancelled: number
  unknown: number
  inputTokens: number | null
  outputTokens: number | null
  unknownUsage: number
}
type Page = { items: Row[]; total: number; limit: number; offset: number }
const states: Record<string, string> = {
  pending: "处理中",
  success: "成功",
  failed: "失败",
  cancelled: "已取消",
  unknown: "结果未知",
}

export function AiRequestsPage(props: { user?: MarketUser | undefined; requestLogin(): void }) {
  const [filters, setFilters] = useState("")
  const [offset, setOffset] = useState(0)
  const [group, setGroup] = useState("day")
  const summary = useApi<Summary[]>(props.user ? `/api/v1/ai/summary?${filters}` : undefined)
  const groups = useApi<Summary[]>(props.user ? `/api/v1/ai/summary?groupBy=${group}&${filters}` : undefined)
  const result = useApi<Page>(props.user ? `/api/v1/ai/requests?limit=50&offset=${offset}&${filters}` : undefined)
  const refresh = () => {
    result.refresh()
    summary.refresh()
    groups.refresh()
  }
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    const data = new FormData(event.currentTarget)
    const query = new URLSearchParams()
    for (const key of ["userId", "model", "outcome", "feature", "source"]) {
      const value = String(data.get(key) ?? "").trim()
      if (value) query.set(key, value)
    }
    for (const key of ["from", "to"]) {
      const value = String(data.get(key) ?? "")
      if (value) query.set(key, String(new Date(value).getTime()))
    }
    setOffset(0)
    setFilters(query.toString())
    refresh()
  }
  const download = () => {
    const blob = new Blob(
      [JSON.stringify({ 说明: "当前筛选分页的请求元数据；不含提示词、代码、回答或凭据", ...result.data }, null, 2)],
      { type: "application/json" },
    )
    const url = URL.createObjectURL(blob)
    const link = document.createElement("a")
    link.href = url
    link.download = "ai-requests.json"
    link.click()
    setTimeout(() => URL.revokeObjectURL(url), 1000)
  }
  return (
    <section className="page-width data-page ai-page">
      <header className="data-heading">
        <div>
          <span className="data-eyebrow">数据与记录 <span aria-hidden="true">/</span> 请求明细</span>
          <h1>AI 请求记录</h1>
          <p>查看请求结果与 Token 用量，按条件快速定位记录。</p>
        </div>
        {props.user && <div className="data-actions">
          <button className="data-button" type="button" onClick={refresh}><ArrowClockwise aria-hidden="true" />刷新</button>
          <button className="data-button" type="button" disabled={!result.data} onClick={download}><DownloadSimple aria-hidden="true" />导出当前页</button>
        </div>}
      </header>
      {!props.user ? (
        <div className="data-panel data-login">
          <span className="data-icon"><LockKey aria-hidden="true" /></span>
          <div><h2>登录后查看请求记录</h2><p>普通用户只能查看自己的记录。</p></div>
          <button className="primary-button" onClick={props.requestLogin}>LDAP 登录</button>
        </div>
      ) : <>
        {summary.error && <InlineError message={summary.error} />}
        {summary.loading && <Skeleton label="正在载入请求汇总" />}
        {summary.data?.map((row) => <div className="data-metrics ai-metrics" key="total">
          <div className="data-metric"><span>已收到请求</span><strong>{count(row.requests)}</strong><small>当前筛选范围</small></div>
          <div className="data-metric"><span>成功</span><strong>{count(row.success)}</strong><small>已收到的成功记录</small></div>
          <div className="data-metric"><span>失败</span><strong>{count(row.failed)}</strong><small>取消 {count(row.cancelled)} · 结果未知 {count(row.unknown)}</small></div>
          <div className="data-metric"><span>已知 Token 用量</span><strong className="ai-token-total">{count(row.inputTokens)} <em>/</em> {count(row.outputTokens)}</strong><small>输入 / 输出 · {count(row.unknownUsage)} 笔用量不完整</small></div>
        </div>)}
        <section className="data-panel data-section ai-filter-panel" aria-labelledby="request-filter-title">
          <div className="data-section-heading">
            <div className="data-heading-with-icon"><span className="data-icon"><Funnel aria-hidden="true" /></span><div><h2 id="request-filter-title">筛选记录</h2><p>组合条件后查询，留空表示不限</p></div></div>
          </div>
          <form onSubmit={submit} className="ai-filter-form">
            <label>用户 ID<input name="userId" placeholder="管理员可按用户筛选" /></label>
            <label>模型<input name="model" placeholder="输入模型名称" /></label>
            <label>功能<input name="feature" placeholder="输入功能名称" /></label>
            <label>记录来源<select name="source"><option value="">全部来源</option><option value="client">客户端上报</option><option value="gateway">历史网关记录</option></select></label>
            <label>状态<select name="outcome"><option value="">全部状态</option>{Object.entries(states).map(([key, label]) => <option key={key} value={key}>{label}</option>)}</select></label>
            <label>开始时间<input name="from" type="datetime-local" /></label>
            <label>结束时间<input name="to" type="datetime-local" /></label>
            <button className="primary-button ai-search" type="submit"><MagnifyingGlass aria-hidden="true" />查询</button>
          </form>
        </section>
        <details className="data-panel ai-groups">
          <summary><span><strong>分组统计</strong><small>按天、用户、模型或功能查看汇总</small></span><CaretDown aria-hidden="true" /></summary>
          <div className="ai-group-content">
            <label className="data-select-label">统计分组 <select aria-label="统计分组" value={group} onChange={(event) => setGroup(event.target.value)}>
              <option value="day">按天（UTC）</option><option value="user">按用户</option><option value="model">按模型</option><option value="feature">按功能</option>
            </select></label>
            {groups.error && <InlineError message={groups.error} />}
            {groups.loading && <Skeleton label="正在载入分组统计" />}
            {groups.data && <div className="data-table-scroll"><table className="data-table" aria-label="分组统计">
              <thead><tr><th>分组</th><th>请求数</th><th>成功 / 失败 / 取消 / 未知</th><th>已知输入 / 输出 Token</th><th>用量不完整</th></tr></thead>
              <tbody>{groups.data.map((row) => <tr key={row.category ?? "unknown"}>
                <td>{row.category ?? "未知"}</td><td>{count(row.requests)}</td>
                <td>{count(row.success)} / {count(row.failed)} / {count(row.cancelled)} / {count(row.unknown)}</td>
                <td>{count(row.inputTokens)} / {count(row.outputTokens)}</td><td>{count(row.unknownUsage)}</td>
              </tr>)}</tbody>
            </table>{groups.data.length === 0 && <p className="data-empty">暂无分组统计。</p>}</div>}
          </div>
        </details>
        <section className="data-panel data-section ai-records" aria-labelledby="request-records-title">
          <div className="data-section-heading">
            <div><span className="data-kicker">请求明细</span><h2 id="request-records-title">请求记录</h2></div>
            {result.data && <span className="data-caption">共 {count(result.data.total)} 笔 · 第 {Math.floor(result.data.offset / 50) + 1} 页</span>}
          </div>
          {result.error && <InlineError message={result.error} />}
          {result.loading && <Skeleton label="正在查询请求记录" />}
          {result.data && <>
            <div className="data-table-scroll"><table className="data-table ai-record-table" aria-label="请求记录">
              <thead><tr>{["时间", "请求者", "来源 / 模型", "结果", "输入 / 输出 Token", "耗时", "关联"].map((label) => <th key={label}>{label}</th>)}</tr></thead>
              <tbody>{result.data.items.map((row) => <tr key={`${row.source}:${row.user_id}:${row.installation_id}:${row.id}`}>
                <td className="ai-time">{new Date(row.started_at).toLocaleString()}</td>
                <td><strong>{row.user_name ?? row.user_id ?? "未认证"}</strong><details><summary>用户 ID</summary><span>{row.user_id ?? "无已验证身份"}</span></details></td>
                <td><strong>{row.model ?? "未知"}</strong><small>{row.source === "client" ? "客户端上报" : "历史网关记录"} · {row.feature}</small></td>
                <td><span className={`ai-outcome ai-outcome-${row.outcome in states ? row.outcome : "unknown"}`}>{states[row.outcome] ?? row.outcome}</span>{row.http_status ? <small>HTTP {row.http_status}</small> : null}</td>
                <td>{count(row.input_tokens)} / {count(row.output_tokens)}{row.unknown_reason && <small>{row.unknown_reason === "observer_limit" ? "超出用量解析上限" : row.unknown_reason === "process_exit" ? "进程结束" : "上游未提供完整用量"}</small>}</td>
                <td>{row.finished_at === null ? "处理中" : `${count(row.duration_ms ?? row.finished_at - row.started_at)} ms`}</td>
                <td><details className="ai-correlation"><summary>请求关联</summary>
                  <p>请求：{row.id}</p><p>操作：{row.operation_id ?? "无"}</p><p>任务：{row.session_id ?? "无"}</p><p>主任务：{row.root_session_id ?? "无"}</p><p>父任务：{row.parent_session_id ?? "无"}</p><p>尝试：{row.attempt ?? "未知"}</p><p>接收时间：{row.received_at ? new Date(row.received_at).toLocaleString() : "历史记录"}</p><p>上游：{row.upstream_request_id ?? "未知"}</p>
                </details></td>
              </tr>)}</tbody>
            </table>{!result.data.items.length && <p className="data-empty">没有符合条件的请求。</p>}</div>
            <div className="ai-pagination"><span>每页最多 50 笔</span><div><button className="data-button" disabled={!result.data.offset || result.data.offset !== offset} onClick={() => setOffset((value) => Math.max(0, value - 50))}>上一页</button><button className="data-button" disabled={result.data.offset !== offset || result.data.offset + 50 >= result.data.total} onClick={() => setOffset((value) => value + 50)}>下一页</button></div></div>
          </>}
        </section>
        <p className="data-privacy"><LockKey aria-hidden="true" /> 普通用户仅能查看自己的记录。汇总仅依据已收到的记录；客户端统计不作为不可篡改审计或计费依据，未知用量不按零计算。</p>
      </>}
    </section>
  )
}

function count(value: number | null) {
  return value === null ? "未知" : value.toLocaleString("zh-CN")
}

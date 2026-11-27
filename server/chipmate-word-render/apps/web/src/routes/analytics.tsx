import { ChartLineUp, Funnel, LockKey } from "@phosphor-icons/react"
import type { AnalyticsSeries, MarketUser, PublicationRun } from "@chipmate/market-contracts"
import { useEffect, useState } from "react"
import { InlineError, request, Skeleton, useApi } from "../shared"
import "../data-pages.css"

const labels: Record<string, string> = {
  market_impression: "市场浏览",
  market_search: "市场搜索",
  market_filter: "市场筛选",
  skill_open: "技能详情浏览",
  skill_file_preview: "文件预览",
  skill_favorite: "技能收藏",
  skill_install_intent: "安装意向",
  skill_install: "技能安装",
  skill_update: "技能更新",
  skill_remove: "技能移除",
  publication_start: "开始发布",
  publication_validation_failed: "发布校验失败",
  publication_ai_repair: "AI 修复",
  publication_success: "发布成功",
}
const priority = ["market_impression", "skill_open", "skill_install_intent", "skill_install"]

export function AnalyticsPage(props: { user: MarketUser | undefined; requestLogin(): void }) {
  if (!props.user) {
    return (
      <section className="page-width data-page analytics-page">
        <PageHeading />
        <div className="data-panel data-login">
          <span className="data-icon"><LockKey aria-hidden="true" /></span>
          <div><h2>登录后查看分析</h2><p>分析只对登录用户开放；不提供具体用户轨迹。</p></div>
          <button className="primary-button" onClick={props.requestLogin}>登录后查看</button>
        </div>
      </section>
    )
  }
  return <Analytics />
}

function PageHeading() {
  return (
    <header className="data-heading">
      <div>
        <span className="data-eyebrow">数据分析 <span aria-hidden="true">/</span> 聚合洞察</span>
        <h1>市场与作者漏斗</h1>
        <p>了解市场使用情况，查看自己发布的 Skill 表现。</p>
      </div>
      <span className="data-heading-note"><LockKey aria-hidden="true" /> 仅展示聚合数据</span>
    </header>
  )
}

function Analytics() {
  const global = useApi<AnalyticsSeries[]>("/api/v1/analytics/overview")
  const publications = useApi<PublicationRun[]>("/api/v1/me/publications")
  const [author, setAuthor] = useState<Array<{ id: string; series: AnalyticsSeries[] }>>([])
  const [authorLoading, setAuthorLoading] = useState(false)
  const [error, setError] = useState("")

  useEffect(() => {
    if (!publications.data) {
      setAuthor([])
      setAuthorLoading(false)
      setError("")
      return
    }
    const ids = [...new Set(publications.data.flatMap((item) => (item.skillId ? [item.skillId] : [])))]
    if (ids.length === 0) {
      setAuthor([])
      setAuthorLoading(false)
      setError("")
      return
    }
    const abort = new AbortController()
    setAuthorLoading(true)
    setError("")
    setAuthor([])
    Promise.allSettled(ids.map(async (id) => ({
      id,
      series: await request<AnalyticsSeries[]>(`/api/v1/analytics/skills/${encodeURIComponent(id)}`, abort.signal),
    }))).then((results) => {
      if (abort.signal.aborted) return
      setAuthor(results.flatMap((result) => result.status === "fulfilled" ? [result.value] : []))
      const failures = results.filter((result) => result.status === "rejected").length
      setError(failures ? `${failures} 个 Skill 的分析数据加载失败，请稍后重试。` : "")
      setAuthorLoading(false)
    })
    return () => abort.abort()
  }, [publications.data])

  const items = order(global.data ?? [])
  return (
    <section className="page-width data-page analytics-page">
      <PageHeading />
      {global.error && <InlineError message={global.error} />}
      {global.loading && <Skeleton label="正在载入市场分析" />}
      {global.data && <>
        <section aria-labelledby="market-overview-title" className="data-section">
          <div className="data-section-heading">
            <div><span className="data-kicker">市场概览</span><h2 id="market-overview-title">全局聚合</h2></div>
            <span className="data-caption">已保留的日聚合数据</span>
          </div>
          <Series items={items} />
        </section>
        <Trend items={items} />
      </>}
      <section className="data-panel data-section author-panel" aria-labelledby="author-overview-title">
        <div className="data-section-heading">
          <div className="data-heading-with-icon"><span className="data-icon"><Funnel aria-hidden="true" /></span><div><h2 id="author-overview-title">我的 Skill 漏斗</h2><p>按技能查看已记录的事件次数</p></div></div>
          <span className="data-caption">仅本人可见</span>
        </div>
        {publications.error && <InlineError message={publications.error} />}
        {error && <InlineError message={error} />}
        {(publications.loading || authorLoading) && <Skeleton label="正在载入作者分析" />}
        {!publications.loading && !publications.error && !authorLoading && !error && author.length === 0 && <p className="data-empty">发布 Skill 后会显示作者漏斗。</p>}
        {author.map((item) => (
          <article className="author-skill" key={item.id}>
            <h3>{item.id}</h3>
            <Series items={order(item.series)} compact />
          </article>
        ))}
      </section>
      <p className="data-privacy"><LockKey aria-hidden="true" /> 原始事件保留 90 天，日聚合保留 1 年；仅显示按日聚合计数，不提供客户端、用户或工作区级查询。</p>
    </section>
  )
}

function Series(props: { items: AnalyticsSeries[]; compact?: boolean }) {
  if (props.items.length === 0) return <p className="data-empty">暂无聚合事件。</p>
  return (
    <div className={`data-metrics${props.compact ? " data-metrics-compact" : ""}`}>
      {props.items.map((item) => (
        <div className="data-metric" key={`${item.scope}-${item.metric}`}>
          <span>{label(item.metric)}</span>
          <strong>{number(item.points.reduce((sum, point) => sum + point.value, 0))}</strong>
          <small>{new Set(item.points.map((point) => point.date)).size} 个统计日</small>
        </div>
      ))}
    </div>
  )
}

function Trend(props: { items: AnalyticsSeries[] }) {
  const [metric, setMetric] = useState("market_impression")
  const selected = props.items.find((item) => item.metric === metric) ?? props.items[0]
  if (!selected) return null
  const totals = new Map<string, number>()
  for (const point of selected.points) totals.set(point.date, (totals.get(point.date) ?? 0) + point.value)
  const points = [...totals].sort(([left], [right]) => left.localeCompare(right)).slice(-30)
  const peak = Math.max(0, ...points.map(([, value]) => value))
  const start = points[0] ? Date.parse(`${points[0][0]}T00:00:00Z`) : 0
  const end = points.at(-1) ? Date.parse(`${points.at(-1)![0]}T00:00:00Z`) : start
  const chart = points.map(([date, value]) => ({
    date,
    value,
    x: end === start ? 500 : 20 + (Date.parse(`${date}T00:00:00Z`) - start) / (end - start) * 960,
    y: 160 - (peak ? value / peak * 130 : 0),
  }))
  const line = chart.map((point) => `${point.x},${point.y}`).join(" ")
  return (
    <section className="data-panel data-section data-trend" aria-labelledby="trend-title">
      <div className="data-section-heading">
        <div className="data-heading-with-icon"><span className="data-icon"><ChartLineUp aria-hidden="true" /></span><div><h2 id="trend-title">每日事件趋势</h2><p>最近 30 个有记录的统计日（UTC）</p></div></div>
        <label className="data-select-label">指标
          <select aria-label="指标" value={selected.metric} onChange={(event) => setMetric(event.target.value)}>
            {props.items.map((item) => <option value={item.metric} key={item.metric}>{label(item.metric)}</option>)}
          </select>
        </label>
      </div>
      {points.length ? <>
        <div className="data-chart-layout">
          <div className="data-chart-ticks" aria-hidden="true">{[peak, peak * 2 / 3, peak / 3, 0].map((value, index) => <span key={index}>{value.toLocaleString("zh-CN", { maximumFractionDigits: peak < 3 ? 1 : 0 })}</span>)}</div>
          <svg className="data-chart" viewBox="0 0 1000 175" preserveAspectRatio="none" aria-hidden="true">
            <defs><linearGradient id="data-chart-fill" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stopColor="#75baff" stopOpacity=".34" /><stop offset="1" stopColor="#75baff" stopOpacity=".03" /></linearGradient></defs>
            {[30, 73, 116, 160].map((y) => <line key={y} x1="0" x2="1000" y1={y} y2={y} className="data-chart-grid" />)}
            {chart.length > 1 && <><polygon points={`${chart[0]?.x},160 ${line} ${chart.at(-1)?.x},160`} fill="url(#data-chart-fill)" /><polyline points={line} className="data-chart-line" /></>}
            {chart.map((point) => <circle key={point.date} cx={point.x} cy={point.y} r="4" className="data-chart-point"><title>{point.date}：{number(point.value)} 次</title></circle>)}
          </svg>
        </div>
        <ol className="sr-only" aria-label={`${label(selected.metric)}每日事件数`}>
          {chart.map((point) => <li key={point.date}>{point.date}：{number(point.value)} 次</li>)}
        </ol>
        <div className="data-axis"><time dateTime={points[0]?.[0]}>{points[0]?.[0]}</time><span>单日最高 {number(peak)} 次</span><time dateTime={points.at(-1)?.[0]}>{points.at(-1)?.[0]}</time></div>
      </> : <p className="data-empty">暂无每日事件。</p>}
    </section>
  )
}

function order(items: AnalyticsSeries[]) {
  return [...items].sort((left, right) => {
    const leftIndex = priority.indexOf(left.metric)
    const rightIndex = priority.indexOf(right.metric)
    return (leftIndex < 0 ? priority.length : leftIndex) - (rightIndex < 0 ? priority.length : rightIndex)
  })
}

function label(value: string) {
  return labels[value] ?? value.replaceAll("_", " ")
}

function number(value: number) {
  return value.toLocaleString("zh-CN")
}

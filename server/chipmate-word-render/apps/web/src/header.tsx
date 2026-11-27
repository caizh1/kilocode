import { CaretDown, Moon, Sun } from "@phosphor-icons/react"
import type { MarketUser } from "@chipmate/market-contracts"
import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react"
import { icon } from "./shared"
import { next, type Theme } from "./state"

export function Header(props: {
  admin: boolean
  path: string
  extensions: boolean
  navigate(path: string): void
  theme: Theme
  setTheme(value: Theme): void
  user: MarketUser | undefined
  signIn(): void
}) {
  const [menu, setMenu] = useState(false)
  const [position, setPosition] = useState({ top: 0, right: 0 })
  const root = useRef<HTMLElement>(null)
  const panel = useRef<HTMLDivElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const extension = props.path.startsWith("/extensions")
  const account = extension ? "/extensions/me" : "/me"
  const analytics = extension ? "/extensions/analytics" : "/analytics"
  const active = props.path === analytics ? "analytics" : extension ? "extensions" : "skills"
  const theme = props.theme === "system" ? "跟随系统" : props.theme === "dark" ? "深色" : "浅色"

  useLayoutEffect(() => {
    if (menu) panel.current?.querySelector("button")?.focus()
  }, [menu])

  useEffect(() => {
    setMenu(false)
  }, [props.path, props.user?.id])

  useEffect(() => {
    const close = (event: PointerEvent) => {
      if (event.target instanceof Node && !root.current?.contains(event.target)) setMenu(false)
    }
    const dismiss = () => setMenu(false)
    document.addEventListener("pointerdown", close)
    window.addEventListener("resize", dismiss)
    window.addEventListener("scroll", dismiss, true)
    return () => {
      document.removeEventListener("pointerdown", close)
      window.removeEventListener("resize", dismiss)
      window.removeEventListener("scroll", dismiss, true)
    }
  }, [])

  const navigate = (path: string) => {
    setMenu(false)
    props.navigate(path)
  }
  const toggle = (button: HTMLButtonElement) => {
    trigger.current = button
    const bounds = button.getBoundingClientRect()
    setPosition({ top: bounds.bottom + 10, right: Math.max(16, window.innerWidth - bounds.right) })
    setMenu((current) => !current)
  }
  const keyboard = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape") {
      event.preventDefault()
      setMenu(false)
      trigger.current?.focus()
      return
    }
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return
    event.preventDefault()
    const buttons = [...event.currentTarget.querySelectorAll("button")]
    const current = buttons.indexOf(document.activeElement as HTMLButtonElement)
    const index = event.key === "Home" ? 0 : event.key === "End" ? buttons.length - 1
      : (current + (event.key === "ArrowDown" ? 1 : -1) + buttons.length) % buttons.length
    buttons[index]?.focus()
  }

  return (
    <header ref={root} className="topbar market-header" onBlur={(event) => {
      if (!event.currentTarget.contains(event.relatedTarget)) setMenu(false)
    }}>
      <button className="market-brand" onClick={() => navigate("/")} aria-label="返回首页">
        <img src={icon} alt="" />
        <strong>ChipMate Market</strong>
      </button>
      <nav className="market-navigation" aria-label="主要导航">
        <div className="market-links">
          <button className={active === "skills" ? "selected" : ""} aria-current={active === "skills" ? "page" : undefined}
            onClick={() => navigate("/")}>技能市场</button>
          {props.extensions && <button className={active === "extensions" ? "selected" : ""} aria-current={active === "extensions" ? "page" : undefined}
            onClick={() => navigate("/extensions")}>VS Code 插件</button>}
          <button className={active === "analytics" ? "selected" : ""} aria-current={active === "analytics" ? "page" : undefined}
            onClick={() => navigate(analytics)}>数据分析</button>
          <button className="market-disclosure" aria-expanded={menu} aria-controls="market-more"
            onClick={(event) => toggle(event.currentTarget)} onKeyDown={(event) => {
              if (event.key !== "ArrowDown" || menu) return
              event.preventDefault()
              toggle(event.currentTarget)
            }}>
            更多<CaretDown aria-hidden="true" />
          </button>
        </div>
        <div className="market-actions">
          <button className="market-theme-toggle" aria-label={`主题：${theme}`} title={`当前主题：${theme}`}
            onClick={() => props.setTheme(next(props.theme))}>
            {props.theme === "dark" ? <Moon aria-hidden="true" /> : <Sun aria-hidden="true" />}
          </button>
          <span className="market-divider" aria-hidden="true" />
          <button className="market-account" aria-label={props.user?.displayName ?? "登录"}
            title={props.user ? `${props.user.displayName} · 打开个人工作台` : "登录"}
            onClick={() => props.user ? navigate(account) : props.signIn()}>
            <img src="/assets/market-avatar.png" alt="" />
          </button>
          <button className="market-publish" onClick={() => navigate(extension ? "/extensions/publish" : "/publish")}>
            {extension ? "发布插件" : "发布技能"}
          </button>
        </div>
      </nav>
      {menu && <div ref={panel} id="market-more" className="market-menu" role="group" aria-label="更多菜单"
        style={position} onKeyDown={keyboard}>
        <button onClick={() => navigate(account)} aria-current={props.path === account ? "page" : undefined}>我的内容</button>
        <button onClick={() => navigate("/status")} aria-current={props.path === "/status" ? "page" : undefined}>服务状态</button>
        <button onClick={() => navigate("/ai-requests")} aria-current={props.path === "/ai-requests" ? "page" : undefined}>AI 请求记录</button>
        <button onClick={() => navigate("/diagnostics")} aria-current={props.path === "/diagnostics" ? "page" : undefined}>诊断日志</button>
        {props.admin && <button onClick={() => navigate("/admin/auth")} aria-current={props.path === "/admin/auth" ? "page" : undefined}>认证设置</button>}
      </div>}
    </header>
  )
}

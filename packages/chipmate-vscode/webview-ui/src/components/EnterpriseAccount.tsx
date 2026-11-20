import { createEffect, createSignal, onCleanup, Show, type Accessor } from "solid-js"
import { Button } from "@chipmate/chipmate-ui/button"
import { Popover } from "@chipmate/chipmate-ui/popover"
import type { ExtensionMessage } from "../types/messages"
import "./EnterpriseAccount.css"

export type EnterpriseState = Extract<ExtensionMessage, { type: "enterpriseAuthState" }>["state"]

export function EnterpriseAccount(props: {
  state: Accessor<EnterpriseState>
  native?: boolean
  open: boolean
  onOpenChange: (open: boolean) => void
  syncing: Accessor<boolean>
  onSync: () => void
  onLogout: () => void
}) {
  const [scale, setScale] = createSignal(1)
  const [now, setNow] = createSignal(Date.now())
  const name = () => props.state().name?.trim() || "企业账户"
  const statistics = () => props.state().statistics
  const pending = () => statistics()?.pending ?? 0
  const lost = () => statistics()?.lost ?? 0
  const warning = () => lost() > 0 || !!statistics()?.error
  const label = () => `账户 ${name()}${warning() ? "，上报异常" : pending() > 0 ? `，待上报 ${pending()}` : ""}`
  const lastSync = () => {
    const time = statistics()?.lastSuccess
    if (!time || !Number.isFinite(time)) return "尚未同步"
    const minutes = Math.floor(Math.max(0, now() - time) / 60000)
    if (minutes < 1) return "刚刚"
    if (minutes < 60) return `${minutes} 分钟前`
    if (minutes < 1440) return `${Math.floor(minutes / 60)} 小时前`
    return new Date(time).toLocaleString("zh-CN")
  }
  createEffect(() => {
    if (!props.open) return
    setScale(Number.parseFloat(getComputedStyle(document.body).zoom) || 1)
    setNow(Date.now())
    const timer = setInterval(() => setNow(Date.now()), 30000)
    onCleanup(() => clearInterval(timer))
  })

  return (
    <div class="enterprise-account" classList={{ "enterprise-account--native": props.native }}>
      <Popover
        open={props.open}
        onOpenChange={props.onOpenChange}
        placement="bottom-end"
        gutter={8}
        slide
        fitViewport
        overflowPadding={8}
        contentLabel="企业账户"
        class="enterprise-account-menu"
        portalMount={document.documentElement}
        style={{
          zoom: scale(),
          width: `min(280px, calc((100vw - 16px) / ${scale()}))`,
          "max-width": `calc((100vw - 16px) / ${scale()})`,
          "max-height": `min(calc((100dvh - 16px) / ${scale()}), calc(var(--kb-popper-content-available-height, 100dvh) / ${scale()}))`,
        }}
        triggerAs="button"
        triggerProps={{
          type: "button",
          class: "enterprise-account-trigger",
          "aria-label": label(),
          title: label(),
          "aria-hidden": props.native || undefined,
          tabIndex: props.native ? -1 : undefined,
        }}
        trigger={
          <Show when={!props.native}>
            <Show when={warning() || pending() > 0}>
              <span class="enterprise-account-status" data-error={warning() ? "" : undefined}>
                <span class={`codicon ${warning() ? "codicon-warning" : "codicon-circle-filled"}`} aria-hidden="true" />
                <Show when={pending() > 0}>
                  <span>{pending() > 99 ? "99+" : pending()}</span>
                </Show>
              </span>
            </Show>
            <span class="codicon codicon-account" aria-hidden="true" />
            <span class="enterprise-account-name">{name()}</span>
            <span class="codicon codicon-chevron-down" aria-hidden="true" />
          </Show>
        }
      >
        <div class="enterprise-account-identity">
          <span class="codicon codicon-account" aria-hidden="true" />
          <div>
            <strong>{name()}</strong>
            <span>LDAP 已登录</span>
          </div>
        </div>
        <section class="enterprise-account-report" aria-label="数据上报">
          <h2>数据上报</h2>
          <dl>
            <div>
              <dt>待上报</dt>
              <dd>{pending()}</dd>
            </div>
            <div>
              <dt>记录缺失</dt>
              <dd data-error={lost() > 0 ? "" : undefined}>{lost()}</dd>
            </div>
          </dl>
          <p
            class="enterprise-account-last-sync"
            title={statistics()?.lastSuccess ? new Date(statistics()!.lastSuccess!).toLocaleString("zh-CN") : undefined}
          >
            上次同步：{lastSync()}
          </p>
          <Show when={statistics()?.error}>
            <p class="enterprise-account-error" role="alert">
              {statistics()?.error}
            </p>
          </Show>
          <Button
            class="enterprise-account-sync"
            variant="primary"
            disabled={props.syncing()}
            onClick={props.onSync}
            data-autofocus
          >
            {props.syncing() ? "正在同步…" : "立即同步"}
          </Button>
        </section>
        <Button class="enterprise-account-logout" variant="ghost" onClick={props.onLogout}>
          <span class="codicon codicon-sign-out" aria-hidden="true" />
          退出登录
        </Button>
      </Popover>
    </div>
  )
}

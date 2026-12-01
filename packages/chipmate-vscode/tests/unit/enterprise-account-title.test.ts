import { expect, test } from "bun:test"
import {
  bindEnterpriseAccountTitle,
  ENTERPRISE_ACCOUNT_COMMAND,
} from "../../src/chipmate-provider/enterprise-account-title"
import type { LoginState } from "../../src/services/enterprise-login"

test("原生标题栏显示用户和徽标，退出时清除，销毁后不再更新", () => {
  let listener: ((state: LoginState) => void) | undefined
  let closed: (() => void) | undefined
  const view = {
    title: "ChipMate",
    show() {},
    description: undefined as string | undefined,
    badge: undefined as { value: number; tooltip: string } | undefined,
    onDidDispose: (callback: () => void) => {
      closed = callback
      return { dispose() {} }
    },
  }
  let unsubscribed = 0
  const messages: string[] = []
  const title = bindEnterpriseAccountTitle(
    view,
    {
      snapshot: () => ({ authenticated: true, name: "caizh", statistics: { pending: 2, lost: 0 } }),
      onDidChange: (callback) => {
        listener = callback
        return {
          dispose() {
            unsubscribed++
          },
        }
      },
    },
    (message) => messages.push(message.type),
  )
  expect(view.title).toBe("caizh")
  expect(view.description).toBeUndefined()
  expect(view.badge).toEqual({ value: 2, tooltip: "待上报 2，记录缺失 0" })
  title.open()
  title.open()
  expect(messages).toEqual(["enterpriseAccountRequest", "enterpriseAccountRequest"])
  title.ready()
  expect(messages).toEqual(["enterpriseAccountRequest", "enterpriseAccountRequest", "enterpriseAccountOpen"])
  title.open()
  expect(messages.at(-1)).toBe("enterpriseAccountRequest")
  title.ready()
  expect(messages.at(-1)).toBe("enterpriseAccountOpen")
  listener!({ authenticated: true, accountScope: "新账号", name: "另一个用户", statistics: { pending: 0, lost: 3 } })
  expect(view.title).toBe("另一个用户")
  expect(view.badge?.value).toBe(3)
  listener!({ authenticated: true, name: "另一个用户", statistics: { pending: 0, lost: 0 } })
  expect(view.badge).toEqual({ value: 0, tooltip: "" })
  listener!({ authenticated: true, name: "另一个用户", statistics: { pending: 1, lost: 0 } })
  expect(view.badge).toEqual({ value: 1, tooltip: "待上报 1，记录缺失 0" })
  listener!({ authenticated: false })
  expect(view.description).toBeUndefined()
  expect(view.title).toBe("ChipMate")
  expect(view.badge).toEqual({ value: 0, tooltip: "" })
  closed!()
  title.open()
  title.ready()
  listener!({ authenticated: true, name: "旧事件" })
  expect(view.description).toBeUndefined()
  expect(view.title).toBe("ChipMate")
  expect(messages).toHaveLength(5)
  expect(unsubscribed).toBe(1)
})

test("账户动作注册在原生视图标题栏，离线模式也能访问", async () => {
  const manifest = await Bun.file(new URL("../../package.json", import.meta.url)).json()
  const command = manifest.contributes.commands.find(
    (item: { command: string }) => item.command === ENTERPRISE_ACCOUNT_COMMAND,
  )
  expect(command).toEqual({ command: ENTERPRISE_ACCOUNT_COMMAND, title: "企业账户", icon: "$(account)" })
  const item = manifest.contributes.menus["view/title"].find(
    (item: { command: string }) => item.command === ENTERPRISE_ACCOUNT_COMMAND,
  )
  expect(item.when).toBe("view == chipmate.v2.SidebarProvider")
  expect(item.group).toBe("navigation@8")
  const accounts = manifest.contributes.menus["view/title"].filter((entry: { command: string }) =>
    manifest.contributes.commands.some(
      (command: { command: string; icon?: string }) =>
        command.command === entry.command && command.icon === "$(account)",
    ),
  )
  expect(accounts.map((entry: { command: string }) => entry.command)).toEqual([ENTERPRISE_ACCOUNT_COMMAND])
  expect(
    manifest.contributes.menus["view/title"].some(
      (entry: { command: string }) => entry.command === "chipmate.v2.sidebarTitle.profileButtonClicked",
    ),
  ).toBe(false)
})

test("侧栏原生私聊图标位于历史和定时任务之间，企业账户是最后一个动作", async () => {
  const manifest = await Bun.file(new URL("../../package.json", import.meta.url)).json()
  const commands = manifest.contributes.commands as { command: string; icon?: string }[]
  const items = manifest.contributes.menus["view/title"] as { command: string; group: string; when: string }[]
  const sidebar = "view == chipmate.v2.SidebarProvider"
  const variants = items.filter((item) => item.command.startsWith("chipmate.v2.sidebarTitle.colleagueChat.unread"))
  const toolbar = items
    .filter((item) => !variants.includes(item))
    .filter((item) => item.when.startsWith(sidebar) && item.group.startsWith("navigation@"))
    .sort((a, b) => Number(a.group.split("@")[1]) - Number(b.group.split("@")[1]))

  expect(toolbar.map((item) => item.command)).toEqual([
    "chipmate.v2.sidebarTitle.plusButtonClicked",
    "chipmate.v2.sidebarTitle.historyButtonClicked",
    "chipmate.v2.sidebarTitle.colleagueChat",
    "chipmate.v2.scheduledTasks",
    "chipmate.v2.sidebarTitle.agentManagerOpen",
    "chipmate.v2.sidebarTitle.chipmateClawOpen",
    "chipmate.v2.sidebarTitle.marketplaceButtonClicked",
    "chipmate.v2.sidebarTitle.settingsButtonClicked",
    "chipmate.v2.sidebarTitle.openInTab",
    ENTERPRISE_ACCOUNT_COMMAND,
  ])
  expect(toolbar.filter((item) => item.when !== sidebar).map((item) => item.when)).toEqual([
    `${sidebar} && chipmate.v2.colleagueUnread == 0`,
    `${sidebar} && !chipmate.v2.internalOffline`,
  ])
  expect(commands.find((item) => item.command === "chipmate.v2.sidebarTitle.historyButtonClicked")?.icon).toBe(
    "$(history)",
  )
  expect(commands.find((item) => item.command === "chipmate.v2.sidebarTitle.colleagueChat")?.icon).toBe("$(comment-discussion)")
  expect(commands.find((item) => item.command === "chipmate.v2.scheduledTasks")?.icon).toBe("$(calendar)")
  expect(variants).toHaveLength(100)
  for (const item of variants) {
    const count = Number(item.command.split("unread").at(-1))
    const entry = manifest.contributes.commands.find((value: { command: string }) => value.command === item.command)
    expect(item.group).toBe("navigation@1.5")
    expect(item.when).toBe(`${sidebar} && chipmate.v2.colleagueUnread == ${count}`)
    expect(entry.title).toBe(`私聊 · ${count === 100 ? "99+" : count} 条未读`)
    for (const file of [entry.icon.dark, entry.icon.light])
      expect(await Bun.file(new URL(`../../${file}`, import.meta.url)).exists()).toBe(true)
  }
})

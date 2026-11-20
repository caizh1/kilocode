import * as vscode from "vscode"
import { randomUUID } from "node:crypto"
import type { ForgeConnection } from "@opencode-ai/core/chipmate/pr-autopilot/types"

type Account = { id: number; login: string }
type Check = (origin: string, token: string) => Promise<Account>

export function connections(context: vscode.ExtensionContext, profile: () => Promise<string>, check: Check) {
  const key = (scope: string) => `pr-autopilot.connections:${scope}`
  const secret = (scope: string, id: string) => `pr-autopilot.connection:${scope}:${id}`
  const list = async () => context.globalState.get<ForgeConnection[]>(key(await profile()), [])
  const save = async (scope: string, entries: ForgeConnection[]) => context.globalState.update(key(scope), entries)
  const token = async (id: string) => context.secrets.get(secret(await profile(), id))
  const add = async (origin?: string, existing?: string) => {
    const scope = await profile()
    const entries = await list()
    const old = entries.find((item) => item.id === existing)
    const text =
      old?.origin ??
      origin ??
      (await vscode.window.showInputBox({
        title: "添加代码托管连接",
        prompt: "Gitea HTTPS 服务器地址",
        ignoreFocusOut: true,
      }))
    if (!text) return
    const url = new URL(text)
    if (
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      (url.pathname !== "/" && url.pathname !== "") ||
      (url.protocol !== "https:" &&
        !(url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)))
    )
      throw new Error("请输入有效的 Gitea HTTPS 服务器地址")
    const value = await vscode.window.showInputBox({
      title: `连接 Gitea · ${url.origin}`,
      prompt: "输入个人访问令牌，凭证将保存到 VS Code SecretStorage",
      password: true,
      ignoreFocusOut: true,
    })
    if (!value) return
    const account = await check(url.origin, value)
    if ((await profile()) !== scope) throw new Error("登录账号已变化，请重试连接")
    if (old && account.id !== old.accountID) throw new Error("新凭证属于其他账号，请添加独立连接")
    const entry: ForgeConnection = {
      id: old?.id ?? randomUUID(),
      origin: url.origin,
      account: account.login,
      accountID: account.id,
      checkedAt: Date.now(),
      status: "connected",
    }
    await context.secrets.store(secret(scope, entry.id), value)
    await save(scope, [...(await list()).filter((item) => item.id !== entry.id), entry])
    return entry
  }
  const verify = async (id: string) => {
    const scope = await profile()
    const entries = await list()
    const entry = entries.find((item) => item.id === id)
    if (!entry) throw new Error("找不到连接")
    const value = await token(id)
    try {
      if (!value) throw new Error("需要更新凭证")
      const account = await check(entry.origin, value)
      if (account.id !== entry.accountID) throw new Error("连接账号已变化")
      if ((await profile()) !== scope) return
      await save(
        scope,
        entries.map((item) =>
          item.id === id ? { ...item, status: "connected", error: undefined, checkedAt: Date.now() } : item,
        ),
      )
    } catch (error) {
      if ((await profile()) !== scope) return
      const message = error instanceof Error ? error.message : "连接检查失败"
      await save(
        scope,
        entries.map((item) =>
          item.id === id
            ? {
                ...item,
                status: /凭证|账号/.test(message) ? "invalid" : "unavailable",
                error: message,
                checkedAt: Date.now(),
              }
            : item,
        ),
      )
    }
  }
  const remove = async (id: string) => {
    const scope = await profile()
    await context.secrets.delete(secret(scope, id))
    await save(
      scope,
      (await list()).filter((item) => item.id !== id),
    )
  }
  const migrate = async (origin: string) => {
    if ((await list()).some((item) => item.origin === origin)) return
    const scope = await profile()
    const value = await context.secrets.get(`pr-autopilot:${scope}:${origin}`)
    if (!value) return
    const account = await check(origin, value)
    const entry: ForgeConnection = {
      id: randomUUID(),
      origin,
      account: account.login,
      accountID: account.id,
      checkedAt: Date.now(),
      status: "connected",
    }
    await context.secrets.store(secret(scope, entry.id), value)
    await save(scope, [...(await list()), entry])
  }
  const choose = async (origin: string) => {
    await migrate(origin)
    const options = (await list()).filter((item) => item.origin === origin)
    const chosen = await vscode.window.showQuickPick(
      [
        ...options.map((item) => ({ label: item.account, description: item.origin, id: item.id })),
        { label: "添加连接", description: origin, id: "" },
      ],
      { title: "选择此 PR 使用的代码托管账号" },
    )
    if (!chosen) return
    return chosen.id ? options.find((item) => item.id === chosen.id) : add(origin)
  }
  return { list, token, add, verify, remove, choose, migrate }
}

import { randomUUID } from "node:crypto"
import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import type { SecretStorage } from "vscode"
import { isLoggedOut, logoutDirectory, logoutId } from "@opencode-ai/core/chipmate/ldap-logout"
import { cancellable } from "@opencode-ai/core/chipmate/login-recovery"
import { refreshLock } from "./refresh-lock"
import { diagnostic } from "../diagnostics/record"

type Revocation = { origin: string; token: string }

export class LogoutJournal {
  private draining?: Promise<boolean>
  constructor(private readonly scope: string, private readonly secrets: SecretStorage) {}

  includes(origin: string, family: string) {
    return isLoggedOut(this.scope, origin, family)
  }

  async record({ origin, token }: Revocation, family: string) {
    const id = logoutId(origin, family)
    const directory = logoutDirectory(this.scope)
    await refreshLock(`${this.scope}:logout-intent:${id}`, async () => {
      if (this.includes(origin, family)) return
      await mkdir(directory, { recursive: true, mode: 0o700 })
      await cancellable(Promise.resolve(this.secrets.store(this.key(id), JSON.stringify({ origin, token }))), AbortSignal.timeout(5_000))
      // 此文件只用于拦截旧凭据，不包含服务地址或令牌。
      await writeFile(join(directory, id), "pending", { flag: "wx", mode: 0o600 })
    })
  }

  flush() {
    this.draining ??= this.revokePending().finally(() => { this.draining = undefined })
    return this.draining
  }

  private key(id: string) {
    return `chipmate.v2.marketplace.ldap.logout.${id}`
  }

  private async revokePending() {
    const directory = logoutDirectory(this.scope)
    const names = await readdir(directory).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return []
      throw error
    })
    const results = await Promise.all(names.filter((id) => /^[a-f0-9]{64}$/.test(id)).map((id) =>
      this.revoke(directory, id).catch(() => false),
    ))
    return results.every(Boolean)
  }

  private async revoke(directory: string, id: string) {
    const target = join(directory, id)
    if ((await readFile(target, "utf8")) === "revoked") return true
    return refreshLock(`${this.scope}:logout-revoke:${id}`, async () => {
      if ((await readFile(target, "utf8")) === "revoked") return true
      const raw = await cancellable(Promise.resolve(this.secrets.get(this.key(id))), AbortSignal.timeout(5_000))
      if (!raw) return false
      const saved = JSON.parse(raw) as Revocation
      const response = await fetch(`${saved.origin}/api/v1/auth/token/revoke`, {
        method: "POST", redirect: "error", signal: AbortSignal.timeout(15_000),
        headers: { authorization: `Bearer ${saved.token}` },
      })
      if (!response.ok) {
        diagnostic("LDAP 服务端撤销待同步", { httpStatus: response.status }, "INFO", "auth.ldap")
        return false
      }

      const temporary = `${target}.${randomUUID()}.tmp`
      try {
        await writeFile(temporary, "revoked", { mode: 0o600 })
        await rename(temporary, target)
      } finally {
        await rm(temporary, { force: true })
      }
      await cancellable(Promise.resolve(this.secrets.delete(this.key(id))), AbortSignal.timeout(5_000))
      return true
    }, 100, 1_000)
  }
}

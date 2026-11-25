import { statSync } from "node:fs"
import { isAbsolute, join } from "node:path"
import { tmpdir } from "node:os"
import { fingerprint } from "./refresh-checkpoint"

export function logoutDirectory(scope: string) {
  return isAbsolute(scope) ? join(scope, "ldap-logout") : join(tmpdir(), "chipmate-logout", fingerprint(scope))
}

export function logoutId(server: string, family: string) {
  return fingerprint(JSON.stringify([new URL(server).origin.toLowerCase(), family]))
}

export function isLoggedOut(scope: string, server: string, family: string) {
  try {
    statSync(join(logoutDirectory(scope), logoutId(server, family)))
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false
    // 读不到退出凭据时不能回退到可重放的缓存。
    return true
  }
}

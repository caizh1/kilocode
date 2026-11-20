import { realpathSync } from "node:fs"
import path from "node:path"
import { Global } from "@opencode-ai/core/global"

export const root = () => path.join(Global.Path.data, "pr-autopilot")
export const maintenanceDirectory = (id: string) => path.join(root(), id)
export function inMaintenanceDirectory(file: string) {
  try {
    return /^[a-f0-9-]{36}(?:[\\/]|$)/i.test(path.relative(realpathSync(root()), realpathSync(file)))
  } catch (error) {
    return false
  }
}

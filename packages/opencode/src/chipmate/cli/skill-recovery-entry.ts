import path from "node:path"
import { windowsSkillTakeoverFlag } from "@opencode-ai/core/chipmate/windows-skill-lock"

try {
  const [scope, config, workspace, id] = process.argv.slice(3)
  if (
    process.platform !== "win32" ||
    process.arch !== "x64" ||
    process.env[windowsSkillTakeoverFlag] !== "1" ||
    (scope !== "project" && scope !== "global") ||
    !config ||
    !path.isAbsolute(config) ||
    (scope === "project" && (!workspace || !path.isAbsolute(workspace))) ||
    !id ||
    process.argv.length !== 7
  ) {
    throw new Error("Windows Skill 恢复参数或环境无效")
  }
  const { openWindowsRecoveryFiles } = await import("../skill/windows-recovery-files")
  const { recoverWindowsLegacySkill } = await import("../skill/windows-legacy-recovery")
  const disk = openWindowsRecoveryFiles()
  try {
    const restored = await recoverWindowsLegacySkill(scope, path.resolve(config), workspace, id, disk)
    process.stdout.write(restored ? "restored\n" : "busy\n")
  } finally {
    disk.close()
  }
} catch (error) {
  if ((error as NodeJS.ErrnoException).code === "EBUSY") {
    process.stdout.write("busy\n")
  } else {
    process.stderr.write(
      `${error instanceof SyntaxError ? "旧版 Skill 事务格式无效" : error instanceof Error ? error.message : "Skill 恢复失败"}\n`,
    )
    process.exitCode = 1
  }
}

import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { fileURLToPath } from "node:url"
import { SKILL_LIMITS, validateSkillArchive } from "@chipmate/skill-spec"

// 仅服务端使用系统 libarchive；原有 ZIP/TAR 校验器及插件不依赖 Python。
export function validatePublicationArchive(input: Buffer) {
  if (input.length > SKILL_LIMITS.uploadBytes) throw new Error("VALIDATION_FAILED: Skill 压缩包超过 50 MiB。")
  const hex = input.subarray(0, 8).toString("hex")
  const extended = hex.startsWith("377abcaf271c") || hex.startsWith("526172211a07") ||
    hex.startsWith("425a68") || hex.startsWith("fd377a585a00") || hex.startsWith("28b52ffd")
  if (!extended) return validateSkillArchive(input)
  const result = spawnSync("python3", [fileURLToPath(new URL("./archive-reader.py", import.meta.url))], {
    input,
    timeout: 15_000,
    maxBuffer: 128 * 1024 * 1024,
    env: { ...process.env, PYTHONUTF8: "1" },
  })
  if (result.error || result.status !== 0) {
    const detail = result.error ? "解压器不可用、超时或资源超限" : result.stderr.toString("utf8").trim().slice(0, 1024)
    throw new Error(`VALIDATION_FAILED: 归档无法读取：${detail || "归档损坏或格式不受支持"}。`)
  }
  const snapshot = validateSkillArchive(result.stdout)
  snapshot.sourceSha256 = createHash("sha256").update(input).digest("hex")
  return snapshot
}

import { appendFileSync, mkdirSync } from "node:fs"
import { dirname } from "node:path"
import { inspect } from "node:util"
import { release } from "node:os"

export default async function* reporter(source: AsyncIterable<{ type: string; data: { name?: string; skip?: string | boolean; details?: { duration_ms?: number; error?: unknown } } }>) {
  for await (const event of source) {
    if (event.type !== "test:pass" && event.type !== "test:fail") continue
    const name = event.data.name ?? ""
    const ids = [...new Set(name.match(/\b[A-N]\d{2}\b|\bS0[1-8]\b/g) ?? [])]
    if (!ids.length) {
      if (event.type === "test:fail") yield `测试基础设施失败：${name}\n${inspect(event.data.details?.error, { depth: 5 })}\n`
      continue
    }
    const record = { 编号: ids, 用例: name, 结果: event.data.skip ? "未验证" : event.type === "test:pass" ? "通过" : "失败", 层级: name.includes("〔服务〕") ? "真实HTTP" : "解析与规范化", 平台: process.platform, 系统版本: release(), Node版本: process.version, 源码指纹: process.env.SKILL_MATRIX_SOURCE ?? "未由统一入口记录", 耗时毫秒: event.data.details?.duration_ms ?? 0, 时间: new Date().toISOString(), ...(event.data.skip ? { 原因: String(event.data.skip) } : {}), ...(event.type === "test:fail" ? { 首个错误: inspect(event.data.details?.error, { depth: 5 }) } : {}) }
    const path = process.env.SKILL_MATRIX_RESULTS
    if (path) { mkdirSync(dirname(path), { recursive: true }); appendFileSync(path, `${JSON.stringify(record)}\n`) }
    yield `${record.结果} ${name}\n`
    if (event.type === "test:fail") yield `首个失败详情：${inspect(event.data.details?.error, { depth: 5 })}\n`
  }
}

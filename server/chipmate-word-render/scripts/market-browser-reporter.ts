import { appendFileSync, mkdirSync } from "node:fs"
import { dirname, resolve } from "node:path"
import { release } from "node:os"
import type { Reporter, TestCase, TestResult } from "@playwright/test/reporter"

export default class MarketReporter implements Reporter {
  onTestEnd(test: TestCase, result: TestResult) {
    const ids = [...new Set(test.title.match(/\b[A-N]\d{2}\b|\bS0[1-8]\b/g) ?? [])]
    if (!ids.length) return
    const record = { 编号: ids, 用例: test.title, 结果: result.status === "passed" ? "通过" : result.status === "skipped" ? "未验证" : "失败", 层级: "真实网页", 平台: process.platform, 系统版本: release(), 浏览器项目: test.parent.project()?.name, 浏览器版本: test.annotations.find((item) => item.type === "browser-version")?.description ?? "未记录", 源码指纹: process.env.SKILL_MATRIX_SOURCE ?? "未由统一入口记录", 耗时毫秒: result.duration, 时间: new Date().toISOString(), 证据目录: result.attachments.map((item) => item.path).filter(Boolean), 重试次数: result.retry, ...(result.error ? { 首个错误: result.error.message ?? result.error.value, 调用栈: result.error.stack } : {}) }
    const path = process.env.SKILL_MATRIX_RESULTS ?? resolve(".runtime/skill-market/results.jsonl")
    mkdirSync(dirname(path), { recursive: true })
    appendFileSync(path, `${JSON.stringify(record)}\n`)
  }
}

import { mkdir } from "node:fs/promises"
import { resolve } from "node:path"
import { chromium } from "@playwright/test"
import { createChipMateClient } from "@chipmate/sdk/v2/client"
import { mountQa } from "../tests/helpers/prompt-prediction-harness"
import { qaCases } from "../tests/fixtures/prompt-prediction-cases"
import { create as createID } from "../../opencode/src/id/id"

// 仅连接已配置的源码后端，认证由该后端现有 provider 承担。
const baseUrl = process.env.CHIPMATE_PREDICTION_URL ?? "http://127.0.0.1:4096"
const directory = process.env.CHIPMATE_PREDICTION_DIRECTORY ?? resolve(import.meta.dir, "../../..")
const client = createChipMateClient({ baseUrl, directory })
const { data: config } = await client.config.get({})
const selection = process.env.CHIPMATE_PREDICTION_MODEL ?? config?.model
if (!selection?.includes("/"))
  throw new Error("请先配置源码后端的模型，或设置 CHIPMATE_PREDICTION_MODEL 为 provider/model。")
const pivot = selection.indexOf("/")
const ref = { providerID: selection.slice(0, pivot), modelID: selection.slice(pivot + 1) }
const browser = await chromium.launch({ headless: true })
const output = process.env.CHIPMATE_PREDICTION_OUTPUT ?? resolve(directory, ".runtime/prompt-prediction-qa")
const rounds = Number(process.env.CHIPMATE_PREDICTION_ROUNDS ?? 3)
// 按主题交错短、中、长对话，避免服务时段变化与长度分组重合。
const cases = [...qaCases].sort((a, b) => Number(a.id.split("-")[2]) - Number(b.id.split("-")[2]))
const selected = cases.slice(0, Number(process.env.CHIPMATE_PREDICTION_CASES ?? cases.length))
const planned = rounds * selected.length
await mkdir(output, { recursive: true })
const records: Array<{
  编号: string
  分组: string
  轮次: number
  出现: boolean
  应触发?: boolean
  模型指标?: unknown
  毫秒?: number
  预测?: string
  来源回答?: string
  预期方向?: string
  错误?: string
}> = []
try {
  for (let round = 1; round <= rounds; round++) {
    for (const sample of selected) {
      const { data: session } = await client.session.create(
        { title: `提示词预测基准 ${sample.id} 第${round}次` },
        { throwOnError: true },
      )
      if (!session) throw new Error("基准会话创建失败")
      // 历史通过正式导入接口准备，最后一轮经真实输入框和模型完成。
      let clock = Date.now() - sample.history.length * 10
      for (const turn of sample.history) {
        const userID = createID("msg", "ascending", clock)
        const answerID = createID("msg", "ascending", clock + 1)
        await client.chipmate.sessionImport.message(
          {
            id: userID,
            sessionID: session.id,
            timeCreated: clock,
            data: { role: "user", time: { created: clock++ }, agent: "build", model: ref },
          },
          { throwOnError: true },
        )
        await client.chipmate.sessionImport.part(
          {
            id: createID("prt", "ascending", clock),
            messageID: userID,
            sessionID: session.id,
            data: { type: "text", text: turn.question },
          },
          { throwOnError: true },
        )
        await client.chipmate.sessionImport.message(
          {
            id: answerID,
            sessionID: session.id,
            timeCreated: clock,
            data: {
              role: "assistant",
              time: { created: clock++, completed: clock },
              parentID: userID,
              summary: turn.summary,
              modelID: ref.modelID,
              providerID: ref.providerID,
              mode: "build",
              agent: "build",
              path: { cwd: directory, root: directory },
              cost: 0,
              tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
              finish: "stop",
            },
          },
          { throwOnError: true },
        )
        await client.chipmate.sessionImport.part(
          {
            id: createID("prt", "ascending", clock),
            messageID: answerID,
            sessionID: session.id,
            data: { type: "text", text: turn.answer },
          },
          { throwOnError: true },
        )
      }
      let elapsed: number | undefined
      const displayed = Promise.withResolvers<void>()
      const ui = await mountQa(browser, client, directory, session.id, ref, (ms) => {
        elapsed = ms
        displayed.resolve()
      })
      const record = {
        编号: sample.id,
        分组: sample.group,
        轮次: round,
        出现: false,
        预期方向: sample.expected,
      } as (typeof records)[number]
      try {
        const input = ui.page.locator("textarea.prompt-input")
        await input.fill(sample.question)
        await input.press("Enter")
        await deadline(ui.completed, 180000, "主回答未正常完成")
        record.应触发 = true
        const { data: history } = await client.session.messages({ sessionID: session.id }, { throwOnError: true })
        record.来源回答 = history
          ?.findLast((message) => message.info.role === "assistant")
          ?.parts.flatMap((part) => (part.type === "text" ? [part.text] : []))
          .join("\n")
        const result = await deadline(ui.predicted, 31000, "预测请求超时")
        record.模型指标 = result.metrics
        if (!result.text) throw new Error(result.failure ?? "模型返回空预测")
        await ui.page.locator("[data-prediction-id]").waitFor({ state: "visible", timeout: 2000 })
        record.出现 = true
        record.预测 = await ui.page.locator("[data-prediction-id]").innerText()
        await deadline(displayed.promise, 2000, "灰字可见但首次渲染事件缺失")
        record.毫秒 = elapsed
      } catch (error) {
        record.错误 = error instanceof Error ? error.message : String(error)
      } finally {
        await ui.close()
        await client.session.delete({ sessionID: session.id }, { throwOnError: true })
      }
      records.push(record)
      await Bun.write(resolve(output, "samples.json"), JSON.stringify(records, null, 2))
      console.log(`${records.length}/${planned} ${sample.id} ${record.出现 ? "已出现" : "未出现"} ${record.毫秒 ?? "无"} 毫秒`)
    }
  }
} finally {
  await browser.close()
  const summarize = (all: typeof records) => {
    const items = all.filter((item) => item.应触发)
    const times = items
      .flatMap((item) => (item.出现 && item.毫秒 !== undefined ? [item.毫秒] : []))
      .sort((a, b) => a - b)
    return {
      总数: items.length,
      出现数: items.filter((item) => item.出现).length,
      出现率: items.length ? items.filter((item) => item.出现).length / items.length : 0,
      平均毫秒: times.length ? times.reduce((a, b) => a + b, 0) / times.length : null,
      P50毫秒: times[Math.ceil(times.length * 0.5) - 1] ?? null,
      P95毫秒: times[Math.ceil(times.length * 0.95) - 1] ?? null,
      分时出现率: Object.fromEntries(
        [1, 2, 3, 5].map((second) => [
          second + "秒",
          items.filter((item) => item.出现 && item.毫秒 !== undefined && item.毫秒 <= second * 1000).length /
            (items.length || 1),
        ]),
      ),
    }
  }
  await Bun.write(
    resolve(output, "summary.json"),
    JSON.stringify(
      {
        性质: "真实模型与浏览器完整链路",
        计划次数: planned,
        已完成次数: records.length,
        总体: summarize(records),
        分组: Object.fromEntries(
          ["短对话", "中等对话", "长对话"].map((group) => [
            group,
            summarize(records.filter((item) => item.分组 === group)),
          ]),
        ),
      },
      null,
      2,
    ),
  )
}

async function deadline<T>(work: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), ms)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

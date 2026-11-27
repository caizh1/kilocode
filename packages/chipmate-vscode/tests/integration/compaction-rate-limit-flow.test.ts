import { expect, test } from "bun:test"
import { mkdir, mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { chromium } from "@playwright/test"
import { createChipMateClient } from "@chipmate/sdk/v2/client"
import { mountQa } from "../helpers/prompt-prediction-harness"

const summary = "这里是唯一提交的上下文摘要。"
const answer = "已继续回答原问题。"
const question = "压缩后继续回答这一条"

const sse = { "content-type": "text/event-stream" }
const errorFrame = `data: ${JSON.stringify({ error: { code: "rate_limit_exceeded", message: "模型请求限流" } })}\n\n`

function frame(delta: object, finish_reason: string | null) {
  return `data: ${JSON.stringify({
    id: "qa",
    object: "chat.completion.chunk",
    choices: [{ index: 0, delta, finish_reason }],
  })}\n\n`
}

function stream(text: string) {
  return new Response(frame({ role: "assistant", content: text }, null) + frame({}, "stop") + "data: [DONE]\n\n", { headers: sse })
}

async function until(check: () => Promise<boolean>) {
  const deadline = Date.now() + 15_000
  while (Date.now() < deadline) {
    if (await check()) return
    await Bun.sleep(30)
  }
  throw new Error("等待压缩验收状态超时")
}

for (const scenario of ["手动", "自动", "取消", "分块", "配额", "部分输出", "子代理"] as const) {
  test.concurrent(`压缩限流闭环 · ${scenario}`, async () => {
    const root = await mkdtemp(join(tmpdir(), "chipmate-compaction-rate-limit-"))
    const directory = join(root, "workspace")
    await mkdir(directory)
    await Bun.$`git init -q ${directory}`
    const ref = { providerID: "qa", modelID: "deepseek-v4-flash" }
    const requestTimes: number[] = []
    const chunks = new Map<string, number>()
    const limited = (code = "rate_limit_exceeded", headers?: HeadersInit) =>
      Response.json({ error: { code, message: "模型请求限流" } }, { status: 429, headers })
    let questions = 0
    let limitedChunk: string | undefined
    const model = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
      const { messages } = await request.json() as { messages: { role: string; content: unknown }[] }
      const prompt = JSON.stringify(messages.findLast((item) => item.role === "user")?.content)
      const chunk = prompt.match(/Summarize conversation chunk (\d+) of (\d+)/)?.[1]
      if (chunk) {
        const count = (chunks.get(chunk) ?? 0) + 1
        chunks.set(chunk, count)
        limitedChunk ??= chunk
        if (limitedChunk === chunk && count === 1) return limited()
        return stream(`分块 ${chunk} 摘要`)
      }
      if (prompt.includes(question) && !prompt.includes("anchored summary")) {
        questions++
        if (scenario === "自动" && questions === 1)
          return Response.json({ error: { code: "context_length_exceeded", message: "上下文超限" } }, { status: 400 })
        return stream(answer)
      }
      if (scenario === "分块") return stream(summary)
      if (!prompt.includes("anchored summary")) return stream(answer)
      requestTimes.push(Date.now())
      if (scenario === "配额") return limited("insufficient_quota")
      if (scenario === "子代理") return limited("rate_limit_exceeded", { "retry-after-ms": "1" })
      if (scenario === "部分输出") return new Response(
        frame({ role: "assistant", content: "尚未完成的摘要" }, null) + errorFrame,
        { headers: sse },
      )
      if (scenario === "取消") return limited("rate_limit_exceeded", { "retry-after": "7" })
      if (requestTimes.length === 2) return new Response(errorFrame, { headers: sse })
      if (requestTimes.length <= 5) return limited()
      return stream(summary)
    } })
    const config = {
      model: `${ref.providerID}/${ref.modelID}`,
      permission: "allow", formatter: false, lsp: false, indexing: { enabled: false },
      enabled_providers: [ref.providerID],
      provider: { [ref.providerID]: { name: "测试模型", npm: "@ai-sdk/openai-compatible",
        options: { baseURL: model.url.origin + "/v1", apiKey: "qa-placeholder" },
        models: { [ref.modelID]: { name: "测试模型", limit: { context: scenario === "分块" ? 32768 : 128000, output: 4096 } } },
      } },
    }
    const port = await usingPort()
    const child = Bun.spawn([process.execPath, "--conditions=node", "src/index.ts", "serve", "--port", String(port)], {
      cwd: resolve(import.meta.dir, "../../../opencode"),
      env: { ...process.env, XDG_DATA_HOME: join(root, "data"), XDG_CONFIG_HOME: join(root, "config"),
        CHIPMATE_CLIENT: "cli", CHIPMATE_CONFIG_CONTENT: JSON.stringify(config), CHIPMATE_SERVER_PASSWORD: "" },
      stdout: "ignore", stderr: "pipe", windowsHide: true,
    })
    const diagnostics = new Response(child.stderr).text()
    const baseUrl = `http://127.0.0.1:${port}`
    const client = createChipMateClient({ baseUrl, directory })
    let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined
    let ui: Awaited<ReturnType<typeof mountQa>> | undefined
    let compact: Promise<unknown> | undefined
    try {
      await until(async () => {
        if (child.exitCode !== null) throw new Error(await diagnostics)
        return fetch(`${baseUrl}/global/health`).then((result) => result.ok, () => false)
      })
      const { data: session } = await client.session.create({ title: "压缩限流验收" }, { throwOnError: true })
      const sid = scenario === "子代理"
        ? (await client.session.create({ parentID: session.id, title: "子代理会话" }, { throwOnError: true })).data.id
        : session.id
      const seed = (text: string) => client.session.prompt({
        sessionID: sid, agent: "build", model: ref, noReply: true, parts: [{ type: "text", text }],
      }, { throwOnError: true })
      await seed(scenario === "分块" ? "较早的会话内容。".repeat(25000) : "请保留既有项目约束。")
      await seed("第二条历史输入。")
      browser = await chromium.launch({ headless: true })
      ui = await mountQa(browser, client, directory, sid, ref, () => {}, { history: true, chatRetry: true })
      const input = ui.page.locator("textarea.prompt-input")
      const card = ui.page.locator(".compaction-status-card")
      const waiting = async () => {
        try {
          await card.locator(".compaction-status-title").getByText("模型限流，等待重试").waitFor({ timeout: 15000 })
          await card.locator(".compaction-retry-countdown").getByText(/^\d+ 秒后重试$/).waitFor({ state: "visible" })
        } catch (error) {
          const { data } = await client.session.messages({ sessionID: sid })
          throw new Error(JSON.stringify({
            scenario,
            requests: requestTimes.length,
            questions,
            cards: await card.allTextContents(),
            status: data?.flatMap((message) => message.parts.flatMap((part) =>
              part.type === "text" && part.metadata?.["chipmate.compaction"] ? [part.metadata["chipmate.compaction"]] : [])),
          }), { cause: error })
        }
      }
      if (scenario === "自动") {
        await input.fill(question)
        await input.press("Enter")
      } else {
        compact = client.session.summarize({ sessionID: sid, ...ref }, { throwOnError: true })
        void compact.catch(() => undefined)
      }
      const transcript = async () => (await client.session.messages({ sessionID: sid }, { throwOnError: true })).data
      if (scenario === "取消") {
        await waiting()
        await card.getByRole("button", { name: "取消", exact: true }).click()
        await card.and(ui.page.locator("[data-state=interrupted]")).waitFor({ timeout: 5000 })
        await compact
        await input.fill(question)
        await input.press("Enter")
        await ui.page.getByText(answer, { exact: true }).waitFor()
        // 等到原定重试时间过去，验证取消后没有遗留的模型请求。
        await Bun.sleep(Math.max(0, requestTimes[0]! + 7300 - Date.now()))
        expect(requestTimes).toHaveLength(1)
      } else if (scenario === "配额" || scenario === "部分输出" || scenario === "子代理") {
        await card.and(ui.page.locator("[data-state=failed]")).waitFor({ timeout: 15000 })
        expect(requestTimes).toHaveLength(scenario === "子代理" ? 3 : 1)
        expect(await card.locator(".compaction-retry-countdown").count()).toBe(0)
        expect((await transcript()).some((item) => item.info.role === "assistant" && item.info.summary && item.info.finish === "stop")).toBe(false)
      } else {
        await waiting()
        await card.and(ui.page.locator("[data-state=succeeded]")).waitFor({ timeout: 35000 })
        const summaries = (await transcript()).filter((item) => item.info.role === "assistant" && item.info.summary)
        expect(summaries).toHaveLength(1)
        expect(summaries[0]?.parts.filter((part) => part.type === "text" && part.text === summary)).toHaveLength(1)
        if (scenario === "分块") {
          expect(chunks.size).toBeGreaterThan(1)
          for (const [chunk, count] of chunks) expect(count).toBe(chunk === limitedChunk ? 2 : 1)
        } else {
          expect(requestTimes).toHaveLength(6)
          expect(requestTimes.slice(1).every((time, index) => time - requestTimes[index]! >= 4900)).toBe(true)
        }
        if (scenario === "自动") {
          await ui.page.getByText(answer, { exact: true }).waitFor()
          expect(questions).toBe(2)
          expect(ui.sends()).toBe(1)
        }
      }
      expect(ui.errors).toEqual([])
    } finally {
      child.kill()
      const force = setTimeout(() => child.kill("SIGKILL"), 4000)
      model.stop(true)
      await Promise.race([
        Promise.allSettled([ui?.close(), browser?.close(), child.exited.finally(() => clearTimeout(force))]),
        Bun.sleep(5000),
      ])
      await rm(root, { recursive: true, force: true })
    }
  }, 90_000)
}

async function usingPort() {
  const reservation = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() })
  const port = reservation.port!
  await reservation.stop(true)
  return port
}

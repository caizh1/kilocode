import { expect, test } from "bun:test"
import { mkdir, mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { chromium } from "@playwright/test"
import { createChipMateClient } from "@chipmate/sdk/v2/client"
import { mountQa } from "../helpers/prompt-prediction-harness"

for (const cancel of [true, false]) test(cancel ? "从聊天界面取消限流等待" : "聊天工具执行一次，五次限流后继续回复", async () => {
  const root = await mkdtemp(join(tmpdir(), "chipmate-rate-limit-"))
  const directory = join(root, "workspace")
  await mkdir(directory)
  const file = join(directory, "result.txt")
  await Bun.$`git init -q ${directory}`
  const prompts = { write: "写入结果并汇报", cancel: "测试取消限流等待" }
  const ref = { providerID: "qa", modelID: "deepseek-v4-flash" }
  let requests = 0
  let cancelled = 0
  const model = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    const { messages } = await request.json() as { messages: { role: string; content: unknown }[] }
    const user = JSON.stringify(messages.findLast((item) => item.role === "user")?.content)
    if (user.includes(prompts.cancel)) {
      cancelled++
      return Response.json({ error: { code: "rate_limit_exceeded", message: "模型限流" } }, { status: 429 })
    }
    requests++
    if (requests > 1 && requests < 7) {
      return Response.json({ error: { code: "rate_limit_exceeded", message: "模型限流" } }, { status: 429 })
    }
    const delta = requests === 1
      ? { tool_calls: [{ index: 0, id: "call_write", type: "function", function: {
        name: "write", arguments: JSON.stringify({ filePath: file, content: "已经写入\n" }),
      } }] }
      : { content: "限流恢复，写入完成。" }
    const frame = (value: unknown, finish_reason: string | null) => `data: ${JSON.stringify({
      id: "qa", object: "chat.completion.chunk", choices: [{ index: 0, delta: value, finish_reason }],
    })}\n\n`
    return new Response(frame(delta, null) + frame({}, requests === 1 ? "tool_calls" : "stop") + "data: [DONE]\n\n", {
      headers: { "content-type": "text/event-stream" },
    })
  } })
  const reservation = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() })
  const port = reservation.port!
  reservation.stop(true)
  const config = {
    model: `${ref.providerID}/${ref.modelID}`,
    agent: { build: { model: `${ref.providerID}/${ref.modelID}` } },
    permission: "allow",
    formatter: false,
    lsp: false,
    indexing: { enabled: false },
    enabled_providers: [ref.providerID],
    provider: { [ref.providerID]: { name: "测试模型", npm: "@ai-sdk/openai-compatible",
      options: { baseURL: model.url.origin + "/v1", apiKey: "qa-placeholder" },
      models: { [ref.modelID]: { name: "测试模型", limit: { context: 128000, output: 8192 } } },
    } },
  }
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
  try {
    await until(async () => {
      if (child.exitCode !== null) throw new Error(await diagnostics)
      return fetch(`${baseUrl}/global/health`).then((result) => result.ok, () => false)
    })
    browser = await chromium.launch({ headless: true })
    const { data: session } = await client.session.create({ title: "限流重试界面验收" }, { throwOnError: true })
    const sid = session.id
    ui = await mountQa(browser, client, directory, sid, ref, () => {}, { history: true, chatRetry: true })
    const input = ui.page.locator("textarea.prompt-input")
    const indicator = ui.page.locator(".working-indicator-retry")
    await input.fill(cancel ? prompts.cancel : prompts.write)
    await input.press("Enter")
    if (cancel) {
      await until(async () => {
        const { data } = await client.session.status()
        return data?.[sid]?.type === "retry"
      })
      await indicator.locator(".working-retry-countdown").waitFor({ state: "visible", timeout: 3500 })
      await indicator.locator(".working-cancel").click()
      await indicator.waitFor({ state: "hidden" })
      await until(async () => {
        const { data } = await client.session.messages({ sessionID: sid })
        return Boolean(data?.some((item) => item.info.role === "assistant" && item.info.error?.name === "MessageAbortedError"))
      })
      await Bun.sleep(5100)
      expect(cancelled).toBe(1)
      expect(ui.sends()).toBe(1)
      expect(ui.errors).toEqual([])
      return
    }
    await indicator.getByText("第 5 次重试", { exact: true }).waitFor({ state: "visible", timeout: 30_000 })
    await ui.page.getByText("限流恢复，写入完成。", { exact: true }).waitFor({ state: "visible" })
    await indicator.waitFor({ state: "hidden" })
    expect(ui.sends()).toBe(1)
    expect(requests).toBe(7)
    expect(await Bun.file(file).text()).toBe("已经写入\n")
    const { data: transcript } = await client.session.messages({ sessionID: sid }, { throwOnError: true })
    expect(transcript.filter((item) => item.info.role === "user")).toHaveLength(1)
    expect(transcript.flatMap((item) => item.parts).filter((part) => part.type === "tool" && part.tool === "write")).toHaveLength(1)
    expect(ui.errors).toEqual([])
  } finally {
    // 先结束源码服务，释放消息流，再回收浏览器与本地模型连接。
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

async function until(check: () => Promise<boolean>) {
  const deadline = Date.now() + 15_000
  while (Date.now() < deadline) {
    if (await check()) return
    await Bun.sleep(30)
  }
  throw new Error("等待聊天验收状态超时")
}

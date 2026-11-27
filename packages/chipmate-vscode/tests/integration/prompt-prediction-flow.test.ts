import { predictionDispatch } from "../helpers/prompt-prediction-dispatch"
import { mountQa } from "../helpers/prompt-prediction-harness"
import { expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { basename, dirname, join, resolve } from "node:path"
import { build } from "esbuild"
import { solidPlugin } from "esbuild-plugin-solid"
import { chromium } from "@playwright/test"
import { createChipMateClient } from "@chipmate/sdk/v2/client"
import { ChipMateProvider } from "../../src/ChipMateProvider"
import { PromptPredictions } from "../../src/chipmate-provider/prompt-prediction"
import { mapSSEEventToWebviewMessage } from "../../src/chipmate-provider-utils"
import { create as createID } from "../../../opencode/src/id/id"

// 模型在 HTTP 边界替代，其余经过源码后端、SDK、宿主和真实输入框。
test.each(["主会话", "侧边会话"])("%s 回复完成后显示预测，Tab 只填当前草稿", async (surface) => {
  const directory = await mkdtemp(join(tmpdir(), "chipmate-prediction-"))
  const root = resolve(import.meta.dir, "../..")
  const requests: Record<string, unknown>[] = []
  let failPrediction = false
  let waiting: { entered: PromiseWithResolvers<void>; release: PromiseWithResolvers<void> } | undefined
  const model = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const body = (await request.json()) as Record<string, unknown>
      requests.push(body)
      const predicting = request.headers.get("x-chipmate-feature") === "prompt-prediction"
      if (predicting && failPrediction) {
        failPrediction = false
        return Response.json({ message: "模型请求失败" }, { status: 502 })
      }
      if (predicting && waiting) {
        waiting.entered.resolve()
        await waiting.release.promise
      }
      const text = predicting
        ? JSON.stringify({ suggestion: "请验证这个修改在长对话中的表现。" })
        : "问题已定位，可以继续验证修改。"
      const chunk = {
        id: "qa",
        object: "chat.completion.chunk",
        created: 1,
        model: "qa-model",
        choices: [{ index: 0, delta: { content: text }, finish_reason: null }],
      }
      const finish = {
        ...chunk,
        choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
        usage: { prompt_tokens: 30, completion_tokens: 12, total_tokens: 42 },
      }
      return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: ${JSON.stringify(finish)}\n\ndata: [DONE]\n\n`, {
        headers: { "content-type": "text/event-stream" },
      })
    },
  })
  const reservation = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() })
  const port = reservation.port!
  reservation.stop(true)
  const config = {
    model: "qa/qa-model",
    formatter: false,
    lsp: false,
    provider: {
      qa: {
        name: "测试模型",
        npm: "@ai-sdk/openai-compatible",
        options: { baseURL: model.url.origin + "/v1", apiKey: "qa-placeholder" },
        models: {
          "qa-model": {
            name: "测试模型",
            limit: { context: 128000, output: 8192 },
            variants: { none: { thinking: { type: "disabled" } } },
          },
        },
      },
    },
  }

  const child = Bun.spawn(["bun", "run", "dev", "--", "serve", "--port", String(port)], {
    cwd: resolve(root, "../.."),
    env: {
      ...process.env,
      XDG_DATA_HOME: join(directory, "data"),
      XDG_CONFIG_HOME: join(directory, "config"),
      CHIPMATE_CONFIG_CONTENT: JSON.stringify(config),
      CHIPMATE_SERVER_PASSWORD: "",
    },
    stdout: "pipe",
    stderr: "pipe",
    windowsHide: true,
  })
  const logs = Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()])
  const baseUrl = `http://127.0.0.1:${port}`
  const client = createChipMateClient({ baseUrl, directory })
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined
  let web: ReturnType<typeof Bun.serve> | undefined
  let closing = false
  let events: Promise<void> | undefined
  let predictions: PromptPredictions | undefined
  try {
    let ready = false
    for (let i = 0; i < 200; i++) {
      try {
        ready = (await fetch(baseUrl + "/global/health")).ok
      } catch {
        ready = false
      }
      if (ready) break
      if (child.exitCode !== null) throw new Error((await logs).join("\n"))
      await Bun.sleep(100)
    }
    expect(ready).toBe(true)
    const { data: session } = await client.session.create({ title: "预测闭环验证" }, { throwOnError: true })
    expect(session?.id).toBeTruthy()
    const sid = session!.id
    const solid = dirname(Bun.resolveSync("solid-js/package.json", root))
    const bundle = await build({
      entryPoints: [join(root, "tests/fixtures/prompt-prediction.tsx")],
      outdir: "out",
      bundle: true,
      write: false,
      platform: "browser",
      loader: { ".svg": "dataurl", ".ttf": "dataurl", ".woff": "dataurl", ".woff2": "dataurl" },
      plugins: [
        {
          name: "统一响应式运行时",
          setup(ctx) {
            ctx.onResolve({ filter: /\?worker&url$/ }, (args) => ({ path: args.path, namespace: "qa-worker" }))
            ctx.onLoad({ filter: /.*/, namespace: "qa-worker" }, () => ({
              contents: 'export default "data:text/javascript,"',
              loader: "js",
            }))
            const aliases: Record<string, string> = {
              "solid-js": join(solid, "dist/solid.js"),
              "solid-js/web": join(solid, "web/dist/web.js"),
              "solid-js/store": join(solid, "store/dist/store.js"),
            }
            ctx.onResolve({ filter: /^solid-js(\/web|\/store)?$/ }, (args) =>
              aliases[args.path] ? { path: aliases[args.path] } : undefined,
            )
          },
        },
        solidPlugin(),
      ],
      logLevel: "silent",
    })
    const assets = new Map(bundle.outputFiles.map((file) => [basename(file.path), file.contents]))
    web = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request) {
        const path = new URL(request.url).pathname
        if (path === "/")
          return new Response(
            '<html lang="zh"><meta charset="utf-8"><link rel="stylesheet" href="/prompt-prediction.css"><div id="root"></div><script src="/prompt-prediction.js"></script></html>',
            { headers: { "content-type": "text/html" } },
          )
        return new Response(assets.get(path.slice(1)), {
          headers: { "content-type": path.endsWith(".js") ? "text/javascript" : "text/css" },
        })
      },
    })
    browser = await chromium.launch({ headless: true })
    const page = await browser.newPage({ viewport: { width: 420, height: 900 } })
    const errors: string[] = []
    page.on("pageerror", (error) => errors.push(error.stack ?? error.message))
    const post = async (message: any) => {
      incoming?.push(message.type + (message.type === "sessionError" ? JSON.stringify(message.error) : ""))
      if (!page.isClosed()) await page.evaluate((value) => window.postMessage(value, "*"), message)
    }
    predictions = new PromptPredictions({
      allowed: () => true,
      client: () => client,
      directory: () => directory,
      post: (message) => {
        void post(message)
      },
    })
    const messages: string[] = []
    const incoming: string[] = []
    const receivePrediction = predictionDispatch(predictions, client, directory, (value) => {
      void post(value)
    })
    let sends = 0
    let shown: number | undefined
    await page.exposeFunction("hostPost", async (message: any) => {
      messages.push(message.type)
      if (["requestPromptPrediction", "cancelPromptPrediction", "promptPredictionShown"].includes(message.type)) {
        if (message.type === "promptPredictionShown") shown = message.elapsedMs
        await receivePrediction(message)
      }
      if (message.type === "requestAgents") {
        await post({ type: "ready", workspaceDirectory: directory })
        await post({
          type: "agentsLoaded",
          defaultAgent: "build",
          agents: [{ name: "build", mode: "primary", permission: [] }],
        })
      }
      if (message.type === "loadMessages") {
        const { data } = await client.session.messages({ sessionID: message.sessionID })
        await post({
          type: "messagesLoaded",
          sessionID: sid,
          mode: "replace",
          messages: (data ?? []).map((item) => ({
            ...item.info,
            parts: item.parts,
            createdAt: new Date(item.info.time.created).toISOString(),
          })),
        })
      }
      if (message.type === "sendMessage") {
        sends++
        await client.session.promptAsync(
          {
            sessionID: sid,
            model: { providerID: message.providerID, modelID: message.modelID },
            agent: "build",
            parts: [{ type: "text", text: message.text }],
          },
          { throwOnError: true },
        )
      }
    })
    await page.addInitScript(() => {
      ;(window as any).acquireVsCodeApi = () => ({
        postMessage: (message: unknown) => (window as any).hostPost(structuredClone(message)),
        getState: () => undefined,
        setState: () => {},
      })
    })
    const { stream } = await client.event.subscribe({}, { sseMaxRetryAttempts: 1 })
    events = (async () => {
      for await (const event of stream) {
        if (closing) break
        const mapped = [
          "message.updated",
          "message.removed",
          "message.part.updated",
          "message.part.removed",
          "session.created",
          "session.updated",
          "session.deleted",
        ].includes(event.type)
          ? (ChipMateProvider.prototype as any).mapSyncEventToWebviewMessage.call(
              Object.create(ChipMateProvider.prototype),
              event,
            )
          : mapSSEEventToWebviewMessage(event, sid)
        if (mapped) await post(mapped)
      }
    })()
    await page.goto(`${web.url.origin}/?session=${sid}`)
    const input = page.locator("textarea.prompt-input")
    await input.fill("请解释当前问题的原因")
    await input.press("Enter")
    try {
      await page.locator("[data-prediction-id]").waitFor({ state: "visible", timeout: 8000 })
    } catch (error) {
      console.log("闭环诊断", {
        errors,
        messages,
        incoming,
        sends,
        modelRequests: requests.length,
        input: await input.inputValue(),
      })
      throw error
    }
    expect(errors).toEqual([])
    expect(sends).toBe(1)
    const request = requests.find((body) => JSON.stringify(body.messages).includes("next_speaker"))!
    expect(request).toBeTruthy()
    expect(request.response_format).toEqual({ type: "json_object" })
    const payload = JSON.parse((request.messages as Array<{ content: string }>).at(-1)!.content)
    expect(payload.next_speaker).toBe("user")
    expect(payload.history).toEqual([
      { role: "user", content: "请解释当前问题的原因" },
      { role: "assistant", content: "问题已定位，可以继续验证修改。" },
    ])
    expect(request.thinking).toEqual({ type: "disabled" })
    for (const key of ["temperature", "max_tokens", "max_completion_tokens", "tools"])
      expect(request[key]).toBeUndefined()
    await input.press("Tab")
    expect(await input.inputValue()).toBe("请验证这个修改在长对话中的表现。")
    expect(sends).toBe(1)
    if (surface === "侧边会话") {
      await input.fill("主会话独立草稿")
      const { data: side } = await client.session.sideChat({ sessionID: sid, directory, operationID: crypto.randomUUID() }, { throwOnError: true })
      const ref = { providerID: "qa", modelID: "qa-model" }
      const sideView = await mountQa(browser, client, directory, side.id, ref, () => {}, { editor: side })
      try {
        const sideInput = sideView.page.locator("textarea.prompt-input")
        const ghost = sideView.page.locator("[data-prediction-id]")
        await sideView.page.locator(".side-chat-parent").waitFor()
        expect(await ghost.count()).toBe(0)
        await sideInput.fill("请只讨论侧聊里的缓存命中。")
        await sideInput.press("Enter")
        await ghost.waitFor({ state: "visible", timeout: 12000 })
        expect((await sideView.predicted).sessionID).toBe(side.id)
        const latest = requests.findLast(body => JSON.stringify(body.messages).includes("next_speaker"))!
        const context = JSON.parse((latest.messages as Array<{ content: string }>).at(-1)!.content)
        expect(context.history.at(-2)).toEqual({ role: "user", content: "请只讨论侧聊里的缓存命中。" })
        await sideInput.press("Tab")
        expect(await sideInput.inputValue()).toBe("请验证这个修改在长对话中的表现。")
        expect(await ghost.count()).toBe(0)
        expect(sideView.sends()).toBe(1)
        expect(await input.inputValue()).toBe("主会话独立草稿")
        expect(sends).toBe(1)
        expect(sideView.errors).toEqual([])
      } finally {
        await sideView.close()
      }
      return
    }
    await input.fill("请验证修改，并补充说明。")
    await input.press("Enter")
    await page.locator("[data-prediction-id]").waitFor({ state: "visible" })
    expect(sends).toBe(2)
    expect(shown).toBeDefined()
    await input.press("Escape")
    expect(await page.locator("[data-prediction-id]").count()).toBe(0)
    waiting = { entered: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() }
    await input.fill("请继续分析输入框行为")
    await input.press("Enter")
    await waiting.entered.promise
    await input.fill("我正在编辑自己的问题")
    waiting.release.resolve()
    await page.waitForFunction(() => !document.querySelector("[data-prediction-id]"))
    expect(await input.inputValue()).toBe("我正在编辑自己的问题")
    await input.fill("")
    await page.locator("[data-prediction-id]").waitFor({ state: "visible" })
    await input.dispatchEvent("compositionstart")
    expect(await page.locator("[data-prediction-id]").count()).toBe(0)
    await input.dispatchEvent("compositionend")
    await page.locator("[data-prediction-id]").waitFor({ state: "visible" })
    await page.setViewportSize({ width: 220, height: 800 })
    expect(await page.locator("[data-prediction-id]").isVisible()).toBe(true)
    const bounds = await page.locator("[data-prediction-id]").boundingBox()
    expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(221)
    await input.press("Escape")
    await input.fill("临时草稿")
    await input.fill("")
    expect(await page.locator("[data-prediction-id]").count()).toBe(0)
    const { data: seeded } = await client.session.create({ title: "基准入口验证" }, { throwOnError: true })
    const seededID = seeded!.id
    const created = Date.now() - 1000
    const userID = createID("msg", "ascending", created)
    const answerID = createID("msg", "ascending", created + 1)
    await client.chipmate.sessionImport.message(
      {
        id: userID,
        sessionID: seededID,
        timeCreated: created,
        data: { role: "user", time: { created }, agent: "build", model: { providerID: "qa", modelID: "qa-model" } },
      },
      { throwOnError: true },
    )
    await client.chipmate.sessionImport.part(
      {
        id: "prt_benchmark_user",
        messageID: userID,
        sessionID: seededID,
        data: { type: "text", text: "仅讨论，不发布。" },
      },
      { throwOnError: true },
    )
    await client.chipmate.sessionImport.message(
      {
        id: answerID,
        sessionID: seededID,
        timeCreated: created + 1,
        data: {
          role: "assistant",
          time: { created: created + 1, completed: created + 2 },
          parentID: userID,
          modelID: "qa-model",
          providerID: "qa",
          agent: "build",
          mode: "build",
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
        id: "prt_benchmark_answer",
        messageID: answerID,
        sessionID: seededID,
        data: { type: "text", text: "可以讨论验证步骤。" },
      },
      { throwOnError: true },
    )
    const displayed = Promise.withResolvers<number>()
    failPrediction = true
    const before = requests.length
    const qa = await mountQa(
      browser,
      client,
      directory,
      seededID,
      { providerID: "qa", modelID: "qa-model" },
      (value) => displayed.resolve(value),
      { history: true },
    )
    try {
      // 恢复历史模型的响应式对象也必须经过真实消息克隆边界。
      await qa.page.getByText("仅讨论，不发布。", { exact: true }).waitFor({ state: "visible" })
      await qa.page.getByText("可以讨论验证步骤。", { exact: true }).waitFor({ state: "visible" })
      const ghost = qa.page.locator("[data-prediction-id]")
      const draft = qa.page.locator("textarea.prompt-input")
      expect(await qa.predicted).toMatchObject({ sourceMessageID: answerID, failure: "failed", text: null })
      expect(requests).toHaveLength(before + 1)
      expect(await ghost.count()).toBe(0)
      const enable = (enabled: boolean) =>
        qa.post({
          type: "chatSettingsLoaded",
          settings: { shiftTabCyclesVariant: true, promptPredictionEnabled: enabled },
        })
      await draft.fill("恢复前保留的草稿")
      await enable(false)
      expect(requests).toHaveLength(before + 1)
      await enable(true)
      expect(await draft.inputValue()).toBe("恢复前保留的草稿")
      expect(await ghost.count()).toBe(0)
      await draft.fill("")
      await ghost.waitFor({ state: "visible", timeout: 8000 })
      expect(requests).toHaveLength(before + 2)
      await enable(false)
      await ghost.waitFor({ state: "hidden" })
      await enable(true)
      await ghost.waitFor({ state: "visible" })
      expect(requests).toHaveLength(before + 2)
      expect(qa.errors).toEqual([])
      await qa.page.locator("textarea.prompt-input").fill("请简短说明验证重点")
      await qa.page.locator("textarea.prompt-input").press("Enter")
      await qa.page.locator("[data-prediction-id]").waitFor({ state: "visible", timeout: 8000 })
      expect(await displayed.promise).toBeGreaterThan(0)
      expect(qa.errors).toEqual([])
      expect(JSON.stringify(requests.at(-1)?.messages)).toContain("仅讨论，不发布")
      expect(JSON.stringify(requests.at(-2)?.messages)).toContain("仅讨论，不发布")
    } finally {
      await qa.close()
    }
    const { data: snapshot } = await client.chipmate.colleagueSnapshot({ sessionID: seededID }, { throwOnError: true })
    const { data: copy } = await client.chipmate.colleagueImport({
      key: "8".repeat(64), snapshot,
    }, { throwOnError: true })
    const imported = await mountQa(browser, client, directory, copy.id, { providerID: "qa", modelID: "qa-model" },
      () => undefined, { history: true })
    try {
      await imported.page.getByText("仅讨论，不发布。", { exact: true }).waitFor({ state: "visible" })
      const ghost = imported.page.locator("[data-prediction-id]")
      await ghost.waitFor({ state: "visible", timeout: 8000 })
      expect(await ghost.textContent()).toBe("请验证这个修改在长对话中的表现。")
      const draft = imported.page.locator("textarea.prompt-input")
      expect(await draft.inputValue()).toBe("")
      await draft.press("Tab")
      expect(await draft.inputValue()).toBe("请验证这个修改在长对话中的表现。")
      expect(imported.sends()).toBe(0)
      expect(JSON.stringify(requests.at(-1)?.messages)).toContain("仅讨论，不发布")
      expect(imported.errors).toEqual([])
    } finally {
      await imported.close()
    }
  } finally {
    predictions?.dispose()
    closing = true
    child.kill()
    await events?.catch(() => {})
    await browser?.close()
    web?.stop(true)
    model.stop(true)
    await child.exited
    await logs
    await rm(directory, { recursive: true, force: true })
  }
}, 90000)

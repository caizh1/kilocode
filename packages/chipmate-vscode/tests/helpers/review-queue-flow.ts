import { expect, type Page } from "@playwright/test"
import type { ChipMateClient } from "@chipmate/sdk/v2/client"

const skip = "跳过本次审查"
const accept = "接受本次审查"
const ask = "请选择构建目标"
const read = "读取样本文件"
const next = "处理后续消息"
const mixed = "一起提出审查建议和构建问题"
const late = "汇总第二项并给出建议"
const tasks = [skip, accept, ask, read, next, mixed, late]
const question = "这个工作区里有多个构建目标。本次要构建哪个目标？"
const review = "审查未提交改动"

/** 固定模型回复，问题、权限、卡片和工具结果均来自真实会话。 */
export async function reviewQueueModel(messages: { role: string; content: unknown }[], file: string, showQuestion: Promise<void>) {
  const index = messages.findLastIndex((m) => m.role === "user" && tasks.some((t) => JSON.stringify(m.content).includes(t)))
  const task = tasks.find((t) => JSON.stringify(messages[index]?.content ?? "").includes(t))
  if (!task) throw new Error("未识别排队验收任务")
  const results = messages.slice(index + 1).filter((m) => m.role === "tool")
  function stream(delta: object, finish: string) {
    const frame = (delta: object, finish_reason: string | null) => "data: " + JSON.stringify({
      id: "review-queue", object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason }],
    }) + "\n\n"
    return new Response(frame(delta, null) + frame({}, finish) + "data: [DONE]\n\n", {
      headers: { "content-type": "text/event-stream" },
    })
  }
  function tool(name: string, args: object, index = 0) {
    return { index, id: "call_" + name, type: "function", function: { name, arguments: JSON.stringify(args) } }
  }
  if (task === next) return stream({ content: "后续消息已处理" }, "stop")
  if (results.length) {
    if (task === accept && results.some((result) => JSON.stringify(result.content).includes("User accepted"))) {
      return stream({ content: "已执行审查" }, "stop")
    }
    return stream({ content: "原任务已完成" }, "stop")
  }
  const suggestion = tool("suggest", { suggest: "建议审查本次改动", actions: [{ label: review, prompt: "/review uncommitted" }] })
  const request = tool("question", {
    questions: [{ header: "构建目标", question, options: [{ label: "核心", description: "构建核心工程" }] }],
  }, task === mixed ? 1 : 0)
  if (task === mixed) return stream({ tool_calls: [suggestion, request] }, "tool_calls")
  if (task === ask) {
    await showQuestion
    return stream({ tool_calls: [request] }, "tool_calls")
  }
  if (task === read) return stream({ tool_calls: [tool("read", { filePath: file })] }, "tool_calls")
  return stream({ content: "修改已汇总", tool_calls: [suggestion] }, "tool_calls")
}

export async function verifyReviewQueue(page: Page, client: ChipMateClient, sid: string, showQuestion: () => void) {
  const input = page.locator("textarea.prompt-input")
  const card = page.locator('[data-component="suggest-bar"]')
  const status = page.locator('[data-ui="qa-wait-reason"]')
  const options = page.locator('[data-component="question-dock"]')
  const approval = page.locator('[data-component="permission-shortcuts"]')
  const history = async () => (await client.session.messages({ sessionID: sid }, { throwOnError: true })).data
  const send = async (text: string) => {
    await input.fill(text)
    await input.press("Enter")
    await expect(input).toHaveValue("")
  }
  const answer = async () => {
    await options.getByRole("button", { name: /核心/ }).click()
    await options.getByRole("button", { name: "提交", exact: true }).click()
  }
  const tools = async (name: string) => (await history()).flatMap((m) => m.parts)
    .flatMap((p) => p.type === "tool" && p.tool === name && p.state.status === "completed" ? [p.state] : [])
  const replies = async (text: string) => (await history()).filter((m) => m.info.role === "assistant" &&
    m.info.finish === "stop" && m.parts.some((p) => p.type === "text" && p.text === text)).length

  await send(skip)
  await expect(card).toBeVisible()
  await expect(card).toContainText("发送新消息会跳过此建议")
  await send(next)
  await expect(card).toHaveCount(0)
  await expect.poll(() => replies("后续消息已处理")).toBe(1)
  expect((await tools("suggest"))[0]?.metadata?.dismissed).toBe(true)
  expect(await replies("原任务已完成")).toBe(0)

  await send(accept)
  await card.getByRole("button", { name: review }).click()
  await expect.poll(() => replies("已执行审查")).toBe(1)
  expect((await tools("suggest"))[1]?.metadata?.accepted).toMatchObject({ prompt: "/review uncommitted" })
  await expect(card).toHaveCount(0)

  await send(ask)
  await input.fill(next)
  showQuestion()
  await expect(options).toBeVisible()
  await expect(status).toContainText(question)
  await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))
  await expect(input).toBeFocused()
  await page.keyboard.press("Enter")
  await expect(input).toHaveValue("")
  await expect(status).toContainText("排队")
  const viewport = page.viewportSize()!
  await page.setViewportSize({ width: 320, height: viewport.height })
  await page.evaluate(() => { document.body.style.zoom = "1.25" })
  const bounds = await status.boundingBox()
  expect(bounds!.x).toBeGreaterThanOrEqual(0)
  expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(320)
  await expect(options).toBeVisible()
  for (const [theme, color] of [["vscode-light", "rgb(34, 34, 34)"], ["vscode-dark", "rgb(230, 230, 230)"]]) {
    await page.evaluate(([theme, color]) => {
      document.body.classList.remove("vscode-light", "vscode-dark")
      document.body.classList.add(theme)
      document.body.style.setProperty("--vscode-foreground", color)
    }, [theme, color])
    await expect(status).toHaveCSS("color", color)
    await expect(status).toContainText("排队")
  }
  await page.evaluate(() => document.body.style.removeProperty("--vscode-foreground"))
  await page.evaluate(() => { document.body.style.zoom = "" })
  await page.setViewportSize(viewport)
  expect(await replies("后续消息已处理")).toBe(1)
  await answer()
  await expect.poll(() => replies("后续消息已处理")).toBe(2)
  expect(await replies("原任务已完成")).toBe(1)
  expect((await tools("question"))[0]?.output).toContain("核心")
  await expect(status).toHaveCount(0)

  await send(read)
  await expect(approval).toBeVisible()
  await expect(status).toContainText("读取")
  await expect(status).toContainText("sample.txt")
  await send(next)
  await expect(status).toContainText("排队")
  await expect(approval).toBeVisible()
  expect(await tools("read")).toHaveLength(0)
  expect(await replies("后续消息已处理")).toBe(2)
  await approval.getByRole("button", { name: "允许一次", exact: true }).click()
  await expect.poll(() => replies("后续消息已处理")).toBe(3)
  expect(await replies("原任务已完成")).toBe(2)
  expect((await tools("read"))[0]?.output).toContain("复审用本地样本")
  await expect(status).toHaveCount(0)

  // 同一步的提问必须继续。第二条开始以前第三条已入队，第二条末尾的审查也应自动跳过。
  await send(mixed)
  await expect(card).toBeVisible()
  await expect(options).toBeVisible()
  await send(late)
  await expect(card).toHaveCount(0)
  await send(next)
  await expect.poll(async () => (await history()).filter((m) => m.info.role === "user" &&
    m.parts.some((p) => p.type === "text" && p.text === next)).length).toBe(4)
  await expect(status).toContainText(question)
  expect(await replies("后续消息已处理")).toBe(3)
  await answer()
  await expect.poll(() => replies("后续消息已处理")).toBe(4)
  expect(await replies("原任务已完成")).toBe(3)
  expect((await tools("suggest")).map((result) => result.metadata?.dismissed)).toEqual([true, false, true, true])
  expect(await replies("已执行审查")).toBe(1)
  await expect(status).toHaveCount(0)
  await expect(card).toHaveCount(0)
}

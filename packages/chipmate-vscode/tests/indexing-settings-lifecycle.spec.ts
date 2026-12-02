import { expect, test, type Page } from "@playwright/test"

const GLOBALS = "colorScheme:dark;theme:chipmate-vscode;vscodeTheme:dark-modern"
const STORY = `/iframe.html?id=settings--settings-panel&viewMode=story&globals=${GLOBALS}`

type Message = {
  type: string
  key?: string
  value?: unknown
  requestId?: string
  id?: string
  action?: string
  projects?: unknown[]
}

async function open(page: Page, firstConfig: "configLoaded" | "configUpdated" = "configLoaded", fromComposer = false) {
  await page.addInitScript(({ firstConfig, fromComposer }) => {
    const messages: Message[] = []
    Object.defineProperty(window, "__chipmateIndexingMessages", { configurable: true, value: messages })
    const send = (data: unknown) => window.dispatchEvent(new MessageEvent("message", { data }))
    const workspace = "/projects/" + "long-name-".repeat(12)
    let paused = false
    const storage = () => ({
      projects: [{
        workspace,
        root: workspace + "/.chipmate-v2/index/fixture",
        phase: paused ? "paused" : "ready",
        copied: 0, total: 0, code: paused ? 0 : 4 * 1024 ** 2, documents: 0,
        released: paused ? 4 * 1024 ** 2 : 0, used: 0, revision: paused ? 2 : 1,
      }],
    })
    const visible = () => localStorage.getItem("qa.indexing.showButton") !== "false"
    Object.defineProperty(window, "acquireVsCodeApi", {
      configurable: true,
      value: () => ({
        postMessage: (message: Message) => {
          messages.push(structuredClone(message))
          setTimeout(() => {
            if (message.type === "indexStorage.action") paused = message.action === "delete"
            if (message.type === "indexStorage.list" || message.type === "indexStorage.action") {
              send({ type: "indexStorage.response", id: message.id, data: storage() })
            }
            if (message.type === "requestConfig") {
              send({
                type: firstConfig,
                config: {
                  plugin: ["@chipmate/chipmate-indexing"],
                  indexing: {
                    enabled: false,
                    provider: "openai-compatible",
                    model: "fixture-model",
                    dimension: 1024,
                    vectorStore: "lancedb",
                    "openai-compatible": { baseUrl: "http://127.0.0.1:1234/v1/embeddings" },
                    documents: { enabled: false, paths: ["."] },
                  },
                },
                globalConfig: {
                  indexing: {
                    provider: "openai-compatible",
                    model: "fixture-model",
                    dimension: 1024,
                    vectorStore: "lancedb",
                    "openai-compatible": { baseUrl: "http://127.0.0.1:1234/v1/embeddings" },
                  },
                },
                projectConfig: { indexing: { enabled: false, documents: { enabled: false, paths: ["."] } } },
                settings: { maxCost: 0, languageCommitMessage: "sync" },
                features: { indexing: true, sandboxControls: false },
              })
            }
            if (message.type === "requestIndexingSettings") {
              send({
                type: "indexingSettingsLoaded",
                settings: { showButtonWhenDisabled: visible() },
              })
            }
            if (message.type === "requestChatSettings") {
              send({ type: "chatSettingsLoaded", settings: { shiftTabCyclesVariant: true } })
            }
            if (message.type === "requestThroughputSetting") {
              send({ type: "throughputSettingLoaded", visible: false })
            }
            if (message.type === "requestIndexingStatus") {
              send({
                type: "indexingStatusLoaded",
                status: {
                  state: "Complete",
                  message: "Index up-to-date.",
                  processedFiles: 8,
                  totalFiles: 8,
                  percent: 100,
                  pipelines: {
                    codeGraph: { state: "Complete", message: "Code Graph complete.", processedFiles: 8, totalFiles: 8 },
                    rag: { state: "Complete", message: "Code RAG complete.", processedFiles: 8, totalFiles: 8 },
                    documents: { state: "Disabled", message: "Document RAG disabled.", processedFiles: 0, totalFiles: 0 },
                  },
                },
              })
            }
            if (message.type === "requestChipmateServerSettings") {
              send({
                type: "chipmateServerSettingsLoaded",
                state: { baseUrl: "http://127.0.0.1:6001" },
                autoDownload: true,
              })
            }
          }, fromComposer && message.type === "requestConfig" ? 150 : 0)
        },
        getState: () => undefined,
        setState: () => {},
      }),
    })
  }, { firstConfig, fromComposer })
  const entry = fromComposer ? STORY.replace("settings--settings-panel", "settings--composer-indexing-entry") : STORY
  await page.goto(entry, { waitUntil: "load" })
  await page.waitForSelector("[data-ui='settings-shell']", { state: "visible" })
  if (!fromComposer) await navigate(page, "Indexing")
  await expect(page.getByRole("tabpanel", { name: "Indexing" })).toBeVisible()
}

async function navigate(page: Page, name: string) {
  const tab = page.getByRole("tab", { name, exact: true })
  if (await tab.isVisible()) {
    await tab.click()
    return
  }
  await page.getByRole("button", { name: /Current settings page:/ }).click()
  await page.getByRole("option", { name, exact: true }).click()
}

async function messages(page: Page) {
  return page.evaluate(() => (window as unknown as { __chipmateIndexingMessages: Message[] }).__chipmateIndexingMessages)
}

test("从对话框冷启动索引页，等待功能配置后仍选中索引", async ({ page }) => {
  await open(page, "configLoaded", true)
  const navigations = (await messages(page)).filter((item) => item.type === "settingsTabChanged")
  expect(navigations).not.toContainEqual(expect.objectContaining({ tab: "models" }))
  expect(navigations).not.toContainEqual(expect.objectContaining({ tab: "providers" }))
})

test("首次收到完整配置更新后，宿主就绪不会重复读取配置", async ({ page }) => {
  await open(page, "configUpdated")
  const reads = async () => (await messages(page)).filter((item) => item.type === "requestConfig").length
  const before = await reads()
  expect(before).toBeGreaterThan(0)
  await page.evaluate(() => {
    window.dispatchEvent(new MessageEvent("message", { data: { type: "extensionDataReady" } }))
  })
  expect(await reads()).toBe(before)
})

async function clear(page: Page) {
  await page.evaluate(() => {
    ;(window as unknown as { __chipmateIndexingMessages: Message[] }).__chipmateIndexingMessages.length = 0
  })
}

function switchFor(page: Page, title: string) {
  return page.locator('[data-slot="settings-row"]', { hasText: title }).getByRole("switch")
}

function clickSwitch(page: Page, title: string) {
  return page.locator('[data-slot="settings-row"]', { hasText: title }).locator('[data-slot="switch-control"]').click()
}

test("indexing setting save reports failure, supports retry, and survives webview reload", async ({ page }) => {
  await open(page)
  const toggle = switchFor(page, "Show button when indexing is off")
  await expect(toggle).toBeChecked()

  await clear(page)
  await clickSwitch(page, "Show button when indexing is off")
  await page.getByRole("button", { name: "Save", exact: true }).click()
  await expect
    .poll(async () => (await messages(page)).filter((item) => item.type === "updateSetting").length)
    .toBe(1)
  const failed = (await messages(page)).find((item) => item.type === "updateSetting")!
  expect(failed).toMatchObject({
    key: "indexing.showButtonWhenDisabled",
    value: false,
  })
  expect((await messages(page)).some((item) => item.type === "updateConfig")).toBe(false)

  await page.evaluate((requestId) => {
    window.dispatchEvent(
      new MessageEvent("message", {
        data: {
          type: "settingUpdateFailed",
          key: "indexing.showButtonWhenDisabled",
          requestId,
          message: "Configuration chipmate.v2.indexing.showButtonWhenDisabled is not registered.",
        },
      }),
    )
  }, failed.requestId)
  await expect(page.getByText("Couldn't save settings:", { exact: false })).toBeVisible()
  await expect(page.getByText("Unsaved changes", { exact: true })).toBeVisible()

  await clear(page)
  await page.getByRole("button", { name: "Save", exact: true }).click()
  await expect
    .poll(async () => (await messages(page)).filter((item) => item.type === "updateSetting").length)
    .toBe(1)
  const retried = (await messages(page)).find((item) => item.type === "updateSetting")!
  await page.evaluate((requestId) => {
    localStorage.setItem("qa.indexing.showButton", "false")
    window.dispatchEvent(
      new MessageEvent("message", {
        data: {
          type: "settingUpdated",
          key: "indexing.showButtonWhenDisabled",
          value: false,
          requestId,
        },
      }),
    )
  }, retried.requestId)
  await expect(page.getByText("Unsaved changes", { exact: true })).toHaveCount(0)

  await page.reload({ waitUntil: "load" })
  await page.waitForSelector("[data-ui='settings-shell']", { state: "visible" })
  await navigate(page, "Indexing")
  await expect(switchFor(page, "Show button when indexing is off")).not.toBeChecked()
})

test("page and indexing-scope switches never emit an indexing mutation", async ({ page }) => {
  await open(page)
  await expect(page.getByText("Code Graph", { exact: true })).toHaveCount(0)
  await expect(page.getByText("Code RAG", { exact: true })).toBeVisible()
  await clear(page)

  await page.getByRole("button", { name: "Global", exact: true }).click()
  await page.getByRole("button", { name: "Local", exact: true }).click()
  await navigate(page, "Display")
  await navigate(page, "Commit Message")
  await navigate(page, "Indexing")
  await page.waitForTimeout(800)

  const mutations = (await messages(page)).filter((item) =>
    ["updateConfig", "updateSetting", "rebuildDocumentRag"].includes(item.type),
  )
  expect(mutations).toEqual([])
})

test("saving an unrelated display setting never emits an indexing mutation", async ({ page }) => {
  await open(page)
  await navigate(page, "Display")
  await clear(page)

  await clickSwitch(page, "Show Response Performance")
  await page.getByRole("button", { name: "Save", exact: true }).click()
  await expect.poll(async () => (await messages(page)).filter((item) => item.type === "updateSetting").length).toBe(1)

  const sent = await messages(page)
  expect(sent.filter((item) => item.type === "updateSetting")).toEqual([
    expect.objectContaining({
      key: "showTokenThroughput",
      value: true,
    }),
  ])
  expect(sent.filter((item) => ["updateConfig", "rebuildDocumentRag"].includes(item.type))).toEqual([])
})

test("project enablement save emits one scoped config write and no duplicate settings write", async ({ page }) => {
  await open(page)
  await clear(page)

  await clickSwitch(page, "Enable for this project")
  await page.getByRole("button", { name: "Save", exact: true }).click()
  await expect.poll(async () => (await messages(page)).filter((item) => item.type === "updateConfig").length).toBe(1)
  const updates = (await messages(page)).filter((item) => item.type === "updateConfig")
  expect(updates).toHaveLength(1)
  expect(updates[0]).toMatchObject({
    config: {},
    projectConfig: { indexing: { enabled: true } },
  })
  expect((await messages(page)).some((item) => item.type === "updateSetting")).toBe(false)
})


test("manages storage in a narrow settings window and shows the paused project after deletion", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 720 })
  await open(page)
  await page.getByRole("button", { name: "Manage storage", exact: true }).click()
  const dialog = page.getByRole("alertdialog", { name: "Index storage" })
  await expect(dialog).toBeVisible()
  const row = dialog.getByRole("checkbox")
  await row.focus()
  await page.keyboard.press("Space")
  await expect(row).toBeChecked()
  const overflow = await dialog.locator(".index-storage").evaluate((element) => element.scrollWidth > element.clientWidth)
  expect(overflow).toBe(false)
  await dialog.getByRole("button", { name: "Delete selected (1)" }).click()
  await expect(dialog.getByText("Automatic indexing paused", { exact: false })).toBeVisible()
  await expect(dialog.getByRole("button", { name: "Enable indexing" })).toBeVisible()
  const requests = (await messages(page)).filter((message) => message.type === "indexStorage.action")
  expect(requests).toEqual([expect.objectContaining({
    action: "delete",
    projects: [expect.objectContaining({ revision: 1 })],
  })])
})

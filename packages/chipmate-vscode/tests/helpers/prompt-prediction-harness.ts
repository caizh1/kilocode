import { predictionDispatch } from "./prompt-prediction-dispatch"
import { dirname, join, resolve, basename } from "node:path"
import { build } from "esbuild"
import { solidPlugin } from "esbuild-plugin-solid"
import type { Browser } from "@playwright/test"
import type { ChipMateClient, Session } from "@chipmate/sdk/v2/client"
import { ChipMateProvider } from "../../src/ChipMateProvider"
import { PromptPredictions } from "../../src/chipmate-provider/prompt-prediction"
import { MessageConfirmation, mapSSEEventToWebviewMessage, sessionToWebview } from "../../src/chipmate-provider-utils"
import { SessionAbort } from "../../src/chipmate-provider/abort"
import { SessionSurfaceCoordinator } from "../../src/services/session-surface/coordinator"

export async function mountQa(
  suppliedBrowser: Browser,
  client: ChipMateClient,
  directory: string,
  sid: string,
  ref: { providerID: string; modelID: string },
  onShown: (ms: number) => void,
  options: { history?: boolean; chatRetry?: boolean; editor?: Session } = {},
) {
  const root = resolve(import.meta.dir, "../..")
  const abort = new AbortController()
  const completed = Promise.withResolvers<void>()
  const predicted = Promise.withResolvers<import("../../src/shared/prompt-prediction").PredictionResult>()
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
  const web = Bun.serve({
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
  const browser = suppliedBrowser
  const page = await browser.newPage({ viewport: { width: 420, height: 900 } })
  const errors: string[] = []
  page.on("pageerror", (error) => errors.push(error.stack ?? error.message))
  const post = async (message: any) => {
    incoming?.push(message.type + (message.type === "sessionError" ? JSON.stringify(message.error) : ""))
    if (message.type === "promptPredictionResult") predicted.resolve(message)
    if (!page.isClosed()) await page.evaluate((value) => window.postMessage(value, "*"), message)
  }
  const editor = options.editor
  const key = { kind: "session", id: sid } as const
  const editorHost = editor && Object.assign(Object.create(ChipMateProvider.prototype), {
    currentSession: editor,
    opts: { surface: { kind: "main-editor", id: "main:qa", coordinator: { keyForSurface: () => key } } },
  })
  const predictions = new PromptPredictions({
    allowed: (sessionID) => !editorHost || editorHost.canPredictPrompt(sessionID),
    client: () => client,
    directory: () => directory,
    post: (message) => {
      void post(message)
    },
  })
  const messages: string[] = []
  const incoming: string[] = []
  const aborts = new SessionAbort()
  const coordinator = options.chatRetry
    ? new SessionSurfaceCoordinator({ globalStorageUri: { fsPath: join(dirname(directory), "extension-storage") } } as never)
    : undefined
  // 只替代 VS Code 窗口和工作区上下文，发送及停止使用真实扩展处理器。
  const host = options.chatRetry ? Object.assign(Object.create(ChipMateProvider.prototype), {
    opts: {},
    connectionService: { getClient: () => client, recordMessageSessionId: () => {}, sessionSurfaces: coordinator },
    confirmations: new MessageConfirmation(),
    checkpoints: { get: async () => {} },
    requirements: { assertAgentRequirements: async () => {} },
    sandboxTransitions: new Map(),
    retryAbortControllers: new Map(),
    sessionStatusMap: new Map(),
    streams: { flush: () => {} },
    aborts,
    resolveSession: async () => ({ sid, dir: directory }),
    getWorkspaceDirectory: () => directory,
    gatherEditorContext: async () => undefined,
    postMessage: (value: unknown) => { void post(value) },
  }) : undefined
  const receivePrediction = predictionDispatch(predictions, client, directory, (value) => {
    void post(value)
  })
  let sends = 0
  let shown: number | undefined
  await page.exposeFunction("hostPost", async (message: any) => {
    messages.push(message.type)
    if (["requestPromptPrediction", "cancelPromptPrediction", "promptPredictionShown"].includes(message.type)) {
      if (message.type === "promptPredictionShown") {
        shown = message.elapsedMs
        onShown(message.elapsedMs)
      }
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
      if (host) {
        await host.handleSendMessage(message.text, message.messageID, sid, undefined, ref.providerID, ref.modelID, "build")
        return
      }
      await client.session.promptAsync(
        {
          sessionID: sid,
          model: { providerID: ref.providerID, modelID: ref.modelID },
          agent: "build",
          parts: [{ type: "text", text: message.text }],
        },
        { throwOnError: true },
      )
    }
    if (message.type === "abort" && host) await host.handleAbort(message.sessionID)
    if (message.type === "stopSubmission" && host) await host.handleStopSubmission(message)
  })
  await page.addInitScript(() => {
    ;(window as any).acquireVsCodeApi = () => ({
      postMessage: (message: unknown) => (window as any).hostPost(structuredClone(message)),
      getState: () => undefined,
      setState: () => {},
    })
  })
  const { stream } = await client.event.subscribe({}, { sseMaxRetryAttempts: 1 })
  const events = (async () => {
    for await (const event of stream) {
      if (abort.signal.aborted) break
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
      const scope =
        mapped &&
        ("sessionID" in mapped
          ? mapped.sessionID
          : "message" in mapped
            ? mapped.message.sessionID
            : "session" in mapped
              ? mapped.session.id
              : undefined)
      if (scope && scope !== sid) continue
      if (host && mapped?.type === "sessionStatus") aborts.observe(sid, mapped.status, directory)
      if (mapped?.type === "sessionTurnClosed" && mapped.reason === "completed") completed.resolve()
      if (mapped) await post(mapped)
    }
  })()
  await page.goto(
    `${web.url.origin}/?${new URLSearchParams({ session: sid, ...(editor ? { editor: "true" } : {}), provider: ref.providerID, model: ref.modelID, benchmark: options.history ? "false" : "true", history: String(options.history ?? false), ...(options.chatRetry ? { enabled: "false" } : {}) })}`,
  )

  if (editor) {
    await post({ type: "sessionSurface.bootstrap", kind: "main-editor", surfaceId: "main:qa", pinnedKey: key })
    await post({ type: "sessionCreated", session: sessionToWebview(editor), activate: true })
  }

  return {
    page,
    errors,
    completed: completed.promise,
    predicted: predicted.promise,
    sends: () => sends,
    post,
    close: async () => {
      predictions.dispose()
      coordinator?.dispose()
      abort.abort()
      try {
        await page.close()
      } finally {
        web.stop(true)
        // 页面关闭后不再消费事件，避免 SSE 的退避等待拖住验收清理。
        await Promise.race([events.catch(() => {}), Bun.sleep(1000)])
      }
    },
  }
}

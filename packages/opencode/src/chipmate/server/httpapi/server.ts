import { prAutopilotHandlers } from "./handlers/pr-autopilot"
import { scheduledTaskHandlers } from "./handlers/scheduled-task"
import * as TurnChanges from "@/chipmate/turn-changes/runtime"
import { turnChangesHandlers } from "./handlers/turn-changes"
import { Layer } from "effect"
import { FetchHttpClient, HttpMiddleware, HttpRouter, HttpServer } from "effect/unstable/http"
import { CorsConfig, isAllowedCorsOrigin, type CorsOptions } from "@opencode-ai/server/cors"
import { compressionLayer } from "@/server/routes/instance/httpapi/middleware/compression"
import { corsVaryFix } from "@/server/routes/instance/httpapi/middleware/cors-vary"
import { errorLayer } from "@/server/routes/instance/httpapi/middleware/error"
import { fenceLayer } from "@/server/routes/instance/httpapi/middleware/fence"
import * as AnacondaDesktop from "@/chipmate/anaconda-desktop/service"
import { EffectFlock } from "@opencode-ai/core/util/effect-flock"
import { AppNodeBuilderV1 } from "@/effect/app-node-builder-v1" // chipmate_change - defaultLayer aliases are gone

import { ChipMateViewers } from "@/chipmate/presence/service" // chipmate_change
import { agentBuilderHandlers } from "./handlers/agent-builder"
import { anacondaDesktopHandlers } from "./handlers/anaconda-desktop"
import { backgroundProcessHandlers } from "./handlers/background-process"
import { branchNameHandlers } from "./handlers/branch-name"
import { commitMessageHandlers } from "./handlers/commit-message"
import { configConsoleHandlers } from "./handlers/config-console"
import { designDocHandlers } from "./handlers/design-doc"
import { promptPredictionHandlers } from "./handlers/prompt-prediction"
import { enhancePromptHandlers } from "./handlers/enhance-prompt"
import { indexingHandlers } from "./handlers/indexing"
import { instanceReloadHandlers } from "./handlers/instance-reload"
import { interactiveTerminalHandlers } from "./handlers/interactive-terminal"
import { chipmateGatewayHandlers } from "./handlers/chipmate-gateway"
import { chipmateHandlers } from "./handlers/chipmate"
import { memoryHandlers } from "./handlers/memory"
import { networkHandlers } from "./handlers/network"
import { patentRadarHandlers } from "./handlers/patent-radar"
import { remoteHandlers } from "./handlers/remote"
import { sandboxHandlers } from "./handlers/sandbox"
import { sessionImportHandlers } from "./handlers/session-import"
import { suggestionHandlers } from "./handlers/suggestion"
import { telemetryHandlers } from "./handlers/telemetry"

export const provide = Layer.provide([
  agentBuilderHandlers,
  scheduledTaskHandlers,
  prAutopilotHandlers,
  anacondaDesktopHandlers.pipe(Layer.provide(AnacondaDesktop.liveLayer)),
  backgroundProcessHandlers,
  branchNameHandlers,
  turnChangesHandlers.pipe(Layer.provide(AppNodeBuilderV1.build(TurnChanges.node))),
  commitMessageHandlers,
  configConsoleHandlers,
  designDocHandlers,
  enhancePromptHandlers,
  promptPredictionHandlers,
  indexingHandlers,
  instanceReloadHandlers,
  interactiveTerminalHandlers,
  chipmateGatewayHandlers,
  chipmateHandlers,
  memoryHandlers,
  networkHandlers,
  patentRadarHandlers,
  remoteHandlers,
  sandboxHandlers,
  sessionImportHandlers,
  suggestionHandlers,
  telemetryHandlers,
])

export function provideListener(opts?: CorsOptions) {
  const cors = HttpRouter.middleware(
    HttpMiddleware.cors({
      allowedOrigins: (origin) => isAllowedCorsOrigin(origin, opts),
      maxAge: 86_400,
    }),
    { global: true },
  )
  return Layer.provide([
    errorLayer,
    compressionLayer,
    corsVaryFix,
    fenceLayer,
    cors,
    ChipMateViewers.defaultLayer, // chipmate_change
    AppNodeBuilderV1.build(EffectFlock.node),
    FetchHttpClient.layer,
    HttpServer.layerServices,
    Layer.succeed(CorsConfig)(opts),
  ])
}

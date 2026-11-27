import path from "node:path"
import {
  GatewayError,
  SessionImportValidationError,
  fetchCloudSession,
  fetchCloudSessionForImport,
  fetchChipMateImageModels,
  fetchChipMateTranscriptionModels,
  getCloudSessions,
  getOrganizationId,
  getToken,
  normalizeClawStatus,
  prepareSessionImport,
} from "@chipmate/chipmate-gateway"
import {
  HEADER_FEATURE,
  HEADER_ORGANIZATIONID,
  CHIPMATE_API_BASE,
  CHIPMATE_CHAT_URL,
  CHIPMATE_EVENT_SERVICE_URL,
  clearModesCache,
  fetchBalance,
  fetchChipMateNotifications,
  fetchChipMatePassState,
  fetchOrganizationModes,
  fetchProfile,
} from "@chipmate/chipmate-gateway"
import { DIRECT_FIM_ENV, requestMistralFim, resolveFimTarget } from "@chipmate/chipmate-gateway/fim"
import { DIRECT_EDIT_ENV, extractFencedBody, resolveEditTarget } from "@chipmate/chipmate-gateway/edit"
import { buildMercuryEditPrompt } from "@chipmate/chipmate-gateway/edit-prompt"
import { buildChipMateHeaders } from "@chipmate/chipmate-gateway"
import { Cause, Effect, Result, Schema } from "effect"
import * as Stream from "effect/Stream"
import { HttpServerRequest, HttpServerResponse } from "effect/unstable/http"
import { HttpApiBuilder, HttpApiError } from "effect/unstable/httpapi"
import * as Log from "@opencode-ai/core/util/log"
import { Flag } from "@opencode-ai/core/flag/flag"
import { Database } from "@opencode-ai/core/database/database"
import type { DeepMutable } from "@opencode-ai/core/schema"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import { providerCredentialOriginMatches } from "@opencode-ai/core/chipmate/provider-auth"
import { ChipMateConfig } from "@/chipmate/config/config"
import { readConsistentProviderState } from "@/chipmate/provider/config-transaction"
import { Auth } from "@/auth"
import { WorkspaceRef } from "@/effect/instance-ref"
import { EventV2Bridge } from "@/event-v2-bridge"
import { Identifier } from "@/id/id"
import { Instance } from "@/chipmate/instance"
import { InstanceStore } from "@/project/instance-store"
import { ModelCache } from "@/provider/model-cache"
import { Provider } from "@/provider/provider"
import { InstanceHttpApi } from "@/server/routes/instance/httpapi/api"
import { MessageTable, PartTable } from "@opencode-ai/core/session/sql"
import { Session } from "@/session/session"
import { Storage } from "@/storage/storage"
import { AudioTranscriptionsBody, ClawStatus, CloudSessionImportError, EditBody, FimBody, QwenFimBody } from "../groups/chipmate-gateway"
import { baseKey } from "../../../session-portability/cumulative-diff"
import { extractSessionDiffs, restoreSessionDiffs } from "../../../session-portability/session-diff-restore"

const FIM_TIMEOUT_MS = 30_000
const OPENAI_COMPATIBLE = "@ai-sdk/openai-compatible"
const log = Log.create({ service: "chipmate-gateway" })

function jsonError(error: string, status: number) {
  return HttpServerResponse.jsonUnsafe({ error }, { status })
}

function logError(route: string, err: unknown) {
  log.error("unhandled error", { route, err })
}

function completionURL(url: string): string | undefined {
  const value = url.trim().replace(/\/+$/, "")
  if (!value) return undefined
  if (value.endsWith("/completions")) return value
  return `${value}/completions`
}

function configHeaders(value: unknown): Record<string, string> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {}
  return Object.fromEntries(
    Object.entries(value).filter((item): item is [string, string] => typeof item[1] === "string"),
  )
}

function completionText(value: unknown): string | undefined {
  if (!value || typeof value !== "object") return undefined
  const choices = (value as { choices?: unknown }).choices
  if (!Array.isArray(choices)) return undefined
  const first = choices[0]
  if (!first || typeof first !== "object") return undefined
  const text = (first as { text?: unknown }).text
  return typeof text === "string" && text ? text : undefined
}

export const chipmateGatewayHandlers = HttpApiBuilder.group(InstanceHttpApi, "gateway", (handlers) =>
  Effect.gen(function* () {
    const auth = yield* Auth.Service
    const store = yield* InstanceStore.Service
    const cache = yield* ModelCache.Service
    const providers = yield* Provider.Service
    const events = yield* EventV2Bridge.Service
    const database = yield* Database.Service
    const storage = yield* Storage.Service

    const profile = Effect.fn("ChipMateGatewayHttpApi.profile")(function* () {
      const info = yield* auth.get("chipmate").pipe(Effect.mapError(() => new HttpApiError.BadRequest({})))
      if (!info || info.type !== "oauth") return yield* Effect.fail(new HttpApiError.Unauthorized({}))

      const currentOrgId = info.accountId ?? null
      const [profile, balance, chipmatePass] = yield* Effect.tryPromise({
        try: () =>
          Promise.all([
            fetchProfile(info.access),
            fetchBalance(info.access, currentOrgId ?? undefined),
            fetchChipMatePassState(info.access),
          ]),
        catch: () => new HttpApiError.BadRequest({}),
      })
      return { profile, balance, chipmatePass, currentOrgId }
    })

    const authStatus = Effect.fn("ChipMateGatewayHttpApi.authStatus")(function* () {
      const info = yield* auth.get("chipmate").pipe(Effect.mapError(() => new HttpApiError.BadRequest({})))
      const type = getToken(info) && (info?.type === "api" || info?.type === "oauth") ? info.type : undefined
      if (!type) return { authenticated: false }
      return { authenticated: true, type }
    })

    const proxyAuth = Effect.fn("ChipMateGatewayHttpApi.proxyAuth")(function* () {
      const info = yield* auth.get("chipmate").pipe(Effect.mapError(() => new HttpApiError.Unauthorized({})))
      return {
        auth: info,
        token: getToken(info),
        organizationId: getOrganizationId(info),
      }
    })

    const modes = Effect.fn("ChipMateGatewayHttpApi.modes")(function* () {
      const info = yield* auth.get("chipmate").pipe(Effect.catch(() => Effect.succeed(undefined)))
      if (!info || info.type !== "oauth" || !info.access || !info.accountId) return { modes: [] }

      const org = info.accountId
      return yield* Effect.promise(() => fetchOrganizationModes(info.access, org)).pipe(
        Effect.map((modes) => ({ modes })),
        Effect.catch(() => Effect.succeed({ modes: [] })),
      )
    })

    const fim = Effect.fn("ChipMateGatewayHttpApi.fim")(function* (ctx: { payload: typeof FimBody.Type }) {
      const target = resolveFimTarget(ctx.payload.provider, ctx.payload.model)
      const info = target.provider === "chipmate" ? yield* proxyAuth() : undefined
      const item = target.provider === "chipmate"
        ? undefined
        : yield* auth.get(target.provider).pipe(Effect.mapError(() => new HttpApiError.Unauthorized({})))
      const token = target.provider === "chipmate"
        ? info?.token
        : item?.type === "api"
          ? item.key
          : DIRECT_FIM_ENV[target.provider].map((key) => process.env[key]).find(Boolean)

      if (target.provider === "chipmate" && !info?.auth) return yield* Effect.fail(new HttpApiError.Unauthorized({}))
      if (!token) return yield* Effect.fail(new HttpApiError.Unauthorized({}))

      const request = yield* HttpServerRequest.HttpServerRequest
      const signal =
        request.source instanceof Request
          ? AbortSignal.any([request.source.signal, AbortSignal.timeout(FIM_TIMEOUT_MS)])
          : AbortSignal.timeout(FIM_TIMEOUT_MS)
      const response = yield* Effect.promise(async () => {
        try {
          const run = async (url: string): Promise<Response> => {
            if (item?.type === "api" && !providerCredentialOriginMatches(item, url)) {
              return Response.json({ error: "FIM credential origin mismatch" }, { status: 401 })
            }
            console.info(`[FIM] request provider=${target.provider} model=${target.model} url=${url}`)
            return fetch(url, {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                Authorization: `Bearer ${token}`,
                ...(process.env.CHIPMATE_PLATFORM === "vscode" ? { "x-chipmate-feature": "autocomplete", "x-chipmate-operation": crypto.randomUUID() } : {}),
                ...(target.provider === "chipmate"
                  ? buildChipMateHeaders(undefined, { chipmateOrganizationId: info?.organizationId })
                  : {}),
                ...(target.provider === "chipmate" ? { [HEADER_FEATURE]: "autocomplete" } : {}),
              },
              signal,
              body: JSON.stringify({
                model: target.model,
                prompt: ctx.payload.prefix,
                suffix: ctx.payload.suffix,
                max_tokens: ctx.payload.maxTokens ?? 256,
                temperature: ctx.payload.temperature ?? 0.2,
                stream: true,
              }),
            })
          }
          if (target.provider === "mistral") return requestMistralFim(run)
          return run(target.url)
        } catch (err) {
          if (err instanceof DOMException && err.name === "TimeoutError")
            return Response.json({ error: "FIM request timed out" }, { status: 504 })
          if (signal.aborted) return Response.json({ error: "FIM request canceled" }, { status: 499 })
          throw err
        }
      })
      if (!response.ok) {
        const text = yield* Effect.promise(() => response.text())
        return HttpServerResponse.jsonUnsafe(
          { error: `FIM request failed: ${response.status} ${text}` },
          { status: response.status },
        )
      }
      if (!response.body) return HttpServerResponse.raw(null, { status: response.status })

      return HttpServerResponse.stream(
        Stream.fromReadableStream({
          evaluate: () => response.body!,
          onError: (err) => err,
        }),
        {
          contentType: "text/event-stream",
          headers: {
            "Cache-Control": "no-cache",
            Connection: "keep-alive",
          },
        },
      )
    })

    const qwenFim = Effect.fn("ChipMateGatewayHttpApi.qwenFim")(function* (ctx: { payload: typeof QwenFimBody.Type }) {
      const started = Date.now()
      const report = (
        phase: string,
        status: number,
        source: "provider-options" | "model-api" | "missing" = "missing",
      ) =>
        log.info("qwen fim", {
          providerID: ctx.payload.providerID,
          modelID: ctx.payload.modelID,
          phase,
          status,
          latency: Date.now() - started,
          endpointSource: source,
        })
      const reject = (
        phase: string,
        status: 400 | 401,
        source: "provider-options" | "model-api" | "missing" = "missing",
      ) => {
        report(phase, status, source)
        return HttpServerResponse.jsonUnsafe(
          { _tag: status === 401 ? "Unauthorized" : "BadRequest" },
          {
            status,
            headers: {
              "X-ChipMate-Qwen-Fim-Phase": phase,
              "X-ChipMate-Qwen-Endpoint-Source": source,
            },
          },
        )
      }
      const snapshot = yield* readConsistentProviderState(Effect.gen(function* () {
        const all = yield* providers.list()
        const provider = Object.values(all).find((item) => item.id === ctx.payload.providerID)
        if (!provider) return { error: "provider-not-found" } as const
        const model = Object.values(provider.models).find((item) => item.id === ctx.payload.modelID)
        if (!model || model.api.npm !== OPENAI_COMPATIBLE) return { error: "provider-type-rejected" } as const
        const option = typeof provider.options.baseURL === "string" ? completionURL(provider.options.baseURL) : undefined
        const url = option ?? completionURL(model.api.url)
        if (!url) return { error: "base-url-missing" } as const
        const headers: Record<string, string> = {
          ...configHeaders(provider.options.headers),
          ...model.headers,
          "Content-Type": "application/json",
        }
        const authorized = Object.keys(headers).some((key) => key.toLowerCase() === "authorization")
        const item = authorized
          ? undefined
          : yield* auth.get(ctx.payload.providerID).pipe(Effect.catch(() => Effect.succeed(undefined)))
        return { url, model: model.api.id, source: option ? "provider-options" : "model-api", headers, authorized, item } as const
      }))
      if (snapshot.error) return reject(snapshot.error, 400)
      const { url, model, source, headers, authorized, item } = snapshot
      if (!authorized && (!item || item.type !== "api" || !item.key)) {
        return reject("auth-missing", 401, source)
      }
      if (item?.type === "api") {
        // 配置实例和磁盘凭据可处于不同代次。发送前按实际请求源再校验一次。
        if (!providerCredentialOriginMatches(item, url)) return reject("auth-origin-mismatch", 401, source)
        headers.Authorization = `Bearer ${item.key}`
      }
      if (process.env.CHIPMATE_PLATFORM === "vscode") {
        headers["x-chipmate-feature"] = "autocomplete/qwen"
        headers["x-chipmate-operation"] = crypto.randomUUID()
      }

      const request = yield* HttpServerRequest.HttpServerRequest
      const signal =
        request.source instanceof Request
          ? AbortSignal.any([request.source.signal, AbortSignal.timeout(FIM_TIMEOUT_MS)])
          : AbortSignal.timeout(FIM_TIMEOUT_MS)
      const result = yield* Effect.tryPromise({
        try: () =>
          fetch(url, {
            method: "POST",
            headers,
            signal,
            body: JSON.stringify({
              model,
              // The rendered Qwen prompt already contains <|fim_suffix|>. OpenAI-compatible
              // legacy completion endpoints may reject even an empty top-level suffix field.
              prompt: ctx.payload.prefix,
              max_tokens: ctx.payload.maxTokens ?? 128,
              temperature: ctx.payload.temperature ?? 0.01,
              stop: ctx.payload.stop,
              stream: false,
            }),
          }),
        catch: (err) => err,
      }).pipe(
        Effect.match({
          onFailure: () => ({ ok: false as const }),
          onSuccess: (response) => ({ ok: true as const, response }),
        }),
      )
      if (!result.ok) return reject("upstream-network", 400, source)
      const response = result.response
      if (!response.ok) {
        report("upstream-status", response.status, source)
        return HttpServerResponse.jsonUnsafe(
          { _tag: "BadRequest" },
          {
            status: 400,
            headers: {
              "X-ChipMate-Qwen-Fim-Phase": "upstream-status",
              "X-ChipMate-Qwen-Endpoint-Source": source,
              "X-ChipMate-Qwen-Upstream-Status": String(response.status),
            },
          },
        )
      }

      const parsed = yield* Effect.tryPromise({
        try: () => response.json(),
        catch: (err) => err,
      }).pipe(
        Effect.match({
          onFailure: () => ({ ok: false as const }),
          onSuccess: (body) => ({ ok: true as const, body }),
        }),
      )
      if (!parsed.ok) return reject("response-json-invalid", 400, source)
      const text = completionText(parsed.body)
      if (!text) {
        return reject("response-text-missing", 400, source)
      }
      report("success", 200, source)
      return HttpServerResponse.jsonUnsafe(
        { text },
        {
          status: 200,
          headers: {
            "X-ChipMate-Qwen-Fim-Phase": "success",
            "X-ChipMate-Qwen-Endpoint-Source": source,
          },
        },
      )
    })

    const edit = Effect.fn("ChipMateGatewayHttpApi.edit")(function* (ctx: { payload: typeof EditBody.Type }) {
      const target = resolveEditTarget(ctx.payload.provider, ctx.payload.model)
      if (target.provider === "chipmate" && !target.url) {
        return yield* Effect.fail(new HttpApiError.BadRequest({}))
      }
      const proxy = target.provider === "chipmate" ? yield* proxyAuth() : undefined
      const token = yield* Effect.gen(function* () {
        if (target.provider === "chipmate") return proxy?.token
        const item = yield* auth.get(target.provider).pipe(Effect.mapError(() => new HttpApiError.Unauthorized({})))
        if (item?.type === "api") return providerCredentialOriginMatches(item, target.url) ? item.key : undefined
        return DIRECT_EDIT_ENV[target.provider].map((key) => process.env[key]).find(Boolean)
      })
      if (target.provider === "chipmate" && !proxy?.auth) return yield* Effect.fail(new HttpApiError.Unauthorized({}))
      if (!token) return yield* Effect.fail(new HttpApiError.Unauthorized({}))

      const request = yield* HttpServerRequest.HttpServerRequest
      const signal =
        request.source instanceof Request
          ? AbortSignal.any([request.source.signal, AbortSignal.timeout(FIM_TIMEOUT_MS)])
          : AbortSignal.timeout(FIM_TIMEOUT_MS)

      // Assemble the Mercury sentinel prompt from the structured context the
      // client sent — same builder every editor frontend shares.
      const content = buildMercuryEditPrompt({
        currentFilePath: ctx.payload.currentFilePath,
        currentFileContent: ctx.payload.currentFileContent,
        cursorLine: ctx.payload.cursorLine,
        cursorCharacter: ctx.payload.cursorCharacter,
        editableRegionStartLine: ctx.payload.editableRegionStartLine,
        editableRegionEndLine: ctx.payload.editableRegionEndLine,
        recentlyViewedSnippets: [...ctx.payload.recentlyViewedSnippets],
        editDiffHistory: [...ctx.payload.editDiffHistory],
      })

      const response = yield* Effect.promise(async () => {
        try {
          return await fetch(target.url, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${token}`,
                ...(process.env.CHIPMATE_PLATFORM === "vscode" ? { "x-chipmate-feature": "autocomplete", "x-chipmate-operation": crypto.randomUUID() } : {}),
              ...(target.provider === "chipmate"
                ? buildChipMateHeaders(undefined, { chipmateOrganizationId: proxy?.organizationId })
                : {}),
              ...(target.provider === "chipmate" ? { [HEADER_FEATURE]: "autocomplete" } : {}),
            },
            signal,
            body: JSON.stringify({
              model: target.model,
              max_tokens: ctx.payload.maxTokens ?? 512,
              // Mercury rejects role:"system" on this endpoint — must be a single user message.
              messages: [{ role: "user", content }],
            }),
          })
        } catch (err) {
          if (err instanceof DOMException && err.name === "TimeoutError")
            return Response.json({ error: "Edit request timed out" }, { status: 504 })
          if (signal.aborted) return Response.json({ error: "Edit request canceled" }, { status: 499 })
          throw err
        }
      })

      if (!response.ok) {
        // Pass the upstream status through (mirrors the FIM handler) so the
        // client can distinguish auth/credit/rate-limit/server failures
        // instead of collapsing everything to 400.
        const text = yield* Effect.promise(async () => {
          try {
            return await response.text()
          } catch {
            return "<unreadable>"
          }
        })
        return HttpServerResponse.jsonUnsafe(
          { error: `Edit request failed: ${response.status} ${text}` },
          { status: response.status },
        )
      }

      const json = yield* Effect.promise(
        () =>
          response.json() as Promise<{
            choices?: Array<{ message?: { content?: string } }>
            usage?: { prompt_tokens?: number; completion_tokens?: number }
          }>,
      )
      const raw = json.choices?.[0]?.message?.content ?? ""
      const body = extractFencedBody(raw)
      return {
        content: body,
        usage: json.usage
          ? {
              prompt_tokens: json.usage.prompt_tokens,
              completion_tokens: json.usage.completion_tokens,
            }
          : undefined,
      }
    })

    const audioTranscriptions = Effect.fn("ChipMateGatewayHttpApi.audioTranscriptions")(function* (ctx: {
      payload: typeof AudioTranscriptionsBody.Type
    }) {
      const info = yield* proxyAuth()
      if (!info.auth) return yield* Effect.fail(new HttpApiError.Unauthorized({}))
      if (!info.token) return yield* Effect.fail(new HttpApiError.Unauthorized({}))

      const request = yield* HttpServerRequest.HttpServerRequest
      const response = yield* Effect.tryPromise({
        try: () =>
          fetch(`${CHIPMATE_API_BASE}/api/gateway/v1/audio/transcriptions`, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${info.token}`,
              ...buildChipMateHeaders(undefined, { chipmateOrganizationId: info.organizationId }),
              [HEADER_FEATURE]: "vscode-extension",
            },
            signal: request.source instanceof Request ? request.source.signal : undefined,
            body: JSON.stringify(ctx.payload),
          }),
        catch: () => new HttpApiError.BadRequest({}),
      })
      const text = yield* Effect.promise(() => response.text())
      return HttpServerResponse.raw(text, {
        status: response.status,
        contentType: response.headers.get("Content-Type") ?? "application/json",
      })
    })

    const notifications = Effect.fn("ChipMateGatewayHttpApi.notifications")(function* () {
      // Locally-detected notice about leftover opencode config; appended so it reuses each client's dismissal path.
      const notice = ChipMateConfig.opencodeConfigNotification({
        directory: Instance.directory,
        worktree: Instance.worktree,
        scanProject: !Flag.CHIPMATE_DISABLE_PROJECT_CONFIG,
      })
      const append = <T>(list: T[]) => (notice ? [...list, notice] : list)

      const info = yield* auth.get("chipmate").pipe(Effect.mapError(() => new HttpApiError.BadRequest({})))
      const token = getToken(info)
      if (!token) return append([])

      const cloud = yield* Effect.promise(() =>
        fetchChipMateNotifications({
          chipmateToken: token,
          chipmateOrganizationId: getOrganizationId(info),
        }),
      )
      return append(cloud)
    })

    const organization = Effect.fn("ChipMateGatewayHttpApi.organization")(function* (ctx) {
      const info = yield* auth.get("chipmate").pipe(Effect.mapError(() => new HttpApiError.Unauthorized({})))
      if (!info || info.type !== "oauth") return yield* Effect.fail(new HttpApiError.Unauthorized({}))

      yield* auth
        .set("chipmate", {
          type: "oauth",
          refresh: info.refresh,
          access: info.access,
          expires: info.expires,
          ...(ctx.payload.organizationId && { accountId: ctx.payload.organizationId }),
        })
        .pipe(Effect.mapError(() => new HttpApiError.Unauthorized({})))

      yield* cache.clear("chipmate")
      clearModesCache()
      yield* store.disposeAll().pipe(Effect.mapError(() => new HttpApiError.Unauthorized({})))
      return true
    })

    const clawStatus = Effect.fn("ChipMateGatewayHttpApi.clawStatus")(function* () {
      const info = yield* auth.get("chipmate").pipe(Effect.mapError(() => new HttpApiError.ServiceUnavailable({})))
      const token = getToken(info)
      if (!token) return yield* Effect.fail(new HttpApiError.Unauthorized({}))

      const headers: Record<string, string> = {
        Authorization: `Bearer ${token}`,
                ...(process.env.CHIPMATE_PLATFORM === "vscode" ? { "x-chipmate-feature": "autocomplete", "x-chipmate-operation": crypto.randomUUID() } : {}),
        "Content-Type": "application/json",
      }
      const org = getOrganizationId(info)
      if (org) headers[HEADER_ORGANIZATIONID] = org

      return yield* Effect.tryPromise({
        try: async () => {
          const response = await fetch(`${CHIPMATE_API_BASE}/api/chipmateclaw/status`, { headers })
          if (!response.ok) throw new GatewayError(await response.text(), response.status)
          return Schema.decodeUnknownPromise(ClawStatus)(normalizeClawStatus(await response.json()))
        },
        catch: (err) => err,
      }).pipe(
        Effect.match({
          onFailure: (err) => {
            if (err instanceof GatewayError)
              return jsonError(`ChipMateClaw request failed: ${err.status} ${err.message}`, err.status)
            logError("claw/status", err)
            return jsonError("Failed to reach ChipMateClaw", 502)
          },
          onSuccess: (result) => result,
        }),
      )
    })

    const clawChatCredentials = Effect.fn("ChipMateGatewayHttpApi.clawChatCredentials")(function* () {
      const info = yield* auth.get("chipmate").pipe(Effect.mapError(() => new HttpApiError.Unauthorized({})))
      const token = getToken(info)
      if (!token) return yield* Effect.fail(new HttpApiError.Unauthorized({}))

      const expires = info?.type === "oauth" ? info.expires : Date.now() + 365 * 24 * 60 * 60 * 1000
      return {
        token,
        expiresAt: new Date(expires).toISOString(),
        chipmateChatUrl: CHIPMATE_CHAT_URL,
        eventServiceUrl: CHIPMATE_EVENT_SERVICE_URL,
      }
    })

    const cloudSessions = Effect.fn("ChipMateGatewayHttpApi.cloudSessions")(function* (ctx) {
      const info = yield* auth.get("chipmate").pipe(Effect.mapError(() => new HttpApiError.BadRequest({})))
      const token = getToken(info)
      if (!token) return yield* Effect.fail(new HttpApiError.Unauthorized({}))

      const query = {
        ...ctx.query,
        limit: ctx.query.limit === undefined ? undefined : Number(ctx.query.limit),
      }

      return yield* Effect.tryPromise({
        try: () => getCloudSessions(token, query),
        catch: (err) => err,
      }).pipe(
        Effect.match({
          onFailure: (err) => {
            if (err instanceof GatewayError) return jsonError(err.message, err.status)
            logError("cloud-sessions", err)
            return jsonError("Internal error", 500)
          },
          onSuccess: (result) => result,
        }),
      )
    })

    const cloudSession = Effect.fn("ChipMateGatewayHttpApi.cloudSession")(function* (ctx) {
      const info = yield* auth.get("chipmate").pipe(Effect.mapError(() => new HttpApiError.Unauthorized({})))
      const token = getToken(info)
      if (!token) return yield* Effect.fail(new HttpApiError.Unauthorized({}))

      const result = yield* Effect.tryPromise({
        try: () => fetchCloudSession(token, ctx.params.id),
        catch: (err) => err,
      }).pipe(
        Effect.catch((err) =>
          Effect.sync(() => {
            logError("cloud/session/get", err)
            return undefined
          }),
        ),
      )
      if (!result) return jsonError("Internal error", 500)
      if (!result.ok) return jsonError(result.error, result.status)
      return result.data
    })

    const cloudSessionImport = Effect.fn("ChipMateGatewayHttpApi.cloudSessionImport")(function* (ctx) {
      const info = yield* auth.get("chipmate").pipe(Effect.mapError(() => new HttpApiError.Unauthorized({})))
      const token = getToken(info)
      if (!token) return yield* Effect.fail(new HttpApiError.Unauthorized({}))

      const fetched = yield* Effect.tryPromise({
        try: () => fetchCloudSessionForImport(token, ctx.payload.sessionId),
        catch: (err) => err,
      }).pipe(
        Effect.catch((err) =>
          Effect.sync(() => {
            logError("cloud/session/import", err)
            return undefined
          }),
        ),
      )
      if (!fetched) return yield* Effect.fail(new CloudSessionImportError({ error: "Internal error" }))
      if (!fetched.ok) return jsonError(fetched.error, fetched.status)
      if (!fetched.data?.info?.id) return yield* Effect.fail(new HttpApiError.BadRequest({}))

      const diffs = extractSessionDiffs(fetched.data)
      const workspaceID = yield* WorkspaceRef
      const subdir = path.relative(path.resolve(Instance.worktree), Instance.directory).replaceAll("\\", "/")
      const prepared = yield* Effect.try({
        try: () => prepareSessionImport(fetched.data, { Instance, Identifier, workspaceID, path: subdir }),
        catch: (err) => {
          if (err instanceof SessionImportValidationError) return new HttpApiError.BadRequest({})
          const name =
            err instanceof Error
              ? err.name
              : typeof err === "object" && err !== null && "_tag" in err && typeof err._tag === "string"
                ? err._tag
                : "UnknownError"
          log.error("cloud session import failed", {
            route: "cloud/session/import",
            stage: "prepare",
            error: name,
          })
          return new CloudSessionImportError({ error: "Internal error" })
        },
      })
      const session = yield* Effect.try({
        try: () => Schema.decodeUnknownSync(Session.Info)(prepared.info),
        catch: () => new HttpApiError.BadRequest({}),
      })
      const messages = yield* Effect.try({
        try: () =>
          prepared.messages.map((row) => {
            const info = Schema.decodeUnknownSync(SessionV1.Info)(row.data)
            const { id, sessionID, ...data } = info
            // oxlint-disable-next-line typescript-eslint/no-unsafe-type-assertion -- decoding validates the shape; the database type only removes readonly modifiers
            return { id, session_id: sessionID, time_created: row.time_created, data: data as DeepMutable<typeof data> }
          }),
        catch: () => new HttpApiError.BadRequest({}),
      })
      const parts = yield* Effect.try({
        try: () =>
          prepared.parts.map((row) => {
            const part = Schema.decodeUnknownSync(SessionV1.Part)(row.data)
            const { id, messageID, sessionID, ...data } = part
            return {
              id,
              message_id: messageID,
              session_id: sessionID,
              // oxlint-disable-next-line typescript-eslint/no-unsafe-type-assertion -- decoding validates the shape; the database type only removes readonly modifiers
              data: data as DeepMutable<typeof data>,
            }
          }),
        catch: () => new HttpApiError.BadRequest({}),
      })
      const imported = yield* Effect.gen(function* () {
        yield* events.publish(
          Session.Event.Created,
          { sessionID: session.id, info: session },
          {
            commit: () =>
              Effect.gen(function* () {
                for (const row of messages) {
                  yield* database.db.insert(MessageTable).values([row]).run().pipe(Effect.orDie)
                }
                for (const row of parts) {
                  yield* database.db.insert(PartTable).values([row]).run().pipe(Effect.orDie)
                }
              }),
          },
        )
        return session
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.sync(() => {
            const err = Result.getOrUndefined(Cause.findDefect(cause)) ?? Result.getOrUndefined(Cause.findError(cause))
            const name =
              err instanceof Error
                ? err.name
                : typeof err === "object" && err !== null && "_tag" in err && typeof err._tag === "string"
                  ? err._tag
                  : "UnknownError"
            log.error("cloud session import failed", {
              route: "cloud/session/import",
              stage: "write",
              error: name,
              sessionID: session.id,
              messages: messages.length,
              parts: parts.length,
            })
          }).pipe(Effect.andThen(Effect.fail(new CloudSessionImportError({ error: "Internal error" })))),
        ),
      )

      if (diffs.length > 0) {
        yield* Effect.try({
          try: () => restoreSessionDiffs({ directory: Instance.directory, diffs }),
          catch: (err) => err,
        }).pipe(
          Effect.catch((err) =>
            Effect.sync(() => {
              logError("cloud/session/import/restore", err)
            }),
          ),
        )
        yield* Effect.all([
          storage.write(baseKey(imported.id), diffs),
          storage.write(["session_diff", imported.id], diffs),
        ]).pipe(
          Effect.catch((err) =>
            Effect.sync(() => {
              logError("cloud/session/import/diff", err)
            }),
          ),
        )
      }

      return imported
    })

    const imageModels = Effect.fn("ChipMateGatewayHttpApi.imageModels")(function* () {
      const info = yield* proxyAuth()
      if (!info.auth) return yield* Effect.fail(new HttpApiError.Unauthorized({}))
      if (!info.token) return yield* Effect.fail(new HttpApiError.Unauthorized({}))

      const result = yield* Effect.tryPromise({
        try: () =>
          fetchChipMateImageModels({
            chipmateToken: info.token,
            chipmateOrganizationId: info.organizationId,
          }),
        catch: () => new HttpApiError.BadRequest({}),
      })

      if (result.error) {
        const err =
          result.error.kind === "unauthorized" ? new HttpApiError.Unauthorized({}) : new HttpApiError.BadRequest({})
        return yield* Effect.fail(err)
      }

      return result.models
    })

    const transcriptionModels = Effect.fn("ChipMateGatewayHttpApi.transcriptionModels")(function* () {
      const info = yield* proxyAuth()
      if (!info.auth) return yield* Effect.fail(new HttpApiError.Unauthorized({}))
      if (!info.token) return yield* Effect.fail(new HttpApiError.Unauthorized({}))

      const result = yield* Effect.tryPromise({
        try: () =>
          fetchChipMateTranscriptionModels({
            chipmateToken: info.token,
            chipmateOrganizationId: info.organizationId,
          }),
        catch: () => new HttpApiError.BadRequest({}),
      })

      if (result.error) {
        const err =
          result.error.kind === "unauthorized" ? new HttpApiError.Unauthorized({}) : new HttpApiError.BadRequest({})
        return yield* Effect.fail(err)
      }

      return result.models
    })

    return handlers
      .handle("profile", profile)
      .handle("authStatus", authStatus)
      .handle("modes", modes)
      .handle("fim", fim)
      .handle("qwenFim", qwenFim)
      .handle("edit", edit)
      .handle("audioTranscriptions", audioTranscriptions)
      .handle("imageModels", imageModels)
      .handle("transcriptionModels", transcriptionModels)
      .handle("notifications", notifications)
      .handle("organization", organization)
      .handle("clawStatus", clawStatus)
      .handle("clawChatCredentials", clawChatCredentials)
      .handle("cloudSessions", cloudSessions)
      .handle("cloudSession", cloudSession)
      .handle("cloudSessionImport", cloudSessionImport)
  }),
)

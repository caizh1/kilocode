import { afterAll, expect } from "bun:test"
import { generateText } from "ai"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { Effect } from "effect"
import { Env } from "@/env"
import { Plugin } from "@/plugin"
import { Provider } from "@/provider/provider"
import { ProviderTransform } from "@/provider/transform"
import { testEffect } from "../lib/effect"

const it = testEffect(LayerNode.compile(LayerNode.group([Provider.node, Env.node, Plugin.node])))

const requests: Record<string, unknown>[] = []
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(request) {
    requests.push(await request.json())
    return Response.json({
      id: "qa-completion",
      object: "chat.completion",
      created: 0,
      model: "deepseek-flash",
      choices: [{ index: 0, message: { role: "assistant", content: "验证完成" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    })
  },
})
afterAll(() => server.stop(true))

const exactProfiles = {
  "glm-5.2": ["max", "high"],
  "deepseek-v4-flash": ["max", "high", "thinking", "none"],
  "deepseek-v4-pro": ["max", "high", "thinking", "none"],
  "deepseek-flash": ["max", "high", "low", "none"],
  "deepseek-v4.1-flash": ["max", "high", "low", "none"],
  "deepseek-ai/DeepSeek-V4.1-Flash-1017": ["max", "high", "low", "none"],
  "Deepseek -v4.1-flash": ["max", "high", "low", "none"],
  "DeepSeek V4.1 Flash": ["max", "high", "low", "none"],
  "deepseek_v4.1_flash": ["max", "high", "low", "none"],
  "Vendor/DeepSeek - V4.1 - Flash": ["max", "high", "low", "none"],
  "doubao-seed-2.0-pro": ["thinking", "none"],
}

it.instance(
  "将自动生成的 V4.1 Max、Low 和关闭思考配置传到实际 HTTP 请求",
  () =>
    Effect.gen(function* () {
      const providers = yield* Provider.use.list()
      for (const id of ["deepseek-flash", "Deepseek -v4.1-flash"]) {
        const model = providers[ProviderV2.ID.make("custom")]!.models[id]!
        const language = yield* Provider.use.getLanguage(model)
        for (const variant of ["max", "low", "none"]) {
          const result = yield* Effect.promise(() =>
            generateText({
              model: language,
              prompt: "验证思考等级",
              providerOptions: ProviderTransform.providerOptions(model, model.variants![variant]),
            }),
          )
          expect(result.text).toBe("验证完成")
          const body = requests.at(-1)!
          expect(body.model).toBe(id)
          expect(body.thinking).toEqual({ type: variant === "none" ? "disabled" : "enabled" })
          expect(body.reasoning_effort).toBe(variant === "none" ? undefined : variant)
        }
      }
    }),
  {
    config: {
      disabled_providers: ["chipmate", "apertis"],
      provider: {
        custom: {
          name: "HTTP 参数验证",
          npm: "@ai-sdk/openai-compatible",
          options: { apiKey: "test", baseURL: `http://127.0.0.1:${server.port}/v1` },
          models: {
            "deepseek-flash": { name: "DeepSeek V4.1 Flash" },
            "Deepseek -v4.1-flash": { name: "DeepSeek V4.1 Flash" },
          },
        },
      },
    },
  },
)

it.instance(
  "infers exact reasoning profiles for auto-discovered models without reasoning metadata",
  () =>
    Effect.gen(function* () {
      const providers = yield* Provider.use.list()
      const models = providers[ProviderV2.ID.make("custom")]?.models ?? {}

      for (const [id, variants] of Object.entries(exactProfiles)) {
        expect(models[id]?.capabilities.reasoning).toBe(true)
        expect(Object.keys(models[id]?.variants ?? {})).toEqual(variants)
      }
      expect(models["ordinary-model"]?.capabilities.reasoning).toBe(false)
      expect(models["ordinary-model"]?.variants).toEqual({})
      expect(models["deepseek-v4.1-flash-custom"]?.capabilities.reasoning).toBe(false)
      expect(models["deepseek-v4.1-flash-custom"]?.variants).toEqual({})
      expect(models["deepseek-v4.1-flash"]?.variants?.max).toEqual({
        reasoningEffort: "max",
        thinking: { type: "enabled" },
      })
    }),
  {
    config: {
      disabled_providers: ["chipmate", "apertis"],
      provider: {
        custom: {
          name: "Custom",
          npm: "@ai-sdk/openai-compatible",
          options: { apiKey: "test" },
          models: Object.fromEntries(
            [...Object.keys(exactProfiles), "ordinary-model", "deepseek-v4.1-flash-custom"].map((id) => [id, { name: id }]),
          ),
        },
      },
    },
  },
)

it.instance(
  "keeps explicit reasoning false and custom variants ahead of exact inference",
  () =>
    Effect.gen(function* () {
      const providers = yield* Provider.use.list()
      const models = providers[ProviderV2.ID.make("custom")]?.models ?? {}

      expect(models["glm-5.2"]?.capabilities.reasoning).toBe(false)
      expect(models["glm-5.2"]?.variants).toEqual({})
      expect(models["deepseek-v4-pro"]?.capabilities.reasoning).toBe(true)
      expect(models["deepseek-v4-pro"]?.variants).toEqual({ custom: { reasoningEffort: "custom" } })
      expect(models["deepseek-flash"]?.variants).toEqual({})
      expect(models["deepseek-v4.1-flash"]?.variants).toEqual({ manual: { reasoningEffort: "low" } })
    }),
  {
    config: {
      disabled_providers: ["chipmate", "apertis"],
      provider: {
        custom: {
          name: "Custom",
          npm: "@ai-sdk/openai-compatible",
          options: { apiKey: "test" },
          models: {
            "glm-5.2": { name: "GLM 5.2", reasoning: false },
            "deepseek-v4-pro": {
              name: "DeepSeek V4 Pro",
              reasoning: false,
              variants: { custom: { reasoningEffort: "custom" } },
            },
            "deepseek-flash": { name: "DeepSeek V4.1 Flash", reasoning: false },
            "deepseek-v4.1-flash": {
              name: "DeepSeek V4.1 Flash",
              variants: { manual: { reasoningEffort: "low" } },
            },
          },
        },
      },
    },
  },
)

it.instance(
  "uses configured variants instead of inferred reasoning efforts",
  () =>
    Effect.gen(function* () {
      const providers = yield* Provider.use.list()
      const model = providers[ProviderV2.ID.make("custom")]?.models["qwen-custom"]

      expect(Object.keys(model?.variants ?? {})).toEqual(["custom"])
      expect(model?.variants?.high).toBeUndefined()
      expect(model?.variants?.custom).toEqual({ reasoningEffort: "custom" })
    }),
  {
    config: {
      disabled_providers: ["chipmate", "apertis"],
      provider: {
        custom: {
          name: "Custom",
          npm: "@ai-sdk/openai-compatible",
          options: { apiKey: "test" },
          models: {
            "qwen-custom": {
              name: "Qwen Custom",
              reasoning: true,
              limit: { context: 128_000, output: 16_000 },
              variants: {
                high: { disabled: true },
                custom: { reasoningEffort: "custom" },
              },
            },
          },
        },
      },
    },
  },
)

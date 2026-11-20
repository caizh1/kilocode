import { expect, test } from "bun:test"
import path from "node:path"

test("兼容接口的代码索引不加载未选择的 AWS 和 Office 运行时", async () => {
  // 独立进程避免其他测试已经使用 Office 或 AWS 后影响模块加载证据。
  const child = Bun.spawn([process.execPath, "-e", `
    const { CodeIndexServiceFactory } = await import("./src/indexing/service-factory");
    const { CodeIndexConfigManager } = await import("./src/indexing/config-manager");
    const config = new CodeIndexConfigManager({ enabled: true, embedderProvider: "openai-compatible", openAiCompatibleBaseUrl: "http://127.0.0.1:1/v1" });
    const factory = new CodeIndexServiceFactory(config, "/tmp/project", {}, "/tmp/cache", "");
    const embedder = factory.createEmbedder();
    const unused = Object.keys(require.cache).filter(file => /[\\/](@aws-sdk|mammoth|xlsx)[\\/]/.test(file));
    console.log(JSON.stringify({ provider: embedder.embedderInfo.name, unused }));
  `], { cwd: path.resolve(import.meta.dir, "../../.."), stdout: "pipe", stderr: "pipe" })
  const [out, error, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
  expect(error).toBe("")
  expect(code).toBe(0)
  expect(JSON.parse(out)).toEqual({ provider: "openai-compatible", unused: [] })
})

test("选择 Bedrock 后的并发请求只创建一个客户端并转发模型参数", async () => {
  const child = Bun.spawn([process.execPath, "-e", `
    const { mock } = await import("bun:test");
    let clients = 0;
    const models = [];
    mock.module("@aws-sdk/client-bedrock-runtime", () => ({
      BedrockRuntimeClient: class {
        constructor() { clients++; }
        async send(command) { models.push(command.input.modelId); return { body: new TextEncoder().encode(JSON.stringify({ embedding: [1, 2], inputTextTokenCount: 1 })) }; }
      },
      InvokeModelCommand: class { constructor(input) { this.input = input; } },
    }));
    const { CodeIndexServiceFactory } = await import("./src/indexing/service-factory");
    const { CodeIndexConfigManager } = await import("./src/indexing/config-manager");
    const config = new CodeIndexConfigManager({ enabled: true, embedderProvider: "bedrock", bedrockRegion: "us-east-1" });
    const factory = new CodeIndexServiceFactory(config, "/tmp/project", {}, "/tmp/cache", "");
    const embedder = factory.createEmbedder();
    const before = clients;
    const results = await Promise.all([embedder.createEmbeddings(["甲"], "amazon.titan-embed-text-v2:0"), embedder.createEmbeddings(["乙"], "amazon.titan-embed-text-v2:0")]);
    console.log(JSON.stringify({ before, clients, models, vectors: results.map(x => x.embeddings) }));
  `], { cwd: path.resolve(import.meta.dir, "../../.."), env: { ...process.env, CHIPMATE_PLATFORM: "" }, stdout: "pipe", stderr: "pipe" })
  const [out, error, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
  expect(error).toBe("")
  expect(code).toBe(0)
  expect(JSON.parse(out)).toEqual({ before: 0, clients: 1, models: ["amazon.titan-embed-text-v2:0", "amazon.titan-embed-text-v2:0"], vectors: [[[1, 2]], [[1, 2]]] })
})

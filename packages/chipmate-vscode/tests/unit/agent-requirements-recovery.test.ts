import { expect, test } from "bun:test"
import { build, type Plugin } from "esbuild"
import { solidPlugin } from "esbuild-plugin-solid"
import { rm } from "node:fs/promises"
import path from "node:path"

test("后端恢复后，原 Webview 自动复查并启用发送", async () => {
  const pkg = path.resolve(import.meta.dir, "../..")
  const root = path.join(pkg, "webview-ui")
  const solid = path.dirname(Bun.resolveSync("solid-js/package.json", root))
  const shim: Plugin = {
    name: "agent-requirements-host",
    setup(builder) {
      builder.onResolve({ filter: /^solid-js(\/web)?$/ }, ({ path: name }) => ({
        path: path.join(solid, name.endsWith("/web") ? "web/dist/web.js" : "dist/solid.js"),
      }))
      builder.onResolve({ filter: /^\.\/(config|server|session|vscode)$/ }, ({ importer, path: name }) => {
        if (importer.endsWith("/context/agent-requirements.tsx") || importer.endsWith("\\context\\agent-requirements.tsx")) {
          return { path: name.slice(2), namespace: "requirements-host" }
        }
      })
      builder.onLoad({ filter: /.*/, namespace: "requirements-host" }, ({ path: name }) => {
        const hook = "use" + (name === "vscode" ? "VSCode" : name[0]!.toUpperCase() + name.slice(1))
        return { contents: `export const ${hook} = () => globalThis.requirementsHost.${hook}()` }
      })
    },
  }
  const result = await build({
    entryPoints: [path.join(pkg, "tests/fixtures/agent-requirements-recovery.tsx")],
    platform: "node",
    format: "esm",
    conditions: ["browser"],
    external: ["happy-dom"],
    plugins: [shim, solidPlugin()],
    bundle: true,
    write: false,
  })
  const file = path.join(pkg, `.agent-requirements-${crypto.randomUUID()}.mjs`)
  try {
    await Bun.write(file, result.outputFiles[0]!.contents)
    const child = Bun.spawnSync([process.execPath, file], { stdout: "pipe", stderr: "pipe", windowsHide: true })
    expect(child.exitCode, child.stderr.toString()).toBe(0)
  } finally {
    await rm(file, { force: true })
  }
})

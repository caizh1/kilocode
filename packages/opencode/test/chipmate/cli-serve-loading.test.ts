import { expect, test } from "bun:test"
import path from "node:path"

for (const server of [true, false]) {
  test(
    server ? "服务入口帮助不加载无关交互与管理命令" : "根帮助仍注册完整命令集合",
    async () => {
      const child = Bun.spawn(
        [
          process.execPath,
          "-e",
          `
      process.argv = [process.argv[0], "src/index.ts", ...${JSON.stringify(server ? ["serve", "--help"] : ["--help"])}];
      process.on("exit", () => console.log(JSON.stringify({
        loaded: Object.keys(require.cache).filter(file => ["/src/cli/cmd/acp.ts", "/src/cli/cmd/github.ts", "/src/cli/cmd/debug/index.ts", "/src/chipmate/cli/cmd/history.ts", "/src/chipmate/cli/cmd/cloud.ts"].some(ending => file.endsWith(ending)))
      })));
      await import("./src/index.ts");
    `,
        ],
        { cwd: path.resolve(import.meta.dir, "../.."), stdout: "pipe", stderr: "pipe" },
      )
      const [out, help, code] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ])
      expect(code).toBe(0)
      const result = JSON.parse(out) as { loaded: string[] }
      if (server) {
        expect(help).toContain("--port")
        expect(result.loaded).toEqual([])
      } else {
        for (const name of ["serve", "acp", "github", "history", "cloud", "export"]) expect(help).toContain(name)
        expect(result.loaded.length).toBeGreaterThan(0)
      }
    },
    20_000,
  )
}

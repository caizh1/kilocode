import { expect, mock, test } from "bun:test"
async function verify() {
  const state = new Map<string, unknown>()
  const secrets = new Map<string, string>()
  const input: (string | undefined)[] = []
  mock.module("vscode", () => ({
    window: { showInputBox: async () => input.shift(), showQuickPick: async () => undefined },
  }))
  const { connections } = await import("../../src/services/pr-autopilot/connections")

  const context = {
    globalState: {
      get: (key: string, fallback: unknown) => state.get(key) ?? fallback,
      update: async (key: string, value: unknown) => {
        state.set(key, value)
      },
    },
    secrets: {
      get: async (key: string) => secrets.get(key),
      store: async (key: string, value: string) => {
        secrets.set(key, value)
      },
      delete: async (key: string) => {
        secrets.delete(key)
      },
    },
  }
  const service = connections(
    context as never,
    async () => "profile",
    async (_origin, token) => (token === "alice-token" ? { id: 1, login: "alice" } : { id: 2, login: "bob" }),
  )
  input.push("alice-token")
  const alice = await service.add("https://git.example.test")
  input.push("bob-token")
  const bob = await service.add("https://git.example.test")
  expect(await service.list()).toHaveLength(2)
  expect(JSON.stringify([...state.values()])).not.toContain("alice-token")
  expect(await service.token(alice!.id)).toBe("alice-token")
  input.push("bob-token")
  await expect(service.add(undefined, alice!.id)).rejects.toThrow("其他账号")
  expect(await service.token(alice!.id)).toBe("alice-token")
  await service.remove(bob!.id)
  expect(await service.list()).toHaveLength(1)
  expect(await service.token(bob!.id)).toBeUndefined()
}

if (process.env.CHIPMATE_CONNECTION_CASE === "1") {
  test("连接状态及凭证", verify)
} else {
  test("连接支持同实例多账号，令牌仅保存至 SecretStorage", async () => {
    const child = Bun.spawn([process.execPath, "test", import.meta.filename], {
      env: { ...process.env, CHIPMATE_CONNECTION_CASE: "1" },
      stdout: "pipe",
      stderr: "pipe",
    })
    const [code, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ])
    expect({ code, output: stdout + stderr }).toMatchObject({ code: 0 })
  })
}

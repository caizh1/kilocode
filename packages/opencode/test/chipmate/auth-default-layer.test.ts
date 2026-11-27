import { expect, spyOn, test } from "bun:test"
import * as fs from "node:fs/promises"
import path from "node:path"
import { Global } from "@opencode-ai/core/global"
import { testEffect } from "../lib/effect"
import { Effect } from "effect"
import { Auth } from "@/auth"

test("legacy auth runtime layer remains buildable", async () => {
  const result = await Effect.runPromise(
    Auth.Service.use(() => Effect.succeed("ready")).pipe(Effect.provide(Auth.defaultLayer)),
  )

  expect(result).toBe("ready")
})

const it = testEffect(Auth.defaultLayer)

it.instance("提供商凭据写入中途磁盘写满时保留原鉴权文件", () =>
  Effect.gen(function* () {
    const auth = yield* Auth.Service
    const file = path.join(Global.Path.data, "auth.json")
    yield* auth.set("test-enospc", { type: "api", key: "原测试值" })
    const before = yield* Effect.promise(() => fs.readFile(file))
    const write = fs.writeFile
    const failure = spyOn(fs, "writeFile").mockImplementation(async (target, content, options) => {
      if (typeof target !== "string" || !target.startsWith(`${file}.`)) return write(target, content, options)
      await write(target, "{", options)
      throw Object.assign(new Error("测试部分写入"), { code: "ENOSPC" })
    })
    try {
      const error = yield* Effect.flip(auth.set("test-enospc", { type: "api", key: "候选测试值" }))
      expect(error.message).toBe("Failed to write auth data")
      expect(yield* Effect.promise(() => fs.readFile(file))).toEqual(before)
    } finally {
      failure.mockRestore()
    }
    yield* auth.set("test-enospc", { type: "api", key: "重试值" })
    const saved = yield* auth.get("test-enospc")
    expect(saved?.type === "api" && saved.key === "重试值").toBe(true)
    yield* auth.remove("test-enospc")
  }),
)

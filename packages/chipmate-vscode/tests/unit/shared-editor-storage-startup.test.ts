import { expect, test } from "bun:test"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { editorAccount } from "@opencode-ai/core/chipmate/editor-service"
import { storageLocation, storageLocator } from "@opencode-ai/core/chipmate/storage-migration/location"
import { editorScope, SharedEditor } from "../../src/services/cli-backend/shared-editor"

test.skipIf(process.platform === "win32").each([
  ["目录", "1", false, "后端数据目录与迁移记录不一致，已停止旧位置写入"],
  ["代次", "2", false, "后端迁移代次与迁移记录不一致，已停止后端写入"],
  ["校验和", "1", true, "数据定位记录校验失败，已停止后端写入"],
])("共享后端启动失败时显示%s检查的原因和日志位置", async (failure, generation, corrupt, reason) => {
  const temporary = await mkdtemp(path.join(tmpdir(), "chipmate-storage-startup-"))
  try {
    const source = path.join(temporary, "original")
    const location = storageLocation(source, { home: temporary, env: {} })
    const root = path.join(failure === "目录" ? path.join(temporary, "other") : location.directory, "v2")
    const locator = storageLocator(location)
    await mkdir(source, { recursive: true })
    await writeFile(path.join(source, ".chipmate-storage.json"), JSON.stringify({
      ...locator,
      sha256: corrupt ? "损坏" : locator.sha256,
    }))
    const cli = path.join(temporary, "chipmate")
    await writeFile(cli, '#!/bin/sh\nexec "$CHIPMATE_TEST_BUN" "$CHIPMATE_TEST_CLI" "$@"\n', { mode: 0o700 })
    const env = {
      CHIPMATE_TEST_BUN: process.execPath,
      CHIPMATE_TEST_CLI: path.resolve(import.meta.dir, "../../../opencode/src/index.ts"),
      CHIPMATE_TEST_STORAGE_HOME: temporary,
      CHIPMATE_PRODUCT_PROFILE: "chipmate-v2",
      CHIPMATE_STORAGE_SOURCE: path.join(source, "v2"),
      CHIPMATE_STORAGE_ROOT: root,
      CHIPMATE_STORAGE_GENERATION: generation,
    }
    const credentials = {
      server: "https://example.test",
      userId: "qa",
      token: "fixture",
      generation: 0,
      expiresAt: Date.now() + 60_000,
    }
    const scope = editorScope("fixture", root, editorAccount(credentials.server, credentials.userId), env)
    const logfile = path.join(root, "shared-servers", scope, "server.log")
    await expect(SharedEditor.connect({
      cli, hash: "fixture", env, storage: root, runId: "测试",
      credentials: async () => credentials, lost: () => { throw new Error("未就绪的后端不应登记客户端") },
    })).rejects.toMatchObject({
      userMessage: reason,
      userDetails: `${reason}\n后端日志：${logfile}`,
    })
  } finally {
    await rm(temporary, { recursive: true, force: true })
  }
})

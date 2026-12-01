import { afterEach, describe, expect, it, spyOn } from "bun:test"
import * as fs from "node:fs/promises"
import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { basename, join, resolve } from "node:path"
import { SessionSurfaceCoordinator } from "../../src/services/session-surface/coordinator"
import { draftFile } from "../../src/services/session-surface/legacy-drafts"
import { withDraftStorage } from "../../src/services/session-surface/draft-storage"
import { createHash } from "node:crypto"
import {
  isSessionSurfaceMutation,
  sameSubmissionDraft,
  type SessionSurfaceDraftContent,
  type SessionSurfaceExtensionMessage,
  type SessionSurfaceKey,
} from "../../src/shared/session-surface"

const temporary: string[] = []
const key: SessionSurfaceKey = { kind: "session", id: "session-a" }

afterEach(async () => {
  await Promise.all(temporary.splice(0).map((directory) => rm(directory, { recursive: true, force: true })))
})

async function coordinator() {
  const directory = await mkdtemp(join(tmpdir(), "chipmate-session-surface-"))
  temporary.push(directory)
  return {
    directory,
    value: new SessionSurfaceCoordinator({ globalStorageUri: { fsPath: directory } } as never),
  }
}

function surface(id: string, kind: "sidebar" | "main-editor", pinnedKey?: SessionSurfaceKey) {
  const messages: SessionSurfaceExtensionMessage[] = []
  return {
    messages,
    registration: { id, kind, pinnedKey, post: (message: SessionSurfaceExtensionMessage) => messages.push(message) },
  }
}

function token(messages: SessionSurfaceExtensionMessage[]) {
  return messages.findLast((message) => message.type === "sessionSurface.state")?.type === "sessionSurface.state"
    ? messages.findLast((message) => message.type === "sessionSurface.state")!.state.token
    : undefined
}

function content(text: string, image = false): SessionSurfaceDraftContent {
  return {
    boxId: "prompt:session-a",
    text,
    reviewComments: [],
    images: image
      ? [{ id: "image-a", filename: "evidence.png", mime: "image/png", dataUrl: "data:image/png;base64,aGVsbG8=" }]
      : [],
    references: ["src/main.ts:10"],
    inputScrollTop: 12,
  }
}

describe("SessionSurfaceCoordinator", () => {
  it("只重放当前所有者的原始落盘回执，较新草稿和其他操作均不能代为证明", async () => {
    const { value } = await coordinator()
    const sidebar = surface("sidebar", "sidebar")
    value.registerSurface(sidebar.registration)
    const key = { kind: "session" as const, id: "恢复操作" }
    const owner = value.bindSurface("sidebar", key).token!
    const base = { key, token: owner, clientSeq: 4, operationId: "提交一" }
    const check = { ...base, type: "sessionSurface.draft.check" as const, draftKind: "write" as const }
    await value.handleMessage("sidebar", { ...base, type: "sessionSurface.draft.update", content: content("原稿") })
    await value.handleMessage("sidebar", { ...base, type: "sessionSurface.draft.flush" })
    await value.handleMessage("sidebar", { ...base, type: "sessionSurface.draft.update", clientSeq: 5, operationId: "另一笔", content: content("新稿") })
    const revision = (await value.draftSnapshot(key)).revision
    for (const kind of ["write", "barrier"] as const) {
      await value.handleMessage("sidebar", { ...check, draftKind: kind })
      expect(sidebar.messages.at(-1)).toMatchObject({ type: "sessionSurface.draft.checked", revision: 1, draftKind: kind, clientSeq: 4 })
    }
    for (const input of [{ ...check, clientSeq: 5 }, { ...check, operationId: "未知" }]) {
      await value.handleMessage("sidebar", input)
      expect(sidebar.messages.at(-1)).toMatchObject({ type: "sessionSurface.draft.checked", revision: undefined })
    }
    expect((await value.draftSnapshot(key)).revision).toBe(revision)
    const count = sidebar.messages.length
    await value.handleMessage("sidebar", { ...check, token: { ...owner, epoch: owner.epoch + 1 } })
    expect(sidebar.messages).toHaveLength(count)
    value.setAccount("另一账号")
    const next = value.bindSurface("sidebar", key).token!
    await value.handleMessage("sidebar", { ...check, token: next })
    expect(sidebar.messages.at(-1)).toMatchObject({ type: "sessionSurface.draft.checked", revision: undefined })
    value.dispose()
  })

  it("升级时忽略无归属草稿及既有迁移副本，切号和重载后仍保留账号新稿", async () => {
    const { value, directory } = await coordinator()
    const sidebar = surface("sidebar", "sidebar")
    const write = (coordinator: SessionSurfaceCoordinator, sequence: number, text: string) =>
      coordinator.handleMessage("sidebar", {
        type: "sessionSurface.draft.update", key, clientSeq: sequence, token: token(sidebar.messages),
        content: content(text, true),
      })
    value.registerSurface(sidebar.registration)
    value.bindSurface("sidebar", key)
    await write(value, 1, "旧版无归属图文")
    value.dispose()

    const root = join(directory, "session-surface-drafts")
    const source = draftFile(root, key)
    const old = await readFile(source)
    const account = (name: string) => join(root, "accounts", createHash("sha256").update(name).digest("hex"))
    const recorded = account("账号乙")
    const target = draftFile(recorded, key)
    const marker = join(recorded, "legacy-migration")
    await mkdir(marker, { recursive: true })
    await cp(join(root, "blobs"), join(recorded, "blobs"), { recursive: true })
    await writeFile(target, old)
    await writeFile(`${target}.previous`, old)
    await writeFile(join(marker, basename(target)), JSON.stringify({ key }))
    // 已复制主文件但尚未来得及写迁移标记。
    await mkdir(account("账号丙"), { recursive: true })
    await cp(join(root, "blobs"), join(account("账号丙"), "blobs"), { recursive: true })
    await writeFile(draftFile(account("账号丙"), key), old)
    const upgraded = new SessionSurfaceCoordinator({ globalStorageUri: { fsPath: directory } } as never)
    upgraded.registerSurface(sidebar.registration)
    for (const name of ["账号乙", "账号丙", "账号甲"]) {
      upgraded.setAccount(name)
      expect(await upgraded.draftSnapshot(key)).toMatchObject({ legacyUnowned: true, content: { text: "", images: [] } })
    }
    upgraded.setAccount("账号乙")
    upgraded.bindSurface("sidebar", key)
    await write(upgraded, 1, "新版本确认归属的新稿")
    upgraded.dispose()

    const reopened = new SessionSurfaceCoordinator({ globalStorageUri: { fsPath: directory } } as never)
    reopened.registerSurface(sidebar.registration)
    reopened.setAccount("账号乙")
    expect((await reopened.draftSnapshot(key)).content).toMatchObject({
      text: "新版本确认归属的新稿", images: [{ dataUrl: "data:image/png;base64,aGVsbG8=" }],
    })
    reopened.bindSurface("sidebar", key)
    await reopened.handleMessage("sidebar", {
      type: "sessionSurface.draft.update", key, clientSeq: 2, token: token(sidebar.messages),
      content: { ...content(""), references: [] },
    })
    const empty = await reopened.draftSnapshot(key)
    expect(empty.content.text).toBe("")
    const retry = new SessionSurfaceCoordinator({ globalStorageUri: { fsPath: directory } } as never)
    retry.registerSurface(sidebar.registration)
    retry.setAccount("账号乙")
    expect(await retry.draftSnapshot(key)).toMatchObject({
      legacyUnowned: true, revision: empty.revision, content: { text: "", images: [] },
    })
    retry.bindSurface("sidebar", key)
    await retry.handleMessage("sidebar", {
      type: "sessionSurface.draft.update", key, clientSeq: 1, token: token(sidebar.messages),
      content: { ...empty.content, inputScrollTop: 0 },
    })
    expect((await retry.draftSnapshot(key)).legacyUnowned).toBe(true)
    expect(JSON.parse(await readFile(target, "utf8")).draft.legacyUnowned).toBeUndefined()
    retry.dispose()
    reopened.setAccount("账号甲")
    expect((await reopened.draftSnapshot(key)).content.text).toBe("")
    expect(await readFile(source)).toEqual(old)
    reopened.dispose()
  })

  it.each([false, true])("扫描附件期间确认的新稿重启后仍有图文（独立宿主 %s）", async (separate) => {
    const { value, directory } = await coordinator()
    const sidebar = surface("sidebar", "sidebar")
    const next = { kind: "draft", id: "main-pending:写入" } as const
    const account = "测试账号"
    const storage = join(directory, "session-surface-drafts", "accounts", createHash("sha256").update(account).digest("hex"))
    value.setAccount(account)
    value.registerSurface(sidebar.registration)
    const save = (draft: SessionSurfaceKey, text: string, image = false) =>
      value.handleMessage("sidebar", { type: "sessionSurface.draft.update", key: draft, clientSeq: 1,
        token: token(sidebar.messages), content: content(text, image) })
    value.bindSurface("sidebar", key)
    await save(key, "删除这一份")
    value.bindSurface("sidebar", next)
    await value.draftSnapshot(next)
    const listed = Promise.withResolvers<void>()
    const resume = Promise.withResolvers<void>()
    const read = fs.readdir
    let armed = true
    const pause = spyOn(fs, "readdir").mockImplementation(async (folder, ...args) => {
      const entries = await read(folder, ...args)
      if (folder === storage && armed) {
        armed = false
        listed.resolve()
        await resume.promise
      }
      return entries
    })
    try {
      value.delete(key)
      await listed.promise
      if (separate) {
        const child = Bun.spawn([process.execPath, "--preload", resolve(import.meta.dir, "../setup/vscode-mock.ts"),
          resolve(import.meta.dir, "../fixtures/draft-storage-writer.ts"), directory, account, next.id],
          { stdout: "pipe", stderr: "inherit" })
        expect(await new Response(child.stdout).text()).toBe("已确认保存\n")
        expect(await child.exited).toBe(0)
      } else {
        await save(next, "保留另一份", true)
        expect(sidebar.messages.some((m) => m.type === "sessionSurface.draft.ack" && m.key.id === next.id)).toBe(true)
      }
      resume.resolve()
      await Bun.sleep(100)
      const reloaded = new SessionSurfaceCoordinator({ globalStorageUri: { fsPath: directory } } as never)
      reloaded.setAccount(account)
      expect((await reloaded.draftSnapshot(next)).content).toMatchObject({
        text: "保留另一份", images: [{ dataUrl: "data:image/png;base64,aGVsbG8=" }],
      })
      reloaded.dispose()
    } finally {
      resume.resolve()
      pause.mockRestore()
      value.dispose()
    }
  })

  it("持锁宿主退出后，新进程不等心跳超时即可继续写入", async () => {
    const { directory, value } = await coordinator()
    const child = Bun.spawn([process.execPath, "--preload", resolve(import.meta.dir, "../setup/vscode-mock.ts"),
      resolve(import.meta.dir, "../fixtures/draft-storage-writer.ts"), directory, "测试账号", "草稿", "hold"],
      { stdout: "pipe", stderr: "inherit" })
    try {
      const packet = await child.stdout.getReader().read()
      expect(new TextDecoder().decode(packet.value)).toBe("已持锁\n")
      child.kill("SIGKILL")
      await child.exited
      expect(await withDraftStorage(directory, async () => "可以继续保存")).toBe("可以继续保存")
    } finally {
      if (child.exitCode === null) child.kill("SIGKILL")
      await child.exited
      value.dispose()
    }
  })

  it("只缺附件时保留原快照并恢复正文", async () => {
    const { value, directory } = await coordinator()
    const sidebar = surface("sidebar", "sidebar")
    value.registerSurface(sidebar.registration)
    value.bindSurface("sidebar", key)
    await value.handleMessage("sidebar", { type: "sessionSurface.draft.update", key, clientSeq: 1,
      token: token(sidebar.messages), content: content("只剩正文", true) })
    value.dispose()
    const root = join(directory, "session-surface-drafts")
    const original = await readFile(draftFile(root, key), "utf8")
    await rm(join(root, "blobs"), { recursive: true })
    const reopened = new SessionSurfaceCoordinator({ globalStorageUri: { fsPath: directory } } as never)
    expect(await reopened.draftSnapshot(key)).toMatchObject({ missingAttachments: true, content: { text: "只剩正文", images: [] } })
    expect(await readFile(`${draftFile(root, key)}.damaged`, "utf8")).toBe(original)
    reopened.dispose()
  })

  it("切号关闭旧面板并隔离草稿和附件，切回原账号仍可读取", async () => {
    const { value } = await coordinator()
    value.setAccount("账号甲")
    const sidebar = surface("sidebar", "sidebar")
    value.registerSurface(sidebar.registration)
    value.bindSurface("sidebar", key)
    const ownership = token(sidebar.messages)
    await value.handleMessage("sidebar", {
      type: "sessionSurface.draft.update", key, clientSeq: 1, token: ownership,
      content: content("甲的未发送原稿", true),
    })
    let closed = 0
    value.registerPanel(key, { dispose: () => { closed++ } } as never, "editor")
    const generation = value.generation
    value.setAccount("账号甲")
    expect(value.generation).toBe(generation)
    expect(closed).toBe(0)

    value.setAccount("账号乙")
    expect(closed).toBe(1)
    expect(value.keyForSurface("sidebar")).toBeUndefined()
    value.bindSurface("sidebar", key)
    await value.handleMessage("sidebar", {
      type: "sessionSurface.draft.update", key, clientSeq: 2, token: ownership,
      content: content("甲的迟到原稿"),
    })
    const draft = await value.draftSnapshot(key)
    expect(draft.content.text).toBe("")
    expect(draft.content.images).toHaveLength(0)
    value.setAccount("账号甲")
    expect((await value.draftSnapshot(key)).content.text).toBe("甲的未发送原稿")
    expect((await value.draftSnapshot(key)).content.images).toHaveLength(1)
    value.dispose()
  })

  it("迁移重载前冻结业务提交并通过正式草稿协议保存最后输入，释放后恢复编辑", async () => {
    const { value } = await coordinator()
    const sidebar = surface("sidebar", "sidebar")
    const post = sidebar.registration.post
    sidebar.registration.post = (message) => {
      post(message)
      if (message.type !== "sessionSurface.draft.flushRequested") return
      void (async () => {
        await value.handleMessage("sidebar", {
          type: "sessionSurface.draft.update", key, clientSeq: 1,
          token: token(sidebar.messages), content: content("尚未发送的最后输入", true),
        })
        await value.handleMessage("sidebar", {
          type: "sessionSurface.draft.flush", key, clientSeq: 1, token: token(sidebar.messages),
        })
      })()
    }
    value.registerSurface(sidebar.registration)
    value.bindSurface("sidebar", key)
    await value.handleMessage("sidebar", { type: "sessionSurface.ready", key, draftRevision: 0, ownershipEpoch: token(sidebar.messages)?.epoch })
    const release = await value.pauseForStorageMigration()
    expect(value.stateForSurface("sidebar")?.storageMaintenance).toBeTrue()
    expect(value.authorize("sidebar", {
      type: "sendMessage", sessionID: key.id, sessionSurfaceToken: token(sidebar.messages),
    })).toBeFalse()
    const draft = await value.draftSnapshot(key)
    expect(draft.content.text).toBe("尚未发送的最后输入")
    expect(draft.content.images[0]?.dataUrl).toBe("data:image/png;base64,aGVsbG8=")
    release()
    expect(value.stateForSurface("sidebar")?.storageMaintenance).toBeUndefined()
    expect(value.authorize("sidebar", {
      type: "sendMessage", sessionID: key.id, sessionSurfaceToken: token(sidebar.messages),
    })).toBeTrue()
  })

  it("草稿保存失败时不允许迁移重载并恢复原编辑状态", async () => {
    const { value } = await coordinator()
    const sidebar = surface("sidebar", "sidebar")
    const post = sidebar.registration.post
    sidebar.registration.post = (message) => {
      post(message)
      if (message.type === "sessionSurface.draft.flushRequested")
        void value.handleMessage("sidebar", { type: "sessionSurface.draft.flushFailed", key })
    }
    value.registerSurface(sidebar.registration)
    value.bindSurface("sidebar", key)
    await value.handleMessage("sidebar", { type: "sessionSurface.ready", key, draftRevision: 0, ownershipEpoch: token(sidebar.messages)?.epoch })
    await expect(value.pauseForStorageMigration()).rejects.toThrow("草稿未能保存")
    expect(value.stateForSurface("sidebar")?.storageMaintenance).toBeUndefined()
  })

  it("在主区交接、原生关闭和旧消息到达时始终只有一个有效 owner", async () => {
    const { value } = await coordinator()
    const sidebar = surface("sidebar", "sidebar")
    const main = surface("main:a", "main-editor", key)
    value.registerSurface(sidebar.registration)
    value.bindSurface("sidebar", key)
    value.registerSurface(main.registration)

    const sidebarToken = token(sidebar.messages)
    expect(sidebarToken).toBeDefined()
    value.prepareMain(key)
    value.claimMain(key, "main:a")
    const mainToken = token(main.messages)
    expect(mainToken).toBeDefined()
    expect(value.stateForSurface("sidebar")?.token).toBeUndefined()
    expect(
      value.authorize("sidebar", { type: "sendMessage", sessionID: "session-a", sessionSurfaceToken: sidebarToken }),
    ).toBeFalse()
    expect(
      value.authorize("main:a", { type: "sendMessage", sessionID: "session-a", sessionSurfaceToken: mainToken }),
    ).toBeTrue()
    expect(
      value.authorize("main:a", { type: "sendMessage", sessionID: "session-b", sessionSurfaceToken: mainToken }),
    ).toBeFalse()

    value.unregisterSurface("main:a")
    expect(value.stateForSurface("sidebar")?.token).toBeDefined()
    expect(
      value.authorize("main:a", { type: "abort", sessionID: "session-a", sessionSurfaceToken: mainToken }),
    ).toBeFalse()
  })

  it("连续一百次打开和关闭不会接受重复面板或遗留主区 token", async () => {
    const { value } = await coordinator()
    const sidebar = surface("sidebar", "sidebar")
    value.registerSurface(sidebar.registration)
    value.bindSurface("sidebar", key)

    for (let index = 0; index < 100; index++) {
      const id = `main:${index}`
      const main = surface(id, "main-editor", key)
      const panel = { index }
      value.registerSurface(main.registration)
      value.prepareMain(key)
      expect(value.registerPanel(key, panel as never, id)).toBeTrue()
      expect(value.registerPanel(key, { duplicate: index } as never, `${id}:duplicate`)).toBeFalse()
      value.claimMain(key, id)
      expect(value.stateForSurface("sidebar")?.token).toBeUndefined()
      expect(value.stateForSurface(id)?.token).toBeDefined()
      value.releasePanel(key, panel as never)
      value.unregisterSurface(id)
      expect(value.stateForSurface("sidebar")?.token).toBeDefined()
    }
  })

  it.each([false, true])("切换后丢弃旧会话就绪通知，同时保留当前会话的写入权（草稿升级 %s）", async (promoted) => {
    const { value } = await coordinator()
    const sidebar = surface("sidebar", "sidebar")
    value.registerSurface(sidebar.registration)
    const previous = promoted ? { kind: "draft", id: "main-pending:old" } as const : key
    const next = { kind: "session", id: "session-b" } as const

    await value.handleMessage("sidebar", { type: "sessionSurface.ready", key: previous, draftRevision: 0 })
    expect(value.keyForSurface("sidebar")).toEqual(previous)
    const epoch = token(sidebar.messages)?.epoch
    if (promoted) value.promote(previous, key)
    await value.handleMessage("sidebar", { type: "sessionSurface.active", key: next })
    const current = token(sidebar.messages)
    expect(epoch).toBeDefined()
    expect(current).toBeDefined()
    sidebar.messages.length = 0

    await value.handleMessage("sidebar", {
      type: "sessionSurface.ready",
      key: previous,
      draftRevision: 0,
      ownershipEpoch: epoch,
    })

    expect(value.keyForSurface("sidebar")).toEqual(next)
    expect(sidebar.messages.some((message) => message.type === "sessionSurface.select")).toBeFalse()
    await value.handleMessage("sidebar", {
      type: "sessionSurface.draft.flush",
      key: next,
      clientSeq: 0,
      token: current,
    })
    expect(sidebar.messages).toContainEqual({
      type: "sessionSurface.draft.ack",
      draftKind: "barrier",
      key: next,
      clientSeq: 0,
      revision: 0,
    })
  })

  it("交接后必须等新 owner 确认当前 epoch，旧 ready 不能提前结束切换", async () => {
    const { value } = await coordinator()
    const sidebar = surface("sidebar", "sidebar")
    const main = surface("main:a", "main-editor", key)
    value.registerSurface(sidebar.registration)
    value.bindSurface("sidebar", key)
    value.registerSurface(main.registration)
    await value.handleMessage("main:a", { type: "sessionSurface.ready", key, draftRevision: 0 })

    const claimed = value.claimMain(key, "main:a")
    const epoch = claimed.token?.epoch
    expect(epoch).toBeDefined()
    let ready = false
    const pending = value.waitForSurfaceReady("main:a", key, 0, epoch).then(() => {
      ready = true
    })

    await value.handleMessage("main:a", {
      type: "sessionSurface.ready",
      key,
      draftRevision: 0,
      ownershipEpoch: epoch! - 1,
    })
    await Promise.resolve()
    expect(ready).toBeFalse()

    await value.handleMessage("main:a", {
      type: "sessionSurface.ready",
      key,
      draftRevision: 0,
      ownershipEpoch: epoch,
    })
    await pending
    expect(ready).toBeTrue()
  })

  it("owner 明确报告无法刷新时立即结束等待，不再卡到超时", async () => {
    const { value } = await coordinator()
    const sidebar = surface("sidebar", "sidebar")
    value.registerSurface(sidebar.registration)
    value.bindSurface("sidebar", key)
    const owner = token(sidebar.messages)
    expect(owner).toBeDefined()
    await value.handleMessage("sidebar", {
      type: "sessionSurface.ready",
      key,
      draftRevision: 0,
      ownershipEpoch: owner!.epoch,
    })

    const pending = value.flushOwner(key)
    for (let index = 0; index < 4; index++) await Promise.resolve()
    expect(sidebar.messages.findLast((message) => message.type === "sessionSurface.draft.flushRequested")).toEqual({
      type: "sessionSurface.draft.flushRequested",
      key,
    })
    await value.handleMessage("sidebar", { type: "sessionSurface.draft.flushFailed", key })

    await expect(pending).rejects.toThrow("草稿未能保存，已保留当前输入")
  })

  it("过期 token 的刷新请求会立即拒绝扩展侧等待并保留当前界面", async () => {
    const { value } = await coordinator()
    const sidebar = surface("sidebar", "sidebar")
    value.registerSurface(sidebar.registration)
    value.bindSurface("sidebar", key)
    const owner = token(sidebar.messages)
    expect(owner).toBeDefined()
    await value.handleMessage("sidebar", {
      type: "sessionSurface.ready",
      key,
      draftRevision: 0,
      ownershipEpoch: owner!.epoch,
    })

    const pending = value.flushOwner(key)
    for (let index = 0; index < 4; index++) await Promise.resolve()
    await value.handleMessage("sidebar", {
      type: "sessionSurface.draft.flush",
      key,
      clientSeq: 0,
      token: { ...owner!, epoch: owner!.epoch - 1 },
    })

    await expect(pending).rejects.toThrow("草稿所有权已变化，已保留当前输入")
  })

  it("切换等待中草稿升级为会话时会迁移 ready 与刷新请求", async () => {
    const { value } = await coordinator()
    const draft: SessionSurfaceKey = { kind: "draft", id: "main-pending:promotion" }
    const session: SessionSurfaceKey = { kind: "session", id: "created-during-switch" }
    const sidebar = surface("sidebar", "sidebar")
    value.registerSurface(sidebar.registration)
    value.bindSurface("sidebar", draft)
    const owner = token(sidebar.messages)
    expect(owner).toBeDefined()

    const pending = value.flushOwner(draft)
    await Promise.resolve()
    value.promote(draft, session)
    await value.handleMessage("sidebar", {
      type: "sessionSurface.ready",
      key: session,
      draftRevision: 0,
      ownershipEpoch: owner!.epoch,
    })
    for (let index = 0; index < 4; index++) await Promise.resolve()

    expect(sidebar.messages.findLast((message) => message.type === "sessionSurface.draft.flushRequested")).toEqual({
      type: "sessionSurface.draft.flushRequested",
      key: session,
    })
    await value.handleMessage("sidebar", {
      type: "sessionSurface.draft.flush",
      key: session,
      clientSeq: 0,
      token: owner,
    })
    await pending
    expect(value.resolveKey(draft)).toEqual(session)
  })

  it("草稿升级后收到旧 key 会立即把 Webview 重定向到新会话", async () => {
    const { value } = await coordinator()
    const draft: SessionSurfaceKey = { kind: "draft", id: "main-pending:stale-selection" }
    const session: SessionSurfaceKey = { kind: "session", id: "promoted-session" }
    const sidebar = surface("sidebar", "sidebar")
    value.registerSurface(sidebar.registration)
    value.bindSurface("sidebar", draft)
    value.promote(draft, session)
    sidebar.messages.length = 0

    await value.handleMessage("sidebar", { type: "sessionSurface.active", key: draft })

    expect(value.keyForSurface("sidebar")).toEqual(session)
    expect(sidebar.messages).toContainEqual({ type: "sessionSurface.select", key: session })
  })

  it("图片只按 SHA-256 blob 持久化，主快照损坏时恢复上一份有效草稿", async () => {
    const { directory, value } = await coordinator()
    const sidebar = surface("sidebar", "sidebar")
    value.registerSurface(sidebar.registration)
    value.bindSurface("sidebar", key)
    const owner = token(sidebar.messages)
    expect(owner).toBeDefined()

    await value.handleMessage("sidebar", {
      type: "sessionSurface.draft.update",
      key,
      clientSeq: 1,
      token: owner,
      content: content("第一版", true),
    })
    await value.handleMessage("sidebar", {
      type: "sessionSurface.draft.update",
      key,
      clientSeq: 2,
      token: owner,
      content: content("第二版", true),
    })

    const draftDirectory = join(directory, "session-surface-drafts")
    const files = await readdir(draftDirectory)
    const current = files.find((file) => file.endsWith(".json"))
    expect(current).toBeDefined()
    const raw = await readFile(join(draftDirectory, current!), "utf8")
    expect(raw).not.toContain("aGVsbG8=")
    expect((await readdir(join(draftDirectory, "blobs"))).length).toBe(1)

    await writeFile(join(draftDirectory, current!), "损坏的快照")
    value.dispose()
    const restored = new SessionSurfaceCoordinator({ globalStorageUri: { fsPath: directory } } as never)
    const snapshot = await restored.draftSnapshot(key)
    expect(snapshot.revision).toBe(1)
    expect(snapshot.content.text).toBe("第一版")
    expect(snapshot.content.images[0]?.sha256).toBe("2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824")
    expect(snapshot.content.images[0]?.dataUrl).toBe("data:image/png;base64,aGVsbG8=")
  })

  it("草稿 token 不能跨会话复用", async () => {
    const { value } = await coordinator()
    const sidebar = surface("sidebar", "sidebar")
    value.registerSurface(sidebar.registration)
    value.bindSurface("sidebar", key)
    const owner = token(sidebar.messages)
    const other: SessionSurfaceKey = { kind: "session", id: "session-b" }
    await value.handleMessage("sidebar", {
      type: "sessionSurface.draft.update",
      key: other,
      clientSeq: 1,
      token: owner,
      content: content("不应写入"),
    })
    expect((await value.draftSnapshot(other)).revision).toBe(0)
  })

  it("重开同名面板接受新序号，并拒绝旧面板的 token 和迟到注销", async () => {
    const { value } = await coordinator()
    const first = surface("sidebar", "sidebar")
    const previous = value.registerSurface(first.registration)
    value.bindSurface("sidebar", key)
    const owner = token(first.messages)
    await value.handleMessage("sidebar", { type: "sessionSurface.draft.update", key, clientSeq: 99, token: owner, content: content("旧稿") })
    const second = surface("sidebar", "sidebar")
    value.registerSurface(second.registration)
    value.bindSurface("sidebar", key)
    previous.dispose()
    await value.handleMessage("sidebar", { type: "sessionSurface.draft.update", key, clientSeq: 1, token: token(second.messages), content: content("重开后的稿") })
    await value.handleMessage("sidebar", { type: "sessionSurface.draft.update", key, clientSeq: 100, token: owner, content: content("迟到的旧稿") })
    expect((await value.draftSnapshot(key)).content.text).toBe("重开后的稿")
    expect(second.messages).toContainEqual(expect.objectContaining({ type: "sessionSurface.draft.rejected", clientSeq: 100 }))
    value.dispose()
  })

  it("草稿比较忽略对象字段顺序和滚动，逐张核对图片实际内容", () => {
    const before = { ...content(" 继续写 ", true), selection: { providerID: "a", modelID: "b" } }
    const image = before.images[0]!
    const after = { ...before, selection: { modelID: "b", providerID: "a" }, inputScrollTop: 23,
      images: [{ filename: image.filename, sha256: "digest", dataUrl: image.dataUrl, id: image.id, mime: image.mime }] }
    expect(sameSubmissionDraft(before, after)).toBeTrue()
    expect(sameSubmissionDraft(before, { ...after, text: before.text.trim() })).toBeFalse()
    expect(sameSubmissionDraft(after, { ...after, images: [{ ...after.images[0]!, dataUrl: "data:image/png;base64,YQ==" }] })).toBeFalse()
  })

  it("临时草稿转为正式会话后，重启宿主仍可取回带图的原提交", async () => {
    const { directory, value } = await coordinator()
    const from = { kind: "draft", id: "main-pending:recover" } as const
    const sidebar = surface("sidebar", "sidebar")
    value.registerSurface(sidebar.registration)
    value.bindSurface("sidebar", from)
    const messageID = "msg_pending_recovery"
    await value.handleMessage("sidebar", { type: "sessionSurface.draft.update", key: from, clientSeq: 1,
      token: token(sidebar.messages), submissionId: messageID, operationId: "发送", content: content("转正前的图文", true) })
    await value.submissions.stop({ key: from, messageID, operationId: "停止" }, null)
    value.promote(from, key)
    value.bindSurface("sidebar", key)
    await value.submissions.dispatch({ key, messageID, revision: 1, target: { sessionID: key.id, directory } })
    await value.submissions.settle(messageID)
    const owner = token(sidebar.messages)
    await value.handleMessage("sidebar", { type: "sessionSurface.draft.update", key, clientSeq: 2,
      token: owner, content: content("转正后继续写") })
    value.dispose()

    const reopened = new SessionSurfaceCoordinator({ globalStorageUri: { fsPath: directory } } as never)
    const next = surface("sidebar", "sidebar")
    reopened.registerSurface(next.registration)
    reopened.bindSurface("sidebar", key)
    const before = await reopened.draftSnapshot(key)
    expect(before.content.text).toBe("转正后继续写")
    await reopened.handleMessage("sidebar", { type: "sessionSurface.submission.restore", key, messageID,
      revision: before.revision, operationId: "取回", token: token(next.messages) })
    const after = await reopened.draftSnapshot(key)
    expect(after.content.text).toBe("转正前的图文")
    expect(after.content.images).toHaveLength(1)
    reopened.dispose()
  })

  it("取回已写入后宿主退出，重开仍可找回暂存稿且不会重复取回", async () => {
    const { directory, value } = await coordinator()
    const sidebar = surface("sidebar", "sidebar")
    value.registerSurface(sidebar.registration)
    value.bindSurface("sidebar", key)
    const owner = token(sidebar.messages)
    const messageID = "msg_stopped"
    await value.handleMessage("sidebar", { type: "sessionSurface.draft.update", key, clientSeq: 1, token: owner,
      operationId: "发送", submissionId: messageID, content: content("带图片的原稿", true) })
    await value.submissions.stop({ key, messageID, operationId: "停止" }, null)
    await value.handleMessage("sidebar", { type: "sessionSurface.draft.update", key, clientSeq: 2, token: owner, content: content("下一份草稿") })
    const folder = join(directory, "session-surface-drafts")
    const name = (await readdir(folder)).find((file) => file.startsWith("submission-") && file.endsWith(".json"))!
    const file = join(folder, name)
    const original = await readFile(file)
    const request = { type: "sessionSurface.submission.restore" as const, key, messageID }
    await value.handleMessage("sidebar", { ...request, operationId: "过期", revision: 1, token: owner })
    expect((await value.draftSnapshot(key)).content.text).toBe("下一份草稿")
    await value.handleMessage("sidebar", { ...request, operationId: "取回", revision: 2, token: owner })
    expect((await value.draftSnapshot(key)).content.images).toHaveLength(1)
    value.dispose()
    // 模拟草稿已原子替换、旧提交记录尚未来得及更新时退出。
    await writeFile(file, original)
    const reopened = new SessionSurfaceCoordinator({ globalStorageUri: { fsPath: directory } } as never)
    const visible = Promise.withResolvers<string[]>()
    const next = surface("sidebar", "sidebar")
    reopened.registerSurface({ ...next.registration, post(message) {
      next.registration.post(message)
      if (message.type === "sessionSurface.submissions") {
        visible.resolve(message.entries.filter((entry) => entry.canRestore).map((entry) => entry.messageID))
      }
    } })
    reopened.bindSurface("sidebar", key)
    const [parked, ...duplicates] = await visible.promise
    expect(parked).toStartWith("parked:")
    expect(duplicates).toHaveLength(0)
    const draft = await reopened.draftSnapshot(key)
    expect(draft.content.text).toBe("带图片的原稿")
    const nextOwner = token(next.messages)
    await reopened.handleMessage("sidebar", { ...request, operationId: "重复取回", revision: draft.revision, token: nextOwner })
    expect((await reopened.draftSnapshot(key)).revision).toBe(draft.revision)
    await reopened.handleMessage("sidebar", { ...request, messageID: parked!, operationId: "恢复暂存",
      revision: draft.revision, token: nextOwner })
    const recovered = await reopened.draftSnapshot(key)
    expect(recovered.content.text).toBe("下一份草稿")
    expect(recovered.restoreId).toBeTruthy()
    // 页面尚未消费恢复快照；先回写同一份，再送来真正不同的内容。
    await reopened.handleMessage("sidebar", { type: "sessionSurface.draft.update", key, clientSeq: 1,
      token: nextOwner, content: { ...recovered.content, inputScrollTop: 10 } })
    expect((await reopened.draftSnapshot(key)).restoreId).toBe(recovered.restoreId)
    await reopened.handleMessage("sidebar", { type: "sessionSurface.draft.update", key, clientSeq: 2,
      token: nextOwner, content: content("迟到的新编辑") })
    const current = await reopened.draftSnapshot(key)
    expect(current.content.text).toBe("迟到的新编辑")
    const offered = next.messages.findLast((message) => message.type === "sessionSurface.submissions")
    if (offered?.type !== "sessionSurface.submissions") throw new Error("没有草稿恢复列表")
    expect(offered.entries.filter((entry) => entry.state === "parked")).toHaveLength(2)
    await reopened.handleMessage("sidebar", { ...request, messageID: offered.entries.at(-1)!.messageID, operationId: "重新取回",
      revision: current.revision, token: nextOwner })
    expect((await reopened.draftSnapshot(key)).content.text).toBe("下一份草稿")
    reopened.dispose()
  })

  it("空草稿已是 revision 1 时，立即更新并切换不会让 active 越过草稿队列", async () => {
    const { value } = await coordinator()
    const sidebar = surface("sidebar", "sidebar")
    const other: SessionSurfaceKey = { kind: "session", id: "session-b" }
    value.registerSurface(sidebar.registration)
    value.bindSurface("sidebar", key)
    const owner = token(sidebar.messages)
    expect(owner).toBeDefined()

    await value.handleMessage("sidebar", {
      type: "sessionSurface.draft.update",
      key,
      clientSeq: 1,
      token: owner,
      content: content(""),
    })
    const update = value.handleMessage("sidebar", {
      type: "sessionSurface.draft.update",
      key,
      clientSeq: 2,
      token: owner,
      content: content("输入后立即切换"),
    })
    const activate = value.handleMessage("sidebar", { type: "sessionSurface.active", key: other })
    await Promise.all([update, activate])

    expect(await value.draftSnapshot(key)).toMatchObject({ revision: 2, content: { text: "输入后立即切换" } })
    expect(
      sidebar.messages.some((message) => message.type === "sessionSurface.draft.rejected" && message.clientSeq === 2),
    ).toBeFalse()
    expect(value.keyForSurface("sidebar")).toEqual(other)
  })

  it("首次磁盘读取完成时二次检查内存，不能覆盖并发写入的新草稿", async () => {
    const { value } = await coordinator()
    let release: ((draft: Awaited<ReturnType<SessionSurfaceCoordinator["draftSnapshot"]>>) => void) | undefined
    const loading = new Promise<Awaited<ReturnType<SessionSurfaceCoordinator["draftSnapshot"]>>>((resolve) => {
      release = resolve
    })
    const internal = value as unknown as {
      loadPersistedDraft: () => Promise<Awaited<ReturnType<SessionSurfaceCoordinator["draftSnapshot"]>>>
    }
    internal.loadPersistedDraft = () => loading
    const sidebar = surface("sidebar", "sidebar")
    value.registerSurface(sidebar.registration)
    value.bindSurface("sidebar", key)
    const owner = token(sidebar.messages)
    expect(owner).toBeDefined()

    await value.handleMessage("sidebar", {
      type: "sessionSurface.draft.update",
      key,
      clientSeq: 1,
      token: owner,
      content: content("内存中的新草稿"),
    })
    release?.({ schemaVersion: 1, key, revision: 1, updatedAt: 1, content: content("磁盘旧草稿") })
    for (let index = 0; index < 8; index++) await Promise.resolve()

    expect(await value.draftSnapshot(key)).toMatchObject({ revision: 1, content: { text: "内存中的新草稿" } })
    expect(sidebar.messages.findLast((message) => message.type === "sessionSurface.draft.snapshot")).toMatchObject({
      type: "sessionSurface.draft.snapshot",
      draft: { content: { text: "内存中的新草稿" } },
    })
  })

  it("持久化失败时回滚 revision 并拒绝 ACK，已保存草稿保持不变", async () => {
    const { value } = await coordinator()
    const sidebar = surface("sidebar", "sidebar")
    value.registerSurface(sidebar.registration)
    value.bindSurface("sidebar", key)
    const owner = token(sidebar.messages)
    expect(owner).toBeDefined()
    await value.handleMessage("sidebar", {
      type: "sessionSurface.draft.update",
      key,
      clientSeq: 1,
      token: owner,
      content: content("已保存草稿"),
    })
    const internal = value as unknown as { persistDraft: () => Promise<void> }
    internal.persistDraft = async () => {
      throw new Error("注入磁盘失败")
    }

    await value.handleMessage("sidebar", {
      type: "sessionSurface.draft.update",
      key,
      clientSeq: 2,
      token: owner,
      content: content("不应覆盖"),
    })

    expect(await value.draftSnapshot(key)).toMatchObject({ revision: 1, content: { text: "已保存草稿" } })
    expect(sidebar.messages.findLast((message) => message.type === "sessionSurface.draft.rejected")).toMatchObject({
      type: "sessionSurface.draft.rejected",
      clientSeq: 2,
    })
    expect(
      sidebar.messages.some((message) => message.type === "sessionSurface.draft.ack" && message.clientSeq === 2),
    ).toBeFalse()
  })

  it("当前 token 不能提交另一个 pending draft 的发送请求", async () => {
    const { value } = await coordinator()
    const sidebar = surface("sidebar", "sidebar")
    const current: SessionSurfaceKey = { kind: "draft", id: "sidebar-pending:a" }
    value.registerSurface(sidebar.registration)
    value.bindSurface("sidebar", current)
    const owner = token(sidebar.messages)

    expect(
      value.authorize("sidebar", {
        type: "sendMessage",
        draftID: "sidebar-pending:b",
        messageID: "message-b",
        sessionSurfaceToken: owner,
      }),
    ).toBeFalse()
    expect(sidebar.messages.findLast((message) => message.type === "sessionSurface.mutationRejected")).toMatchObject({
      type: "sessionSurface.mutationRejected",
      key: current,
      messageID: "message-b",
      reason: "target-mismatch",
    })
  })

  it("后端只清空发送时的精确 revision，不能覆盖发送后继续输入的新草稿", async () => {
    const { value } = await coordinator()
    const sidebar = surface("sidebar", "sidebar")
    value.registerSurface(sidebar.registration)
    value.bindSurface("sidebar", key)
    const owner = token(sidebar.messages)
    expect(owner).toBeDefined()

    await value.handleMessage("sidebar", {
      type: "sessionSurface.draft.update",
      key,
      clientSeq: 1,
      token: owner,
      content: content("已发送内容"),
    })
    await value.acceptDraft("sidebar", key, 1)
    expect((await value.draftSnapshot(key)).content.text).toBe("")

    await value.handleMessage("sidebar", {
      type: "sessionSurface.draft.update",
      key,
      clientSeq: 2,
      token: owner,
      content: content("下一份草稿"),
    })
    await value.acceptDraft("sidebar", key, 2)
    expect((await value.draftSnapshot(key)).content.text).toBe("下一份草稿")
  })

  it("侧栏切换会话后旧会话 token 即使 epoch 数值曾相同也会失效", async () => {
    const { value } = await coordinator()
    const sidebar = surface("sidebar", "sidebar")
    const other: SessionSurfaceKey = { kind: "session", id: "session-b" }
    value.registerSurface(sidebar.registration)
    value.bindSurface("sidebar", key)
    const old = token(sidebar.messages)
    value.bindSurface("sidebar", other)
    expect(
      value.authorize("sidebar", {
        type: "sendMessage",
        sessionID: "session-a",
        sessionSurfaceToken: old,
      }),
    ).toBeFalse()
    const rejected = sidebar.messages.findLast((message) => message.type === "sessionSurface.mutationRejected")
    expect(rejected).toMatchObject({
      type: "sessionSurface.mutationRejected",
      key: other,
      mutationType: "sendMessage",
      reason: "target-mismatch",
    })
    if (rejected?.type !== "sessionSurface.mutationRejected") throw new Error("缺少 mutationRejected")
    expect(rejected.state.key).toEqual(other)
    expect(rejected.state.token).toEqual(value.stateForSurface("sidebar")?.token)
  })

  it("发送相关入口统一接受 surface owner 校验，镜像拒绝不会下发 token", async () => {
    expect(["sendMessage", "sendCommand", "importAndSend", "createSession"].every(isSessionSurfaceMutation)).toBeTrue()
    expect(isSessionSurfaceMutation("clearSession")).toBeFalse()
    expect(isSessionSurfaceMutation("loadMessages")).toBeFalse()

    const { value } = await coordinator()
    const sidebar = surface("sidebar", "sidebar")
    const main = surface("main:a", "main-editor", key)
    value.registerSurface(sidebar.registration)
    value.bindSurface("sidebar", key)
    const old = token(sidebar.messages)
    value.registerSurface(main.registration)
    value.prepareMain(key)
    value.claimMain(key, "main:a")

    expect(
      value.authorize("sidebar", {
        type: "sendCommand",
        sessionID: key.id,
        messageID: "message-a",
        sessionSurfaceToken: old,
      }),
    ).toBeFalse()
    const rejected = sidebar.messages.findLast((message) => message.type === "sessionSurface.mutationRejected")
    expect(rejected).toMatchObject({
      type: "sessionSurface.mutationRejected",
      key,
      mutationType: "sendCommand",
      messageID: "message-a",
      reason: "invalid-token",
      state: { token: undefined },
    })
  })

  it("pending key 迁移后按新会话 key 释放面板并回收 owner", async () => {
    const { value } = await coordinator()
    const pending: SessionSurfaceKey = { kind: "draft", id: "main-pending:a" }
    const session: SessionSurfaceKey = { kind: "session", id: "created-a" }
    const sidebar = surface("sidebar", "sidebar")
    const main = surface("main:a", "main-editor", pending)
    const panel = { id: "panel-a" }
    value.registerSurface(sidebar.registration)
    value.bindSurface("sidebar", pending)
    value.registerSurface(main.registration)
    value.registerPanel(pending, panel as never, "main:a")
    value.claimMain(pending, "main:a")

    value.promote(pending, session, { title: "已创建会话" })
    expect(value.keyForSurface("main:a")).toEqual(session)
    expect(value.panel(session)).toBe(panel)
    value.releasePanelFor(panel as never)
    expect(value.stateForSurface("sidebar")?.key).toEqual(session)
    expect(value.stateForSurface("sidebar")?.token).toBeDefined()
  })


})

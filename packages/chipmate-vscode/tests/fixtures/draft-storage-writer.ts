import { withDraftStorage } from "../../src/services/session-surface/draft-storage"
import { SessionSurfaceCoordinator } from "../../src/services/session-surface/coordinator"

const [directory, account, id] = process.argv.slice(2)
if (process.argv[5] === "hold") {
  await withDraftStorage(directory, async () => {
    console.log("已持锁")
    await Bun.sleep(30000)
  })
  process.exit(0)
}

const key = { kind: "draft", id } as const
const coordinator = new SessionSurfaceCoordinator({ globalStorageUri: { fsPath: directory } } as never)
let saved = false
try {
  coordinator.setAccount(account)
  coordinator.registerSurface({
    id: "sidebar", kind: "sidebar", post: (message) => {
      if (message.type === "sessionSurface.draft.ack" && message.key.id === id) saved = true
    },
  })
  const state = coordinator.bindSurface("sidebar", key)
  await coordinator.handleMessage("sidebar", {
    type: "sessionSurface.draft.update", key, clientSeq: 1, token: state.token,
    content: { boxId: "prompt:default", text: "保留另一份", reviewComments: [], references: [], inputScrollTop: 0,
      images: [{ id: "image", filename: "evidence.png", mime: "image/png", dataUrl: "data:image/png;base64,aGVsbG8=" }],
    },
  })
  if (!saved) throw new Error("宿主未确认草稿")
  console.log("已确认保存")
} finally {
  coordinator.dispose()
}

import { expect, it } from "bun:test"
import { reconcilePendingPrompts } from "../../webview-ui/src/context/pending-prompts"

it("对账只移除已结束的旧卡片，保留查询期间到达的卡片和未成功查询的类型", () => {
  const permissions = [{ id: "已停止", sessionID: "乙" }, { id: "另一轮仍有效", sessionID: "乙" }, { id: "其他会话", sessionID: "甲" }]
  const questions = [{ id: "查询失败的问题", sessionID: "乙" }]
  const removed: string[] = []
  const reconcile = reconcilePendingPrompts({ permissions: () => permissions, questions: () => questions,
    permissionResolved: (id) => removed.push(id), questionResolved: (id) => removed.push(id),
  })
  reconcile.handle({ type: "pendingPromptsReconcileStart", requestId: "本次", sessionIDs: ["乙"] })
  permissions.push({ id: "新审批", sessionID: "乙" })
  reconcile.handle({ type: "pendingPromptsReconciled", requestId: "迟到的上次", permissionIDs: [] })
  expect(removed).toEqual([])
  reconcile.handle({ type: "pendingPromptsReconciled", requestId: "本次", permissionIDs: ["另一轮仍有效"] })
  expect(removed).toEqual(["已停止"])
})

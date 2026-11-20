import { expect, test } from "bun:test"
import { FindMyWay } from "effect/unstable/http"
import { EditorMaintenance, editorMaintenanceRoute } from "../../src/chipmate/editor-maintenance"
import { SessionOwnership } from "../../src/chipmate/editor-ownership"

const routes = [
  ["PATCH", "/config"],
  ["PATCH", "/config/overlay"],
  ["PATCH", "/global/config"],
  ["PUT", "/auth/:providerID"],
  ["DELETE", "/auth/:providerID"],
  ["POST", "/global/dispose"],
  ["POST", "/global/upgrade"],
  ["POST", "/instance/dispose"],
  ["POST", "/instance/reload"],
  ["POST", "/project/git/init"],
  ["POST", "/provider/:providerID/oauth/callback"],
  ["POST", "/chipmate/organization"],
  ["POST", "/chipmate/anaconda-desktop/sync"],
  ["POST", "/chipmate/command/remove"],
  ["POST", "/chipmate/agent/remove"],
  ["PUT", "/agent-builder/:id"],
] as const

test("配置、认证和销毁重载入口统一分类，读取与回答不误拦截", () => {
  for (const [method, route] of routes) {
    expect(editorMaintenanceRoute(method!, route!)).toBe(true)
    expect(editorMaintenanceRoute("GET", route!)).toBe(false)
  }
  expect(editorMaintenanceRoute("POST", "/question/request/reply")).toBe(false)
  expect(editorMaintenanceRoute("POST", "/permission/request/reply")).toBe(false)
  expect(editorMaintenanceRoute("POST", "/session/session/abort")).toBe(false)
  expect(editorMaintenanceRoute("PATCH", "/config/model-state")).toBe(false)
})

// 与生产 HttpRouter 使用同一个路由实现，验证大小写、编码与斜杠变体都落到受保护模板。
test("实际路由规范化不能绕过维护分类", () => {
  const router = FindMyWay.make<string>()
  for (const [method, route] of routes) router.on(method, route, route)
  for (const [method, url] of [
    ["PUT", "/auth/provider%20name"],
    ["PUT", "/auth/provider%2Fname"],
    ["DELETE", "/auth/%2F"],
    ["POST", "/provider/provider%2Fname/oauth/callback"],
    ["PUT", "/agent-builder/name%2Fpart"],
    ["PATCH", "/%63onfig/overlay/"],
    ["PUT", "/AUTH/example"],
    ["DELETE", "/auth//example"],
    ["PUT", "//auth/example"],
    ["PATCH", "/CONFIG//OVERLAY/"],
  ]) {
    const match = router.find(method!, url!)
    expect(match).toBeDefined()
    expect(editorMaintenanceRoute(method!, match!.handler)).toBe(true)
  }
})

test("普通请求并发运行；最后请求结束前维护不能进入", () => {
  const gate = new EditorMaintenance(() => false)
  const first = gate.acquire(false)
  const second = gate.acquire(false)
  expect(() => gate.acquire(true)).toThrow("共享后端")
  first()
  first()
  expect(() => gate.acquire(true)).toThrow("共享后端")
  second()
  gate.acquire(true)()
})

test("维护期间拒绝新工作和第二次维护，释放后恢复", () => {
  const gate = new EditorMaintenance(() => false)
  const release = gate.acquire(true)
  expect(() => gate.acquire(false)).toThrow("共享后端")
  expect(() => gate.acquire(true)).toThrow("共享后端")
  release()
  release()
  gate.acquire(false)()
  gate.acquire(true)()
})

test("异步任务尚未标忙以及排队任务之间的空闲事件不能放行维护", async () => {
  const ownership = new SessionOwnership()
  const gate = new EditorMaintenance(() => ownership.active)
  const first = ownership.acquire("session", "window-a")
  const queued = ownership.acquire("session", "window-a")
  expect(() => gate.acquire(true)).toThrow("共享后端")
  first.release()
  expect(() => gate.acquire(true)).toThrow("共享后端")
  ownership.cancelClient("window-a")
  await queued.cancelled
  expect(() => gate.acquire(true)).toThrow("共享后端")
  queued.release()
  gate.acquire(true)()
})

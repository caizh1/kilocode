import { expect, test } from "bun:test"
import { fileURLToPath } from "node:url"

test("已落盘的发送仅等待短时断线，失去写权、切换账号或关闭页面时结束等待", () => {
  const module = fileURLToPath(new URL("../../webview-ui/src/utils/prepared-connection.ts", import.meta.url))
  const script = `
    import assert from "node:assert/strict"
    import { createSignal } from "solid-js"
    import { waitForPreparedConnection } from ${JSON.stringify(module)}
    for (const next of [undefined, "会话写权已换代", "登录状态正在恢复", "输入页面已关闭"]) {
      const [reason, setReason] = createSignal("后端连接尚未恢复")
      let finished = false
      const waiting = waitForPreparedConnection(reason, 2000).then(ready => { finished = true; return ready })
      await Promise.resolve()
      assert.equal(finished, false)
      setReason(next)
      await Promise.resolve()
      assert.equal(finished, true)
      assert.equal(await waiting, next === undefined)
      assert.equal(reason(), next)
    }
    const unavailable = () => "后端连接尚未恢复"
    assert.equal(await waitForPreparedConnection(unavailable, 15), false)
    assert.equal(unavailable(), "后端连接尚未恢复")
  `
  const child = Bun.spawnSync([process.execPath, "--conditions=browser", "-e", script])
  expect(child.stderr.toString()).toBe("")
  expect(child.exitCode).toBe(0)
})

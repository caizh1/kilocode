import { expect, test } from "bun:test"
import fs from "node:fs"
import path from "node:path"

const source = fs.readFileSync(path.resolve(import.meta.dir, "../../webview-ui/src/context/session.tsx"), "utf8")
const start = source.indexOf("function selectSession(")
const body = source.slice(start, source.indexOf("function selectCloudSession(", start))

test("离线选择先更新当前聊天，再交给支持重连的读取器", () => {
  expect(start).toBeGreaterThan(-1)
  const cloud = body.indexOf('id.startsWith("cloud:")')
  const select = body.indexOf("setCurrentSessionID(id)")
  const fetch = body.indexOf("reads.focus(id, ready)")
  expect(cloud).toBeGreaterThan(-1)
  expect(select).toBeGreaterThan(cloud)
  expect(fetch).toBeGreaterThan(select)
  expect(body.slice(0, fetch)).not.toContain("server.isConnected()")
})

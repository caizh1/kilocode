import { expect, test } from "bun:test"
import { IndexingPool } from "../../src/chipmate/indexing-pool"

test("进程槽在启动前排队，空闲回收后恢复，取消不启动进程", async () => {
  const pool = new IndexingPool(2)
  let live = 0
  let peak = 0
  const item = () => {
    const key = {}
    let busy = true
    let opened = false
    const controller = new AbortController()
    return { key, controller, idle: () => { busy = false; pool.changed() }, acquire: () => pool.acquire(key, {
      busy: () => busy,
      open: async () => { opened = true; peak = Math.max(peak, ++live) },
      close: async () => { if (opened) live--; opened = false },
    }, controller.signal) }
  }
  const a = item(), b = item(), c = item(), d = item()
  await Promise.all([a.acquire(), b.acquire()])
  let ready = false
  const waiting = c.acquire().then(() => { ready = true })
  await Bun.sleep(10)
  expect(ready).toBe(false)
  expect(live).toBe(2)
  const cancelled = d.acquire()
  d.controller.abort(new Error("测试取消"))
  await expect(cancelled).rejects.toThrow("测试取消")
  a.idle()
  await waiting
  expect(ready).toBe(true)
  expect(peak).toBe(2)
  await Promise.all([pool.remove(b.key), pool.remove(c.key)])
  expect(live).toBe(0)
})

test("退出失败时不释放物理进程槽", async () => {
  const pool = new IndexingPool(1)
  let starts = 0
  const signal = new AbortController().signal
  await pool.acquire({}, { busy: () => false, open: async () => { starts++ }, close: async () => { throw new Error("退出失败") } }, signal)
  await expect(pool.acquire({}, { busy: () => false, open: async () => { starts++ }, close: async () => {} }, signal)).rejects.toThrow("退出失败")
  expect(starts).toBe(1)
})

test("空闲后释放原生索引进程，在途工作不会因空闲计时被终止", async () => {
  const pool = new IndexingPool(2, 20)
  let active = true
  let opened = 0
  let closed = 0
  const key = {}
  const lifecycle = { busy: () => active, open: async () => { opened++ }, close: async () => { closed++ } }
  const signal = new AbortController().signal
  await pool.acquire(key, lifecycle, signal)
  pool.changed()
  await Bun.sleep(40)
  expect(closed).toBe(0)
  active = false
  pool.changed()
  await Bun.sleep(40)
  expect(closed).toBe(1)
  active = true
  await pool.acquire(key, lifecycle, signal)
  expect(opened).toBe(2)
  await pool.remove(key)
})

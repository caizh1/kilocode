import assert from "node:assert/strict"
import test from "node:test"
import { dailyMemory, memoryBudgets, residualMemory } from "./memory-budgets.mjs"

const gib = 1024 ** 3
const series = (bytes) => Array.from({ length: 100 }, (_, index) => ({ 时间: 100000 + index * 1000, 进程: [{ 进程: 10, RSS: bytes }] }))

test("固定 8 GB 门槛，不因本机有更多内存而放宽", () => {
  assert.equal(memoryBudgets.dailyP95, 2 * gib)
  assert.equal(memoryBudgets.dailyPeak, 3 * gib)
  assert.equal(memoryBudgets.sharingRatio, 1.5)
  assert.equal(dailyMemory(series(5 * gib), series(3 * gib)).结果, "通过")
  assert.equal(dailyMemory(series(5.01 * gib), series(3 * gib)).结果, "失败")
})

test("单次越界峰值必须失败，不能被 P95 或稳定末值掩盖", () => {
  const product = series(4 * gib)
  product[17].进程[0].RSS = 6.125 * gib
  const result = dailyMemory(product, series(3 * gib))
  assert.equal(result.P95, gib)
  assert.equal(result.结果, "失败")
  assert.equal(result.峰值, 3.125 * gib)
})

test("共享进程按 PID 去重，拒绝缺样、错时和长空档", () => {
  const product = series(4 * gib)
  for (const sample of product) sample.进程.push({ 进程: 10, RSS: 4 * gib })
  assert.equal(dailyMemory(product, series(3 * gib)).P95, gib)
  assert.throws(() => dailyMemory(product.slice(1), series(3 * gib)), /完整采样/)
  const wrong = series(3 * gib)
  wrong[20].时间 += 6000
  assert.throws(() => dailyMemory(product, wrong), /时间不匹配/)
  for (const sample of product.slice(20)) sample.时间 += 6000
  const gap = series(3 * gib)
  for (const sample of gap.slice(20)) sample.时间 += 6000
  assert.throws(() => dailyMemory(product, gap), /空档/)
})

test("空闲残留使用 10% 与 50 MiB 中较大值，下降视为通过", () => {
  assert.equal(residualMemory(1000 * 1024 ** 2, 1100 * 1024 ** 2).结果, "通过")
  assert.equal(residualMemory(gib, gib * 1.11).结果, "失败")
  assert.equal(residualMemory(10 * 1024 ** 2, 59 * 1024 ** 2).结果, "通过")
  assert.equal(residualMemory(gib, gib / 2).结果, "通过")
})

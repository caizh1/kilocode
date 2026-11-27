// 8 GB 专项门槛独立于旧的组件代理测试；RSS 不替换为堆大小或物理足迹。
export const memoryBudgets = Object.freeze({
  dailyP95: 2 * 1024 ** 3,
  dailyPeak: 3 * 1024 ** 3,
  sharingRatio: 1.5,
  residualRatio: 0.1,
  residualBytes: 50 * 1024 ** 2,
})

function total(sample) {
  const processes = new Map()
  for (const process of sample.进程) {
    if (!Number.isSafeInteger(process.进程) || process.进程 <= 0 || !Number.isFinite(process.RSS) || process.RSS < 0) {
      throw new Error("采样包含无效进程或 RSS")
    }
    // 共享后端可能同时属于两棵登记树，同一时刻只能计一次。
    processes.set(process.进程, Math.max(processes.get(process.进程) ?? 0, process.RSS))
  }
  return [...processes.values()].reduce((sum, bytes) => sum + bytes, 0)
}

export function percentile(values, rank = 0.95) {
  if (!values.length || values.some((value) => !Number.isFinite(value))) throw new Error("有效样本不能为空")
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.max(0, Math.ceil(sorted.length * rank) - 1)]
}

/** 配对采样相差最多 2.5 秒；缺样、休眠或错误登记不能产生通过结论。 */
export function dailyMemory(product, baseline) {
  if (product.length < 60 || product.length !== baseline.length) throw new Error("至少需要 60 对完整采样")
  const curve = product.map((sample, index) => {
    const empty = baseline[index]
    if (!Number.isFinite(sample.时间) || !Number.isFinite(empty.时间) || Math.abs(sample.时间 - empty.时间) > 2500) {
      throw new Error("产品和空白窗口的采样时间不匹配")
    }
    if (index && [product, baseline].some((series) => series[index].时间 <= series[index - 1].时间 || series[index].时间 - series[index - 1].时间 > 5000)) {
      throw new Error("采样顺序无效或存在超过五秒的空档")
    }
    const rss = total(sample)
    const control = total(empty)
    return { 时间: sample.时间, 产品RSS: rss, 空白RSS: control, 增量RSS: rss - control }
  })
  const values = curve.map((sample) => sample.增量RSS)
  const p95 = percentile(values)
  const peak = Math.max(...values)
  return {
    结果: p95 <= memoryBudgets.dailyP95 && peak <= memoryBudgets.dailyPeak ? "通过" : "失败",
    样本数: values.length,
    P95: p95,
    峰值: peak,
    门槛: { P95: memoryBudgets.dailyP95, 峰值: memoryBudgets.dailyPeak },
    分位算法: "最近秩：排序后第 ceil(样本数×0.95) 项",
    曲线: curve,
  }
}

export function residualMemory(warm, idle) {
  if (![warm, idle].every((value) => Number.isFinite(value) && value >= 0)) throw new Error("残留采样必须是非负有效值")
  const limit = Math.max(warm * memoryBudgets.residualRatio, memoryBudgets.residualBytes)
  return { 结果: idle - warm <= limit ? "通过" : "失败", 预热: warm, 空闲后: idle, 增长: idle - warm, 门槛: limit }
}

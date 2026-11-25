const limit = 128
const bytesLimit = 8 * 1024 * 1024
export const taskResultLifetime = 10 * 60_000

export type TaskResult = { bytes: number; expires: number }

export function taskResult(info: { output?: string; error?: string; title?: string; metadata?: unknown }, now: number) {
  const expires = now + taskResultLifetime
  let metadata: string | undefined
  try {
    metadata = JSON.stringify(info.metadata)
  } catch {
    return { bytes: bytesLimit + 1, expires }
  }
  const bytes = [info.output, info.error, info.title, metadata].reduce(
    (total, value) => total + (value ? Math.max(Buffer.byteLength(value), value.length * 2) : 0),
    0,
  )
  return { bytes, expires }
}

// 调用方按完成顺序插入终态结果。运行记录和其他任务种类不占用此缓存。
export function pruneTaskResults<T extends { retained?: TaskResult }>(jobs: Map<string, T>, now: number) {
  const retained: Array<[string, TaskResult]> = []
  let bytes = 0
  for (const [id, job] of jobs) {
    if (!job.retained) continue
    const result = job.retained
    if (result.expires <= now || result.bytes > bytesLimit) {
      jobs.delete(id)
      continue
    }
    retained.push([id, result])
    bytes += result.bytes
  }
  let index = 0
  while (retained.length - index > limit || bytes > bytesLimit) {
    const [id, result] = retained[index++]!
    jobs.delete(id)
    bytes -= result.bytes
  }
  return retained[index]?.[1].expires
}

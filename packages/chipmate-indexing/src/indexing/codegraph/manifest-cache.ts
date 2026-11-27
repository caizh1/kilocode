import { readFileSync, statSync } from "node:fs"

/** 存储队列串行访问的清单缓存；文件被替换、改写或删除时立即失效。 */
export class ManifestCache<T> {
  private readonly entries = new Map<string, { stamp: string; value: T }>()

  private stamp(file: string) {
    const stat = statSync(file, { bigint: true })
    return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`
  }

  read(file: string): T | undefined {
    try {
      const stamp = this.stamp(file)
      const cached = this.entries.get(file)
      if (cached?.stamp === stamp) return cached.value
      const value = JSON.parse(readFileSync(file, "utf8")) as T
      this.entries.set(file, { stamp, value })
      return value
    } catch (error) {
      this.entries.delete(file)
      // 缺失或损坏的清单由现有兼容性检查触发重建，不能返回旧版本。
      if (!(error instanceof Error)) throw error
      return undefined
    }
  }

  forget(file: string) { this.entries.delete(file) }

  clear() { this.entries.clear() }

  written(file: string, value: T) {
    this.entries.set(file, { stamp: this.stamp(file), value })
  }
}

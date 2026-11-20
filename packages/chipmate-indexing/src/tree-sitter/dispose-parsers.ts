/** 即使某个 WASM 对象释放失败，也继续释放其余对象；每个对象只释放一次。 */
export function disposeParsers(entries: Iterable<{ query: { delete(): void }; parser: { delete(): void } }>): void {
  const resources = new Set<{ delete(): void }>()
  for (const entry of entries) {
    resources.add(entry.query)
    resources.add(entry.parser)
  }
  const errors: unknown[] = []
  for (const resource of resources) {
    try {
      resource.delete()
    } catch (error) {
      errors.push(error)
    }
  }
  if (errors.length) throw new AggregateError(errors, "解析资源释放失败")
}

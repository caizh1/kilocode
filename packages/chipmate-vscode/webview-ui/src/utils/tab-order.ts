export function pinnedTabsFirst(tabs: string[], pinned: ReadonlySet<string>): string[] {
  if (pinned.size === 0) return tabs
  const leading: string[] = []
  const remaining: string[] = []
  for (const id of tabs) (pinned.has(id) ? leading : remaining).push(id)
  return [...leading, ...remaining]
}

export function setTabPinned(tabs: string[], pinned: ReadonlySet<string>, id: string, pin: boolean) {
  if (!tabs.includes(id) || pinned.has(id) === pin) return
  const next = new Set(pinned)
  const remaining = tabs.filter((tab) => tab !== id)
  if (pin) next.add(id)
  else next.delete(id)
  const order = pin ? [...remaining, id] : [id, ...remaining]
  return { ids: pinnedTabsFirst(order, next), pinned: next }
}

export function reorderTabs(
  tabs: readonly string[],
  from: string,
  to: string,
  pinned?: ReadonlySet<string>,
): string[] | undefined {
  if (from === to || pinned?.has(from) !== pinned?.has(to)) return undefined
  const start = tabs.indexOf(from)
  const end = tabs.indexOf(to)
  if (start === -1 || end === -1) return undefined
  const result = [...tabs]
  result.splice(start, 1)
  result.splice(end, 0, from)
  return result
}

export function moveTab(
  tabs: readonly string[],
  id: string,
  offset: -1 | 1,
  pinned?: ReadonlySet<string>,
): string[] | undefined {
  const index = tabs.indexOf(id)
  const target = index + offset
  if (index === -1 || target < 0 || target >= tabs.length) return undefined
  return reorderTabs(tabs, id, tabs[target], pinned)
}

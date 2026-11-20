import type { useVSCode } from "../../context/vscode"

export type BodyChunk = { text: string; offset: number; next: number | null }
export function readSearchBody(vscode: ReturnType<typeof useVSCode>, target: { sessionID: string; messageID: string; partID: string }, offset: number, signal: AbortSignal, format: "text" | "parts" | "json" = "text"): Promise<BodyChunk> {
  signal.throwIfAborted()
  const requestId = crypto.randomUUID()
  return new Promise((resolve, reject) => {
    const cancel = () => {
      vscode.postMessage({ type: "cancelHistoryBody", requestId })
      clean()
      reject(signal.reason)
    }
    const unsubscribe = vscode.onMessage((message) => {
      if (message.type !== "historyBody" || message.requestId !== requestId) return
      clean()
      if (message.error) reject(new Error(message.error))
      else resolve({ text: message.text ?? "", offset: message.offset ?? offset, next: message.next ?? null })
    })
    const clean = () => { unsubscribe(); signal.removeEventListener("abort", cancel) }
    signal.addEventListener("abort", cancel, { once: true })
    if (signal.aborted) { cancel(); return }
    vscode.postMessage({ type: "readHistoryBody", ...target, requestId, offset, format })
  })
}

export async function* historyBodyParts(vscode: ReturnType<typeof useVSCode>, target: { sessionID: string; messageID: string; partID: string }, whole: boolean, signal: AbortSignal) {
  if (!whole) { yield target; return }
  let offset: number | null = 0
  while (offset !== null) {
    const page: BodyChunk = await readSearchBody(vscode, target, offset, signal, "parts")
    signal.throwIfAborted()
    for (const part of JSON.parse(page.text) as { id: string }[]) yield { ...target, partID: part.id }
    offset = page.next
  }
}

/** 仅保留当前块及查询宽度的重叠区；偏移采用 SQLite 的 Unicode 码点坐标。 */
export async function* searchBody(read: (offset: number) => Promise<BodyChunk>, pattern: RegExp, query: string, signal: AbortSignal) {
  const overlap = [...query].length + 2
  if (overlap > 16384) throw new Error("搜索词过长，请缩短后搜索完整正文。")
  let offset: number | null = 0
  let carry = ""
  let consumed = 0
  while (offset !== null) {
    signal.throwIfAborted()
    const chunk = await read(offset)
    signal.throwIfAborted()
    const text = carry + chunk.text
    const base = chunk.offset - [...carry].length
    const points = [...text]
    const safe = chunk.next === null ? Infinity : base + points.length - overlap
    const regex = new RegExp(pattern.source, pattern.flags)
    regex.lastIndex = points.slice(0, Math.max(0, consumed - base)).join("").length
    for (let hit = regex.exec(text); hit; hit = regex.exec(text)) {
      if (!hit[0].length) { regex.lastIndex++; continue }
      const start = base + [...text.slice(0, hit.index)].length
      if (start > safe) break
      consumed = start + [...hit[0]].length
      yield { offset: Math.max(0, start - 128) }
    }
    carry = points.slice(-overlap).join("")
    offset = chunk.next
  }
}

export type ExcerptSource = { body: string; prefix: string | null }
export type ExcerptSpan = { offset: number; length: number; hit: number; text: string }
export type Excerpt = { total: number; prefix: string | null; head: string; tail: string; matches: ExcerptSpan[] }

function specificity(word: string) {
  if (/[\d_:@]/u.test(word)) return 2
  if (/[./-]/u.test(word)) return 1
  return 0
}

export function colleagueTerms(query: string) {
  const text = query.length <= 4096 ? query : query.slice(0, 2048) + "\n" + query.slice(-2048)
  return [...new Set(text.match(/[a-z0-9_:@-]+(?:[./][a-z0-9_:@-]+)+|[a-z0-9_:@-]{3,64}|\p{Script=Han}{2,12}/giu) ?? [])]
    .filter((word) => word.length <= 128)
    .sort((left, right) => specificity(right) - specificity(left))
    .slice(0, 8)
}

function boundary(text: string, index: number) {
  const code = text.charCodeAt(index)
  return code >= 0xdc00 && code <= 0xdfff ? index - 1 : index
}

function characters(text: string, start: number, end: number) {
  let count = end - start
  for (let index = start; index < end; index++) {
    const code = text.charCodeAt(index)
    if (code >= 0xd800 && code <= 0xdbff && text.charCodeAt(index + 1) >= 0xdc00 && text.charCodeAt(index + 1) <= 0xdfff) {
      count--
      index++
    }
  }
  return count
}

export function colleagueExcerpt(source: ExcerptSource, words: string[], size: number): Excerpt {
  const { body, prefix } = source
  const head = boundary(body, Math.min(size, body.length))
  const tail = boundary(body, Math.max(head, body.length - size))
  // 对每个词分别搜索，避免开头的通用词覆盖在同一位置出现的错误码。
  const ranked: { start: number; end: number; hit: number; score: number }[] = []
  for (const [priority, word] of words.entries()) {
    for (let from = head; from < tail;) {
      const hit = body.indexOf(word, from)
      if (hit < 0 || hit >= tail) break
      from = hit + word.length
      const start = boundary(body, Math.max(head, hit - size))
      const end = boundary(body, Math.min(tail, from + size))
      const nearby = body.slice(Math.max(start, hit - 96), Math.min(end, from + 128))
      const detail = /(?:[\w.-]+\s*[:=]\s*(?:0x[\da-f]+|[-+]?\d+)|诊断|根因|处理值|\b(?:expected|actual|caused by)\b)/iu.test(nearby)
      const score = (detail ? 32 : 0) + specificity(word) * 8 + words.length - priority
      const overlap = ranked.find((window) => window.start < end && start < window.end)
      if (overlap) {
        if (overlap.score >= score) continue
        ranked.splice(ranked.indexOf(overlap), 1)
      } else if (ranked.length === 3 && ranked.at(-1)!.score >= score) continue
      ranked.push({ start, end, hit, score })
      ranked.sort((left, right) => right.score - left.score || left.start - right.start)
      if (ranked.length > 3) ranked.pop()
    }
  }
  let position = 0
  let offset = 0
  const matches: ExcerptSpan[] = []
  for (const span of ranked.sort((left, right) => left.start - right.start)) {
    const previous = matches.at(-1)
    if (span.start < position && previous) {
      if (span.end > position) {
        const extra = characters(body, position, span.end)
        previous.text += body.slice(position, span.end)
        previous.length += extra
        position = span.end
        offset += extra
      }
      continue
    }
    offset += characters(body, position, span.start)
    const length = characters(body, span.start, span.end)
    matches.push({ offset, length, hit: characters(body, span.start, span.hit), text: body.slice(span.start, span.end) })
    offset += length
    position = span.end
  }
  return { total: offset + characters(body, position, body.length), prefix, head: body.slice(0, head), tail: body.slice(tail), matches }
}

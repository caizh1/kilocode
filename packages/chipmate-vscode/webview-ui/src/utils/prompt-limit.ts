// 原生输入框会同步排版全部文本，须在粘贴默认行为之前限制大小。
export const PROMPT_TEXT_LIMIT = 256 * 1024
export const PROMPT_DRAFT_LIMIT = 8 * 1024 * 1024

export function promptEditFits(length: number, inserted: number, start: number, end: number, available = PROMPT_TEXT_LIMIT): boolean {
  const next = length - Math.max(0, end - start) + inserted
  // 已有较大草稿仍允许删除，不截断或替换用户已有内容。
  return next <= Math.min(PROMPT_TEXT_LIMIT, available) || next < length
}

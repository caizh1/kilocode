import { Hash } from "../util/hash"

/** 保留短会话的缓存键，为超过 OpenAI 上限的编号生成稳定摘要。 */
export function sessionPromptCacheKey(sessionID: string): string {
  return sessionID.length <= 64 ? sessionID : Hash.sha256(sessionID)
}

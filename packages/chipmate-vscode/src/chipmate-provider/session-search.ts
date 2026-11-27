import type { ChipMateClient } from "@chipmate/sdk/v2/client"
import type {
  RequestSessionSearchMessage,
  SessionSearchResultMessage,
} from "../shared/session-mention"

type Input = {
  client: ChipMateClient | null
  message: RequestSessionSearchMessage
  current?: string
  context?: string
  dir: (id?: string) => string
  post: (message: SessionSearchResultMessage) => void
}

export async function handleSessionSearch(input: Input): Promise<void> {
  const { message, client } = input
  const response = { type: "sessionSearchResult" as const, requestId: message.requestId }
  if (!client) {
    input.post({ ...response, sessions: [], error: "尚未连接 ChipMate 服务。" })
    return
  }

  const id = message.sessionID ?? input.context ?? input.current
  try {
    const result = await client.experimental.session.list({
      directory: input.dir(id),
      worktrees: true,
      roots: true,
      limit: 30,
      search: message.query?.trim() || undefined,
      archived: message.includeArchived === true,
      cursor: message.cursor?.updated,
      cursorID: message.cursor?.id,
    }, { throwOnError: true })
    const last = result.data.at(-1)
    input.post({
      ...response,
      sessions: result.data.filter((session) => session.id !== id).map((session) => ({
        id: session.id,
        title: session.title,
        updated: session.time.updated,
        directory: session.directory,
        worktree: session.worktreeName,
        archived: session.time.archived !== undefined,
      })),
      nextCursor: last && result.response.headers.has("x-next-cursor")
        ? { updated: last.time.updated, id: last.id }
        : undefined,
    })
  } catch (error) {
    console.warn("[ChipMate New] 历史会话搜索失败", error)
    input.post({ ...response, sessions: [], error: "无法加载历史会话，请重试。" })
  }
}

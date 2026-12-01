export type Colleague = { id: string; name: string; username: string }
export type ColleagueShareState = "revoked" | "expired"

export const COLLEAGUE_COMMAND = "chipmate.v2.sidebarTitle.colleagueChat"
export const COLLEAGUE_UNREAD_CONTEXT = "chipmate.v2.colleagueUnread"
export const COLLEAGUE_UNREAD_OVERFLOW = 100

export function isColleagueCopy(sessionID: string) {
  return sessionID.startsWith("ses_colleague_")
}
export type ColleagueThread = Colleague & {
  unread: number
  readByPeerThrough?: number
  kind: "text" | "share"
  body: string
  created: number
}

export type ColleagueMessage = {
  id: number
  image?: boolean
  mine: boolean
  request: string
  kind: "text" | "share"
  body: string
  created: number
  expires: number | null
  revoked: number | null
}

export type ColleagueInbox = { unread: number; rows: ColleagueThread[]; version: string }

export type ColleagueSnapshot = {
  format: 1
  root: string
  sessions: { id: string; parent: string | null; title: string; diffs?: unknown }[]
  messages: { id: string; session: string; data: Record<string, unknown> }[]
  parts: { id: string; session: string; message: string; data: Record<string, unknown> }[]
}

export type ColleagueManifest = { title: string; bytes: number; chunks: number; digest: string }
export type ColleagueArchive = { id: string; title: string; bytes: number }
export type ColleagueCursor = { offset: number; skip: number }
type ColleagueSection = "sessions" | "messages" | "parts" | "todos"
export type ColleaguePage = {
  entries: Array<
    | { kind: ColleagueSection; row: Record<string, unknown> }
    | { kind: "fragment"; section: ColleagueSection; session: string; text: string }
  >
  next: ColleagueCursor | null
}

export type ColleagueProgress = { done: number; total: number; phase?: "save" }

export type ColleagueRequest = { type: "colleagueRequest"; id: string } & (
  | { action: "inbox" }
  | { action: "updates"; version: string }
  | { action: "contacts"; query: string }
  | { action: "messages"; peer: string; after?: number; before?: number }
  | { action: "read"; peer: string; through: number }
  | { action: "send"; peer: string; request: string; text: string; image?: string }
  | { action: "image"; messageID: number }
  | { action: "prepare"; sessionID: string }
  | { action: "share"; peer: string; draft: string }
  | { action: "page"; archive: string; cursor: ColleagueCursor; mode?: "sections" | "last" }
  | { action: "drop"; archive: string }
  | { action: "view" | "import" | "revoke" | "shareStatus"; messageID: number }
)

export type ColleagueResponse = { type: "colleagueResponse"; id: string } & (
  | { ok: true; value: unknown }
  | { ok: false; status?: number; shareState?: ColleagueShareState; error: string }
  | { progress: ColleagueProgress }
)

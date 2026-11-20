export type SessionSearchCursor = { updated: number; id: string }

export interface RequestSessionSearchMessage {
  type: "requestSessionSearch"
  requestId: string
  sessionID?: string
  query?: string
  cursor?: SessionSearchCursor
  includeArchived?: boolean
}

export interface SessionSearchItem {
  id: string
  title: string
  updated: number
  directory?: string
  worktree?: string
  archived?: boolean
  token?: string
}

export interface SessionSearchResultMessage {
  type: "sessionSearchResult"
  sessions: SessionSearchItem[]
  requestId: string
  nextCursor?: SessionSearchCursor
  error?: string
}

export type IndexStorageAction = "retry" | "cancel" | "delete" | "enable" | "location" | "project"

export type IndexStorageRow = {
  workspace: string
  root: string
  custom?: string
  phase: "ready" | "legacy" | "copying" | "verifying" | "waiting" | "blocked" | "cancelled" | "release" | "paused"
  message?: string
  copied: number
  total: number
  code: number
  documents: number
  released: number
  releasedFrom?: string
  crossVolume?: boolean
  availableChange?: number
  pendingDeletion?: boolean
  used: number
  revision: number
  vectorDirectory?: string
  remoteVectors?: boolean
}

export type IndexStorageCatalog = {
  projects: IndexStorageRow[]
  backup?: { directory: string; bytes: number }
}

export type IndexStorageRequest =
  | { type: "indexStorage.list"; id: string }
  | { type: "indexStorage.action"; id: string; action: IndexStorageAction; projects: IndexStorageRow[] }

export type IndexStorageResponse = {
  type: "indexStorage.response"
  id: string
  data?: IndexStorageCatalog
  error?: string
}

import path from "node:path"
import { createHash } from "node:crypto"
import { workspaceKey } from "./workspace-key"
import { CODE_GRAPH_STORAGE_DIR, CODE_POSTINGS_STORAGE_DIR } from "./codegraph/constants"
import {
  compactLanceDbPath,
  compactSafeGenerationRoot,
  legacyLanceDbPath,
  legacySafeGenerationRoot,
  previousCompactSafeGenerationRoot,
} from "./vector-store/lancedb-paths"

/** 项目专属目录已经按工作区隔离，分片内部的相对路径继续沿用旧清单。 */
export function graphIndexEntry(
  kind: typeof CODE_GRAPH_STORAGE_DIR | typeof CODE_POSTINGS_STORAGE_DIR,
  key: string,
  compact?: boolean,
) {
  if (compact) return kind === CODE_GRAPH_STORAGE_DIR ? "g" : "p"
  return path.join(kind, key)
}

/** 只映射归属当前工作区的子树，键用于读取源，值用于写入新项目目录。 */
export function workspaceIndexLayout(root: string, workspace: string, compact = false) {
  const hash = createHash("sha256").update(workspace).digest("hex")
  const runtime = createHash("sha256").update(path.resolve(workspace)).digest("hex").slice(0, 24)
  const key = workspaceKey(workspace)
  const entries = [
    `roo-index-cache-${hash}.json`,
    `roo-index-cache-${hash}.json.journal`,
    `document-index-cache-${hash}.json`,
    path.join("document-diagnostics", hash),
    path.join("embedding-runtime", `${runtime}.json`),
  ]
  for (const base of ["c", "d", path.join("lancedb", "chipmate-v2"), path.join("lancedb-documents", "chipmate-v2")]) {
    for (const layout of [
      compactSafeGenerationRoot,
      previousCompactSafeGenerationRoot,
      legacySafeGenerationRoot,
      compactLanceDbPath,
      legacyLanceDbPath,
    ]) {
      entries.push(path.relative(root, layout(workspace, path.join(root, base))))
    }
  }
  const layout = new Map(entries.map((name) => [name, name] as const))
  for (const kind of [CODE_GRAPH_STORAGE_DIR, CODE_POSTINGS_STORAGE_DIR] as const) {
    layout.set(graphIndexEntry(kind, key, compact), graphIndexEntry(kind, key, true))
  }
  return layout
}

export function workspaceIndexEntries(root: string, workspace: string, compact = false) {
  return [...workspaceIndexLayout(root, workspace, compact).keys()]
}

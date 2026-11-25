import { createHash } from "node:crypto"
import * as fs from "node:fs/promises"
import path from "node:path"
import { sameSessionSurfaceKey, sessionSurfaceKey, type SessionSurfaceKey } from "../../shared/session-surface"
import type { StoredDraft } from "./submissions"

export const draftFile = (directory: string, key: SessionSurfaceKey) =>
  path.join(directory, `${createHash("sha256").update(sessionSurfaceKey(key)).digest("hex")}.json`)

async function read(file: string): Promise<unknown> {
  try {
    return JSON.parse(await fs.readFile(file, "utf8"))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
  }
}

/** 旧迁移以首次登录为归属依据，迁移副本和中断时未登记的副本都不能证明归属。 */
export async function isUnownedDraft(root: string, directory: string, stored: StoredDraft) {
  const { key, accountDirectory } = stored.draft
  if (accountDirectory !== undefined) return accountDirectory !== path.basename(directory)

  if (key.kind === "draft" && /^main-pending:legacy-(?:session-)?[a-f0-9]{64}$/.test(key.id)) return true

  const original = draftFile(root, key)
  const marker = await read(path.join(directory, "legacy-migration", path.basename(original))) as
    { key?: SessionSurfaceKey } | null | undefined
  if (sameSessionSurfaceKey(marker?.key, key)) return true

  for (const file of [original, `${original}.previous`]) {
    const legacy = await read(file) as StoredDraft | undefined
    if (!legacy?.draft || !sameSessionSurfaceKey(legacy.draft.key, key)) continue
    if (legacy.checksum === stored.checksum ||
        (legacy.draft.revision === stored.draft.revision && legacy.draft.updatedAt === stored.draft.updatedAt)) return true
  }
  return false
}

import { createHash } from "node:crypto"
import { open } from "node:fs/promises"

export async function verifiedSkillArchive(release: { archivePath: string; size: number; sha256: string }) {
  const file = await open(release.archivePath, "r")
  try {
    const stat = await file.stat()
    if (!stat.isFile() || stat.size !== release.size) throw new Error("归档文件大小不一致")
    const hash = createHash("sha256")
    for await (const chunk of file.createReadStream({ start: 0, autoClose: false })) hash.update(chunk)
    if (hash.digest("hex") !== release.sha256) throw new Error("归档SHA-256不一致")
    return file.createReadStream({ start: 0 })
  } catch (error) {
    await file.close()
    throw error
  }
}

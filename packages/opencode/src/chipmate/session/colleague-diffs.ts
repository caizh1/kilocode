import type { Database as SQLite } from "bun:sqlite"
import { createHash } from "node:crypto"
import type { FileDiff } from "@opencode-ai/schema/file-diff"
import type { Read } from "./colleague-snapshot"

const lifetime = 2 * 60 * 60_000
const chunkBytes = 512 * 1024

export function stageColleagueDiffs(db: SQLite) {
  db.exec(`CREATE TABLE diff_files(source TEXT,position INTEGER,name TEXT,info TEXT,bytes INTEGER,digest TEXT);
    CREATE TABLE diff_chunks(source TEXT,position INTEGER,number INTEGER,data BLOB,PRIMARY KEY(source,position,number));`)
  const file = db.prepare("INSERT INTO diff_files VALUES(?,?,?,?,?,?)")
  const chunk = db.prepare("INSERT INTO diff_chunks VALUES(?,?,?,?)")
  return (source: string, values: readonly FileDiff.Info[]) => {
    for (const [position, value] of values.entries()) {
      const { patch, before, after, ...info } = value
      const bytes = Buffer.from(JSON.stringify(value))
      file.run(source, position, value.file ?? null, JSON.stringify(info), bytes.length, createHash("sha256").update(bytes).digest("hex"))
      for (let offset = 0; offset < bytes.length; offset += chunkBytes)
        chunk.run(source, position, offset / chunkBytes, bytes.subarray(offset, offset + chunkBytes))
    }
  }
}

export async function writeColleagueDiffs(main: SQLite, stage: SQLite, batch: string, progress: (bytes: number) => void) {
  const files = stage.query<{ source: string; position: number; name: string | null; info: string; bytes: number; digest: string }, []>(
    "SELECT source,position,name,info,bytes,digest FROM diff_files ORDER BY rowid",
  )
  const chunks = stage.query<{ number: number; data: Uint8Array }, [string, number]>(
    "SELECT number,data FROM diff_chunks WHERE source=? AND position=? ORDER BY number",
  )
  if (!stage.query("SELECT 1 FROM diff_files LIMIT 1").get()) return false
  main.exec("PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000; PRAGMA synchronous=NORMAL; PRAGMA wal_autocheckpoint=0")
  main.run("INSERT INTO chipmate_colleague_diff_batch VALUES (?,?)", [batch, Date.now() + lifetime])
  const pending: { file: NonNullable<ReturnType<typeof files.get>>; number: number; data: Uint8Array }[] = []
  let queued = 0
  let written = 0
  const store = main.transaction(() => {
    for (const { file, number, data } of pending) {
      if (!number) main.run("INSERT INTO chipmate_colleague_diff_file VALUES(?,?,?,?,?,?,?)",
        [batch, file.source, file.position, file.name, file.info, file.bytes, file.digest])
      main.run("INSERT INTO chipmate_colleague_diff_chunk VALUES(?,?,?,?,?)", [batch, file.source, file.position, number, data])
    }
  })
  const flush = async () => {
    if (!pending.length) return
    store.immediate()
    for (const { data } of pending) written += data.length
    pending.length = 0
    queued = 0
    progress(written)
    // 释放写锁后给其他窗口一个获取锁的机会。
    await Bun.sleep(2)
  }
  for (const file of files.iterate()) {
    let bytes = 0
    let expected = 0
    const digest = createHash("sha256")
    for (const { number, data } of chunks.iterate(file.source, file.position)) {
      if (number !== expected++) throw new Error("分享差异分块顺序无效")
      const size = data.length + (number ? 0 : Buffer.byteLength(file.info))
      if (queued + size > 1024 * 1024 || pending.length >= 128) await flush()
      pending.push({ file, number, data })
      queued += size
      digest.update(data)
      bytes += data.length
    }
    if (bytes !== file.bytes || digest.digest("hex") !== file.digest) throw new Error("分享差异校验失败")
  }
  await flush()
  return true
}

export async function cleanColleagueDiffs(db: SQLite, abandoned?: string) {
  db.exec("PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000; PRAGMA wal_autocheckpoint=0")
  if (abandoned) db.run(`UPDATE chipmate_colleague_diff_batch SET expires=0 WHERE id=?
    AND NOT EXISTS(SELECT 1 FROM chipmate_colleague_diff_ref WHERE batch=?)`, [abandoned, abandoned])
  const find = db.query<{ id: string }, [number]>(`SELECT id FROM chipmate_colleague_diff_batch b WHERE expires<=?
    AND NOT EXISTS(SELECT 1 FROM chipmate_colleague_diff_ref r WHERE r.batch=b.id)
    ORDER BY expires LIMIT 16`)
  for (const { id } of find.all(Date.now())) {
    const clear = db.transaction(() => {
      if (db.query("SELECT 1 FROM chipmate_colleague_diff_ref WHERE batch=? LIMIT 1").get(id)) return false
      const removed = db.run(`DELETE FROM chipmate_colleague_diff_chunk WHERE rowid IN (
        SELECT rowid FROM chipmate_colleague_diff_chunk WHERE batch=? LIMIT 2)`, [id])
      if (removed.changes) return true
      db.run("DELETE FROM chipmate_colleague_diff_batch WHERE id=?", [id])
      return false
    })
    while (clear.immediate()) await Bun.sleep(2)
  }
}

export async function loadColleagueDiffs(read: Read, session: string, options: { file?: string; headers?: boolean } = {}) {
  type Header = { batch: string; source: string; position: number; info: string; bytes: number; digest: string }
  const rows = await read<Header>(`SELECT f.batch,f.source,f.position,f.info,f.bytes,f.digest
    FROM chipmate_colleague_diff_ref r JOIN chipmate_colleague_diff_file f ON f.batch=r.batch AND f.source=r.source
    WHERE r.session=? ${options.file === undefined ? "" : "AND f.name=?"} ORDER BY f.position`,
    options.file === undefined ? [session] : [session, options.file])
  const result: FileDiff.Info[] = []
  for (const row of rows) {
    if (options.headers) {
      result.push({ ...JSON.parse(row.info), patch: "" })
      continue
    }
    const blocks: Uint8Array[] = []
    const digest = createHash("sha256")
    let bytes = 0
    for (let number = 0; bytes < row.bytes; number++) {
      const [chunk] = await read<{ data: Uint8Array }>(`SELECT data FROM chipmate_colleague_diff_chunk
        WHERE batch=? AND source=? AND position=? AND number=?`, [row.batch, row.source, row.position, number])
      if (!chunk?.data.length || bytes + chunk.data.length > row.bytes) throw new Error("分享差异内容不完整")
      blocks.push(chunk.data)
      digest.update(chunk.data)
      bytes += chunk.data.length
    }
    if (digest.digest("hex") !== row.digest) throw new Error("分享差异校验失败")
    result.push(JSON.parse(Buffer.concat(blocks, bytes).toString("utf8")))
  }
  return result
}

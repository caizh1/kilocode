import { Database } from "bun:sqlite"
import { openSync, closeSync, readSync } from "node:fs"
import { decodeFrame, decodeRow, releaseLargeRecord } from "./colleague-archive"
import { colleagueImporter } from "./colleague-importer"
import { stageColleagueDiffs, writeColleagueDiffs } from "./colleague-diffs"

export type StageInput = {
  kind: "stage"
  filename: string
  output: string
  size: number
  key: string
  database?: string
  batch: string
  context: Parameters<typeof colleagueImporter>[2]
}

// 工作线程顺序预读小记录；超过窗口的单条正文单独处理。
export async function stageArchive(input: StageInput, progress: (bytes: number) => void) {
  const db = new Database(input.output, { create: true })
  const buffer = Buffer.allocUnsafe(512 * 1024)
  let start = -1
  let end = -1
  try {
    const fd = openSync(input.filename, "r")
    try {
      function read(offset: number, size: number) {
        if (offset < 0 || size < 0 || offset + size > input.size) throw new Error("分享归档长度无效")
        if (offset >= start && offset + size <= end) return buffer.subarray(offset - start, offset - start + size)
        const target = size > buffer.length ? Buffer.allocUnsafe(size) : buffer
        const wanted = Math.min(target.length, input.size - offset)
        let used = 0
        while (used < wanted) {
          const count = readSync(fd, target, used, wanted - used, offset + used)
          if (!count) throw new Error("分享归档不完整")
          used += count
        }
        if (target === buffer) { start = offset; end = offset + used }
        return target.subarray(0, size)
      }
      function frameAt(offset: number) {
        const size = read(offset, 4).readUInt32LE()
        if (size < 2 || size > 8192) throw new Error("分享记录头无效")
        return decodeFrame(read(offset + 4, size), offset, input.size)
      }
      const first = frameAt(0)
      if (first.kind !== "sessions") throw new Error("分享没有根会话")
      const mapper = colleagueImporter(first.session, input.key, input.context)
      db.exec(`PRAGMA journal_mode=DELETE; PRAGMA cache_size=-4096;
        CREATE TABLE sessions(info TEXT NOT NULL);
        CREATE TABLE messages(id TEXT, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT);
        CREATE TABLE parts(id TEXT, session_id TEXT, message_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT);
        CREATE TABLE todos(session_id TEXT, content TEXT, status TEXT, priority TEXT, position INTEGER, time_created INTEGER, time_updated INTEGER);
        BEGIN`)
      const sessions = db.prepare("INSERT INTO sessions VALUES(?)")
      const messages = db.prepare("INSERT INTO messages VALUES(?,?,?,?,?)")
      const parts = db.prepare("INSERT INTO parts VALUES(?,?,?,?,?,?)")
      const todos = db.prepare("INSERT INTO todos VALUES(?,?,?,?,?,?,?)")
      const saveDiffs = stageColleagueDiffs(db)
      const updated = Date.now()
      let reported = 0
      const scanLimit = input.database ? Math.floor(input.size * 1.75) : input.size * 2
      const report = (done: number) => {
        if (done - reported < 256 * 1024) return
        progress(done)
        reported = done
      }
      for (const pass of [0, 1]) {
        for (let offset = 0; offset < input.size;) {
          const frame = frameAt(offset)
          if (!pass) {
            if (frame.kind === "sessions") mapper.registerSession(frame.session, decodeRow(read(frame.body, frame.bytes), frame).parent)
            if (frame.kind === "messages" && frame.id) mapper.registerMessage(frame.id, frame.session)
          } else {
            const row = decodeRow(read(frame.body, frame.bytes), frame)
            switch (frame.kind) {
              case "sessions": {
                const info = mapper.session(row)
                if (info.summary?.diffs?.length) {
                  const { diffs, ...counts } = info.summary
                  saveDiffs(info.id, diffs)
                  info.summary = counts
                }
                sessions.run(JSON.stringify(info))
                break
              }
              case "messages": {
                const m = mapper.message(row)
                messages.run(m.id, m.session_id, m.time_created, updated, JSON.stringify(m.data))
                break
              }
              case "parts": {
                const p = mapper.part(row)
                parts.run(p.id, p.session_id, p.message_id, p.time_created, updated, JSON.stringify(p.data))
                break
              }
              case "todos": {
                const t = mapper.todo(row)
                todos.run(t.session_id, t.content, t.status, t.priority, t.position, updated, updated)
                break
              }
            }
            releaseLargeRecord(frame.bytes)
          }
          offset = frame.next
          report(Math.floor((pass * input.size + offset) * scanLimit / (input.size * 2)))
        }
      }
      db.exec("COMMIT")
      const bytes = db.query<{ bytes: number }, []>("SELECT coalesce(sum(bytes),0) AS bytes FROM diff_files").get()?.bytes ?? 0
      const hasDiffs = bytes > 0
      if (hasDiffs && input.database) {
        const main = new Database(input.database, { readwrite: true, create: false })
        try {
          await writeColleagueDiffs(main, db, input.batch, (done) => report(scanLimit + Math.floor(done * (input.size * 2 - scanLimit) / bytes)))
        } finally {
          main.close()
        }
      }
      return { root: mapper.rootID, hasDiffs }
    } finally {
      closeSync(fd)
    }
  } finally {
    db.close()
  }
}

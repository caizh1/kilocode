import type { SessionID } from "@/session/schema"
import { createHash } from "node:crypto"
import type { FileHandle } from "node:fs/promises"
import { encodeRow, manifest, releaseLargeRecord, writeBytes, type RowKind } from "./colleague-archive"
import { clean, displayText, record, visibleMessage, visiblePart, type RecordData } from "./colleague-content"
import { loadColleagueDiffs } from "./colleague-diffs"

type Head = { id: SessionID; parent_id: SessionID | null; title: string; time_created: number }
type Ordered = { id: string; time_created: number }
export type Source = { id: string; directory: string; project: string }
export type Read = <T>(query: string, params?: (string | number)[]) => Promise<T[]>
export type Progress = (bytes: number) => void

export function snapshotHeads(read: Read, source: Source) {
  return read<Head>(`WITH RECURSIVE descendants(id) AS (
    SELECT id FROM session WHERE id=? AND project_id=? AND directory=?
    UNION
    SELECT child.id FROM session child JOIN descendants d ON child.parent_id=d.id
      WHERE child.project_id=? AND child.directory=?
  ) SELECT id,parent_id,title,time_created FROM session WHERE id IN (SELECT id FROM descendants) ORDER BY time_created,id`,
  [source.id, source.project, source.directory, source.project, source.directory])
}

function orderTree(root: Head, rows: Head[]) {
  const children = new Map<SessionID, Head[]>()
  for (const row of rows) {
    if (row.id === root.id || !row.parent_id) continue
    const list = children.get(row.parent_id) ?? []
    list.push(row)
    children.set(row.parent_id, list)
  }
  const stack = [root]
  const ordered: Head[] = []
  while (stack.length) {
    const row = stack.pop()!
    ordered.push(row)
    const next = children.get(row.id)
    if (next) for (let index = next.length - 1; index >= 0; index--) stack.push(next[index]!)
  }
  return ordered
}

// SQLite 只把分享所需的文件名与选段交给 JS，避免把附件原文读入运行时。
const partData = `CASE json_extract(data, '$.type')
  WHEN 'file' THEN json_object('type', 'file', 'filename', json_extract(data, '$.filename'),
    'source', json_object('path', json_extract(data, '$.source.path'),
    'text', json_object('value', json_extract(data, '$.source.text.value'))))
  WHEN 'tool' THEN CASE WHEN json_type(data, '$.state.attachments') = 'array' THEN
    json_set(json_remove(data, '$.state.attachments', '$.providerMetadata', '$.state.providerMetadata'),
      '$.state.attachments', json((SELECT json_group_array(json_object('filename', json_extract(value, '$.filename')))
        FROM json_each(data, '$.state.attachments') WHERE type = 'object')))
    WHEN json_type(data, '$.providerMetadata') IS NOT NULL OR json_type(data, '$.state.providerMetadata') IS NOT NULL
    THEN json_remove(data, '$.providerMetadata', '$.state.providerMetadata') ELSE data END
  ELSE json_remove(data, '$.providerMetadata', '$.providerOptions') END`

export async function snapshot(read: Read, source: Source, output?: FileHandle, progress?: Progress) {
  const heads = await snapshotHeads(read, source)
  const root = heads.find((head) => head.id === source.id)
  if (!root) return { type: "not-found" } as const

  const hash = createHash("sha256")
  const pending: Buffer[] = []
  let buffered = 0
  let written = 0
  let bytes = 0
  let counted = 0
  async function flush() {
    if (!output || !buffered) return
    await writeBytes(output, Buffer.concat(pending, buffered), written)
    written += buffered
    buffered = 0
    pending.length = 0
    progress?.(written)
  }
  async function emit(kind: RowKind, row: RecordData) {
    const start = bytes
    for (const buffer of encodeRow(kind, row)) {
      hash.update(buffer)
      bytes += buffer.length
      if (!output) continue
      pending.push(buffer)
      buffered += buffer.length
      if (buffered >= 256 * 1024) await flush()
    }
    if (!output && bytes - counted >= 256 * 1024) {
      counted = bytes
      progress?.(bytes)
    }
    releaseLargeRecord(bytes - start)
  }
  for (const session of orderTree(root, heads)) {
    const [fields] = await read<{ summary_diffs: string | null }>(
      "SELECT summary_diffs FROM session WHERE id=?", [session.id],
    )
    const diffs = await loadColleagueDiffs(read, session.id)
    await emit("sessions", {
      id: session.id,
      parent: session.id === source.id ? null : session.parent_id,
      title: displayText(session.title),
      created: session.time_created,
      diffs: diffs.length ? diffs : fields?.summary_diffs ? clean(JSON.parse(fields.summary_diffs)) : null,
    })
    let cursor: Ordered | undefined
    for (;;) {
      const messages: Ordered[] = await read<Ordered>(
        `SELECT id,time_created FROM message WHERE session_id=? ${cursor ? "AND (time_created,id)>(?,?)" : ""}
          ORDER BY time_created,id LIMIT 64`,
        cursor ? [session.id, cursor.time_created, cursor.id] : [session.id],
      )
      if (!messages.length) break
      cursor = messages.at(-1)
      const keys = messages.map((message) => message.id)
      const parts = await read<Ordered & { message_id: string }>(
        `SELECT id,time_created,message_id FROM part INDEXED BY part_message_id_id_idx
          WHERE message_id IN (${keys.map(() => "?").join(",")}) AND session_id=?
          ORDER BY message_id,time_created,id`, [...keys, session.id],
      )
      const grouped = Map.groupBy(parts, (part) => part.message_id)
      for (const message of messages) {
        const [fields] = await read<{ data: string }>(`SELECT
          json_remove(data,'$.system','$.editorContext','$.tools','$.providerMetadata','$.providerOptions') AS data
          FROM message WHERE id=?`, [message.id])
        if (!fields) continue
        await emit("messages", {
          id: message.id, session: session.id, created: message.time_created,
          data: visibleMessage(record(JSON.parse(fields.data))),
        })
        for (const part of grouped.get(message.id) ?? []) {
          const [value] = await read<{ data: string }>(`SELECT ${partData} AS data FROM part WHERE id=?`, [part.id])
          if (!value) continue
          await emit("parts", {
            id: part.id, session: session.id, message: message.id, created: part.time_created,
            data: visiblePart(record(JSON.parse(value.data))),
          })
        }
      }
    }
    let position = -1
    for (;;) {
      const todos = await read<{ content: string; status: string; priority: string; position: number }>(
        "SELECT content,status,priority,position FROM todo WHERE session_id=? AND position>? ORDER BY position LIMIT 64",
        [session.id, position],
      )
      if (!todos.length) break
      for (const todo of todos) await emit("todos", { ...todo, content: displayText(todo.content), session: session.id })
      position = todos.at(-1)!.position
    }
  }
  await flush()
  if (!output) progress?.(bytes)
  return { type: "success", heads, manifest: manifest(displayText(root.title), bytes, hash.digest("hex")) } as const
}

export type SnapshotResult = Awaited<ReturnType<typeof snapshot>> | { type: "busy"; sessionIDs: readonly SessionID[] }

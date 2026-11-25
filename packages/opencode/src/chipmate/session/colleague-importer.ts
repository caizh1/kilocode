import { createHash } from "node:crypto"
import { FileDiff } from "@opencode-ai/schema/file-diff"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import { InstallationVersion } from "@opencode-ai/core/installation/version"
import type { DeepMutable } from "@opencode-ai/core/schema"
import { Schema } from "effect"
import { MessageID, PartID, SessionID } from "@/session/schema"
import type { Session } from "@/session/session"
import { clean, list, record, text, visibleMessage, visiblePart, type RecordData } from "./colleague-content"
import { colleaguePrefix } from "./colleague-history"

function time(value: unknown) {
  if (typeof value !== "number" || value < 0 || !Number.isSafeInteger(value)) throw new Error("会话时间格式无效")
  return value
}

const decodeMessage = Schema.decodeUnknownSync(SessionV1.Info)
const decodePart = Schema.decodeUnknownSync(SessionV1.Part)
const decodeDiffs = Schema.decodeUnknownSync(Schema.Array(FileDiff.Info))

function remapTool(data: RecordData, ids: Map<string, SessionID>) {
  if (data.type !== "tool") return data
  const state = record(data.state)
  const remap = (value: unknown) => {
    if (!value || typeof value !== "object") return {}
    const { sessionId, sessionID, task_id, ...fields } = record(value)
    const source = sessionId ?? sessionID ?? task_id
    const target = typeof source === "string" ? ids.get(source) : undefined
    return target ? { ...fields, sessionId: target, sessionID: target, task_id: target } : fields
  }
  return {
    ...data,
    metadata: remap(data.metadata),
    state: { ...state, metadata: remap(state.metadata), input: remap(state.input) },
  }
}

function decodeHistoricalPart(incoming: RecordData, keys: { id: PartID; messageID: MessageID; sessionID: SessionID }) {
  const decoded = Schema.decodeUnknownOption(SessionV1.Part)(incoming)
  if (decoded._tag === "Some") return decoded.value
  return decodePart({
    ...keys,
    type: "text",
    ignored: true,
    text: "历史记录（旧格式）\n" + JSON.stringify(incoming, null, 2),
  })
}

export function colleagueImporter(
  root: string,
  key: string,
  ctx: { directory: string; project: Session.Info["projectID"]; workspace?: Session.Info["workspaceID"] },
) {
  if (!/^[a-f0-9]{64}$/u.test(key)) throw new Error("分享编号无效")
  const ids = new Map<string, SessionID>()
  const messages = new Map<string, { id: MessageID; session: SessionID }>()
  const timeUpdated = Date.now()
  const sessionID = (id: string) => {
    const hash = createHash("sha256")
      .update(JSON.stringify([key, ctx.project, ctx.directory, ctx.workspace, id]))
      .digest("hex")
    return SessionID.make(colleaguePrefix + hash)
  }
  function registerSession(id: string, parent: unknown) {
    if (ids.has(id) || (id !== root && !ids.has(text(parent)))) throw new Error("分享的子会话顺序无效")
    if ((ids.size === 0) !== (id === root)) throw new Error("分享的根会话无效")
    ids.set(id, sessionID(id))
  }
  const session = (row: RecordData): Session.Info => {
    const diffs = Array.isArray(row.diffs) ? decodeDiffs(clean(row.diffs)) as DeepMutable<FileDiff.Info[]> : undefined
    return {
      id: ids.get(text(row.id))!,
      parentID: typeof row.parent === "string" ? ids.get(row.parent) : undefined,
      title: text(row.title),
      slug: ids.get(text(row.id))!,
      projectID: ctx.project,
      workspaceID: ctx.workspace,
      directory: ctx.directory,
      version: InstallationVersion,
      time: { created: time(row.created), updated: timeUpdated },
      metadata: { chipmateColleagueShare: key },
      ...(diffs
        ? { summary: {
          additions: diffs.reduce((sum, diff) => sum + diff.additions, 0),
          deletions: diffs.reduce((sum, diff) => sum + diff.deletions, 0),
          files: diffs.length,
          diffs,
        } }
        : {}),
    }
  }
  function registerMessage(id: string, owner: string) {
    const session = ids.get(owner)
    if (!session || messages.has(id)) throw new Error("分享的消息关联无效")
    messages.set(id, { id: MessageID.ascending(), session })
  }
  function message(row: RecordData) {
    const ref = messages.get(text(row.id))!
    const data = visibleMessage(record(row.data))
    const parent = typeof data.parentID === "string" ? messages.get(data.parentID) : undefined
    if (data.role === "assistant" && parent?.session !== ref.session) throw new Error("分享的问答关联无效")
    const { id, sessionID, ...stored } = decodeMessage({
      ...data,
      id: ref.id,
      sessionID: ref.session,
      ...(data.role === "assistant" ? { parentID: parent!.id, path: { cwd: ctx.directory, root: ctx.directory } } : {}),
    })
    const imported = { ...stored, chipmateColleagueHistory: true }
    return {
      id,
      session_id: sessionID,
      data: imported as DeepMutable<typeof stored>,
      time_created: time(row.created),
    }
  }
  function part(row: RecordData) {
    const message = messages.get(text(row.message))
    if (!message || message.session !== ids.get(text(row.session))) throw new Error("分享的工具记录关联无效")
    const data = remapTool(visiblePart(record(row.data)), ids)
    const marker = data.tail_start_id
    const keys = { id: PartID.ascending(), messageID: message.id, sessionID: message.session }
    const incoming = {
      ...data,
      ...keys,
      ...(data.type === "compaction" && typeof marker === "string" ? { tail_start_id: messages.get(marker)?.id } : {}),
    }
    const { id, sessionID, messageID, ...stored } = decodeHistoricalPart(incoming, keys)
    return {
      id,
      session_id: sessionID,
      message_id: messageID,
      data: stored as DeepMutable<typeof stored>,
      time_created: time(row.created),
    }
  }
  function todo(row: RecordData) {
    const session = ids.get(text(row.session))
    if (!session) throw new Error("分享的待办关联无效")
    return {
      session_id: session,
      content: text(row.content),
      status: text(row.status),
      priority: text(row.priority),
      position: time(row.position),
    }
  }
  return { rootID: sessionID(root), registerSession, session, registerMessage, message, part, todo }
}

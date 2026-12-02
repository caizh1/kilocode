import type { SSEPayload } from "./sdk-sse-adapter"
import type { Part } from "@chipmate/sdk/v2/client"

const maxLength = 32768
const maxParts = 128
type Stream = { session: string; message: string; length: number; blocks: string[]; pending: string[] }

/** 每个连接只接收一次增量。打开新面板时才拼接整段，超过正文折叠上限后只记长度。 */
export class LiveText {
  private readonly open = new Map<string, Stream>()

  clear() { this.open.clear() }

  private remove(session: string, message?: string) {
    for (const [id, part] of this.open) {
      if (part.session === session && (!message || part.message === message)) this.open.delete(id)
    }
  }

  private append(update: Extract<SSEPayload, { type: "message.part.delta" }>["properties"]) {
    const { sessionID, messageID, partID, field, delta } = update
    if (field !== "text") return
    const part = this.open.get(partID)
    if (!part || part.session !== sessionID || part.message !== messageID || part.length > maxLength) return
    part.length += delta.length
    if (part.length > maxLength) { part.blocks = []; part.pending = []; return }
    part.pending.push(delta)
    if (part.pending.length === 64) { part.blocks.push(part.pending.join("")); part.pending = [] }
  }

  observe(event: SSEPayload) {
    if (event.type === "message.part.delta") return this.append(event.properties)
    if (event.type === "session.status" && event.properties.status.type === "idle") return this.remove(event.properties.sessionID)
    if (event.type !== "sync") return
    if (event.name === "session.deleted.1") return this.remove(event.data.sessionID)
    if (event.name === "message.removed.1") return this.remove(event.data.sessionID, event.data.messageID)
    if (event.name === "message.part.removed.1") { this.open.delete(event.data.partID); return }
    if (event.name !== "message.part.updated.1") return
    const part = event.data.part
    if ((part.type !== "reasoning" && part.type !== "text") || part.time?.start === undefined || part.time.end !== undefined) {
      this.open.delete(part.id)
      return
    }
    if (part.text === "" && this.open.has(part.id)) return
    if (!this.open.has(part.id) && this.open.size >= maxParts) this.open.delete(this.open.keys().next().value!)
    this.open.set(part.id, { session: part.sessionID, message: part.messageID, length: part.text.length,
      blocks: part.text.length <= maxLength ? [part.text] : [], pending: [] })
  }

  restore(part: Part): Part {
    if (part.type !== "reasoning" && part.type !== "text") return part
    const stream = this.open.get(part.id)
    if (!stream || stream.session !== part.sessionID || stream.message !== part.messageID || part.time?.end !== undefined || stream.length <= part.text.length) return part
    if (stream.length > maxLength) return { id: part.id, sessionID: part.sessionID, messageID: part.messageID, type: "text",
      text: "较大内容已折叠，可按页查看完整内容。", metadata: { chipmateBody: { type: part.type } } }
    const text = stream.blocks.join("") + stream.pending.join("")
    return text.startsWith(part.text) ? { ...part, text } : part
  }
}

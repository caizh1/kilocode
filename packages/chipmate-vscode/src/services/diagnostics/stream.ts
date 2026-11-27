import type { ConversationTrace, StreamVisibility } from "../../shared/conversation-trace"

type StreamEvent =
  | { type: "message.updated"; properties: { sessionID: string; info: {
      id: string; role: "user" | "assistant"; parentID?: string; time?: { created?: number; completed?: number }; error?: unknown
    } } }
  | { type: "message.removed"; properties: { messageID: string } }
  | { type: "message.part.updated"; properties: { part: {
      id: string; sessionID: string; messageID: string; type: string; text?: string
    } } }
  | { type: "message.part.delta"; properties: {
      partID: string; sessionID: string; messageID: string; field: string; delta: string
    } }
  | { type: "message.part.removed"; properties: { messageID: string; partID: string } }

type Part = {
  kind?: string
  id: string
  first?: number
  last?: number
  snapshot?: number
  longest?: number
  count: number
}
type Message = {
  id: string
  sessionID: string
  role?: "assistant" | "user"
  parentID?: string
  lastText?: number
  longestGap?: number
  started: boolean
  completed?: boolean
  failed?: boolean
  parts: Map<string, Part>
}

export class ConversationStreams {
  private readonly messages = new Map<string, Message>()

  constructor(private readonly now: () => number = () => performance.now()) {}

  observe(
    event: StreamEvent,
    visibility: StreamVisibility,
    emit: (record: ConversationTrace) => void,
  ) {
    switch (event.type) {
      case "message.removed":
        this.messages.delete(event.properties.messageID)
        return
      case "message.part.removed":
        this.messages.get(event.properties.messageID)?.parts.delete(event.properties.partID)
        return
      case "message.updated":
        this.observeMessage(event.properties, visibility, emit)
        return
      case "message.part.updated":
        this.observePart(event.properties.part, visibility, emit)
        return
      case "message.part.delta":
        this.observeDelta(event.properties, visibility, emit)
    }
  }

  private observeMessage(
    { sessionID, info }: Extract<StreamEvent, { type: "message.updated" }>["properties"],
    visibility: StreamVisibility,
    emit: (record: ConversationTrace) => void,
  ) {
    const message = this.message(info.id, sessionID)
    if (message.completed) return
    if (info.role === "user") {
      message.role = "user"
      message.parts.clear()
      return
    }
    if (!message.role) emit({
      stage: "assistant-linked", sessionID, messageID: info.id, parentID: info.parentID, role: "assistant", visibility,
    })
    message.role = "assistant"
    message.parentID = info.parentID
    this.first(message, visibility, emit)
    if (info.time?.completed === undefined) return
    message.completed = true
    message.failed = !!info.error
    if (message.started)
      this.finish(message, visibility, emit, "stream-finished", info.error ? "响应异常结束" : "收到完成事件")
    message.parts.clear()
  }

  private observePart(
    data: Extract<StreamEvent, { type: "message.part.updated" }>["properties"]["part"],
    visibility: StreamVisibility,
    emit: (record: ConversationTrace) => void,
  ) {
    const message = this.message(data.messageID, data.sessionID)
    if (message.role === "user" || (message.completed && message.started)) return
    const part = this.part(message, data.id)
    if (!part.kind && data.type === "text" && part.first !== undefined) {
      if (part.longest !== undefined && (message.lastText === undefined || message.lastText <= part.first))
        message.longestGap = Math.max(message.longestGap ?? 0, part.longest)
      this.observeText(message, part.first)
      if (part.last !== undefined) message.lastText = Math.max(message.lastText ?? part.last, part.last)
    }
    part.kind = data.type
    if (data.type !== "text") return
    if (part.snapshot === undefined && data.text?.trim()) part.snapshot = this.now()
    this.first(message, visibility, emit)
    // 静态回复可能先发布已完成的消息，再发布正文片段。
    if (message.completed && message.started) {
      this.finish(message, visibility, emit, "stream-finished", message.failed ? "响应异常结束" : "收到完成事件")
      message.parts.clear()
    }
  }

  private observeDelta(
    data: Extract<StreamEvent, { type: "message.part.delta" }>["properties"],
    visibility: StreamVisibility,
    emit: (record: ConversationTrace) => void,
  ) {
    if (data.field !== "text" || !data.delta) return
    const message = this.message(data.messageID, data.sessionID)
    if (message.role === "user" || message.completed) return
    const part = this.part(message, data.partID)
    if (part.kind && part.kind !== "text") return
    // 只有空白的首个片段不会导致界面出现正文。
    if (part.first === undefined && !data.delta.trim()) return
    const now = this.now()
    part.first ??= now
    if (!part.kind && part.last !== undefined) part.longest = Math.max(part.longest ?? 0, now - part.last)
    part.last = now
    part.count++
    if (part.kind === "text") {
      this.observeText(message, now)
      this.first(message, visibility, emit)
    }
  }

  private observeText(message: Message, now: number) {
    if (message.lastText !== undefined) {
      if (now < message.lastText) return
      message.longestGap = Math.max(message.longestGap ?? 0, now - message.lastText)
    }
    message.lastText = now
  }

  clear(emit: (row: ConversationTrace) => void, reason: string, sessionID?: string) {
    for (const message of this.messages.values()) {
      if (sessionID && sessionID !== message.sessionID) continue
      if (message.started && !message.completed) this.finish(message, "unknown", emit, "stream-interrupted", reason)
      this.messages.delete(message.id)
    }
  }

  private message(id: string, sessionID: string) {
    const current = this.messages.get(id)
    if (current) return current
    const message: Message = { id, sessionID, started: false, parts: new Map() }
    this.messages.set(id, message)
    if (this.messages.size > 512) this.messages.delete(this.messages.keys().next().value!)
    return message
  }

  private part(message: Message, id: string) {
    const current = message.parts.get(id)
    if (current) return current
    const part: Part = { id, count: 0 }
    message.parts.set(id, part)
    if (message.parts.size > 64) message.parts.delete(message.parts.keys().next().value!)
    return part
  }

  private first(message: Message, visibility: StreamVisibility, emit: (row: ConversationTrace) => void) {
    if (message.role !== "assistant" || message.started) return
    const part = [...message.parts.values()]
      .filter((part) => part.kind === "text" && (part.first ?? part.snapshot) !== undefined)
      .sort((a, b) => (a.first ?? a.snapshot!) - (b.first ?? b.snapshot!))[0]
    if (!part) return
    message.started = true
    emit({
      stage: "stream-received", sessionID: message.sessionID, messageID: message.id, parentID: message.parentID,
      partID: part.id, streamEvidence: part.first !== undefined ? "delta" : "snapshot", visibility,
    })
  }

  private finish(
    message: Message,
    visibility: StreamVisibility,
    emit: (row: ConversationTrace) => void,
    stage: "stream-finished" | "stream-interrupted",
    result: string,
  ) {
    const parts = [...message.parts.values()].filter((part) => part.kind === "text")
    emit({
      stage, sessionID: message.sessionID, messageID: message.id, parentID: message.parentID, visibility, result,
      elapsed: message.longestGap,
      count: parts.reduce((count, part) => count + part.count, 0),
    })
  }
}

const rateCodes = new Set(["429", "rate_limit_exceeded", "rate_limit_error", "too_many_requests"])
const quotaCodes = new Set(["insufficient_quota", "quota_exceeded", "billing_hard_limit_reached", "insufficient_balance"])

/** 有界解析，仅提取用量和结束标记，不保存响应正文。 */
export class AiUsage {
  inputTokens: number | undefined
  outputTokens: number | undefined
  complete = false
  failed = false
  get unknownReason() {
    return this.exceeded
      ? "observer_limit"
      : this.inputTokens === undefined || this.outputTokens === undefined
        ? "upstream_missing"
        : undefined
  }
  private buffer = ""
  private event = ""
  private eventOverflow = false
  private decoder = new TextDecoder()
  private overflow = false
  private exceeded = false
  constructor(private readonly streaming: boolean, private readonly onRateLimit?: () => void) {}
  push(chunk: Uint8Array) {
    const text = this.decoder.decode(chunk, { stream: true })
    if (!this.streaming) {
      if (this.buffer.length + text.length > 2_000_000) {
        this.buffer = ""
        this.overflow = true
        this.exceeded = true
      }
      if (!this.overflow) this.buffer += text
      return
    }
    for (const line of text.split(/(?<=\n)/u)) {
      if (this.buffer.length + line.length > 1_000_000) {
        this.buffer = ""
        this.overflow = true
        this.exceeded = true
      }
      if (!this.overflow) this.buffer += line
      if (!line.endsWith("\n")) continue
      if (this.overflow) this.eventOverflow = true
      else this.consumeLine(this.buffer)
      this.buffer = ""
      this.overflow = false
    }
  }
  end() {
    if (this.streaming) {
      if (!this.overflow && this.buffer) this.consumeLine(this.buffer)
      if (!this.overflow && !this.eventOverflow && this.event) this.parse(this.event.trim())
    } else if (!this.overflow) this.parse(this.buffer)
    this.buffer = ""
    this.event = ""
  }
  private consumeLine(line: string) {
    if (line === "\n" || line === "\r\n") {
      if (!this.eventOverflow && this.event) this.parse(this.event.trim())
      this.event = ""
      this.eventOverflow = false
      return
    }
    if (!line.startsWith("data:") || this.eventOverflow) return
    const data = line.slice(5).replace(/^ /u, "").replace(/\r?\n$/u, "")
    if (this.event.length + data.length + 1 > 1_000_000) {
      this.event = ""
      this.eventOverflow = this.exceeded = true
      return
    }
    this.event += data + "\n"
  }
  private parse(text: string) {
    if (text === "[DONE]") {
      this.complete = true
      return
    }
    let value: Record<string, unknown>
    try {
      value = JSON.parse(text)
    } catch {
      return
    }
    if (!value || typeof value !== "object") return
    const type = typeof value.type === "string" ? value.type : ""
    const response = object(value.response)
    const error = object(value.error) ?? object(response?.error)
    const frame = error ?? (["error", "response.failed", "response.incomplete"].includes(type) ? value : undefined)
    if (value.error || frame) this.failed = true
    if (frame) {
      const codes = [frame.code, frame.type, frame.status]
        .filter((code) => typeof code === "string" || typeof code === "number")
        .map((code) => String(code).toLowerCase())
      if (this.streaming && codes.some((code) => rateCodes.has(code)) && !codes.some((code) => quotaCodes.has(code)))
        this.onRateLimit?.()
    }
    if (["message_stop", "response.completed"].includes(type)) this.complete = true
    const nested = value.response ?? value.message
    const usage = value.usage ?? (nested && typeof nested === "object" && "usage" in nested ? nested.usage : undefined)
    if (!usage || typeof usage !== "object") return
    const data = usage as Record<string, unknown>
    this.inputTokens = count(data.prompt_tokens ?? data.input_tokens) ?? this.inputTokens
    this.outputTokens = count(data.completion_tokens ?? data.output_tokens) ?? this.outputTokens
  }
}
function object(value: unknown) {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

function count(value: unknown) {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined
}

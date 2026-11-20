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
  private decoder = new TextDecoder()
  private overflow = false
  private exceeded = false
  constructor(private readonly streaming: boolean) {}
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
      if (!this.overflow && this.buffer.startsWith("data:")) this.parse(this.buffer.slice(5).trim())
      this.buffer = ""
      this.overflow = false
    }
  }
  end() {
    if (!this.streaming && !this.overflow) this.parse(this.buffer)
    this.buffer = ""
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
    if (value.error || ["error", "response.failed", "response.incomplete"].includes(String(value.type)))
      this.failed = true
    if (["message_stop", "response.completed"].includes(String(value.type))) this.complete = true
    const nested = value.response ?? value.message
    const usage = value.usage ?? (nested && typeof nested === "object" && "usage" in nested ? nested.usage : undefined)
    if (!usage || typeof usage !== "object") return
    const data = usage as Record<string, unknown>
    this.inputTokens = count(data.prompt_tokens ?? data.input_tokens) ?? this.inputTokens
    this.outputTokens = count(data.completion_tokens ?? data.output_tokens) ?? this.outputTokens
  }
}
function count(value: unknown) {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined
}

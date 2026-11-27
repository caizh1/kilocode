import { expect, test } from "bun:test"
import { CodeParser } from "../../../../src/indexing/processors/parser"
import { codeEmbeddingInput } from "../../../../src/indexing/rag-checkpoint"

test("长函数保留所有调用和所属函数，尾部语句也不丢失", async () => {
  const parser = new CodeParser()
  const calls = Array.from({ length: 60 }, (_, index) => `  setup_register(port, ${index});`)
  const content = ["void configure_port(int port) {", ...calls, "  clear_irq(port);", "}"].join("\n")
  try {
    const chunks = await parser.parseFile("driver.c", { content })
    for (const call of [...calls, "clear_irq(port);"]) {
      expect(chunks.some((block) => block.identifier === "configure_port" && block.content.includes(call))).toBe(true)
    }
  } finally {
    await parser.dispose()
  }
})

test("同一文件内涵盖指针返回、宏修饰和有语义线索的短函数", async () => {
  const parser = new CodeParser()
  const content = [
    "struct request *lookup_request(struct state *s) { return &s->pending[lookup_slot(s->status_register)]; }",
    "static int __init controller_init(void) { return setup_controller_registers(); }",
    "bool ready(void) { return reg & UFS_RDY; }",
    "bool stub(void) { return true; }",
  ].join("\n")
  try {
    const chunks = await parser.parseFile("driver.c", { content })
    expect(chunks.find((block) => block.identifier === "lookup_request")?.content).toContain("lookup_slot")
    expect(chunks.find((block) => block.identifier === "controller_init")?.content).toContain("static int __init")
    expect(chunks.find((block) => block.identifier === "ready")?.content).toContain("UFS_RDY")
    expect(chunks.some((block) => block.identifier === "stub")).toBe(false)
  } finally {
    await parser.dispose()
  }
})

test("按行切片重新选择分界时，正文逐行还原", async () => {
  const parser = new CodeParser()
  const lines = Array.from({ length: 12 }, (_, index) => `setting_${index}: ${"x".repeat(90)}`)
  try {
    const chunks = await parser.parseFile("config.yaml", { content: lines.join("\n") })
    expect(chunks).toHaveLength(2)
    for (const chunk of chunks) {
      expect(chunk.content).toBe(lines.slice(chunk.start_line - 1, chunk.end_line).join("\n"))
    }
    expect(chunks.flatMap((chunk) => chunk.content.split("\n"))).toEqual(lines)
  } finally {
    await parser.dispose()
  }
})

test("分块优先沿语句边界并把前置说明交给 embedding，引用仍对应原文", async () => {
  const parser = new CodeParser()
  const before = Array.from({ length: 27 }, (_, index) => "  configure_controller_register(port, " + index + ");")
  const description = "/* 通知 SCSI 层设备已经复位，并保留中断恢复语义。 */"
  const notify = "  scsi_report_bus_reset(hba->host, 0);"
  const lines = ["/** 复位设备及控制器。 */", "int restore_host(void) {", ...before, description, notify, "}"]
  try {
    const chunks = await parser.parseFile("driver.c", { content: lines.join("\n") })
    const evidence = chunks.find((block) => block.content.includes(notify))
    expect(evidence?.content).toContain(description + "\n" + notify)
    if (!evidence) throw new Error("通知调用未被索引")
    expect(evidence.content).toBe(lines.slice(evidence.start_line - 1, evidence.end_line).join("\n"))
    expect(codeEmbeddingInput(evidence)).toContain("复位设备及控制器")
  } finally {
    await parser.dispose()
  }
})

test("局部解析失败时只兜底未覆盖的源码", async () => {
  const parser = new CodeParser()
  const lines = [
    "int ordinary(void) { return get_status_register(); }",
    "@@@ recover_boot_register_status !!!",
    "int remains(void) { return read_more(); }",
  ]
  try {
    const chunks = await parser.parseFile("driver.c", { content: lines.join("\n") })
    expect(chunks.find((block) => block.identifier === "ordinary")?.content).toBe(lines[0])
    expect(chunks.filter((block) => block.content.includes(lines[0]))).toHaveLength(1)
    const recovered = chunks.find((block) => block.type === "fallback_chunk")
    expect(recovered?.start_line).toBe(2)
    expect(recovered?.content).toBe(lines.slice(1).join("\n"))
  } finally {
    await parser.dispose()
  }
})

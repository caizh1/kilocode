import { mkdir, open, rename, rm } from "node:fs/promises"
import path from "node:path"
import { stringifyBoundedJson } from "./bounded-json"

/** 清单保持原 JSON 格式，按记录编码；单条仍受上限保护，不复制整个项目目录。 */
export async function writeManifest(file: string, value: Record<string, unknown>): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true })
  const temporary = `${file}.${globalThis.crypto.randomUUID()}.tmp`
  const handle = await open(temporary, "wx")
  let buffer = ""
  const append = async (text: string) => {
    buffer += text
    if (buffer.length < 128 * 1024) return
    await handle.writeFile(buffer)
    buffer = ""
  }
  const encode = (input: unknown) => stringifyBoundedJson(input, { label: "索引清单条目" })
  try {
    await append("{")
    let fields = 0
    for (const [key, input] of Object.entries(value)) {
      if (input === undefined) continue
      await append(`${fields++ ? "," : ""}${JSON.stringify(key)}:`)
      if (key === "records" && input && typeof input === "object") {
        await append("{")
        let entries = 0
        for (const name of Object.keys(input)) {
          await append(`${entries++ ? "," : ""}${JSON.stringify(name)}:${encode((input as Record<string, unknown>)[name])}`)
        }
        await append("}")
      } else if (Array.isArray(input)) {
        await append("[")
        for (let index = 0; index < input.length; index++) await append(`${index ? "," : ""}${encode(input[index])}`)
        await append("]")
      } else {
        await append(encode(input))
      }
    }
    await append("}")
    if (buffer) await handle.writeFile(buffer)
    await handle.close()
    await rename(temporary, file)
  } catch (error) {
    await handle.close().catch((failure) => console.warn("关闭索引清单失败", failure))
    await rm(temporary, { force: true })
    throw error
  }
}

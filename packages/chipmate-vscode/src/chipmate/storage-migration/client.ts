import { createInterface } from "node:readline"
import { spawn } from "../../util/process"

function completed(result: { code: number | null; error?: Error }, directory: string | undefined, failure?: string) {
  if (result.error) throw result.error
  if (result.code !== 0 || !directory) throw new Error(failure ?? "数据迁移未完成，原始数据已保留")
  return directory
}

export async function runStorageMigration(input: {
  cli: string
  source: string
  env: NodeJS.ProcessEnv
  safe: (pid: number) => Promise<void>
  progress: (phase: string, bytes: number, total: number) => void
}) {
  const child = spawn(input.cli, ["storage-migrate", input.source], { env: input.env, stdio: ["pipe", "pipe", "pipe"] })
  const exited = new Promise<{ code: number | null; error?: Error }>((resolve) => {
    child.once("error", (error) => resolve({ code: null, error }))
    child.once("close", (code) => resolve({ code }))
  })
  child.stderr?.resume()
  if (!child.stdout || !child.stdin || !child.pid) throw new Error("数据迁移进程未能启动")
  const reader = createInterface({ input: child.stdout })
  let directory: string | undefined
  let failure: string | undefined
  child.stdin.on("error", (error) => {
    failure = `迁移控制通道已关闭：${error.message}`
  })
  try {
    for await (const line of reader) {
      if (!line.startsWith("{")) continue
      const event = JSON.parse(line) as {
        type: string
        phase?: string
        bytes?: number
        total?: number
        directory?: string
        message?: string
      }
      if (event.type === "safety") {
        try {
          await Promise.race([
            input.safe(child.pid),
            exited.then(() => {
              throw new Error("迁移进程已退出")
            }),
          ])
          child.stdin.write('{"safe":true}\n')
        } catch (error) {
          failure = error instanceof Error ? error.message : "暂未满足安全迁移条件"
          child.stdin.write('{"safe":false}\n')
        }
      }
      if (event.type === "progress") input.progress(event.phase ?? "checking", event.bytes ?? 0, event.total ?? 0)
      if (event.type === "error" && event.message) {
        failure = failure ? `${failure}；${event.message}` : event.message
      }
      if (event.type === "complete") directory = event.directory
    }
    const result = await exited
    return completed(result, directory, failure)
  } finally {
    reader.close()
    child.stdin.end()
    if (child.exitCode === null) child.kill()
    await exited
  }
}

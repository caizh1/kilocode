import { Effect } from "effect"
import path from "path"
import type { FSUtil } from "@opencode-ai/core/fs-util"

export namespace ChipMateSnapshotConfig {
  // 只配置独立快照仓库；整段写入避免为每个配置项启动 Git 子进程。
  const settings = [
    "[core]",
    "\tautocrlf = false",
    "\tlongpaths = true",
    "\tsymlinks = true",
    "\tfsmonitor = false",
    "\tuntrackedCache = true",
    "[feature]",
    "\tmanyFiles = true",
    "[index]",
    "\tversion = 4",
    "\tthreads = true",
    "",
  ].join("\n")

  // 调用方持有快照锁。既有快照也只补写一次，不改动用户仓库配置。
  export const configure = Effect.fnUntraced(function* (input: { gitdir: string; fs: FSUtil.Interface }) {
    const file = path.join(input.gitdir, "config")
    const current = yield* input.fs.readFileString(file).pipe(Effect.orDie)
    if (current.includes(settings)) return
    yield* input.fs.writeFileString(file, current.trimEnd() + "\n" + settings).pipe(Effect.orDie)
  })
}

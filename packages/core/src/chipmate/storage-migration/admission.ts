import path from "node:path"
import { resolveStorageLocation } from "./location"
import { identity, registerParticipant } from "./coordination"
import { assertStorageRuntime } from "./runtime"
import { readState } from "./transaction"

let registered: Promise<void> | undefined

/** 必须在创建业务目录或打开数据库之前调用。 */
export function admitStorageRuntime(role: "backend" | "indexer" | "worker" = "backend") {
  const source = process.env.CHIPMATE_STORAGE_SOURCE
  const root = process.env.CHIPMATE_STORAGE_ROOT
  if (process.env.CHIPMATE_PRODUCT_PROFILE !== "chipmate-v2" || !source || !root || path.basename(source) !== "v2")
    return Promise.resolve()
  return (registered ??= (async () => {
    const location = await resolveStorageLocation(path.dirname(source), {
      home: process.env.CHIPMATE_TEST_STORAGE_HOME,
    })
    const state = await readState(location)
    if (state && ["source-moved", "committed"].includes(state.phase))
      throw new Error("本地数据正在恢复目录切换，请完成恢复后再启动写入")
    assertStorageRuntime(root, source, process.env.CHIPMATE_STORAGE_GENERATION)
    const owner = await identity(process.pid)
    if (!owner) throw new Error("无法确认数据写入进程身份")
    await registerParticipant(
      location,
      owner,
      role,
      path.resolve(root) === path.resolve(source) ? "legacy" : "current",
      process.env.CHIPMATE_VERSION ?? "unknown",
    )
    // 退出留下的登记由启动身份判定失效，不通过时间戳回收活跃进程。
  })())
}

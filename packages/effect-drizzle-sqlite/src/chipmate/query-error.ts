import { EffectDrizzleQueryError } from "drizzle-orm/effect-core/errors"
import * as Cause from "effect/Cause"
import { isSqlError } from "effect/unstable/sql/SqlError"

function resultCode(error: unknown) {
  if (!isSqlError(error)) return undefined
  const driver = error.reason.cause
  if (!driver || typeof driver !== "object") return undefined
  if ("code" in driver && typeof driver.code === "string" && /^SQLITE_[A-Z0-9_]{1,48}$/.test(driver.code)) {
    return driver.code
  }
  // Node SQLite 使用 errcode 保存数值结果码。驱动消息可能含有业务正文。
  const number = "errcode" in driver ? driver.errcode : undefined
  return typeof number === "number" && Number.isSafeInteger(number) && number > 0 ? number : undefined
}

export class SqliteQueryError extends EffectDrizzleQueryError {
  private readonly resultCode: string | number | undefined

  constructor(query: string, params: readonly unknown[], error: unknown) {
    super({ query, params: params.map(() => "<redacted>"), cause: Cause.fail(error) })
    this.resultCode = resultCode(error)
  }

  override get message() {
    return this.resultCode ? `SQLite 数据库操作失败（${this.resultCode}）\n${super.message}` : super.message
  }
}

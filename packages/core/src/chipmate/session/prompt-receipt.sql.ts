import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core"
import { SessionTable } from "../../session/sql"
import type { MessageID } from "../../v1/session"

export const ChipMatePromptReceiptTable = sqliteTable("chipmate_prompt_receipt", {
  message_id: text().$type<MessageID>().primaryKey(),
  session_id: text().$type<typeof SessionTable.$inferSelect.id>().notNull()
    .references(() => SessionTable.id, { onDelete: "cascade" }),
  fingerprint: text(),
  owner: text(),
  owner_pid: integer(),
  saved: integer({ mode: "boolean" }).notNull().default(false),
  // 空值来自旧版，无法确定是否发起过执行。
  dispatched: integer({ mode: "boolean" }),
  stop_requested: integer({ mode: "boolean" }).notNull().default(false),
  outcome: text({ enum: ["running", "finished", "stopped", "failed"] }).notNull().default("running"),
})

import { integer, primaryKey, sqliteTable, text } from "drizzle-orm/sqlite-core"
import { SessionTable } from "../../session/sql"
import type { MessageID } from "../../v1/session"

export const ChipMateCommandReceiptTable = sqliteTable(
  "chipmate_command_receipt",
  {
    session_id: text().$type<typeof SessionTable.$inferSelect.id>().notNull()
      .references(() => SessionTable.id, { onDelete: "cascade" }),
    message_id: text().$type<MessageID>().notNull(),
    fingerprint: text().notNull(),
    owner: text().notNull(),
    owner_pid: integer().notNull(),
    status: text({ enum: ["running", "completed", "failed", "unknown"] }).notNull(),
    result_id: text().$type<MessageID>(),
    result_fingerprint: text(),
  },
  (table) => [primaryKey({ columns: [table.session_id, table.message_id] })],
)

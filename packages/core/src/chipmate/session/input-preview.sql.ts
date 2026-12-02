import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core"
import { PartTable } from "../../session/sql"

/** 只为超大用户片段保存导航所需的小预览，删除原片段时一起释放。 */
export const InputPreviewTable = sqliteTable("chipmate_input_preview", {
  part_id: text().primaryKey().references(() => PartTable.id, { onDelete: "cascade" }),
  revision: integer().notNull(),
  kind: text().notNull(),
  preview: text().notNull(),
})

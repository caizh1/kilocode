import { blob, index, integer, primaryKey, sqliteTable, text } from "drizzle-orm/sqlite-core"
import { SessionTable } from "../../session/sql"

export const ColleagueDiffBatch = sqliteTable("chipmate_colleague_diff_batch", {
  id: text().primaryKey(),
  expires: integer().notNull(),
}, (table) => [index("chipmate_colleague_diff_expiry").on(table.expires)])

export const ColleagueDiffRef = sqliteTable("chipmate_colleague_diff_ref", {
  session: text().primaryKey().references(() => SessionTable.id, { onDelete: "cascade" }),
  batch: text().notNull().references(() => ColleagueDiffBatch.id),
  source: text().notNull(),
}, (table) => [index("chipmate_colleague_diff_ref_batch").on(table.batch, table.source)])

export const ColleagueDiffFile = sqliteTable("chipmate_colleague_diff_file", {
  batch: text().notNull().references(() => ColleagueDiffBatch.id, { onDelete: "cascade" }),
  source: text().notNull(),
  position: integer().notNull(),
  name: text(),
  info: text().notNull(),
  bytes: integer().notNull(),
  digest: text().notNull(),
}, (table) => [primaryKey({ columns: [table.batch, table.source, table.position] })])

export const ColleagueDiffChunk = sqliteTable("chipmate_colleague_diff_chunk", {
  batch: text().notNull().references(() => ColleagueDiffBatch.id, { onDelete: "cascade" }),
  source: text().notNull(),
  position: integer().notNull(),
  number: integer().notNull(),
  data: blob({ mode: "buffer" }).notNull(),
}, (table) => [primaryKey({ columns: [table.batch, table.source, table.position, table.number] })])

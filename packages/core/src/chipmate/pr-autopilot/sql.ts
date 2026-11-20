import { index, integer, sqliteTable, text } from "drizzle-orm/sqlite-core"

export const PrBindingTable = sqliteTable(
  "chipmate_pr_binding",
  {
    id: text().primaryKey(),
    scope: text().notNull(),
    directory: text().notNull(),
    identity: text().notNull().unique(),
    data: text().notNull(),
    lease_owner: text(),
    lease_until: integer().default(0).notNull(),
    model: integer().default(0).notNull(),
  },
  (table) => [index("chipmate_pr_scope").on(table.scope, table.directory)],
)

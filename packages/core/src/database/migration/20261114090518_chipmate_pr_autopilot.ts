import { Effect } from "effect"
import type { DatabaseMigration } from "../migration"

export default {
  id: "20261114090518_chipmate_pr_autopilot",
  up(tx) {
    return Effect.gen(function* () {
      // chipmate_change start
      yield* tx.run(`
        CREATE TABLE IF NOT EXISTS \`chipmate_pr_binding\` (
          \`id\` text PRIMARY KEY,
          \`scope\` text NOT NULL,
          \`directory\` text NOT NULL,
          \`identity\` text NOT NULL UNIQUE,
          \`data\` text NOT NULL,
          \`lease_owner\` text,
          \`lease_until\` integer DEFAULT 0 NOT NULL,
          \`model\` integer DEFAULT 0 NOT NULL
        );
      `)
      // chipmate_change end
      const columns = yield* tx.all<{ name: string }>(`PRAGMA table_info('chipmate_pr_binding')`)
      if (
        !["id", "scope", "directory", "identity", "data", "lease_owner", "lease_until", "model"].every((name) =>
          columns.some((column) => column.name === name),
        )
      )
        throw new Error("PR 自动维护数据库结构不匹配")
      // chipmate_change start
      yield* tx.run(
        `CREATE INDEX IF NOT EXISTS \`chipmate_pr_scope\` ON \`chipmate_pr_binding\` (\`scope\`,\`directory\`);`,
      )
      // chipmate_change end
    })
  },
} satisfies DatabaseMigration.Migration

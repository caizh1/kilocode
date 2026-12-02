import { Effect } from "effect"
import type { DatabaseMigration } from "../migration"

export default {
  id: "20261202011715_chipmate-input-preview",
  up(tx) {
    return Effect.gen(function* () {
      // chipmate_change start
      yield* tx.run(`
        CREATE TABLE \`chipmate_input_preview\` (
          \`part_id\` text PRIMARY KEY,
          \`revision\` integer NOT NULL,
          \`kind\` text NOT NULL,
          \`preview\` text NOT NULL,
          CONSTRAINT \`fk_chipmate_input_preview_part_id_part_id_fk\` FOREIGN KEY (\`part_id\`) REFERENCES \`part\`(\`id\`) ON DELETE CASCADE
        );
      `)
      // chipmate_change end
    })
  },
} satisfies DatabaseMigration.Migration

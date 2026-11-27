import { Effect } from "effect"
import type { DatabaseMigration } from "../migration"

export default {
  id: "20261120072409_chipmate_prompt_receipt",
  up(tx) {
    return Effect.gen(function* () {
      // chipmate_change start
      yield* tx.run(`
        CREATE TABLE \`chipmate_prompt_receipt\` (
          \`message_id\` text PRIMARY KEY,
          \`session_id\` text NOT NULL,
          \`fingerprint\` text,
          \`owner\` text,
          \`owner_pid\` integer,
          \`saved\` integer DEFAULT false NOT NULL,
          \`stop_requested\` integer DEFAULT false NOT NULL,
          \`outcome\` text DEFAULT 'running' NOT NULL,
          CONSTRAINT \`fk_chipmate_prompt_receipt_session_id_session_id_fk\` FOREIGN KEY (\`session_id\`) REFERENCES \`session\`(\`id\`) ON DELETE CASCADE
        );
      `)
      // chipmate_change end
    })
  },
} satisfies DatabaseMigration.Migration

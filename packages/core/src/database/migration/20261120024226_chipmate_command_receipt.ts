import { Effect } from "effect"
import type { DatabaseMigration } from "../migration"

export default {
  id: "20261120024226_chipmate_command_receipt",
  up(tx) {
    return Effect.gen(function* () {
      // chipmate_change start
      yield* tx.run(`
        CREATE TABLE \`chipmate_command_receipt\` (
          \`session_id\` text NOT NULL,
          \`message_id\` text NOT NULL,
          \`fingerprint\` text NOT NULL,
          \`owner\` text NOT NULL,
          \`owner_pid\` integer NOT NULL,
          \`status\` text NOT NULL,
          \`result_id\` text,
          \`result_fingerprint\` text,
          CONSTRAINT \`chipmate_command_receipt_pk\` PRIMARY KEY(\`session_id\`, \`message_id\`),
          CONSTRAINT \`fk_chipmate_command_receipt_session_id_session_id_fk\` FOREIGN KEY (\`session_id\`) REFERENCES \`session\`(\`id\`) ON DELETE CASCADE
        );
      `)
      // chipmate_change end
    })
  },
} satisfies DatabaseMigration.Migration

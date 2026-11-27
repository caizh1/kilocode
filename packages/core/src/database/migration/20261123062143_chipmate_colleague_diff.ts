import { Effect } from "effect"
import type { DatabaseMigration } from "../migration"

export default {
  id: "20261123062143_chipmate_colleague_diff",
  up(tx) {
    return Effect.gen(function* () {
      // chipmate_change start
      yield* tx.run(`
        CREATE TABLE \`chipmate_colleague_diff_batch\` (
          \`id\` text PRIMARY KEY,
          \`expires\` integer NOT NULL
        );
      `)
      // chipmate_change end
      // chipmate_change start
      yield* tx.run(`
        CREATE TABLE \`chipmate_colleague_diff_chunk\` (
          \`batch\` text NOT NULL,
          \`source\` text NOT NULL,
          \`position\` integer NOT NULL,
          \`number\` integer NOT NULL,
          \`data\` blob NOT NULL,
          CONSTRAINT \`chipmate_colleague_diff_chunk_pk\` PRIMARY KEY(\`batch\`, \`source\`, \`position\`, \`number\`),
          CONSTRAINT \`fk_chipmate_colleague_diff_chunk_batch_chipmate_colleague_diff_batch_id_fk\` FOREIGN KEY (\`batch\`) REFERENCES \`chipmate_colleague_diff_batch\`(\`id\`) ON DELETE CASCADE
        );
      `)
      // chipmate_change end
      // chipmate_change start
      yield* tx.run(`
        CREATE TABLE \`chipmate_colleague_diff_file\` (
          \`batch\` text NOT NULL,
          \`source\` text NOT NULL,
          \`position\` integer NOT NULL,
          \`name\` text,
          \`info\` text NOT NULL,
          \`bytes\` integer NOT NULL,
          \`digest\` text NOT NULL,
          CONSTRAINT \`chipmate_colleague_diff_file_pk\` PRIMARY KEY(\`batch\`, \`source\`, \`position\`),
          CONSTRAINT \`fk_chipmate_colleague_diff_file_batch_chipmate_colleague_diff_batch_id_fk\` FOREIGN KEY (\`batch\`) REFERENCES \`chipmate_colleague_diff_batch\`(\`id\`) ON DELETE CASCADE
        );
      `)
      // chipmate_change end
      // chipmate_change start
      yield* tx.run(`
        CREATE TABLE \`chipmate_colleague_diff_ref\` (
          \`session\` text PRIMARY KEY,
          \`batch\` text NOT NULL,
          \`source\` text NOT NULL,
          CONSTRAINT \`fk_chipmate_colleague_diff_ref_session_session_id_fk\` FOREIGN KEY (\`session\`) REFERENCES \`session\`(\`id\`) ON DELETE CASCADE,
          CONSTRAINT \`fk_chipmate_colleague_diff_ref_batch_chipmate_colleague_diff_batch_id_fk\` FOREIGN KEY (\`batch\`) REFERENCES \`chipmate_colleague_diff_batch\`(\`id\`)
        );
      `)
      // chipmate_change end
      // chipmate_change start
      yield* tx.run(
        `CREATE INDEX \`chipmate_colleague_diff_expiry\` ON \`chipmate_colleague_diff_batch\` (\`expires\`);`,
      )
      // chipmate_change end
      // chipmate_change start
      yield* tx.run(
        `CREATE INDEX \`chipmate_colleague_diff_ref_batch\` ON \`chipmate_colleague_diff_ref\` (\`batch\`,\`source\`);`,
      )
      // chipmate_change end
    })
  },
} satisfies DatabaseMigration.Migration

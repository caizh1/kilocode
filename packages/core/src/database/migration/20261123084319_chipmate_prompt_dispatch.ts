import { Effect } from "effect"
import type { DatabaseMigration } from "../migration"

export default {
  id: "20261123084319_chipmate_prompt_dispatch",
  up(tx) {
    return Effect.gen(function* () {
      // chipmate_change start
      yield* tx.run(`ALTER TABLE \`chipmate_prompt_receipt\` ADD \`dispatched\` integer;`)
      // chipmate_change end
    })
  },
} satisfies DatabaseMigration.Migration

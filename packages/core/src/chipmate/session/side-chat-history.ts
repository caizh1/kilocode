import { Effect } from "effect"
import type { Database } from "../../database/database"

type DB = Database.Interface["db"]

export function install(db: DB) {
  return db.transaction((tx) => Effect.gen(function* () {
    yield* tx.run(`CREATE TABLE IF NOT EXISTS chipmate_side_source (
      id TEXT PRIMARY KEY, generation INTEGER NOT NULL
    )`)
    yield* tx.run(`CREATE TABLE IF NOT EXISTS chipmate_side_snapshot (
      id TEXT PRIMARY KEY REFERENCES session(id) ON DELETE CASCADE,
      source TEXT NOT NULL,
      operation TEXT UNIQUE,
      generation INTEGER NOT NULL,
      excluded TEXT NOT NULL,
      ordered_last TEXT NOT NULL,
      active INTEGER NOT NULL
    )`)
    yield* tx.run(`CREATE INDEX IF NOT EXISTS chipmate_side_snapshot_source
      ON chipmate_side_snapshot(source, generation)`)

    yield* tx.run(`CREATE INDEX IF NOT EXISTS chipmate_fork_operation
      ON session (json_extract(metadata, '$."chipmate.sessionFork".operationID'))`)

    for (const table of ["message", "part"] as const) {
      const current = `chipmate_side_${table}_current`
      const archive = `chipmate_side_${table}_archive`
      const extra = table === "part" ? ", message_id TEXT NOT NULL" : ""
      const messageID = table === "part" ? ", OLD.message_id" : ""
      const index = table === "part" ? "session_id, message_id, id" : "session_id, time_created, id"
      const column = table === "part" ? ", message_id" : ""

      yield* tx.run(`CREATE TABLE IF NOT EXISTS ${current} (
        session_id TEXT NOT NULL, id TEXT NOT NULL, born INTEGER NOT NULL,
        PRIMARY KEY (session_id, id)
      ) WITHOUT ROWID`)
      yield* tx.run(`CREATE TABLE IF NOT EXISTS ${archive} (
        session_id TEXT NOT NULL, id TEXT NOT NULL, born INTEGER NOT NULL, ended INTEGER NOT NULL,
        time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL${extra},
        PRIMARY KEY (session_id, id, born)
      ) WITHOUT ROWID`)
      yield* tx.run(`CREATE INDEX IF NOT EXISTS ${archive}_lookup ON ${archive} (${index})`)
      yield* tx.run(`CREATE TRIGGER IF NOT EXISTS ${current}_insert AFTER INSERT ON ${table}
        WHEN EXISTS (SELECT 1 FROM chipmate_side_source WHERE id = NEW.session_id)
        BEGIN
          INSERT INTO ${current} SELECT id, NEW.id, generation FROM chipmate_side_source WHERE id = NEW.session_id
          ON CONFLICT (session_id, id) DO UPDATE SET born = excluded.born;
        END`)
      for (const action of ["UPDATE", "DELETE"] as const) {
        const update = action === "UPDATE"
        yield* tx.run(`CREATE TRIGGER IF NOT EXISTS ${archive}_${action.toLowerCase()}
          BEFORE ${action} ON ${table}
          WHEN EXISTS (SELECT 1 FROM chipmate_side_source WHERE id = OLD.session_id)
          BEGIN
            INSERT INTO ${archive} (session_id, id, born, ended, time_created, time_updated, data${column})
            SELECT OLD.session_id, OLD.id, coalesce(c.born, 0), s.generation,
                   OLD.time_created, OLD.time_updated, OLD.data${messageID}
            FROM chipmate_side_source s
            LEFT JOIN ${current} c ON c.session_id = s.id AND c.id = OLD.id
            WHERE s.id = OLD.session_id AND EXISTS (
              SELECT 1 FROM chipmate_side_snapshot p
              WHERE p.source = s.id AND p.generation >= coalesce(c.born, 0) AND p.generation < s.generation
            );
            ${update ? `INSERT INTO ${current} SELECT id, OLD.id, generation FROM chipmate_side_source WHERE id = OLD.session_id
              ON CONFLICT (session_id, id) DO UPDATE SET born = excluded.born;` :
              `DELETE FROM ${current} WHERE session_id = OLD.session_id AND id = OLD.id;`}
          END`)
      }
    }

    yield* tx.run(`CREATE TRIGGER IF NOT EXISTS chipmate_side_snapshot_release AFTER DELETE ON chipmate_side_snapshot
      BEGIN
        ${["message", "part"].map((table) => `
          DELETE FROM chipmate_side_${table}_archive AS doomed
          WHERE session_id = OLD.source AND NOT EXISTS (
            SELECT 1 FROM chipmate_side_snapshot p
            WHERE p.source = OLD.source AND p.generation >= chipmate_side_${table}_archive.born AND p.generation < chipmate_side_${table}_archive.ended
          );
          DELETE FROM chipmate_side_${table}_current
          WHERE session_id = OLD.source AND NOT EXISTS (SELECT 1 FROM chipmate_side_snapshot WHERE source = OLD.source);
        `.replaceAll(" AS doomed", "").replaceAll("doomed.", `chipmate_side_${table}_archive.`)).join("\n")}
        DELETE FROM chipmate_side_source
        WHERE id = OLD.source AND NOT EXISTS (SELECT 1 FROM chipmate_side_snapshot WHERE source = OLD.source);
      END`)
  }), { behavior: "immediate" })
}

import { Database } from "bun:sqlite"
import { open, opendir, readFile, rename } from "node:fs/promises"
import path from "node:path"
import { relocatedPath } from "@opencode-ai/core/chipmate/storage-migration/location"
import { walk } from "@opencode-ai/core/chipmate/storage-migration/files"
import { hasStoragePaths, isSqliteFile } from "./database-file"

const columns: Record<string, readonly string[]> = {
  session: ["directory", "path"],
  project: ["worktree"],
  project_directory: ["directory"],
  workspace: ["directory"],
}

export function canonicalStorageRow(table: string, row: unknown, root?: string) {
  if (!root || !row || typeof row !== "object") return row
  const result = { ...row }
  for (const column of columns[table] ?? []) {
    const value = (result as Record<string, unknown>)[column]
    if (typeof value === "string" && path.isAbsolute(value)) {
      ;(result as Record<string, unknown>)[column] = relocatedPath(value, root, "/__chipmate_storage__")
    }
  }
  return result
}

async function* databases(root: string): AsyncGenerator<string> {
  for await (const entry of await opendir(root)) {
    const file = path.join(root, entry.name)
    if (entry.isDirectory()) yield* databases(file)
    else if (entry.isFile() && hasStoragePaths(file) && (await isSqliteFile(file))) yield file
  }
}

export async function rebaseDatabasePaths(root: string, source: string, target: string) {
  for await (const file of databases(root)) {
    const db = new Database(file)
    try {
      db.exec("PRAGMA temp_store=FILE; BEGIN IMMEDIATE")
      for (const [table, names] of Object.entries(columns)) {
        const fields = db.query<{ name: string }, []>(`PRAGMA table_info("${table}")`).all()
        for (const column of names.filter((name) => fields.some((field) => field.name === name))) {
          db.exec(
            `DROP TABLE IF EXISTS temp.chipmate_migration_paths; CREATE TEMP TABLE chipmate_migration_paths AS SELECT DISTINCT "${column}" AS value FROM "${table}"`,
          )
          const values = db
            .query<{ value: string | null }, []>("SELECT value FROM temp.chipmate_migration_paths")
            .iterate()
          const update = db.query(`UPDATE "${table}" SET "${column}"=? WHERE "${column}"=?`)
          for (const { value } of values) {
            if (!value || !path.isAbsolute(value)) continue
            const next = relocatedPath(value, source, target)
            if (next !== value) update.run(next, value)
          }
        }
      }
      db.exec("COMMIT; PRAGMA wal_checkpoint(TRUNCATE)")
    } finally {
      db.close()
    }
  }
}

export async function rebaseSnapshotReferences(root: string, source: string, target: string) {
  for await (const entry of walk(root)) {
    if (
      entry.kind !== "file" ||
      !/[/\\]objects[/\\]info[/\\]alternates(?:\.seed|\.materializing)?$/.test(path.sep + entry.name)
    )
      continue
    const file = path.join(root, entry.name)
    const original = await readFile(file, "utf8")
    const next = original
      .split("\n")
      .map((line) => (path.isAbsolute(line) ? relocatedPath(line, source, target) : line))
      .join("\n")
    if (next === original) continue
    const temporary = `${file}.migration`
    const handle = await open(temporary, "w", entry.mode)
    try {
      await handle.writeFile(next)
      await handle.sync()
    } finally {
      await handle.close()
    }
    await rename(temporary, file)
  }
}

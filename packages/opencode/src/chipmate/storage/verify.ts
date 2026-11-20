import { Database } from "bun:sqlite"
import { createHash } from "node:crypto"
import { copyFile, mkdtemp, opendir, readFile, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { canonicalStorageRow } from "./paths"
import { Process } from "@/util/process"
import { loadLanceDB } from "@chipmate/chipmate-indexing/engine"
import { assertLanceDbPathFitsWindowsBudget } from "@chipmate/chipmate-indexing/lancedb-paths"
import { hasStoragePaths, isSqliteFile } from "./database-file"

function identifier(value: string) {
  return `"${value.replaceAll('"', '""')}"`
}

export function databaseDigest(file: string, root?: string) {
  const location = hasStoragePaths(file) ? root : undefined
  const db = new Database(file, { readonly: true })
  try {
    db.exec("PRAGMA query_only=ON; PRAGMA busy_timeout=5000; BEGIN")
    const checks = db.query<{ integrity_check: string }, []>("PRAGMA integrity_check").all()
    if (checks.length !== 1 || checks[0]?.integrity_check !== "ok") throw new Error("数据库完整性检查失败")
    if (db.query("PRAGMA foreign_key_check").all().length) throw new Error("数据库关联检查失败")
    const digest = createHash("sha256")
    const tables = db
      .query<
        { name: string; sql: string | null },
        []
      >("SELECT name,sql FROM sqlite_master WHERE type='table' ORDER BY name")
      .all()
    let count = 0
    for (const table of tables) {
      digest.update(JSON.stringify(table))
      let total = 0n
      let rows = 0
      const columns = db.query<{ name: string }, []>(`PRAGMA table_info(${identifier(table.name)})`).all()
      if (!columns.length) continue
      // 行摘要以可交换累加器汇总，避免为整个业务表排序并占用额外内存。
      const statement = db.query(`SELECT * FROM ${identifier(table.name)}`)
      ;(statement as typeof statement & { safeIntegers(enabled: boolean): void }).safeIntegers(true)
      for (const row of statement.iterate()) {
        const value = JSON.stringify(canonicalStorageRow(table.name, row, location), (_key, value: unknown) =>
          typeof value === "bigint"
            ? { integer: value.toString() }
            : value instanceof Uint8Array
              ? { bytes: Buffer.from(value).toString("base64") }
              : value,
        )
        const hash = createHash("sha256").update(value).digest("hex")
        total = BigInt.asUintN(256, total + BigInt(`0x${hash}`))
        rows++
        count++
      }
      digest.update(String(rows)).update(total.toString(16).padStart(64, "0"))
    }
    return { tables: tables.length, rows: count, digest: digest.digest("hex") }
  } finally {
    db.close()
  }
}

async function* files(root: string, relative = ""): AsyncGenerator<string> {
  for await (const entry of await opendir(path.join(root, relative))) {
    const name = path.join(relative, entry.name)
    if (entry.isDirectory()) yield* files(root, name)
    else if (entry.isFile()) yield name
  }
}

export async function assertStoragePaths(source: string, target: string) {
  if (process.platform !== "win32") return
  const checked = new Set<string>()
  for await (const name of files(source)) {
    if (path.join(target, name).length > 240) throw new Error(`迁移目标路径过长：${name}`)
    const components = name.split(path.sep)
    const table = components.findIndex((component) => component.endsWith(".lance"))
    if (table < 0) continue
    const database = path.join(target, ...components.slice(0, table))
    if (checked.has(database)) continue
    assertLanceDbPathFitsWindowsBudget(database)
    checked.add(database)
  }
}

export async function verifyStorage(
  root: string,
  identity = root,
  options: { live?: boolean; snapshots?: boolean; queryVectors?: boolean; signal?: AbortSignal } = {},
) {
  const results: { name: string; tables: number; rows: number; digest: string }[] = []
  const vectors = new Set<string>()
  const snapshots = new Set<string>()
  for await (const name of files(root)) {
    options.signal?.throwIfAborted()
    const components = name.split(path.sep)
    if (components.includes("snapshot") && path.basename(name) === "HEAD") snapshots.add(path.dirname(name))
    const table = components.findIndex((component) => component.endsWith(".lance"))
    if (table >= 0) vectors.add(components.slice(0, table).join(path.sep))
    if (!(await isSqliteFile(path.join(root, name)))) continue
    if (options.live) {
      results.push({ name, ...databaseDigest(path.join(root, name), identity) })
      continue
    }
    // SQLite 只在临时副本中打开，避免只读连接的 WAL/SHM 协议改变源目录。
    const temporary = await mkdtemp(path.join(os.tmpdir(), "chipmate-storage-check-"))
    try {
      const database = path.join(temporary, path.basename(name))
      await copyFile(path.join(root, name), database)
      for (const suffix of ["-wal", "-shm"]) {
        try {
          await copyFile(path.join(root, `${name}${suffix}`), `${database}${suffix}`)
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
        }
      }
      results.push({ name, ...databaseDigest(database, identity) })
    } finally {
      await rm(temporary, { recursive: true, force: true })
    }
  }
  for (const snapshot of options.snapshots === false ? [] : snapshots) {
    const gitdir = path.join(root, snapshot)
    const alternatives = await snapshotAlternatives(gitdir)
    const result = await Process.run(["git", "--git-dir", gitdir, "fsck", "--full", "--no-dangling"], {
      nothrow: true,
      env: { ...process.env, ...alternatives },
    })
    if (result.code !== 0) throw new Error("快照 Git 对象或引用校验失败")
  }
  for (const directory of [...vectors].sort()) {
    options.signal?.throwIfAborted()
    const library = await loadLanceDB()
    const connection = await library.connect(path.join(root, directory))
    try {
      for (const name of (await connection.tableNames()).sort()) {
        const table = await connection.openTable(name)
        try {
          const schema = (await table.schema()).toString()
          const rows = await table.countRows()
          if (rows && options.queryVectors) {
            const records = await table.query().limit(1).toArray({ timeoutMs: 10_000 })
            if (!records.length) throw new Error("迁移后的索引表无法返回记录")
            const vector = records[0]?.vector
            if (vector && typeof vector[Symbol.iterator] === "function") {
              const results = await table.vectorSearch(Array.from(vector as Iterable<number>)).limit(1).toArray({ timeoutMs: 10_000 })
              if (!results.length) throw new Error("迁移后的向量索引无法返回检索结果")
            }
          }
          results.push({
            name: path.join(directory, name),
            tables: 1,
            rows,
            digest: createHash("sha256").update(schema).update(String(rows)).digest("hex"),
          })
        } finally {
          table.close()
        }
      }
    } finally {
      connection.close()
    }
  }
  results.sort((a, b) => a.name.localeCompare(b.name))
  return {
    schema: 1,
    databases: results.length,
    digest: createHash("sha256").update(JSON.stringify(results)).digest("hex"),
  }
}

async function snapshotAlternatives(gitdir: string) {
  for (const suffix of [".materializing", ".seed"]) {
    try {
      const text = await readFile(path.join(gitdir, "objects", "info", `alternates${suffix}`), "utf8")
      const directories = text.split(/\r?\n/).filter(Boolean)
      return { GIT_ALTERNATE_OBJECT_DIRECTORIES: directories.join(path.delimiter) }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
    }
  }
  return {}
}

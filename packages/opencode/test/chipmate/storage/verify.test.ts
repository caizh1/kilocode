import { describe, expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { databaseDigest, verifyStorage } from "../../../src/chipmate/storage/verify"
import { rebaseDatabasePaths } from "../../../src/chipmate/storage/paths"

describe("迁移数据库读取校验", () => {
  test("覆盖未知表、整数、二进制和未 checkpoint 的 WAL", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "chipmate-verify-test-"))
    const source = path.join(root, "source.db")
    const db = new Database(source)
    try {
      db.exec(
        "PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE unknown(id INTEGER PRIMARY KEY, body BLOB, text TEXT)",
      )
      db.query("INSERT INTO unknown VALUES(?,?,?)").run(9223372036854775807n, Buffer.from([0, 255]), "完整内容")
      const digest = databaseDigest(source)
      expect(digest.rows).toBe(1)
      await mkdir(path.join(root, "target"))
      await copyFile(source, path.join(root, "target", "source.db"))
      await copyFile(`${source}-wal`, path.join(root, "target", "source.db-wal"))
      expect(databaseDigest(path.join(root, "target", "source.db"))).toEqual(digest)
      const bare = path.join(root, "bare.db")
      await copyFile(source, bare)
      expect(() => databaseDigest(bare)).toThrow()
    } finally {
      db.close()
      await rm(root, { recursive: true, force: true })
    }
  })
  test("损坏数据库无法被标记为通过", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "chipmate-verify-test-"))
    try {
      await writeFile(path.join(root, "chipmate.db"), "损坏")
      await expect(verifyStorage(root)).rejects.toThrow("无法识别的业务数据库")
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
  test("未知格式的 db 文件原样保留并跳过 SQL 路径变换", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "chipmate-unknown-db-"))
    try {
      const file = path.join(root, "Thumbs.db")
      await writeFile(file, "未知文件内容")
      await verifyStorage(root)
      await rebaseDatabasePaths(root, root, path.join(root, "new"))
      expect(await Bun.file(file).text()).toBe("未知文件内容")
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  test("只迁移结构化目录字段，正文和会话标识保持完整", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "chipmate-path-test-"))
    await mkdir(path.join(root, "old"))
    await mkdir(path.join(root, "new"))
    const source = path.join(root, "old", "chipmate.db")
    const target = path.join(root, "new", "chipmate.db")
    const db = new Database(source)
    const old = path.join(root, "old")
    const next = path.join(root, "new")
    db.exec("CREATE TABLE session(id TEXT PRIMARY KEY,directory TEXT,body TEXT)")
    db.query("INSERT INTO session VALUES(?,?,?)").run("same-session", path.join(old, "v2"), `正文 ${old}`)
    db.close()
    try {
      await copyFile(source, target)
      await rebaseDatabasePaths(next, old, next)
      expect(databaseDigest(source, old)).toEqual(databaseDigest(target, next))
      const check = new Database(target, { readonly: true })
      try {
        expect(check.query("SELECT * FROM session").get()).toEqual({
          id: "same-session",
          directory: path.join(next, "v2"),
          body: `正文 ${old}`,
        })
      } finally {
        check.close()
      }
    } finally {
      await rm(root, { recursive: true })
    }
  })

  test("未知数据库中同名表的路径字段保持原样", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "chipmate-unknown-table-"))
    const file = path.join(root, "third-party.sqlite")
    const db = new Database(file)
    db.exec("CREATE TABLE project(id TEXT PRIMARY KEY,worktree TEXT)")
    db.query("INSERT INTO project VALUES(?,?)").run("original", root)
    db.close()
    try {
      const original = await Bun.file(file).arrayBuffer()
      await rebaseDatabasePaths(root, root, path.join(root, "new"))
      expect(await Bun.file(file).arrayBuffer()).toEqual(original)
      expect(databaseDigest(file, root)).toEqual(databaseDigest(file))
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})

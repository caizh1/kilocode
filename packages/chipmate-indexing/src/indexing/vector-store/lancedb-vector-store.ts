import * as path from "path"
import type { Connection, Session, Table, VectorQuery } from "@lancedb/lancedb"
import type { IVectorStore, VectorStoreCompatibilityDecision } from "../interfaces/vector-store"
import type { Payload, VectorStoreSearchResult } from "../interfaces"
import type { VectorStoreCleanupStats } from "../interfaces/cleanup"
import { DEFAULT_MAX_SEARCH_RESULTS, DEFAULT_SEARCH_MIN_SCORE } from "../constants"
import fs from "fs"
import { Log } from "../../util/log"
import type { EmbeddingProfile } from "../embedding-profile"
import { loadLanceDB } from "./lancedb-loader"
import { assertLanceDbPathFitsWindowsBudget, lanceDbPathFitsWindowsBudget, resolveLanceDbPath } from "./lancedb-paths"
import { searchPath } from "../shared/search-path"

const log = Log.create({ service: "lancedb-store" })
const LANCEDB_QUERY_TIMEOUT_MS = 30_000
const LANCEDB_WRITE_TIMEOUT_MS = 120_000
let nativeQueue = Promise.resolve()
// LanceDB 0.33 默认允许 6 GiB 索引缓存和 1 GiB 元数据缓存。
// 同一 worker 的代码/文档库共享固定额度，避免每个连接重复占用。
const sessions = new WeakMap<object, Session>()

function native<T>(run: () => Promise<T>): Promise<T> {
  const task = nativeQueue.then(run)
  nativeQueue = task.then(
    () => undefined,
    () => undefined,
  )
  return task
}

function isMergeInsertTimeout(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error)
  return /merge insert.*timed out|timed out.*merge insert/i.test(message)
}

const SCHEMA = "2"
const KEY = {
  schema: "index_schema",
  size: "vector_size",
  complete: "indexing_complete",
  runIncomplete: "indexing_run_incomplete",
  provider: "embedding_provider",
  model: "embedding_model_id",
  dimension: "embedding_dimension",
  dimensionMode: "embedding_dimension_mode",
  requestedDimension: "embedding_requested_dimension",
  endpointDigest: "embedding_endpoint_digest",
  fingerprintDigest: "embedding_fingerprint_digest",
  qualityVersion: "embedding_quality_version",
  instructionVersion: "embedding_instruction_version",
}

const VECTOR_SCHEMA_FIELDS = [
  "id",
  "vector",
  "workspaceId",
  "normalizedRoot",
  "filePath",
  "fileHash",
  "chunkHash",
  "chunkRange",
  "runId",
  "generation",
  "checkpointMetaHash",
  "active",
  "codeChunk",
  "startLine",
  "endLine",
  "segmentHash",
]

/**
 * Local implementation of the vector store using LanceDB
 */
export class LanceDBVectorStore implements IVectorStore {
  private readonly vectorSize: number
  private readonly dbPath: string
  private readonly workspacePath: string
  private readonly profile: EmbeddingProfile
  private db: Connection | null = null
  private table: Table | null = null
  private readonly writableSchemas = new WeakSet<Table>()
  private readonly vectorTableName = "vector"
  private readonly metadataTableName = "metadata"
  private lancedbModule: any = null
  private decision: VectorStoreCompatibilityDecision | undefined
  private legacyCleanupPaths: string[] = []
  private writes = 0

  private async ensureScalarIndexes(table: Table): Promise<void> {
    await native(async () => {
      const indices = await table.listIndices()
      for (const column of ["id", "filePath"]) {
        if (!indices.some((index) => index.columns.length === 1 && index.columns[0] === column)) {
          await table.createIndex(column)
        }
      }
    })
  }

  private async ensureWritableSchema(table: Table): Promise<void> {
    if (this.writableSchemas.has(table)) return
    await native(async () => {
      if (this.writableSchemas.has(table)) return
      const schema = await table.schema()
      if (!schema.fields.some((field) => field.name === "identifier")) {
        await table.addColumns([{ name: "identifier", valueSql: "''" }])
      }
      this.writableSchemas.add(table)
    })
  }

  constructor(
    workspacePath: string,
    vectorSize: number,
    dbDirectory: string,
    profile?: EmbeddingProfile,
    databaseName?: string,
    legacyDirectories: readonly string[] = [],
    allowUnsafeExistingReadOnly = false,
  ) {
    this.vectorSize = vectorSize
    this.workspacePath = workspacePath
    this.profile =
      profile ??
      ({
        provider: "openai",
        modelId: "",
        dimension: vectorSize,
      } as EmbeddingProfile)
    const current = resolveLanceDbPath(workspacePath, dbDirectory, databaseName)
    const candidates = [
      current.database,
      ...(current.legacy ? [current.legacy] : []),
      ...legacyDirectories.flatMap((directory) => {
        const resolved = resolveLanceDbPath(workspacePath, directory, databaseName)
        return [resolved.database, ...(resolved.legacy ? [resolved.legacy] : [])]
      }),
    ].filter((value, index, values) => values.indexOf(value) === index)
    const existing = candidates.filter((candidate) => fs.existsSync(candidate))
    const reusable =
      existing.find((candidate) => lanceDbPathFitsWindowsBudget(candidate)) ??
      (allowUnsafeExistingReadOnly ? existing[0] : undefined)
    this.dbPath = fs.existsSync(current.database) ? current.database : (reusable ?? current.database)
    this.legacyCleanupPaths = existing.filter((candidate) => candidate !== this.dbPath)
    if (!allowUnsafeExistingReadOnly || !fs.existsSync(this.dbPath)) {
      assertLanceDbPathFitsWindowsBudget(this.dbPath)
    }
  }

  /**
   * Dynamically loads the LanceDB module.
   * @returns The LanceDB module.
   */
  private async loadLanceDBModule(): Promise<any> {
    if (this.lancedbModule) {
      return this.lancedbModule
    }

    try {
      this.lancedbModule = await loadLanceDB()
      return this.lancedbModule
    } catch (error: unknown) {
      log.error("Failed to load LanceDB module", { error })
      throw new Error(`Failed to load LanceDB module: ${(error as Error).message}`)
    }
  }

  /**
   * Gets or connects to the LanceDB database.
   * @returns The LanceDB connection.
   */
  private async getDb(): Promise<Connection> {
    if (this.db) return this.db

    return native(async () => {
      if (this.db) return this.db
      const lancedb = await this.loadLanceDBModule()
      let session = sessions.get(lancedb)
      if (!session) {
        session = new lancedb.Session(32n * 1024n * 1024n, 16n * 1024n * 1024n) as Session
        sessions.set(lancedb, session)
      }

      if (!fs.existsSync(this.dbPath)) fs.mkdirSync(this.dbPath, { recursive: true })
      // 0.33 的 JS 适配层没有转发第三个位置参数，必须放入原生连接 options。
      this.db = await lancedb.connect(this.dbPath, { session })
      return this.db as Connection
    })
  }

  /**
   * Gets or opens the vector table.
   * @returns The LanceDB table.
   */
  private async getTable(): Promise<Table> {
    if (this.table) {
      return this.table
    }

    const db = await this.getDb()

    try {
      // Try to open existing table
      const table = await native(() => db.openTable(this.vectorTableName))
      this.table = table
      return table
    } catch (error) {
      // Table doesn't exist, will be created in initialize()
      throw new Error(`Table ${this.vectorTableName} does not exist`)
    }
  }

  /**
   * Creates sample data for the vector table schema.
   * @returns An array containing sample data.
   */
  private _createSampleData() {
    return [
      {
        id: "sample",
        vector: new Array(this.vectorSize).fill(0),
        workspaceId: "sample",
        normalizedRoot: "sample",
        filePath: "sample",
        fileHash: "sample",
        chunkHash: "sample",
        chunkRange: "0:0",
        runId: "sample",
        generation: "sample",
        checkpointMetaHash: "sample",
        active: false,
        codeChunk: "sample",
        identifier: "",
        startLine: 0,
        endLine: 0,
        segmentHash: "sample",
      },
    ]
  }

  /**
   * Creates metadata for the vector size.
   * @returns An array containing metadata.
   */
  private _createMetadataData() {
    return [
      {
        key: KEY.schema,
        value: SCHEMA,
      },
      {
        key: KEY.size,
        value: String(this.vectorSize),
      },
      {
        key: KEY.provider,
        value: this.profile.provider,
      },
      {
        key: KEY.model,
        value: this.profile.modelId,
      },
      {
        key: KEY.dimension,
        value: String(this.profile.dimension),
      },
      {
        key: KEY.dimensionMode,
        value: this.profile.dimensionMode ?? "",
      },
      {
        key: KEY.requestedDimension,
        value: this.profile.requestedDimension === undefined ? "" : String(this.profile.requestedDimension),
      },
      {
        key: KEY.endpointDigest,
        value: this.profile.endpointDigest ?? "",
      },
      {
        key: KEY.fingerprintDigest,
        value: this.profile.fingerprintDigest ?? "",
      },
      {
        key: KEY.qualityVersion,
        value: this.profile.qualityVersion ?? "",
      },
      {
        key: KEY.instructionVersion,
        value: this.profile.instructionVersion ?? "",
      },
      {
        key: KEY.complete,
        value: "false",
      },
      {
        key: KEY.runIncomplete,
        value: "false",
      },
    ]
  }

  /**
   * Creates the vector table and deletes the sample data.
   * @param db The LanceDB connection.
   */
  private async _createVectorTable(db: Connection): Promise<void> {
    this.table = await native(() => db.createTable(this.vectorTableName, this._createSampleData()))
    if (this.table) {
      await native(() => this.table!.delete("id = 'sample'"))
      await this.ensureScalarIndexes(this.table)
    }
  }

  /**
   * Creates the metadata table.
   * @param db The LanceDB connection.
   */
  private async _createMetadataTable(db: Connection): Promise<Table> {
    return native(() => db.createTable(this.metadataTableName, this._createMetadataData()))
  }

  getLastCompatibilityDecision(): VectorStoreCompatibilityDecision | undefined {
    return this.decision
  }

  private setDecision(decision: VectorStoreCompatibilityDecision): void {
    this.decision = decision
  }

  /**
   * Drops a table if it exists.
   * @param db The LanceDB connection.
   * @param tableName The name of the table to drop.
   */
  private async _dropTableIfExists(db: Connection, tableName: string): Promise<void> {
    const tableNames = await db.tableNames()
    if (tableNames.includes(tableName)) {
      await native(() => db.dropTable(tableName))
    }
  }

  /**
   * Retrieves the stored vector size from the metadata table.
   * @param db The LanceDB connection.
   * @returns The stored vector size, or null if not found.
   */
  private async _getStoredVectorSize(db: Connection): Promise<number | null> {
    const value = await this._getMetadataValue(db, KEY.size)
    if (value === undefined) return null
    const dim = this._parseNumber(value)
    return dim ?? null
  }

  private isValidMetadataKey(key: string): boolean {
    return Object.values(KEY).includes(key as (typeof KEY)[keyof typeof KEY])
  }

  private _parseNumber(value: unknown): number | undefined {
    const dim = Number(value)
    if (!Number.isFinite(dim) || dim <= 0) return undefined
    return dim
  }

  private async _getMetadataValue(db: Connection, key: string): Promise<unknown | undefined> {
    if (!this.isValidMetadataKey(key)) {
      throw new Error(`Invalid metadata key: ${key}`)
    }
    const metadataTable = await native(() => db.openTable(this.metadataTableName))
    try {
      const rows = await metadataTable.query().where(`key = '${key}'`).toArray({ timeoutMs: LANCEDB_QUERY_TIMEOUT_MS })
      return rows.length > 0 ? rows[0].value : undefined
    } finally {
      metadataTable.close()
    }
  }

  private async _getStoredEmbeddingProfile(db: Connection): Promise<EmbeddingProfile | undefined> {
    const provider = await this._getMetadataValue(db, KEY.provider)
    const modelId = await this._getMetadataValue(db, KEY.model)
    const dimension = await this._getMetadataValue(db, KEY.dimension)
    if (typeof provider !== "string" || typeof modelId !== "string") return undefined
    const dim = this._parseNumber(dimension)
    if (!dim) return undefined
    const dimensionMode = await this._getMetadataValue(db, KEY.dimensionMode)
    const requestedDimension = await this._getMetadataValue(db, KEY.requestedDimension)
    const endpointDigest = await this._getMetadataValue(db, KEY.endpointDigest)
    const fingerprintDigest = await this._getMetadataValue(db, KEY.fingerprintDigest)
    const qualityVersion = await this._getMetadataValue(db, KEY.qualityVersion)
    const instructionVersion = await this._getMetadataValue(db, KEY.instructionVersion)
    const requested = this._parseNumber(requestedDimension)
    return {
      provider: provider as EmbeddingProfile["provider"],
      modelId,
      dimension: dim,
      ...(dimensionMode === "auto" || dimensionMode === "fixed" ? { dimensionMode } : {}),
      ...(requested ? { requestedDimension: requested } : {}),
      ...(typeof endpointDigest === "string" && endpointDigest ? { endpointDigest } : {}),
      ...(typeof fingerprintDigest === "string" && fingerprintDigest ? { fingerprintDigest } : {}),
      ...(typeof qualityVersion === "string" && qualityVersion ? { qualityVersion } : {}),
      ...(typeof instructionVersion === "string" && instructionVersion ? { instructionVersion } : {}),
    }
  }

  private _isEmbeddingProfileMatch(profile: EmbeddingProfile): boolean {
    return (
      profile.provider === this.profile.provider &&
      profile.modelId === this.profile.modelId &&
      profile.dimension === this.profile.dimension &&
      profile.dimensionMode === this.profile.dimensionMode &&
      profile.requestedDimension === this.profile.requestedDimension &&
      profile.endpointDigest === this.profile.endpointDigest &&
      profile.fingerprintDigest === this.profile.fingerprintDigest &&
      profile.qualityVersion === this.profile.qualityVersion &&
      profile.instructionVersion === this.profile.instructionVersion
    )
  }

  async openExisting(): Promise<void> {
    if (!fs.existsSync(this.dbPath)) throw new Error("Baseline LanceDB store does not exist")

    const db = await this.getDb()
    const tables = await db.tableNames()
    if (!tables.includes(this.vectorTableName) || !tables.includes(this.metadataTableName)) {
      throw new Error("Baseline LanceDB store is incomplete")
    }

    const profile = await this._getStoredEmbeddingProfile(db)
    if (!profile || !this._isEmbeddingProfileMatch(profile)) {
      throw new Error("Baseline LanceDB embedding profile does not match the worktree")
    }

    const schema = await this._getMetadataValue(db, KEY.schema)
    if (String(schema) !== SCHEMA) throw new Error("Baseline LanceDB index schema does not match the worktree")
    const complete = await this._getMetadataValue(db, KEY.complete)
    if (String(complete) !== "true") throw new Error("Baseline LanceDB index is not complete")
    this.table = await native(() => db.openTable(this.vectorTableName))
  }

  private async _missingVectorSchemaFields(table: Table): Promise<string[]> {
    const schema = await table.schema()
    const names = new Set(schema.fields.map((field) => field.name))
    return VECTOR_SCHEMA_FIELDS.filter((field) => !names.has(field))
  }

  async initialize(): Promise<boolean> {
    try {
      await this.closeConnect()
      const db = await this.getDb()

      const tableNames = await db.tableNames()
      const vectorTableExists = tableNames.includes(this.vectorTableName)
      const metadataTableExists = tableNames.includes(this.metadataTableName)

      let rebuildReason: string | undefined

      if (!vectorTableExists) {
        if (metadataTableExists) await native(() => db.dropTable(this.metadataTableName))
        await this._createVectorTable(db)
        const metadata = await this._createMetadataTable(db)
        metadata.close()
        this.setDecision({ action: "rebuild", reason: "missing vector table", created: true })
        log.info("LanceDB compatibility decision", {
          visible: true,
          workspacePath: this.workspacePath,
          dbPath: this.dbPath,
          action: "rebuild",
          reason: "missing vector table",
          created: true,
          vectorSize: this.vectorSize,
        })
        return true
      }

      this.table = await native(() => db.openTable(this.vectorTableName))

      const storedVectorSize = metadataTableExists ? await this._getStoredVectorSize(db) : null
      const storedSchema = metadataTableExists ? await this._getMetadataValue(db, KEY.schema) : undefined
      const pointCount = await this.table.countRows()

      if (storedVectorSize === null) {
        rebuildReason = "missing compatibility metadata"
      } else if (storedVectorSize !== this.vectorSize) {
        rebuildReason = "vector size mismatch"
      } else if (String(storedSchema) !== SCHEMA) {
        rebuildReason = "vector schema mismatch"
      }

      if (!rebuildReason) {
        const missing = await this._missingVectorSchemaFields(this.table)
        if (missing.length > 0) {
          rebuildReason = "vector schema mismatch"
          log.warn("LanceDB vector schema mismatch", {
            visible: true,
            workspacePath: this.workspacePath,
            dbPath: this.dbPath,
            missingFields: missing,
          })
        }
      }

      if (!rebuildReason && pointCount > 0) {
        const storedProfile = metadataTableExists ? await this._getStoredEmbeddingProfile(db) : undefined
        if (!storedProfile || !this._isEmbeddingProfileMatch(storedProfile)) {
          rebuildReason = storedProfile ? "embedding profile mismatch" : "missing compatibility metadata"
        }
      }

      if (rebuildReason) {
        this.table?.close()
        this.table = null
        await this._dropTableIfExists(db, this.vectorTableName)
        await this._dropTableIfExists(db, this.metadataTableName)
        await this._createVectorTable(db)
        const metadata = await this._createMetadataTable(db)
        metadata.close()
        await this.optimizeTable()

        this.setDecision({ action: "rebuild", reason: rebuildReason, created: true })
        log.warn("LanceDB compatibility decision", {
          visible: true,
          workspacePath: this.workspacePath,
          dbPath: this.dbPath,
          action: "rebuild",
          reason: rebuildReason,
          created: true,
          vectorSize: this.vectorSize,
        })

        return true
      }
      await this.ensureScalarIndexes(this.table)
      await this.optimizeTable()
      this.setDecision({ action: "reuse", reason: "compatible", created: false })
      log.info("LanceDB compatibility decision", {
        visible: true,
        workspacePath: this.workspacePath,
        dbPath: this.dbPath,
        action: "reuse",
        reason: "compatible",
        created: false,
        vectorSize: this.vectorSize,
      })
      return false
    } catch (error) {
      log.error("Failed to initialize LanceDB store", { error })
      throw new Error(`Failed to initialize LanceDB store: ${(error as Error).message}`, { cause: error })
    }
  }

  async upsertPoints(
    points: Array<{
      id: string
      vector: number[]
      payload: Record<string, any>
    }>,
  ): Promise<void> {
    if (points.length === 0) {
      return
    }

    const table = await this.getTable()
    const valids = points.filter((point) => this.isPayloadValid(point.payload))

    if (valids.length === 0) {
      return
    }

    try {
      // Convert points to LanceDB format
      const lanceData = valids.map((point) => ({
        id: point.id,
        vector: point.vector,
        workspaceId: point.payload.workspaceId,
        normalizedRoot: point.payload.normalizedRoot,
        filePath: point.payload.filePath,
        fileHash: point.payload.fileHash,
        chunkHash: point.payload.chunkHash,
        chunkRange: point.payload.chunkRange,
        runId: point.payload.runId,
        generation: point.payload.generation,
        checkpointMetaHash: point.payload.checkpointMetaHash,
        active: point.payload.active === true,
        codeChunk: point.payload.codeChunk,
        identifier: point.payload.identifier ?? "",
        startLine: point.payload.startLine,
        endLine: point.payload.endLine,
        segmentHash: point.payload.segmentHash,
      }))

      const existingIds = lanceData.map((d) => d.id)
      if (existingIds.length > 0) {
        const bad = existingIds.find((id) => !this.isValidId(id))
        if (bad) {
          throw new Error(`Invalid point id format: ${bad}`)
        }
      }

      // 可复用的旧分代会先以只读方式打开，在实际写入时再补齐字段。
      await this.ensureWritableSchema(table)
      const merge = async (data: typeof lanceData): Promise<void> => {
        try {
          await native(() =>
            table
              .mergeInsert("id")
              .whenMatchedUpdateAll()
              .whenNotMatchedInsertAll()
              .execute(data, { timeoutMs: LANCEDB_WRITE_TIMEOUT_MS }),
          )
        } catch (error) {
          if (data.length < 2 || !isMergeInsertTimeout(error)) throw error

          const midpoint = Math.ceil(data.length / 2)
          log.warn("LanceDB merge insert timed out; retrying as smaller serialized batches", {
            workspacePath: this.workspacePath,
            batchSize: data.length,
            firstBatchSize: midpoint,
            secondBatchSize: data.length - midpoint,
            timeoutMs: LANCEDB_WRITE_TIMEOUT_MS,
          })
          await merge(data.slice(0, midpoint))
          await merge(data.slice(midpoint))
        }
      }

      await merge(lanceData)
      // 小批持续写入会产生大量碎片，合并和按文件激活不能一直扫描未索引的尾部。
      // 固定写入次数后沿用 LanceDB 维护；扫描中保留旧版本，避免删除并发读取仍引用的数据。
      await native(async () => {
        this.writes++
        if (this.writes < 128) return
        await table.optimize({ cleanupOlderThan: new Date(0), deleteUnverified: false })
        this.writes = 0
      })
    } catch (error) {
      log.error("Failed to upsert points", { error })
      throw error
    }
  }

  // Temporary till lancedb implements parameter support
  // https://github.com/lance-format/lance/issues/2160
  private escapeSqlString(value: string): string {
    return value.replace(/'/g, "''")
  }

  private isValidId(id: string): boolean {
    // ASSUMPTION: Point IDs are uuidv5 values produced by scanner and file watcher.
    return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)
  }

  private isPayloadValid(payload: Record<string, unknown> | null | undefined): payload is Payload {
    if (!payload) {
      return false
    }
    const validKeys = ["filePath", "fileHash", "codeChunk", "startLine", "endLine"]
    const hasValidKeys = validKeys.every((key) => key in payload)
    return hasValidKeys
  }

  getCollectionName(): string {
    return `${this.dbPath}/${this.vectorTableName}`
  }

  async search(
    queryVector: number[],
    directoryPrefix?: string,
    minScore?: number,
    maxResults?: number,
  ): Promise<VectorStoreSearchResult[]> {
    try {
      const table = await this.getTable()
      const actualMinScore = minScore ?? DEFAULT_SEARCH_MIN_SCORE
      const actualMaxResults = maxResults ?? DEFAULT_MAX_SEARCH_RESULTS

      // Build filter condition
      const filters = ["`active` = true"]
      const scope = searchPath(directoryPrefix)
      if (scope) {
        const field = "\x60filePath\x60"
        const paths = new Set<string>()
        for (const separator of ["/", "\\"]) {
          const prefix = this.escapeSqlString(scope.replaceAll("/", separator))
          paths.add(field + " = '" + prefix + "'")
          paths.add("starts_with(" + field + ", '" + prefix + separator + "')")
        }
        filters.push("(" + [...paths].join(" OR ") + ")")
      }
      const filter = filters.join(" AND ")

      // Perform vector search with distance range filtering
      let searchQuery = (await table.search(queryVector)) as VectorQuery
      searchQuery = searchQuery.where(filter)
      searchQuery = searchQuery
        .distanceType("cosine")
        .distanceRange(-1e-6, 1 - actualMinScore)
        .limit(actualMaxResults)

      const list = await searchQuery.toArray({ timeoutMs: LANCEDB_QUERY_TIMEOUT_MS })
      const results = list.map((result: any) => ({
        id: result.id,
        score: 1 - result._distance, // Convert distance to similarity score
        payload: {
          filePath: result.filePath,
          fileHash: result.fileHash,
          codeChunk: result.codeChunk,
          identifier: result.identifier || undefined,
          startLine: result.startLine,
          endLine: result.endLine,
          workspaceId: result.workspaceId,
          normalizedRoot: result.normalizedRoot,
          chunkHash: result.chunkHash,
          chunkRange: result.chunkRange,
          runId: result.runId,
          generation: result.generation,
          checkpointMetaHash: result.checkpointMetaHash,
          active: result.active,
        } as Payload,
      }))

      return results
    } catch (error) {
      log.error("Failed to search points", { error })
      throw error
    }
  }

  async deletePointsByFilePath(filePath: string): Promise<void> {
    return this.deletePointsByMultipleFilePaths([filePath])
  }

  async finalizeFileGenerations(
    files: readonly { filePath: string; generation: string; runId: string }[],
  ): Promise<void> {
    if (files.length === 0) return
    const table = await this.getTable()
    const normalized = new Map<string, { generation: string; runId: string }>()
    for (const file of files) {
      normalized.set(this.normalizeFilePath(file.filePath), {
        generation: file.generation,
        runId: file.runId,
      })
    }
    const paths = [...normalized.keys()]
    const fileFilter = paths.map((file) => `'${this.escapeSqlString(file)}'`).join(", ")
    const activeFilter = [...normalized.entries()]
      .map(
        ([file, item]) =>
          `(\`filePath\` = '${this.escapeSqlString(file)}' AND \`generation\` = '${this.escapeSqlString(
            item.generation,
          )}' AND \`runId\` = '${this.escapeSqlString(item.runId)}')`,
      )
      .join(" OR ")

    await native(async () => {
      await table.update({
        where: activeFilter,
        values: { active: true },
      })
      await table.delete(`\`filePath\` IN (${fileFilter}) AND NOT (${activeFilter})`)
    })
  }

  async activateFileGeneration(filePath: string, generation: string, runId: string): Promise<void> {
    const table = await this.getTable()
    const normalized = this.normalizeFilePath(filePath)
    const escaped = this.escapeSqlString(normalized)
    const gen = this.escapeSqlString(generation)
    const run = this.escapeSqlString(runId)
    await native(async () => {
      await table.update({
        where: `\`filePath\` = '${escaped}' AND \`generation\` = '${gen}' AND \`runId\` = '${run}'`,
        values: { active: true },
      })
      await table.update({
        where: `\`filePath\` = '${escaped}' AND \`generation\` != '${gen}'`,
        values: { active: false },
      })
    })
  }

  async deleteInactiveFilePoints(filePath: string, activeGeneration: string): Promise<void> {
    const table = await this.getTable()
    const normalized = this.normalizeFilePath(filePath)
    const escaped = this.escapeSqlString(normalized)
    const gen = this.escapeSqlString(activeGeneration)
    await native(() => table.delete(`\`filePath\` = '${escaped}' AND \`generation\` != '${gen}'`))
  }

  async cleanupInactivePoints(): Promise<VectorStoreCleanupStats> {
    const stats: VectorStoreCleanupStats = { skipped: [] }
    try {
      const table = await this.getTable()
      await native(() => table.delete("`active` = false"))
      await this.optimizeTable()
      return stats
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      stats.skipped.push(`lancedb inactive cleanup failed: ${msg}`)
      log.warn("failed to clean inactive LanceDB points", { error: msg, workspacePath: this.workspacePath })
      return stats
    }
  }

  async deletePointsByMultipleFilePaths(filePaths: string[]): Promise<void> {
    if (filePaths.length === 0) {
      return
    }

    try {
      const table = await this.getTable()
      const normalizedPaths = filePaths.map((fp) => this.normalizeFilePath(fp))

      // Create filter condition for multiple file paths
      const escapedPaths = normalizedPaths.map((fp) => `'${this.escapeSqlString(fp)}'`).join(", ")
      const filterCondition = `\`filePath\` IN (${escapedPaths})`
      await native(() => table.delete(filterCondition))
    } catch (error) {
      log.error("Failed to delete points by file paths", { error })
      throw error
    }
  }

  private normalizeFilePath(filePath: string): string {
    if (filePath === "@external" || filePath.startsWith("@external/") || filePath.startsWith("@external\\")) {
      return filePath.replaceAll("\\", "/")
    }
    return path.normalize(path.isAbsolute(filePath) ? path.relative(this.workspacePath, filePath) : filePath)
  }

  async deleteCollection(): Promise<void> {
    await this.closeConnect()
    try {
      if (fs.existsSync(this.dbPath)) {
        fs.rmSync(this.dbPath, { recursive: true, force: true })
      }
    } catch (error) {
      // If file deletion fails, try to clear the collection and metadata table
      try {
        const db = await this.getDb()
        await this._dropTableIfExists(db, this.vectorTableName)
        await this._dropTableIfExists(db, this.metadataTableName)
      } catch (clearError) {
        log.error("Failed to clear collection and metadata", { error: clearError })
      }
      throw error
    }
  }

  async clearCollection(): Promise<void> {
    try {
      const table = await this.getTable()
      // Delete all records from the table
      await native(() => table.delete("true")) // Delete all records

      // Preserve a complete compatibility profile so an interrupted rebuild can
      // resume this generation instead of treating it as an incompatible store.
      const db = await this.getDb()
      const tableNames = await db.tableNames()
      const metadataTable = tableNames.includes(this.metadataTableName)
        ? await native(() => db.openTable(this.metadataTableName))
        : await this._createMetadataTable(db)
      try {
        await this._persistEmbeddingProfile(metadataTable)
        await this._upsertMetadata(metadataTable, KEY.complete, "false")
        await this._upsertMetadata(metadataTable, KEY.runIncomplete, "false")
      } finally {
        metadataTable.close()
      }

      // Run optimization to clean up disk space after clearing
      await this.optimizeTable()
    } catch (error) {
      log.error("Failed to clear collection", { error })
      throw error
    }
  }

  async collectionExists(): Promise<boolean> {
    try {
      const db = await this.getDb()
      const tableNames = await db.tableNames()
      return tableNames.includes(this.vectorTableName)
    } catch (error) {
      return false
    }
  }

  async close(): Promise<void> {
    await this.closeConnect()
  }

  private async closeConnect(): Promise<void> {
    this.writes = 0
    if (this.table) {
      this.table.close()
      this.table = null
    }
    if (this.db) {
      await this.db.close()
      this.db = null
    }
  }

  /**
   * Optimizes the table to reduce disk space usage and improve performance.
   * This method performs compaction, pruning of old versions, and index optimization.
   * Should be called periodically to prevent unbounded disk space growth.
   */
  async optimizeTable(): Promise<void> {
    try {
      const table = await this.getTable()

      await native(() =>
        table.optimize({
          cleanupOlderThan: new Date(),
          deleteUnverified: false,
        }),
      )
    } catch (error) {
      log.error("Failed to optimize table", { error })
    }
  }

  /**
   * Checks if the collection exists and has indexed points
   * @returns Promise resolving to boolean indicating if the collection exists and has points
   */
  async hasIndexedData(): Promise<boolean> {
    try {
      const db = await this.getDb()
      const table = await this.getTable()
      const pointCount = await table.countRows()
      if (pointCount === 0) {
        log.info("LanceDB has no indexed data", {
          workspacePath: this.workspacePath,
          reason: "points_zero",
        })
        return false
      }
      const indexed = String(await this._getMetadataValue(db, KEY.complete)) === "true"
      log.info("LanceDB indexing metadata evaluated", {
        workspacePath: this.workspacePath,
        pointCount,
        indexed,
      })
      return indexed
    } catch (error) {
      log.error("Failed to check if collection has data", { error })
      throw error
    }
  }

  private async _upsertMetadata(metadataTable: Table, key: string, value: unknown): Promise<void> {
    if (!this.isValidMetadataKey(key)) {
      throw new Error(`Invalid metadata key: ${key}`)
    }
    await native(async () => {
      await metadataTable.delete(`key = '${key}'`)
      // All values must be strings to prevent LanceDB from inferring the value column
      // type as number from the first row, which corrupts subsequent string/boolean values.
      await metadataTable.add([{ key, value: String(value) }])
    })
  }

  private async _persistEmbeddingProfile(metadataTable: Table): Promise<void> {
    await this._upsertMetadata(metadataTable, KEY.schema, SCHEMA)
    await this._upsertMetadata(metadataTable, KEY.provider, this.profile.provider)
    await this._upsertMetadata(metadataTable, KEY.model, this.profile.modelId)
    await this._upsertMetadata(metadataTable, KEY.dimension, this.profile.dimension)
    await this._upsertMetadata(metadataTable, KEY.size, this.vectorSize)
    await this._upsertMetadata(metadataTable, KEY.dimensionMode, this.profile.dimensionMode ?? "")
    await this._upsertMetadata(
      metadataTable,
      KEY.requestedDimension,
      this.profile.requestedDimension === undefined ? "" : this.profile.requestedDimension,
    )
    await this._upsertMetadata(metadataTable, KEY.endpointDigest, this.profile.endpointDigest ?? "")
    await this._upsertMetadata(metadataTable, KEY.fingerprintDigest, this.profile.fingerprintDigest ?? "")
    await this._upsertMetadata(metadataTable, KEY.qualityVersion, this.profile.qualityVersion ?? "")
    await this._upsertMetadata(metadataTable, KEY.instructionVersion, this.profile.instructionVersion ?? "")
  }

  /**
   * Marks the indexing process as complete by storing metadata
   * Should be called after a successful full workspace scan or incremental scan
   */
  async markIndexingComplete(_options?: { allowEmpty?: boolean }): Promise<void> {
    try {
      const db = await this.getDb()
      const metadataTable = await native(() => db.openTable(this.metadataTableName))
      try {
        await this._persistEmbeddingProfile(metadataTable)
        await this._upsertMetadata(metadataTable, KEY.complete, "true")
        await this._upsertMetadata(metadataTable, KEY.runIncomplete, "false")
      } finally {
        metadataTable.close()
      }
      await this.cleanupLegacyIndex()
      log.info("Marked indexing as complete")
    } catch (error) {
      log.error("Failed to mark indexing as complete", { error })
      throw error
    }
  }

  private async cleanupLegacyIndex(): Promise<void> {
    for (const legacy of this.legacyCleanupPaths) {
      try {
        await fs.promises.rm(legacy, { recursive: true, force: true })
        this.legacyCleanupPaths = this.legacyCleanupPaths.filter((candidate) => candidate !== legacy)
        log.info("Removed legacy LanceDB directory after compact index completion", {
          workspacePath: this.workspacePath,
          legacyPath: legacy,
          dbPath: this.dbPath,
        })
      } catch (error) {
        log.warn("Failed to remove legacy LanceDB directory after compact index completion", {
          workspacePath: this.workspacePath,
          legacyPath: legacy,
          error,
        })
      }
    }
  }

  /**
   * Marks the indexing process as incomplete by storing metadata
   * Should be called at the start of indexing to indicate work in progress
   */
  async markIndexingIncomplete(): Promise<void> {
    try {
      const db = await this.getDb()
      const metadataTable = await native(() => db.openTable(this.metadataTableName))
      try {
        await this._persistEmbeddingProfile(metadataTable)
        await this._upsertMetadata(metadataTable, KEY.runIncomplete, "true")
      } finally {
        metadataTable.close()
      }
      log.info("Marked indexing as incomplete (in progress)")
    } catch (error) {
      log.error("Failed to mark indexing as incomplete", { error })
      throw error
    }
  }
}

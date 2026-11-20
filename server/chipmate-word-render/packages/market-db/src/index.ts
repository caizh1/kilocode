export { MarketDb } from "./client.ts"
export { MIGRATIONS } from "./migrations.ts"
export * from "./model.ts"

export const MARKET_DB_SCHEMA_VERSION = 12

export type { DiagnosticBundle, DiagnosticOperation } from "./diagnostics-repo.ts"

export type { AiOperation, AiQuery, AiResult } from "./ai-audit.ts"

/** 白名单统计契约：额外字段直接拒绝，避免正文进入数据库。 */
export function clientRecord(input: unknown) {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("invalid_record")
  const value = input as Record<string, unknown>
  const strings = [
    "id",
    "feature",
    "provider",
    "model",
    "operationId",
    "sessionId",
    "rootSessionId",
    "parentSessionId",
    "upstreamRequestId",
    "unknownReason",
  ]
  const numbers = ["startedAt", "finishedAt", "durationMs", "status", "inputTokens", "outputTokens", "attempt"]
  if (Object.keys(value).some((key) => ![...strings, ...numbers, "outcome"].includes(key)))
    throw new Error("extra_fields")
  for (const key of strings)
    if (
      value[key] !== undefined &&
      (typeof value[key] !== "string" ||
        (value[key] as string).length > 256 ||
        [...(value[key] as string)].some((char) => char.charCodeAt(0) < 32))
    )
      throw new Error("invalid_text")
  for (const key of numbers)
    if (value[key] !== undefined && (!Number.isSafeInteger(value[key]) || Number(value[key]) < 0))
      throw new Error("invalid_number")
  if (
    typeof value.id !== "string" ||
    !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(value.id) ||
    !value.feature ||
    typeof value.outcome !== "string" ||
    !["success", "failed", "cancelled", "unknown"].includes(String(value.outcome)) ||
    value.startedAt === undefined ||
    value.finishedAt === undefined ||
    value.durationMs === undefined
  )
    throw new Error("incomplete_record")
  if (Number(value.finishedAt) < Number(value.startedAt)) throw new Error("invalid_time")
  if (value.status !== undefined && (Number(value.status) < 100 || Number(value.status) > 599))
    throw new Error("invalid_status")
  if (value.unknownReason !== undefined && !["observer_limit","upstream_missing","transport_interrupted","process_exit","cancelled"].includes(String(value.unknownReason))) throw new Error("invalid_reason")
  for(const key of ["inputTokens","outputTokens"])if(value[key]!==undefined&&Number(value[key])>1e12)throw new Error("invalid_usage")
  for(const key of ["startedAt","finishedAt"])if(Number(value[key])>8640000000000000)throw new Error("invalid_time")
  return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)))
}

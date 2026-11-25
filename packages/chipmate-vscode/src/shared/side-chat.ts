export const SIDE_PENDING_PREFIX = "side-pending:"

export function sideChatMetadata(metadata: Record<string, unknown> | undefined) {
  const side = metadata?.["chipmate.sideChat"]
  if (typeof side !== "object" || !side || !("sourceSessionID" in side) || !("boundaryID" in side)) return
  if (typeof side.sourceSessionID !== "string" || !side.sourceSessionID.startsWith("ses_")) return
  if (typeof side.boundaryID !== "string" || !side.boundaryID.startsWith("msg_")) return
  if (!("boundaryTime" in side) || typeof side.boundaryTime !== "number" || !Number.isFinite(side.boundaryTime)) return
  return { parent: side.sourceSessionID, boundary: { id: side.boundaryID, time: side.boundaryTime } }
}

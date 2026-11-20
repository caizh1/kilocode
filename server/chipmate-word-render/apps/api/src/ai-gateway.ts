import type { FastifyInstance, FastifyReply } from "fastify"
import type { MarketDb, AiQuery } from "@chipmate/market-db"
import { Identity, IdentityError, sendIdentityError } from "./identity.ts"

export function registerAiGateway(app: FastifyInstance, db: MarketDb, identity: Identity) {
  const days = Number(process.env.CHIPMATE_AI_RETENTION_DAYS ?? 90)
  if (!Number.isSafeInteger(days) || days < 1) throw new Error("统计保留天数无效")
  let timer: ReturnType<typeof setInterval>
  app.addHook("onReady", async () => {
    await db.aiAudit({ action: "initialize" })
    await db.aiAudit({ action: "recover" })
    await db.aiAudit({ action: "prune", days })
    timer = setInterval(() => {
      void db.aiAudit({ action: "prune", days }).catch(() => app.log.error("统计清理失败"))
    }, 3600000)
    timer.unref()
  })
  app.addHook("onClose", async () => clearInterval(timer))
  const gone = { message: "模型转发已移除，请升级支持本机直连的 ChipMate 插件", code: "AI_RELAY_REMOVED" }
  app.get("/api/v1/ai/config", async (_req, reply) => reply.code(410).send(gone))
  app.route({
    method: ["GET", "POST"],
    url: "/api/v1/ai/:route/*",
    onRequest: async (_req, reply) => reply.code(410).send(gone),
    handler: async (_req, reply) => reply.code(410).send(gone),
  })
  app.post("/api/v1/ai/requests/batch", { bodyLimit: 1048576 }, async (req, reply) => {
    try {
      const principal = await identity.principal(req)
      if (principal.mode !== "bearer") return reply.code(403).send({ message: "统计上报需要设备令牌" })
      const body = req.body as {
        schemaVersion?: number
        installationId?: string
        expectedUserId?: string
        records?: unknown[]
      }
      if (
        !body ||
        Object.keys(body).some(
          (key) => !["schemaVersion", "installationId", "expectedUserId", "records"].includes(key),
        ) ||
        body.schemaVersion !== 1 ||
        typeof body.installationId !== "string" ||
        !/^[a-f0-9-]{36}$/u.test(body.installationId) ||
        !Array.isArray(body.records) ||
        body.records.length > 100
      )
        return reply.code(400).send({ message: "批次格式无效" })
      if (body.expectedUserId !== principal.user.id) return reply.code(409).send({ message: "账号已改变" })
      return await db.aiAudit({
        action: "batch",
        principal,
        installationId: body.installationId,
        records: body.records,
      })
    } catch (error) {
      return statisticsError(reply, error)
    }
  })
  for (const action of ["query", "summary"] as const) {
    app.get(action === "query" ? "/api/v1/ai/requests" : "/api/v1/ai/summary", async (req, reply) => {
      try {
        const principal = await identity.principal(req)
        const q = req.query as Record<string, string>
        if(Object.values(q).some(value=>typeof value!=="string"||value.length>256) || (q.source&&!['client','gateway'].includes(q.source)) || (q.outcome&&!['pending','success','failed','cancelled','unknown'].includes(q.outcome)))return reply.code(400).send({message:"查询参数无效"})
        const query: AiQuery = { limit: Number(q.limit ?? 50), offset: Number(q.offset ?? 0) }
        if (!principal.isAdmin) query.userId = principal.user.id
        else if (q.userId) query.userId = q.userId
        for (const key of ["model", "outcome", "feature", "source"] as const) if (q[key]) query[key] = q[key]
        for (const key of ["from", "to"] as const) if (q[key]) query[key] = Number(q[key])
        if (action === "summary") query.groupBy = q.groupBy ?? "total"
        if (
          !Number.isSafeInteger(query.limit) ||
          query.limit! < 1 ||
          query.limit! > 200 ||
          !Number.isSafeInteger(query.offset) ||
          query.offset! < 0 ||
          [query.from, query.to].some((v) => v !== undefined && (!Number.isSafeInteger(v) || v < 0)) ||
          (query.groupBy && !["total", "day", "user", "model", "feature"].includes(query.groupBy))
        )
          return reply.code(400).send({ message: "查询参数无效" })
        return reply.header("cache-control", "no-store").send(await db.aiAudit({ action, query }))
      } catch (error) {
        return statisticsError(reply, error)
      }
    })
  }
}

function statisticsError(reply:FastifyReply,error:unknown) {
  if(error instanceof IdentityError)return sendIdentityError(reply,error)
  return reply.code(503).send({code:"STATISTICS_UNAVAILABLE",message:"统计存储暂不可用，请稍后重试"})
}

import { MarketDb } from "@chipmate/market-db"
import { build } from "../apps/api/src/index.ts"
import { authentication } from "../apps/api/test/auth-fixture.ts"

async function main() {
  if (!process.send || !process.argv[2]) throw new Error("此入口仅供隔离进程故障测试使用。")
  const db = new MarketDb({ dir: process.argv[2] })
  const app = build(db, { auth: await authentication(db) })
  const origin = await app.listen({ host: "127.0.0.1", port: 0 })
  process.send({ 就绪: true, 地址: origin })
}

void main().catch((error) => { console.error("故障测试服务启动失败", error); process.exit(1) })

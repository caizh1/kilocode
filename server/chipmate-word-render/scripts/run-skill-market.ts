import { spawnSync } from "node:child_process"
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs"
import { createHash } from "node:crypto"
import { resolve } from "node:path"
import { report } from "./skill-market-report.ts"

const root = resolve(".runtime/skill-market")
const path = resolve(root, "results.jsonl")
mkdirSync(root, { recursive: true })
const mode = process.argv[2] ?? "node"
if (!["node", "browser", "all"].includes(mode)) throw new Error("仅支持 node、browser 或 all 执行模式。")
const fingerprint = createHash("sha256")
for (const entry of ["apps/api/src", "apps/web/src", "packages/skill-spec/src", "packages/market-db/src", "packages/contracts/src"]) {
  for (const file of readdirSync(entry, { recursive: true, withFileTypes: true }).filter((file) => file.isFile()).map((file) => resolve(file.parentPath, file.name)).toSorted()) {
    fingerprint.update(file.slice(process.cwd().length)); fingerprint.update("\0"); fingerprint.update(readFileSync(file)); fingerprint.update("\0")
  }
}
for (const path of ["apps/web/vite.config.ts", "playwright.skill-market.config.ts", "package-lock.json"]) {
  fingerprint.update(path); fingerprint.update("\0"); fingerprint.update(readFileSync(path)); fingerprint.update("\0")
}
const run = new Date().toISOString().replaceAll(/[:.]/g, "-")
const env = { ...process.env, SKILL_MATRIX_RESULTS: path, SKILL_MATRIX_SOURCE: fingerprint.digest("hex"), SKILL_MATRIX_RUN: run }
let status = 0
if (mode === "node" || mode === "all") {
  if (existsSync(path)) {
    mkdirSync(resolve(root, "history"), { recursive: true })
    copyFileSync(path, resolve(root, "history", `${run}.jsonl`))
  }
  writeFileSync(path, "")
  const result = spawnSync(process.execPath, ["--import", "tsx", "--test", "--test-concurrency=1", "--test-reporter=./scripts/market-reporter.ts",
    "packages/skill-spec/test/market-compat.test.ts", "packages/skill-spec/test/market-matrix.test.ts", "packages/skill-spec/test/market-limits.test.ts", "packages/skill-spec/test/market-corpus.test.ts", "packages/market-db/test/archive-formats.test.ts", "apps/api/test/archive-formats.test.ts", "apps/api/test/skill-matrix.test.ts", "apps/api/test/skill-crash.test.ts", "apps/api/test/skill-faults.test.ts", "apps/api/test/aligned.test.ts", "apps/web/test/skill-interactions.test.ts",
  ], { stdio: "inherit", env })
  status = result.status ?? 1
}
if (mode === "browser" || (mode === "all" && status === 0)) {
  const result = spawnSync("npm", ["exec", "playwright", "--", "test", "--config", "playwright.skill-market.config.ts", "--project", process.env.SKILL_MATRIX_PROJECT ?? "chrome", ...process.argv.slice(3)], { stdio: "inherit", env })
  status = result.status ?? 1
}
console.log("技能市场执行结果：", JSON.stringify(report(path), null, 2))
process.exitCode = status

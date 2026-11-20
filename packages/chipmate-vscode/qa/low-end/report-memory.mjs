// 输入采样必须来自同轮实际产品与同窗口数空白对照；本脚本不创建伪造负载。
import { readFile, writeFile } from "node:fs/promises"
import { resolve } from "node:path"
import { dailyMemory } from "./memory-budgets.mjs"

const [product, baseline, output] = process.argv.slice(2)
if (!product || !baseline || !output) throw new Error("参数：产品采样 JSON、空白对照 JSON、汇总 JSON")
if ([resolve(product), resolve(baseline)].includes(resolve(output))) throw new Error("汇总不能覆盖原始采样")
const files = await Promise.all([product, baseline].map(async (file) => JSON.parse(await readFile(file, "utf8"))))
const result = dailyMemory(files[0].样本, files[1].样本)
await writeFile(output, JSON.stringify(result, null, 2))
console.log(JSON.stringify({ 结果: result.结果, P95GiB: result.P95 / 1024 ** 3, 峰值GiB: result.峰值 / 1024 ** 3 }))
if (result.结果 !== "通过") process.exitCode = 1

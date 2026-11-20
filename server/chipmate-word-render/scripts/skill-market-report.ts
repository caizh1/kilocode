import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs"
import { createHash } from "node:crypto"
import { dirname, resolve } from "node:path"
import { contentCases, hash, realCorpus } from "../test-support/fixtures.ts"
import { journeys, matrix } from "../test-support/matrix.ts"

interface Evidence { 编号: string[]; 用例: string; 结果: string; 层级: string; 平台: string; 浏览器项目?: string; 耗时毫秒: number; 时间: string; 源码指纹?: string; 浏览器版本?: string; Node版本?: string }

export function report(path = resolve(".runtime/skill-market/results.jsonl")) {
  const evidence = existsSync(path) ? readFileSync(path, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line) as Evidence) : []
  // 同一环境、同一用例只采用最近一次显式执行结果；不使用自动重试。
  const latest = new Map(evidence.map((item) => [`${item.平台}/${item.浏览器项目 ?? "Node"}/${item.用例}`, item]))
  const rows = matrix.map((item) => {
    const records = [...latest.values()].filter((record) => record.编号.includes(item.id))
    const passed = [...new Set(records.filter((record) => record.结果 === "通过").map((record) => record.层级))]
    const status = records.some((record) => record.结果 === "失败") ? "失败" : passed.length ? "已有局部证据" : "未验证"
    return { ...item, status, passed, missing: item.layers.filter((layer) => !passed.includes(layer)), records }
  })
  const summary = { 基础场景: matrix.length, 有执行证据: rows.filter((item) => item.status !== "未验证").length, 未验证场景: rows.filter((item) => item.status === "未验证").map((item) => item.id), 存在失败的场景: rows.filter((item) => item.status === "失败").map((item) => item.id), 执行次数: latest.size, 通过次数: [...latest.values()].filter((item) => item.结果 === "通过").length, 跳过次数: [...latest.values()].filter((item) => item.结果 === "未验证").length, 失败次数: [...latest.values()].filter((item) => item.结果 === "失败").length, 网页通过次数: [...latest.values()].filter((item) => item.层级 === "真实网页" && item.结果 === "通过").length, 源码指纹: [...new Set([...latest.values()].map((item) => item.源码指纹).filter(Boolean))], 环境: [...new Set([...latest.values()].map((item) => `${item.平台}/${item.浏览器项目 ?? "Node"}`))], 声明: "局部通过不代表全部浏览器或生产验收；Windows、Linux、真实LDAP、HTTPS代理和人工节省比例需独立证据。" }
  const text = ["# 网页技能市场验收报告", "", `基础场景：${summary.基础场景}；有执行证据：${summary.有执行证据}；当前环境去重用例：${summary.执行次数}；通过：${summary.通过次数}；跳过：${summary.跳过次数}；失败：${summary.失败次数}；其中网页通过：${summary.网页通过次数}。`, "", summary.声明, "", "|编号|场景|当前结果|已有证据层|尚缺证据层|", "|---|---|---|---|---|", ...rows.map((item) => `|${item.id}|${item.title}|${item.status}|${item.passed.join("、") || "无"}|${item.missing.join("、") || "本机各层已有证据，其他目标环境仍需验收"}|`), "", "## 连续旅程", "", "|编号|旅程|执行证据|", "|---|---|---|", ...journeys.map(([id, title]) => `|${id}|${title}|${[...latest.values()].filter((record) => record.编号.includes(id)).map((record) => `${record.平台}/${record.浏览器项目 ?? "Node"}：${record.结果}`).join("；") || "未验证"}|`), "", "## 现场验收与人工基线", "", "真实LDAP、目标HTTPS代理、Windows和Linux浏览器、Windows/Linux真实压缩工具、原生Safari及Firefox兼容性尚需各自现场证据。提交前进程强杀和重启恢复由本机真实子进程用例验证；网络故障注入仅证明其对应边界，不能代替目标部署环境。macOS ditto ZIP 与 BSD tar 的本机结果见F02/F07，不把格式生成器冒充其他平台工具。", "", "PDF与Office夹具仅覆盖结构识别及字节完整性，尚未证明办公软件实际打开或渲染；PDF当前保守策略还会拒绝压缩对象与XRef流等结构，不能宣称所有安全PDF均已兼容。中文等路径的文件夹网页测试采用浏览器内存File/FileList；ZIP和TAR.GZ走真实选择入口，不把内存文件夹冒充原生操作系统选择器验收。", "", "人工基线未实测；不得宣称减少人工80%。使用相同十个样本及三种旅程，各记录人工选择、核对、纠错时间，再与自动化后人工介入时间比较。", ""]
  const root = resolve(".runtime/skill-market")
  mkdirSync(root, { recursive: true })
  writeFileSync(resolve(root, "acceptance.md"), text.join("\n"))
  writeFileSync(resolve(root, "summary.json"), `${JSON.stringify(summary, null, 2)}\n`)
  writeFileSync(resolve(root, "coverage.json"), `${JSON.stringify(rows, null, 2)}\n`)
  writeFileSync(resolve(root, "fixtures.json"), `${JSON.stringify(contentCases().map((sample) => ({ 编号: sample.ids, 样本: sample.title, 预期有效: sample.valid, 文件: sample.files.map((file) => ({ 路径: file.path, 大小: file.data.length, SHA256: hash(file.data) })) })), null, 2)}\n`)
  writeFileSync(resolve(root, "real-corpus.json"), `${JSON.stringify(realCorpus.map(([name, pinned]) => {
    const base = resolve("../../.chipmate/skills", name)
    const fingerprint = createHash("sha256")
    const files = readdirSync(base, { recursive: true, withFileTypes: true }).filter((file) => file.isFile()).map((file) => resolve(file.parentPath, file.name).slice(base.length + 1)).toSorted().map((path) => {
      const data = readFileSync(resolve(base, path))
      fingerprint.update(path); fingerprint.update("\0"); fingerprint.update(data); fingerprint.update("\0")
      return { 路径: path, 大小: data.length, SHA256: hash(data) }
    })
    return { 样本: name, 冻结指纹: pinned, 与冻结指纹一致: fingerprint.digest("hex") === pinned, 文件: files }
  }), null, 2)}\n`)
  return summary
}

export function writeMatrix(path: string) {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, ["# 网页 Skill Market 测试矩阵", "", "共14类210个基础场景，另含8条连续用户旅程。每项是独立验收目标；映射到测试不等于已经通过。", "", "## 执行入口", "", "在 server/chipmate-word-render 运行：", "", "```bash", "npm run test:skill-market", "npm run test:skill-market:web", "npm run test:skill-market:report", "```", "", "全部自动化默认不重试。Node层使用真实HTTP、SQLite和归档文件；网页层使用真实Chrome，仅在指定故障环节拦截请求。测试LDAP不能代替实际目录验收。", "", "## 通用断言与边界", "", "成功必须经过实际下载，独立归档工具核对完整路径、文件大小和逐文件SHA-256。允许的变化仅限已声明的主文件名、元数据、忽略项与规范文件权限（脚本0755、其他0644）。不得改变正文或资源引用。下载规范包重传必须稳定。", "", "拒绝必须解释原因、解除忙状态、保留旧版本，修正后可重新提交。下架保留历史下载，相同内容重新上架复用原版本。", "", "最终有效文件包含生成元数据：500个文件、单文件10MiB、内容总量100MiB、上传50MiB；路径1024字节、单组件255字节。另设原始展开128MiB和原始条目10000的防护上限。", "", "|编号|类别|场景与操作|前置条件|预期结果|夹具|要求的证据层|", "|---|---|---|---|---|---|---|", ...matrix.map((item) => `|${item.id}|${item.group}|${item.title}|${item.before}|${item.expected}|${item.fixture}|${item.layers.join("、")}|`), "", "## 连续旅程", "", "|编号|操作|", "|---|---|", ...journeys.map(([id, title]) => `|${id}|${title}|`), "", "## 环境与组合", "", "目标包括Windows Chrome/Edge、macOS Chrome/Edge、Linux Chrome；Safari和Firefox另测核心旅程。测试必须记录操作系统和浏览器版本。WebKit引擎不能称作原生Safari。", "", "正向内容跨文件夹、ZIP和TAR.GZ；身份和版本竞争做必要全组合；其他维度两两组合，并补长路径、中文、ZIP及限额、元数据等高风险三维组合。状态机固定20个种子、每个50步，保留首次失败及种子。", "", "## 证据与门禁", "", "本机报告写入 .runtime/skill-market/acceptance.md，逐项列出已有与缺少证据；fixtures.json固定样本清单与哈希，results.jsonl记录实际执行。没有现场或人工计时证据时标为未验证。", "", "合法样本零非预期失败，非法样本按预期拒绝；丢附件、路径截断、越权、覆写历史和半发布为零。用独立反例验证内容断言能识别删除、截断和错版。", "", "代码审查按P0/P1标准独立给出VERDICT；未验证或P2/P3不直接构成代码审查FAIL。完整目标环境未完成时，不宣称整套产品验收通过。", ""].join("\n"))
}

if (process.argv.includes("--matrix")) writeMatrix(resolve("docs/skill-market-test-matrix.md"))
else if (process.argv[1]?.endsWith("skill-market-report.ts")) console.log(JSON.stringify(report(), null, 2))

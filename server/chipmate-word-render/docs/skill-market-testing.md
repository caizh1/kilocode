# 网页 Skill Market 测试运行说明

本套测试用于验证网页市场的发布、更新、下架、恢复、下载与内容完整性。基础矩阵为 A01–N15 共 210 项，连续旅程为 S01–S08。覆盖映射和实际结果分别保存，存在局部证据不表示该项已完成全部平台验收。

## 运行条件

在本目录的上一级运行命令，即 `server/chipmate-word-render`。使用仓库已安装的 npm 工作区依赖、支持 `node:sqlite` 的 Node.js，以及 Python 3。当前验收运行时使用 Node.js 26。不依赖 Pillow。Windows 可通过环境变量 `SKILL_MATRIX_PYTHON` 指定测试夹具使用的 Python 可执行文件。

服务端新增归档解码需要 Python 3 和支持 7Z、RAR、bzip2、xz、zstd 的 libarchive；Linux 镜像已声明 `libarchive13` 依赖。macOS 开发环境的系统库可能没有内置 zstd，应使用完整的 libarchive，并通过 `CHIPMATE_ARCHIVE_LIBRARY` 指向该动态库。解码器不回退到外部解压命令。ZIP、TAR、TAR.GZ 沿用已有 TypeScript 校验器。

新增 `archive-formats.test.ts` 与 `skill-market-archives.spec.ts` 覆盖八类格式。`test-support/archive-samples.ts` 的压缩样本由独立原生工具生成，包含同一份中文 Skill 和附件；`archive-invalid-samples.ts` 包含路径穿越、链接、加密、损坏和超限反例。扩展解码在受限子进程内完成，不解压到文件系统，随后复用统一的内容和安全校验。加密包、分卷包及没有 TAR 容器的裸压缩文件不在支持范围内。

网页默认启动本机已安装的 Google Chrome。测试服务监听 `127.0.0.1:6123`，Vite 使用 `127.0.0.1:4175` 且禁止端口自动漂移，不复用已有服务。测试仅创建隔离 SQLite、归档目录和合成账号，不连接生产 LDAP 或生产数据库。端口被占用时应先核对进程身份。

## 执行命令

```bash
npm run test:skill-market:all
```

该命令按顺序执行解析和 HTTP 测试、真实 Chrome 网页测试，再生成报告。所有测试关闭自动重试。Node 层顺序运行文件，避免多个大体积边界样本同时占用内存。

也可分层执行：

```bash
npm run test:skill-market
npm run test:skill-market:web
npm run test:skill-market:report
npm run test:skill-market:web -- --grep web-keyboard-journey
```

Node 入口开始新一轮结果，旧结果备份到 `.runtime/skill-market/history/`；网页入口追加结果。不要同时启动 Node 入口和网页入口。每次网页运行使用独立时间戳目录，修复后的复验不会覆盖首个失败截图和 trace。

其他已安装浏览器使用 `SKILL_MATRIX_PROJECT=edge`、`firefox` 或 `webkit`。WebKit 的结果仅代表该引擎，不能称为原生 Safari 验收。Windows Chrome/Edge 和 Linux Chrome 必须在对应系统运行并记录版本。

## 固定夹具与独立预期

|夹具来源|固定内容|预期依据|
|---|---|---|
|`test-support/fixtures.ts`|目录、主文件、元数据、文本、图片、冲突路径及恶意条目|预先声明的文件字节、相对路径和允许规范化规则|
|`market-matrix.test.ts`|PAX、GNU 长名称、USTAR、ZIP 编码、损坏头与安全反例|Python 标准库和独立 ZIP 生成器；具体问题对应固定错误类别|
|`market-limits.test.ts`|500 文件、10/100/50 MiB 及路径字节边界|边界数值和最终生成元数据的确定大小|
|`market-corpus.test.ts`|documents、source-backed-detail-design、chart、gh-issues|仓库真实样本的冻结聚合指纹；内容变化需要重新审核|
|`skill-matrix.test.ts`|原版、修改版、竞争请求及固定随机种子|独立状态模型、版本清单及旧版本逐文件哈希|

中文、Emoji 和其他特殊路径通过内存文件或归档条目生成。写入仓库的新文件与网页测试落盘文件均使用英文名称。

真实样本清单输出到 `real-corpus.json`，包括每个文件的路径、长度、SHA-256 和冻结指纹是否一致。内容矩阵样本清单为 `fixtures.json`。边界夹具按上述测试文件中的固定配方生成，不保存数百 MiB 的二进制副本。

PDF 和 Office 夹具用于结构识别、活动内容规则及字节保真，不等于办公软件打开或渲染验收。凭据场景只使用合成数据。

## 三层验证与故障注入

解析层覆盖文件夹打包、ZIP/TAR 读取、安全附件、大小和路径限制，并用 Python `tarfile` 检查规范归档的完整清单与逐文件字节。内容断言的受控反例包括缺附件、截断内容和错版本。首批四项回归已先在旧实现上观察到失败，再验证修复。

HTTP 层经过真实 Fastify、认证协议、SQLite Worker 和磁盘归档。测试 LDAP 只替代外部目录提供器。数据库故障使用独立连接的真实 SQLite 触发器；提交前崩溃使用真实子进程、写事务屏障和强杀，重启后核对旧版及后续更新。

网页层通过实际登录、选择、拖拽、发布、下架和下载操作核对用户状态。正常路径不伪造成功接口。异常响应仅注入指定的网关或 JSON 故障；提交后丢失响应先调用真实服务，再丢弃响应。上传中断由隔离服务接收部分正文后切断连接，并断言接收字节小于请求总长。测试故障控制接口只存在于 `scripts/market-e2e-server.ts`，生产入口不注册这些接口。

SSE 测试验证实际事件流断开、期间发布新版本、重连后页面恢复；账号竞争测试验证迟到请求与旧上传结果不能覆盖当前身份。浏览器 trace 会保留真实请求和响应；仅使用专用测试账号。

## 结果与门禁

|产物|用途|
|---|---|
|`.runtime/skill-market/acceptance.md`|逐项列出已有证据层和未验证范围|
|`.runtime/skill-market/coverage.json`|编号、夹具、前置状态、预期与实际测试的映射|
|`.runtime/skill-market/results.jsonl`|每次执行的结果、首个错误、版本、源码指纹和证据路径|
|`.runtime/skill-market/fixtures.json`|内容夹具的完整文件清单和哈希|
|`.runtime/skill-market/real-corpus.json`|真实样本的冻结清单和哈希|
|`.runtime/skill-market/runs/`|分次保存网页报告、失败截图和 trace|

报告使用相同平台、浏览器项目和测试名称的最新显式执行结果，不自动重跑失败。早期结果保留，不能以最新通过删除原始失败。未映射到矩阵的测试基础设施错误仍须根据命令退出码处理，不能只看报告数字。

支持范围内样本要求上传、下载及往返全部通过；非法样本按预期拒绝，附件丢失、错版本、越权、覆写历史和半发布均为零。发布成功状态之外还必须核对真实下载。代码审查的 P0/P1 结论与测试验收结论分开记录。

## 目标环境与人工计时

真实 LDAP、HTTPS 代理的 50 MiB 边界、Windows/Linux 浏览器与原生压缩工具、Safari/Firefox、目标文件系统磁盘耗尽和长期资源曲线需单独验收。本地写入失败注入不能冒充真实 ENOSPC；本机进程强杀也不能证明目标部署的恢复流程。Chrome 功能自动化截图不能代替仓库要求的原生 Chrome 视觉认证。

人工基线选择相同十个样本，分别执行首次发布、附件更新、下架恢复。记录选择、操作、核对、判断和纠错分钟数；自动化后记录仍需人工介入的分钟数。以“自动化后人工介入时间 ÷ 人工基线时间”计算比例，目标低于 20%。实测完成前不宣称减少人工 80%。

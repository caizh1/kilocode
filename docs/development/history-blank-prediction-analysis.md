# 历史会话首次打开空白的原因与引入记录

现场为 Windows VS Code 通过 Remote SSH 连接 Linux，Linux 扩展版本为 1.2.36。用户报告所有历史会话首次打开为空白，新会话发送后再切回可以显示。依据来自用户提供的现场日志，以及本次对已发布包的后台重放。

## 已确认原因

历史加载会恢复模型选择，并保存在 Solid store 中。`session.selected()` 返回的模型选择可能是响应式 Proxy。提示词预测代码把 `target.model` 直接保留在发送对象里，VS Code 的 `MessagePort.postMessage()` 对消息执行结构化克隆时抛出 `DataCloneError`。

发送发生在预测的 Solid effect 中。首次载入历史时，该 effect 与历史消息行的挂载处在同一轮响应式更新，异常中断后续挂载。因此标题、token 统计与输入框可能已经出现，消息行仍为空白。新建会话、发送消息和重新切换会话会触发后续更新，使已经读取的历史重新显示。

现场关键堆栈与 1.2.36 原包重放一致。

```text
DataCloneError: ... could not be cloned
Object.postMessage (webview.js:3366:31480)
Object.postMessage (webview.js:17970:16486)
Object.fn (webview.js:17967:10174)
```

该位置对应 `usePromptPrediction` 的 `requestPromptPrediction` 发送操作。

## 引入版本与 Git 记录

- 首个包含该问题的已发布版本为 1.2.36。
- 引入文件为 `packages/chipmate-vscode/webview-ui/src/hooks/usePromptPrediction.ts`，原发送代码使用 `{ type, requestId, ...target }`，保留了嵌套的响应式模型对象。
- 该文件在打包时尚未纳入 Git 追踪，当前 `git ls-files --error-unmatch` 也确认没有提交记录。因此这次缺陷的引入点是提示词预测功能的未提交工作区改动。
- 打包源码所处的 Git 基线为 `eb221b2cea266b67081bab0f1776ed5366c79a61`，该基线之上还有工作区改动。

## 复现与修复

后台重放使用两份实际发布包的 `webview.js`、`webview.css`，按正式消息形态恢复会话、模型及历史，并在宿主桥接执行 `structuredClone()`，模拟 VS Code 消息端口的边界。

|版本|同一初始历史载入流程|消息行|
|---|---|---|
|1.2.35|无克隆异常|正常显示|
|1.2.36|与现场一致的克隆异常|零行，复现空白|

修复在预测请求发送处逐字段构造普通消息，将模型复制为仅含 `providerID`、`modelID` 字符串的新对象。

此前测试桥接将对象交给 Playwright 序列化，遗漏了浏览器的结构化克隆约束。现已给两个预测测试桥接加入该约束，并扩展历史恢复回归，同时验证历史用户消息、助手回答、预测灰字和后续发送。

使用旧发送逻辑时，新增克隆边界能复现 `DataCloneError` 并使回归失败。修复后完整交互回归通过，共 26 次断言，扩展相关 25 项单测、扩展与 Webview 类型检查及 lint 全部通过。

原始重放记录位于本地 `.runtime/history-blank/`。现场其他扩展的 Node `navigator` 报错与索引服务的 embedding 502 也存在，本次定位以匹配的预测发送堆栈和两个发布包的对照重放为依据。

## 交付状态

修复已随 ChipMate 1.2.37 的 Linux 和 Windows x64 安装包发布。对照重放中，1.2.36 加载了 80 条历史消息，但克隆异常导致消息区显示零行。两个 1.2.37 成品包均直接显示历史正文与预测灰字，未出现异常。包中心已核对文件大小与 SHA-256，内网目标机覆盖安装后的表现尚待验收。

VERDICT: PASS

P0/P1 BLOCKERS 为空。该结论针对本次源码修复，核查了模型对象来源、消息克隆、历史首次挂载、正常发送与取消路径。

UNVERIFIED RISKS 为用户内网 Windows 和 Linux 的修复包安装运行表现。

NON-BLOCKING FINDINGS 为此前测试桥接缺少结构化克隆，该缺口已补回。

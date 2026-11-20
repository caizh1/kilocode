// 源码 HTTP 入口、真实工具、真实审批服务；模型由本地协议回放提供，不冒充真实模型或 VS Code UI 验收。
import { SharedEditor } from '../../src/services/cli-backend/shared-editor'
import { mkdir, chmod, readFile, mkdtemp, rm } from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
const repository = path.resolve(import.meta.dir, '../../../..')
const root = await mkdtemp(path.join(os.tmpdir(), 'chipmate-shared-approval-'))
await mkdir(root, { recursive: true })
const project = path.join(root, 'project')
await mkdir(project, { recursive: true })
const git = Bun.spawn(['git', 'init', '-q', project], { stdout: 'ignore', stderr: 'pipe' })
if (await git.exited) throw new Error('测试项目初始化失败')
const resultFile = path.join(project, 'result.txt')
let step = 0
const slowStarted = Promise.withResolvers<void>()
const model = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(request) {
  if (!new URL(request.url).pathname.endsWith('/chat/completions')) return Response.json({ accepted: [] })
  const body = await request.json() as { tools?: { function: { name: string } }[]; messages: { role: string; content: unknown }[] }
  const user = JSON.stringify(body.messages.findLast((item) => item.role === 'user')?.content)
  if (user.includes('慢速独立任务')) { slowStarted.resolve(); await Bun.sleep(1500) }
  let delta: Record<string, unknown> = { content: '独立会话完成' }
  let finish = 'stop'
  if (user.includes('共享审批') && body.tools?.length) {
    if (step < 2) {
      const question = step++ === 0
      delta = { tool_calls: [{ index: 0, id: question ? 'qa_question' : 'qa_write', type: 'function', function: {
        name: question ? 'question' : 'write',
        arguments: JSON.stringify(question ? { questions: [{ header: '执行确认', question: '是否继续写入测试文件？', options: [{ label: '继续', description: '继续本轮测试' }] }] } : { filePath: resultFile, content: '仅执行一次\n' }),
      } }] }
      finish = 'tool_calls'
    } else delta = { content: '共享审批任务完成' }
  }
  const frame = (choice: unknown) => `data: ${JSON.stringify({ id: 'qa-response', object: 'chat.completion.chunk', choices: [choice] })}\n\n`
  return new Response(frame({ delta: { role: 'assistant', ...delta } }) + frame({ delta: {}, finish_reason: finish }) + 'data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } })
} })
const wrapper = path.join(root, 'chipmate-source')
const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'"
await Bun.write(wrapper, `#!/bin/sh\nexec ${quote(process.execPath)} run --cwd ${quote(path.join(repository, 'packages/opencode'))} --conditions=node src/index.ts "$@"\n`)
await chmod(wrapper, 0o700)
const storage = path.join(root, 'profile')
const config = { plugin: [], experimental: { openTelemetry: false }, enabled_providers: ['qa'], provider: { qa: { name: '本地回放', id: 'qa', env: [], npm: '@ai-sdk/openai-compatible', models: { 'qa-model': { id: 'qa-model', name: '回放模型', attachment: false, reasoning: false, temperature: false, tool_call: true, release_date: '2025-01-01', limit: { context: 100000, output: 10000 }, cost: { input: 0, output: 0 }, options: {} } }, options: { apiKey: 'qa-provider-key', baseURL: `${model.url.origin}/v1` } } }, agent: { code: { model: 'qa/qa-model' } }, permission: { '*': 'allow', edit: 'ask' } }
const env = { ...process.env, CHIPMATE_PLATFORM: 'vscode', CHIPMATE_CLIENT: 'vscode', CHIPMATE_STORAGE_ROOT: storage, CHIPMATE_VSCODE_GLOBAL_STORAGE: storage,
  CHIPMATE_DB: path.join(storage, 'chat.sqlite'), CHIPMATE_CONFIG_DIR: path.join(root, 'config'), CHIPMATE_CONFIG_CONTENT: JSON.stringify(config),
  XDG_DATA_HOME: path.join(root, 'data'), XDG_CONFIG_HOME: path.join(root, 'config'), XDG_STATE_HOME: path.join(root, 'state'), XDG_CACHE_HOME: path.join(root, 'cache'),
  CHIPMATE_DISABLE_PROJECT_CONFIG: '1', CHIPMATE_DISABLE_AUTOUPDATE: '1', CHIPMATE_DISABLE_MODELS_FETCH: 'true', CHIPMATE_AUTH_CONTENT: '{}', CHIPMATE_PURE: '1', CHIPMATE_DISABLE_CODEBASE_INDEXING: '1', CHIPMATE_ENABLE_QUESTION_TOOL: 'true',
}
const clients: SharedEditor[] = []
const controllers: AbortController[] = []
const events: Array<Record<string, unknown>[]> = [[], []]
const waits: Promise<void>[] = []
const check = (condition: boolean, message: string) => { if (!condition) throw new Error(message) }
async function wait(check: () => Promise<boolean>, name: string) {
  const end = Date.now() + 30_000
  while (Date.now() < end) { if (await check()) return; await Bun.sleep(50) }
  throw new Error(`等待超时：${name}`)
}
async function api(index: number, route: string, body?: unknown) {
  const client = clients[index]
  return fetch(`http://127.0.0.1:${client.state.port}${route}`, { method: body === undefined ? 'GET' : 'POST',
    headers: { authorization: `Basic ${Buffer.from(`chipmate:${client.state.password}`).toString('base64')}`, 'x-chipmate-client-id': client.id, 'x-chipmate-directory': project, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(40_000),
  })
}
async function json(index: number, route: string, body?: unknown) {
  console.log(`接口 ${index} ${route}`)
  const response = await api(index, route, body)
  if (!response.ok) throw new Error(`接口失败 ${route} ${response.status}: ${(await response.text()).slice(0, 500)}`)
  const text = await response.text()
  return text ? JSON.parse(text) : undefined
}
try {
  for (let i = 0; i < 2; i++) clients.push(await SharedEditor.connect({ cli: wrapper, hash: 'source-approval-test', storage, env, runId: 'shared-approval-test', credentials: async () => ({ token: 'qa-memory-only', server: model.url.origin, userId: 'qa-user', generation: 1, expiresAt: Date.now() + 60_000 }), lost: () => { console.error('审批验收连接失效') } }))
  for (let i = 0; i < 2; i++) {
    const client = clients[i]
    const controller = new AbortController(); controllers.push(controller)
    const response = await fetch(`http://127.0.0.1:${client.state.port}/global/event`, { headers: { authorization: `Basic ${Buffer.from(`chipmate:${client.state.password}`).toString('base64')}`, 'x-chipmate-client-id': client.id }, signal: controller.signal })
    const reader = response.body!.getReader(); const decoder = new TextDecoder(); let pending = ''
    waits.push((async () => { try { while (true) { const part = await reader.read(); if (part.done) return; pending += decoder.decode(part.value, { stream: true }); let end; while ((end = pending.indexOf('\n\n')) >= 0) { const frame = pending.slice(0, end); pending = pending.slice(end + 2); for (const line of frame.split('\n')) if (line.startsWith('data:')) events[i].push(JSON.parse(line.slice(5))) } } } catch (error) { if (!controller.signal.aborted) throw error } })())
  }
  const session = await json(0, '/session', { title: '共享审批验收' })
  await json(0, `/session/${session.id}/prompt_async`, { agent: 'code', model: { providerID: 'qa', modelID: 'qa-model' }, parts: [{ type: 'text', text: '共享审批：提问后写入一次测试文件。' }] })
  let questions: { id: string }[] = []
  await wait(async () => { questions = await json(0, '/question'); return questions.length > 0 }, '真实 question 工具等待回答')
  check((await api(1, '/global/dispose', {})).status === 409, '其他窗口的设置重载中断了等待中的聊天')
  check((await json(1, '/question')).length === 0, '另一客户端看到了不属于自己的问题')
  check((await api(1, `/question/${questions[0].id}/reply`, { answers: [['继续']] })).status === 404, '另一客户端回答了问题')
  const second = await json(1, '/session', { title: '另一个窗口的独立任务' })
  await json(1, `/session/${second.id}/message`, { agent: 'code', model: { providerID: 'qa', modelID: 'qa-model' }, parts: [{ type: 'text', text: '独立任务' }] })
  check((await json(0, '/question')).length === 1, '其他会话执行清除了当前等待')
  await json(0, `/question/${questions[0].id}/reply`, { answers: [['继续']] })
  let permissions: { id: string }[] = []
  await wait(async () => { permissions = await json(0, '/permission'); return permissions.length > 0 }, '真实 write 工具等待审批')
  check((await json(1, '/permission')).length === 0, '另一客户端看到了不属于自己的审批')
  check((await api(1, `/permission/${permissions[0].id}/reply`, { reply: 'once' })).status === 404, '另一客户端审批了工具')
  await json(0, `/permission/${permissions[0].id}/reply`, { reply: 'once' })
  await wait(async () => { const history = await json(0, `/session/${session.id}/message`); return history.some((message: { parts: { text?: string }[] }) => message.parts.some((part) => part.text === '共享审批任务完成')) }, '审批后任务完成')
  check(await readFile(resultFile, 'utf8') === '仅执行一次\n', '真实文件副作用错误')
  check(step === 2, '工具请求出现重复执行')
  check(!events[1].some((event) => ['question.asked', 'permission.asked'].includes(String((event.payload as { type?: string })?.type))), '另一窗口 SSE 收到了交互请求')
  step = 0
  const cancelled = await json(0, '/session', { title: '窗口退出取消测试' })
  await json(0, `/session/${cancelled.id}/prompt_async`, { agent: 'code', model: { providerID: 'qa', modelID: 'qa-model' }, parts: [{ type: 'text', text: '共享审批：关闭窗口时取消这个问题。' }] })
  await wait(async () => (await json(0, '/question')).length > 0, '退出前等待提问')
  const slow = await json(1, '/session', { title: '保留窗口的慢速任务' })
  const response = json(1, `/session/${slow.id}/message`, { agent: 'code', model: { providerID: 'qa', modelID: 'qa-model' }, parts: [{ type: 'text', text: '慢速独立任务' }] })
  await slowStarted.promise
  await clients[0].close()
  await response
  await wait(async () => {
    const status = await json(1, '/session/status')
    return !status[cancelled.id] || status[cancelled.id].type === 'idle'
  }, '退出窗口的会话停止，保留窗口正常完成')
  await wait(async () => Object.values(await json(1, '/session/status') as Record<string, { type: string }>).every((status) => status.type === 'idle'), '全部会话空闲')
  const reloaded = await api(1, '/global/dispose', {})
  check(reloaded.ok, `全部空闲后无法执行配置重载：${reloaded.status} ${(await reloaded.text()).slice(0, 500)}`)
  console.log(JSON.stringify({ 结果: '通过', 边界: '源码HTTP与真实工具；本地模型回放，未覆盖VSCode交互', 首轮工具调用次数: 2, 窗口退出仅取消自身会话: true, 空闲后可重载: true, 后端进程数: new Set(clients.map((client) => client.state.pid)).size }))
  console.log('共享审批：真实提问和审批归属隔离，其他会话可用，文件只写一次')
} finally {
  for (const controller of controllers) controller.abort()
  await Promise.allSettled(waits)
  for (const client of clients) await client.close().catch((error) => console.error(error.message))
  await model.stop(true)
  const pids = [...new Set(clients.map((client) => client.state.pid))]
  const deadline = Date.now() + 15_000
  const alive = (pid: number) => { try { process.kill(pid, 0); return true } catch { return false } }
  while (pids.some(alive) && Date.now() < deadline) await Bun.sleep(100)
  if (pids.some(alive)) throw new Error(`测试进程尚未结束，保留数据等待清理：${root}`)
  await rm(root, { recursive: true, force: true })
  console.log('已清理本轮隔离项目、数据库、索引、日志和缓存')
}

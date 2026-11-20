import { createHash, randomUUID } from "node:crypto"
import { existsSync, createReadStream } from "node:fs"
import { createInterface } from "node:readline"
import { copyFile, lstat, mkdir, readFile, realpath, writeFile, open, rename, rm } from "node:fs/promises"
import path from "node:path"
import { maintenanceDirectory, root } from "./workspace-path"
import { redact } from "./forge"
import { Process } from "@/util/process"
import type { Binding } from "@opencode-ai/core/chipmate/pr-autopilot/types"

const hooks = process.platform === "win32" ? "NUL" : "/dev/null"
const env = () =>
  Object.fromEntries(
    Object.entries(process.env).filter(([key]) =>
      /^(PATH|HOME|USERPROFILE|SYSTEMROOT|WINDIR|COMSPEC|PATHEXT|TMP|TEMP|TMPDIR|LANG|LC_[A-Z_]+)$/i.test(key),
    ),
  )
async function exec(cwd: string, args: string[], signal: AbortSignal, extra?: NodeJS.ProcessEnv, overflow = false) {
  signal.throwIfAborted()
  const child = Process.spawn(args, {
    cwd,
    detached: process.platform !== "win32",
    env: { ...env(), ...extra },
    extendEnv: false,
    stdout: "pipe",
    stderr: "pipe",
  })
  const cancel = () => {
    if (process.platform === "win32") {
      void Process.stop(child).catch(() => child.kill())
      return
    }
    if (!child.pid) return
    try {
      process.kill(-child.pid, "SIGKILL")
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") child.kill("SIGKILL")
    }
  }
  signal.addEventListener("abort", cancel, { once: true })
  if (signal.aborted) cancel()
  let text = ""
  let truncated = false
  for (const stream of [child.stdout, child.stderr])
    stream?.on("data", (part: Buffer) => {
      text += part.toString()
      if (text.length > 256 * 1024) {
        text = text.slice(-256 * 1024)
        truncated = true
      }
    })
  try {
    const code = await child.exited
    signal.throwIfAborted()
    if (overflow && truncated) throw new Error("Git 输出超出可核对范围")
    return { code, text }
  } finally {
    signal.removeEventListener("abort", cancel)
  }
}
export function git(cwd: string, args: string[], signal: AbortSignal, extra?: NodeJS.ProcessEnv) {
  return exec(
    cwd,
    ["git", "-c", `core.hooksPath=${hooks}`, "-c", "protocol.ext.allow=never", ...args],
    AbortSignal.any([signal, AbortSignal.timeout(60_000)]),
    { GIT_TERMINAL_PROMPT: "0", GIT_NO_REPLACE_OBJECTS: "1", ...extra },
    true,
  )
}
export async function output(cwd: string, args: string[], signal: AbortSignal, extra?: NodeJS.ProcessEnv) {
  const result = await git(cwd, args, signal, extra)
  if (result.code) throw new Error(`Git 操作失败（${args[0]}）：${result.text.slice(-1000)}`)
  return result.text.trim()
}
export async function gitState(cwd: string, signal: AbortSignal) {
  const operations = []
  for (const name of ["rebase-merge", "rebase-apply", "CHERRY_PICK_HEAD", "REVERT_HEAD", "sequencer", "MERGE_HEAD"]) {
    const location = await output(cwd, ["rev-parse", "--git-path", name], signal)
    if (existsSync(path.resolve(cwd, location))) operations.push(name)
  }
  return {
    head: await output(cwd, ["rev-parse", "HEAD"], signal),
    operations,
    unmerged: await output(cwd, ["diff", "--name-only", "--diff-filter=U"], signal),
    unstaged: await output(cwd, ["diff", "--name-only"], signal),
    staged: await output(cwd, ["diff", "--cached", "--name-only"], signal),
    untracked: await output(cwd, ["ls-files", "--others", "--exclude-standard"], signal),
  }
}
export async function fingerprint(cwd: string, signal: AbortSignal, tracked = false) {
  const directory = path.join(root(), "artifacts")
  await mkdir(directory, { recursive: true })
  const index = path.join(directory, `index-${randomUUID()}`)
  const extra = { GIT_INDEX_FILE: index }
  try {
    const head = await git(cwd, ["rev-parse", "--verify", "HEAD"], signal)
    const source = path.resolve(cwd, await output(cwd, ["rev-parse", "--git-path", "index"], signal))
    if (tracked && existsSync(source)) await copyFile(source, index)
    else await output(cwd, ["read-tree", head.code === 0 ? "HEAD" : "--empty"], signal, extra)
    await output(cwd, ["add", tracked ? "--update" : "--all"], signal, extra)
    return await output(cwd, ["write-tree"], signal, extra)
  } finally {
    await rm(index, { force: true })
    await rm(`${index}.lock`, { force: true })
  }
}
export async function artifact(cwd: string, commit: string, args: string[], signal: AbortSignal) {
  const directory = path.join(root(), "artifacts")
  await mkdir(directory, { recursive: true })
  const name = createHash("sha256")
    .update(JSON.stringify([commit, args]))
    .digest("hex")
  const target = path.join(directory, name)
  if (existsSync(target)) return target
  const temporary = `${target}-${randomUUID()}`
  const handle = await open(temporary, "wx", 0o600)
  try {
    try {
      const child = Process.spawn(["git", "-c", `core.hooksPath=${hooks}`, "-c", "protocol.ext.allow=never", ...args], {
        cwd,
        env: { ...env(), GIT_NO_REPLACE_OBJECTS: "1" },
        extendEnv: false,
        stdout: handle.fd,
        stderr: "pipe",
        abort: signal,
      })
      let error = ""
      child.stderr?.on("data", (value: Buffer) => {
        error = (error + value.toString()).slice(-4000)
      })
      const code = await child.exited
      signal.throwIfAborted()
      if (code) throw new Error(`无法生成候选文件：${error}`)
      await handle.sync()
    } finally {
      await handle.close()
    }
    await rename(temporary, target)
    return target
  } finally {
    await rm(temporary, { force: true })
  }
}

export async function difference(cwd: string, head: string, commit: string, signal: AbortSignal) {
  const file = await artifact(
    cwd,
    commit,
    ["diff", "--no-ext-diff", "--no-textconv", "--binary", head, commit, "--"],
    signal,
  )
  const handle = await open(file, "r")
  try {
    const stat = await handle.stat()
    const buffer = Buffer.alloc(Math.min(stat.size, 80_000))
    const { bytesRead } = await handle.read(buffer)
    let behaviorRisk = false
    for await (const line of createInterface({ input: createReadStream(file), crlfDelay: Infinity })) {
      signal.throwIfAborted()
      if (
        /^[+-](?![+-])/.test(line) &&
        /\b(?:k_(?:spin|uptime|cycle|work)\w*|irq_\w*|sys_(?:read|write)\w*|mmio_\w*|atomic_\w*|volatile)\b/.test(line)
      )
        behaviorRisk = true
    }
    return {
      diff: buffer.subarray(0, bytesRead).toString(),
      diffBytes: stat.size,
      diffTruncated: stat.size > bytesRead,
      behaviorRisk,
    }
  } finally {
    await handle.close()
  }
}
export async function committedLines(cwd: string, object: string, start: number, end: number, signal: AbortSignal) {
  const child = Process.spawn(
    ["git", "-c", `core.hooksPath=${hooks}`, "-c", "protocol.ext.allow=never", "show", object],
    {
      cwd,
      env: { ...env(), GIT_NO_REPLACE_OBJECTS: "1" },
      extendEnv: false,
      stdout: "pipe",
      stderr: "pipe",
    },
  )
  const cancel = () => child.kill("SIGKILL")
  signal.addEventListener("abort", cancel, { once: true })
  if (signal.aborted) cancel()
  const { createInterface } = await import("node:readline")
  const selected: string[] = []
  let length = 0
  let line = 0
  let tooLarge = false
  const stderr: Buffer[] = []
  child.stderr?.on("data", (value: Buffer) => {
    if (stderr.reduce((size, part) => size + part.length, 0) < 4096) stderr.push(value)
  })
  try {
    if (!child.stdout) throw new Error("无法读取指定提交的文件")
    for await (const value of createInterface({ input: child.stdout, crlfDelay: Infinity })) {
      line++
      if (line < start || line > end) continue
      selected.push(value)
      length += value.length + 1
      if (length > 256 * 1024) {
        tooLarge = true
        cancel()
        break
      }
    }
    const code = await child.exited
    signal.throwIfAborted()
    if (tooLarge) throw new Error("引用行范围过大，请缩小范围")
    if (code) throw new Error(`无法读取指定提交的文件：${Buffer.concat(stderr).toString().slice(-1000)}`)
    return selected.join("\n")
  } finally {
    signal.removeEventListener("abort", cancel)
  }
}
export async function remote(binding: Pick<Binding, "directory" | "target">, signal: AbortSignal) {
  const source = await output(binding.directory, ["remote", "get-url", "origin"], signal)
  const url = source.match(/^[\w.-]+@([\w.-]+):(.+)$/)
    ? new URL(source.replace(/^([\w.-]+)@([\w.-]+):/, "ssh://$1@$2/"))
    : new URL(source)
  const target = new URL(binding.target.origin)
  const slug = url.pathname.replace(/^\/+|\/+$/g, "").replace(/\.git$/, "")
  if (
    !["ssh:", "https:", "http:"].includes(url.protocol) ||
    url.password ||
    url.search ||
    url.hash ||
    url.hostname !== target.hostname ||
    (url.protocol !== "ssh:" && (url.origin !== target.origin || url.username)) ||
    slug !== `${binding.target.owner}/${binding.target.repo}`
  )
    throw new Error("Gitea PR 与本地 origin 仓库不匹配")
  return source
}
const gitURL = (binding: Binding, branch = binding.snapshot.head) =>
  `${binding.target.origin}/${branch.owner}/${branch.repo}.git`
export function cache(binding: Binding) {
  const id = createHash("sha256")
    .update(
      JSON.stringify([
        binding.connection ?? binding.snapshot.actorID,
        binding.target.origin,
        binding.snapshot.base.repository,
      ]),
    )
    .digest("hex")
  return path.join(root(), "repositories", id)
}

function auth(binding: Binding, source: string, token: string) {
  return {
    GIT_ALLOW_PROTOCOL: new URL(source).protocol.slice(0, -1),
    GIT_CONFIG_COUNT: "4",
    GIT_CONFIG_KEY_0: "http.extraHeader",
    GIT_CONFIG_VALUE_0: "",
    GIT_CONFIG_KEY_1: `http.${source}.extraHeader`,
    GIT_CONFIG_VALUE_1: `Authorization: Basic ${Buffer.from(`${binding.snapshot.actor}:${token}`).toString("base64")}`,
    GIT_CONFIG_KEY_2: "http.followRedirects",
    GIT_CONFIG_VALUE_2: "false",
    GIT_CONFIG_KEY_3: "credential.helper",
    GIT_CONFIG_VALUE_3: "",
  }
}
export async function prepare(binding: Binding, id: string, token: string, signal: AbortSignal) {
  const { head, base } = binding.snapshot
  if (head.repository === base.repository && head.ref === base.ref) throw new Error("源分支与目标分支相同")
  const repository = cache(binding)
  await mkdir(repository, { recursive: true })
  if (!existsSync(path.join(repository, "HEAD"))) await output(repository, ["init", "--bare"], signal)
  for (const branch of [base, head]) {
    await output(repository, ["check-ref-format", `refs/heads/${branch.ref}`], signal)
    const source = gitURL(binding, branch)
    const fetched = await git(
      repository,
      ["fetch", "--no-tags", "--no-recurse-submodules", "--", source, branch.ref],
      signal,
      auth(binding, source, token),
    )
    if (fetched.code)
      throw new Error(`无法拉取 ${branch.owner}/${branch.repo} 的 PR 提交：${redact(fetched.text, token).slice(-1200)}`)
    if ((await git(repository, ["cat-file", "-e", `${branch.sha}^{commit}`], signal)).code) {
      const exact = await git(
        repository,
        ["fetch", "--no-tags", "--no-recurse-submodules", "--", source, branch.sha],
        signal,
        auth(binding, source, token),
      )
      if (exact.code) throw new Error(`无法取得 PR 的准确提交 ${branch.sha}`)
    }
    await output(repository, ["cat-file", "-e", `${branch.sha}^{commit}`], signal)
  }
  const dst = maintenanceDirectory(id)
  await mkdir(path.dirname(dst), { recursive: true })
  if (!existsSync(dst))
    await output(repository, ["worktree", "add", "--detach", "--", dst, head.sha], signal, { GIT_LFS_SKIP_SMUDGE: "1" })
  return dst
}
function resolveFile(root: string, relative: string) {
  if (
    !relative ||
    relative.includes("\\") ||
    relative.includes(":") ||
    relative
      .split("/")
      .some(
        (part) =>
          !part ||
          part === "." ||
          part === ".." ||
          part.toLowerCase() === ".git" ||
          (process.platform === "win32" && /[. ]$|^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part)),
      )
  )
    throw new Error("不支持的文件路径")
  return path.resolve(root, relative)
}
export async function file(root: string, relative: string) {
  const absolute = resolveFile(root, relative)
  const identity = await realpath(absolute)
  const base = await realpath(root)
  const stat = await lstat(absolute)
  if (identity !== path.join(base, relative) || !stat.isFile() || stat.nlink !== 1 || stat.size > 1024 * 1024)
    throw new Error("文件超出维护范围")
  const text = new TextDecoder("utf-8", { fatal: true }).decode(await readFile(absolute))
  if (text.includes("\0")) throw new Error("不支持二进制文件")
  return { absolute, text }
}
export function allowed(binding: Binding, file: string) {
  return binding.policy.paths.some((prefix) => file === prefix || file.startsWith(prefix + "/") || prefix === "*")
}
export function sensitive(file: string) {
  return /(^|\/)(\.[^/]+|test[^/]*|__tests__|spec|scripts?)(\/|$)|(?:test|spec)\.[^/]+$|\.(?:sh|bash|zsh|ps1|cmd|bat)$|(?:lock|lockb|ya?ml|toml|json|pem|key)$|(^|\/)(Makefile|CMakeLists\.txt|Dockerfile|go.mod|go.sum|Jenkinsfile)$/i.test(
    file,
  )
}
export async function edit(
  binding: Binding,
  cwd: string,
  entries: { path: string; before: string; after: string }[],
  permitted: Set<string>,
) {
  for (const entry of entries) {
    if (!permitted.has(entry.path) || !allowed(binding, entry.path)) throw new Error("补丁包含未经授权的文件")
    const { absolute, text } = await file(cwd, entry.path)
    const index = text.indexOf(entry.before)
    if (!entry.before || index < 0 || index !== text.lastIndexOf(entry.before))
      throw new Error("补丁位置不唯一或已变化")
    await writeFile(absolute, text.slice(0, index) + entry.after + text.slice(index + entry.before.length), "utf8")
  }
}
export async function createFile(binding: Binding, cwd: string, entry: { path: string; text: string }) {
  if (!allowed(binding, entry.path) || entry.text.includes("\0") || Buffer.byteLength(entry.text) > 64_000)
    throw new Error("新增文件不符合维护范围")
  const absolute = resolveFile(cwd, entry.path)
  const relative = entry.path.split("/").slice(0, -1)
  const base = await realpath(cwd)
  const parent = path.join(base, ...relative)
  if ((await realpath(path.dirname(absolute))) !== parent) throw new Error("不能在链接目录中创建文件")
  await writeFile(absolute, entry.text, { encoding: "utf8", flag: "wx" })
}
export async function verify(binding: Binding, cwd: string, commit: string, signal: AbortSignal) {
  await frozen(cwd, commit, signal)
  const observations: string[] = []
  for (const args of binding.policy.checks) {
    const result = await exec(cwd, args, signal)
    const report = redact(result.text)
    if (result.code) throw new Error(`验证失败（${result.code}）\n${report.slice(-1800)}`)
    observations.push(`${args[0]}：通过\n${report.slice(-500)}`)
  }
  await frozen(cwd, commit, signal)
  return observations
}
export async function frozen(cwd: string, commit: string, signal: AbortSignal) {
  const head = await output(cwd, ["rev-parse", "HEAD"], signal)
  const dirty = await output(cwd, ["status", "--porcelain", "--untracked-files=no"], signal)
  if (head !== commit || dirty)
    throw new Error(`验证后候选不一致（提交${head === commit ? "一致" : "已变化"}）：${dirty.slice(0, 500)}`)
}
export async function containsPublishedCommit(binding: Binding, commit: string, token: string, signal: AbortSignal) {
  const { head } = binding.snapshot
  if (head.sha === commit) return true
  const source = gitURL(binding)
  // 仅在远端 head 对应的对象可验证时判断候选是否已发布。
  const directory = existsSync(cache(binding))
    ? cache(binding)
    : binding.runs.find((run) => run.commit === commit && run.workspace)?.workspace
  if (!directory) throw new Error("找不到候选的仓库对象，需要恢复工作区后核对")
  const hasObject = await git(directory, ["cat-file", "-e", `${head.sha}^{commit}`], signal)
  if (hasObject.code) {
    const fetched = await git(
      directory,
      ["fetch", "--no-tags", "--no-recurse-submodules", "--", source, head.sha],
      signal,
      auth(binding, source, token),
    )
    if (fetched.code) throw new Error("无法核对 PR 源分支的已发布提交")
  }
  const result = await git(directory, ["merge-base", "--is-ancestor", commit, head.sha], signal)
  if (result.code !== 0 && result.code !== 1) throw new Error("无法核对候选提交的远端祖先关系")
  return result.code === 0
}

export async function publishReady(binding: Binding, cwd: string, commit: string, signal: AbortSignal) {
  const { head, base } = binding.snapshot
  if ((head.repository === base.repository && head.ref === base.ref) || !binding.snapshot.writable)
    throw new Error("当前凭证无权发布到 PR 源分支")
  const ref = `refs/heads/${head.ref}`
  await output(cwd, ["check-ref-format", ref], signal)
  if (!existsSync(cwd)) throw new Error("候选工作区已失效")
  const state = await gitState(cwd, signal)
  if (state.operations.length || state.unmerged) throw new Error(`Git 操作尚未收尾：${state.operations.join("、")}`)
  await frozen(cwd, commit, signal)
}

export async function push(binding: Binding, cwd: string, commit: string, token: string, signal: AbortSignal) {
  const { head } = binding.snapshot
  const source = gitURL(binding)
  const ref = `refs/heads/${head.ref}`
  await publishReady(binding, cwd, commit, signal)
  const result = await git(
    cwd,
    [
      "-c",
      "push.followTags=false",
      "push",
      "--porcelain",
      `--force-with-lease=${ref}:${head.sha}`,
      "--",
      source,
      `${commit}:${ref}`,
    ],
    signal,
    auth(binding, source, token),
  )
  if (result.code) throw new Error("远端未确认发布，需重新核对源分支")
}

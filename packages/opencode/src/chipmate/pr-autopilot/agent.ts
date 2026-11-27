import path from "node:path"
import { realpath, lstat } from "node:fs/promises"
import { realpathSync } from "node:fs"
import { Effect } from "effect"
import type { Binding } from "@opencode-ai/core/chipmate/pr-autopilot/types"
import { GLOB as outputGlob } from "@/tool/truncate"
import type { Run } from "@opencode-ai/core/chipmate/pr-autopilot/types"
import { Permission } from "@/permission"
import { allowed, output, sensitive } from "./workspace"

const sessions = new Map<
  string,
  {
    binding: Binding
    directory: string
    signal: AbortSignal
    update: (patch: Partial<Run>) => Promise<unknown>
    pending: Map<string, NonNullable<Run["pending"]>>
    serial: Promise<unknown>
  }
>()
export const toolNames = new Set([
  "read",
  "glob",
  "grep",
  "list",
  "edit",
  "write",
  "apply_patch",
  "bash",
  "webfetch",
  "question",
  "todowrite",
  "todoread",
])
export function attach(
  session: string,
  binding: Binding,
  directory: string,
  signal: AbortSignal,
  update: (patch: Partial<Run>) => Promise<unknown>,
) {
  const value = {
    binding,
    directory,
    signal,
    update,
    pending: new Map<string, NonNullable<Run["pending"]>>(),
    serial: Promise.resolve() as Promise<unknown>,
  }
  sessions.set(session, value)
  return () => {
    if (sessions.get(session) === value) sessions.delete(session)
  }
}
export function active(session: string) {
  return sessions.has(session)
}
export function gitEnvironment(session: string) {
  if (!active(session)) return {}
  return {
    GIT_CONFIG_COUNT: "2",
    GIT_CONFIG_KEY_0: "user.name",
    GIT_CONFIG_VALUE_0: "ChipMate",
    GIT_CONFIG_KEY_1: "user.email",
    GIT_CONFIG_VALUE_1: "chipmate@localhost",
    GIT_EDITOR: "true",
    GIT_TERMINAL_PROMPT: "0",
  }
}
export function requiresApproval(session: string, permission: string, command: unknown, directory?: unknown) {
  const access = sessions.get(session)
  if (!access || permission !== "bash") return false
  if (typeof command !== "string") return true
  if (directory !== undefined && directory !== access.directory) return true
  if (/[\n\r;&|<>$`\\]/.test(command)) return true
  if (access.binding.policy.checks.some((args) => args.join(" ") === command)) return false
  if (/^(?:pwd|(?:python3|cc|cmake|make) --version|go version)$/.test(command)) return false
  // 文件读取使用通用 read/grep/glob。Git 查询禁用外部 Diff 和文本转换。
  return !/^git (?:status(?: --(?:short|porcelain))?|rev-parse (?:HEAD|--show-toplevel)|diff --no-ext-diff --no-textconv(?: --stat| --name-only| --check)?|ls-files)$/.test(
    command,
  )
}
export async function changedValidation(session: string) {
  const access = sessions.get(session)
  if (!access) return false
  const changed = await output(
    access.directory,
    ["ls-files", "--modified", "--others", "--exclude-standard", "-z"],
    access.signal,
  )
  const staged = await output(access.directory, ["diff", "--cached", "--name-only", "-z"], access.signal)
  return `${changed}\0${staged}`.split("\0").some((file) => file && sensitive(file))
}
export function rules(directory: string, binding: Binding) {
  const directories = [...new Set([directory, realpathSync(directory)])]
  return Permission.fromConfig({
    "*": "deny",
    StructuredOutput: "allow",
    read: "allow",
    grep: "allow",
    glob: "allow",
    list: "allow",
    edit: "allow",
    webfetch: "allow",
    question: "allow",
    todowrite: "allow",
    todoread: "allow",
    bash: Object.fromEntries([
      ["*", "ask"],
      ...[
        "pwd",
        "git status",
        "git status --short",
        "git status --porcelain",
        "git rev-parse HEAD",
        "git rev-parse --show-toplevel",
        "git ls-files",
        "git diff --no-ext-diff --no-textconv",
        "git diff --no-ext-diff --no-textconv --stat",
        "git diff --no-ext-diff --no-textconv --name-only",
        "git diff --no-ext-diff --no-textconv --check",
        "go version",
        "python3 --version",
        "cc --version",
        "cmake --version",
        "make --version",
      ].map((command) => [command, "allow"]),
      ...binding.policy.checks.map((args) => [args.join(" "), "allow"]),
      ["git push*", "deny"],
    ]),
    external_directory: {
      "*": "deny",
      [outputGlob]: "allow",
      ...Object.fromEntries(
        directories.flatMap((item) => [
          [item, "allow"],
          [`${item}/**`, "allow"],
        ]),
      ),
    },
  })
}

async function writable(root: string, file: string, binding: Binding) {
  const canonical = await realpath(root)
  const absolute = path.resolve(root, file)
  let alias = path.dirname(absolute)
  while ((await realpath(alias).catch(() => undefined)) !== canonical) {
    const parent = path.dirname(alias)
    if (parent === alias) throw new Error("修改超出本轮已授权路径")
    alias = parent
  }
  const relative = path.relative(alias, absolute)
  root = canonical
  const target = path.resolve(root, relative)
  if (
    !relative ||
    relative.startsWith("..") ||
    path.isAbsolute(relative) ||
    relative.split(path.sep).includes(".git") ||
    !allowed(binding, relative.replaceAll(path.sep, "/"))
  )
    throw new Error("修改超出本轮已授权路径")
  let parent = target
  for (;;) {
    try {
      const resolved = await realpath(parent)
      if ((await lstat(parent)).nlink > 1 && (await lstat(parent)).isFile()) throw new Error("修改路径包含硬链接")
      if (resolved !== path.resolve(await realpath(root), path.relative(root, parent)))
        throw new Error("修改路径包含符号链接")
      return
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
      parent = path.dirname(parent)
    }
  }
}

export const guard = (session: string, tool: string, args: Record<string, unknown>) =>
  Effect.tryPromise({
    try: async () => {
      const access = sessions.get(session)
      if (!access) return
      access.signal.throwIfAborted()
      if (!toolNames.has(tool)) throw new Error("当前维护会话未授权该工具")
      if (["edit", "write"].includes(tool)) {
        const file = args.filePath ?? args.path
        if (typeof file !== "string") throw new Error("缺少文件路径")
        await writable(access.directory, file, access.binding)
      }
      if (tool === "apply_patch") {
        const text = args.patchText
        if (typeof text !== "string") throw new Error("缺少补丁")
        for (const match of text.matchAll(/^\*\*\* (?:Add File|Update File|Delete File|Move to): (.+)$/gm))
          await writable(access.directory, match[1], access.binding)
      }
      if (tool === "bash") {
        // 非只读命令通过正式权限界面批准，发布始终由运行时执行。
        if (typeof args.command !== "string") throw new Error("缺少命令")
        if (/\bgit\s+(?:[^\n]*\s)?push\b/.test(args.command)) throw new Error("请通过候选发布操作推送")
        if (/(?:^|[;&|\n])\s*(?:curl|wget|gh|tea|glab)\b/.test(args.command))
          throw new Error("请用 webfetch 读取 Gitea API，运行时会为绑定的实例自动附加认证")
      }
    },
    catch: (error) => (error instanceof Error ? error : new Error("维护工具执行失败")),
  })

export async function waiting(session: string, pending?: Run["pending"], call?: string) {
  const access = sessions.get(session)
  if (!access) return
  if (!pending && access.signal.aborted) return
  const key = pending?.call ?? call ?? "tool"
  if (pending) access.pending.set(key, { ...pending, session, directory: access.directory })
  else access.pending.delete(key)
  const next = access.pending.values().next().value
  access.serial = access.serial
    .catch(() => undefined)
    .then(() =>
      access.update({
        phase: next ? "waiting_input" : "investigating",
        pending: next,
      }),
    )
  await access.serial
}

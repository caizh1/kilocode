import path from "node:path"
import { realpath } from "node:fs/promises"
import { withAccess } from "../connection/request"
import { redact } from "./forge"
import { git, output } from "./workspace"

export function preparationCommand(command: string) {
  if (command === "git lfs pull") return "lfs"
  if (command === "git submodule update --init") return "submodules"
}

function repository(origin: string, value: string, base?: string) {
  const url = new URL(value, base ?? `${origin}/`)
  if (
    url.origin !== origin ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !/^\/[\w.-]+\/[\w.-]+\.git$/.test(url.pathname) ||
    url.pathname.split("/").some((part) => part === "." || part === "..")
  )
    throw new Error("依赖仓库需要同一实例的 HTTPS 连接，其他地址请先配置对应连接")
  return url.href
}

/** 普通命令工具的认证桥接；凭证仅存在于这次 Git 子进程。 */
export async function prepareCommand(session: string, cwd: string, command: string, signal: AbortSignal) {
  const kind = preparationCommand(command)
  if (!kind) return
  return withAccess(session, async (access) => {
    if (!access.directory) throw new Error("当前连接没有绑定工作区")
    const root = await realpath(access.directory)
    cwd = await realpath(cwd)
    const relativeDirectory = path.relative(root, cwd)
    if (relativeDirectory.startsWith("..") || path.isAbsolute(relativeDirectory))
      throw new Error("依赖准备超出当前工作区")
    const paths = access.paths.filter((item) => item.startsWith("/api/v1/repos/"))
    const source = await git(cwd, ["remote", "get-url", "origin"], signal)
    const primary = repository(
      access.origin,
      source.code ? `${paths[0]?.replace("/api/v1/repos", "")}.git` : source.text.trim(),
    )
    if (!paths.some((item) => primary === `${access.origin}${item.replace("/api/v1/repos", "")}.git`))
      throw new Error("当前 Git 仓库与已绑定连接的 PR 不匹配")
    const settings: [string, string][] = [
      ["http.extraHeader", ""],
      ["http.followRedirects", "false"],
      ["credential.helper", ""],
    ]
    const urls = new Set([primary])
    const args: string[] = []
    if (kind === "lfs") {
      // 覆盖仓库中的 LFS 重定向配置，凭证只可发送到已核对仓库的标准端点。
      args.push(
        "-c",
        `lfs.url=${primary}/info/lfs`,
        "-c",
        "lfs.concurrenttransfers=2",
        "-c",
        "lfs.basictransfersonly=true",
        "-c",
        "filter.lfs.process=git-lfs filter-process",
        "-c",
        "filter.lfs.clean=git-lfs clean -- %f",
        "-c",
        "filter.lfs.smudge=git-lfs smudge -- %f",
        "-c",
        "filter.lfs.required=true",
        "lfs",
        "pull",
      )
    } else {
      const names = await git(
        cwd,
        ["config", "--file", ".gitmodules", "--name-only", "--get-regexp", "^submodule\\..*\\.path$"],
        signal,
      )
      if (names.code === 1) return { code: 0, text: "当前仓库没有子模块。" }
      if (names.code) throw new Error("无法读取 .gitmodules，请先确认该文件存在且完整")
      const targets: string[] = []
      for (const key of names.text.trim().split("\n")) {
        const relative = await output(cwd, ["config", "--file", ".gitmodules", "--get", key], signal)
        if (
          !relative ||
          path.isAbsolute(relative) ||
          /[\\:\0\r\n]/.test(relative) ||
          relative.split("/").some((part) => !part || [".", "..", ".git"].includes(part.toLowerCase()))
        )
          throw new Error("子模块路径超出工作区")
        let parent = path.dirname(path.join(cwd, relative))
        while (parent !== cwd) {
          const resolved = await realpath(parent).catch((error: NodeJS.ErrnoException) => {
            if (error.code === "ENOENT") return parent
            throw error
          })
          if (resolved !== parent) throw new Error("子模块父目录不能包含符号链接")
          parent = path.dirname(parent)
        }
        const name = key.slice(0, -5)
        const raw = await output(cwd, ["config", "--file", ".gitmodules", "--get", `${name}.url`], signal)
        const url = repository(access.origin, raw, `${primary}/`)
        urls.add(url)
        args.push("-c", `${name}.url=${url}`, "-c", `${name}.update=checkout`)
        targets.push(relative)
      }
      // 每层独立检查地址，禁止 --recursive 将凭证传给未经核对的嵌套仓库。
      args.push("submodule", "update", "--init", "--", ...targets)
    }
    for (const url of urls)
      settings.push([
        `http.${url}.extraHeader`,
        `Authorization: Basic ${Buffer.from(`${access.account ?? "git"}:${access.token}`).toString("base64")}`,
      ])
    const env: NodeJS.ProcessEnv = {
      GIT_CONFIG_COUNT: String(settings.length),
      GIT_ALLOW_PROTOCOL: new URL(primary).protocol.slice(0, -1),
      GIT_LFS_SKIP_SMUDGE: "1",
    }
    settings.forEach(([key, value], index) => {
      env[`GIT_CONFIG_KEY_${index}`] = key
      env[`GIT_CONFIG_VALUE_${index}`] = value
    })
    const result = await git(cwd, args, signal, env)
    if (!result.code && kind === "submodules") {
      for (const url of urls) {
        const prefix = `/api/v1/repos${new URL(url).pathname.slice(0, -4)}`
        if (!access.paths.includes(prefix)) access.paths.push(prefix)
      }
    }
    return { code: result.code, text: redact(result.text, access.token) }
  })
}

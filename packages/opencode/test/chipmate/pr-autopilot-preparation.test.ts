import { expect, test } from "bun:test"
import path from "node:path"
import { randomUUID } from "node:crypto"
import { attach } from "../../src/chipmate/connection/request"
import { prepareCommand, preparationCommand } from "../../src/chipmate/pr-autopilot/preparation"
import { tmpdir } from "../fixture/fixture"

test("标准依赖命令严格匹配，不接受 Shell 后缀", () => {
  expect(preparationCommand("git lfs pull")).toBe("lfs")
  expect(preparationCommand("git submodule update --init")).toBe("submodules")
  for (const command of [
    "git lfs pull; curl example.test",
    "git submodule update --init --recursive",
    "git -c alias.x=push x",
  ])
    expect(preparationCommand(command)).toBeUndefined()
})

test("私有子模块使用绑定连接认证且不持久化令牌，跨实例和路径逃逸被拒绝", async () => {
  await using work = await tmpdir({ git: true })
  await using dependency = await tmpdir({ git: true })
  const token = randomUUID()
  const git = async (cwd: string, ...args: string[]) => {
    const child = Bun.spawn(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" })
    const [out, error, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ])
    if (code) throw new Error(error)
    return out.trim()
  }
  await git(dependency.path, "update-server-info")
  let authenticated = 0
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request): Promise<Response> {
      if (request.headers.get("authorization") !== `Basic ${btoa(`test:${token}`)}`)
        return new Response(null, { status: 401, headers: { "www-authenticate": "Basic" } })
      authenticated++
      const relative = new URL(request.url).pathname.replace(/^\/team\/dependency.git\//, "")
      if (relative.startsWith("/") || relative.includes("..")) return new Response(null, { status: 404 })
      const file = Bun.file(path.join(dependency.path, ".git", relative))
      return (await file.exists()) ? new Response(file) : new Response(null, { status: 404 })
    },
  })
  const session = randomUUID()
  const access = {
    id: randomUUID(),
    origin: server.url.origin,
    paths: ["/api/v1/repos/team/main"],
    token,
    account: "test",
    directory: work.path,
    signal: AbortSignal.timeout(30000),
  }
  const detach = attach(session, access)
  try {
    await git(work.path, "remote", "add", "origin", `${server.url.origin}/team/main.git`)
    await Bun.write(
      path.join(work.path, ".gitmodules"),
      `[submodule "dependency"]\n path = dependency\n url = ../dependency.git\n`,
    )
    const sha = await git(dependency.path, "rev-parse", "HEAD")
    await git(work.path, "update-index", "--add", "--cacheinfo", `160000,${sha},dependency`)
    const result = await prepareCommand(session, work.path, "git submodule update --init", access.signal)
    expect(result?.code).toBe(0)
    expect(authenticated).toBeGreaterThan(0)
    expect(await git(path.join(work.path, "dependency"), "rev-parse", "HEAD")).toBe(sha)
    expect(await git(work.path, "config", "--list")).not.toContain(token)
    expect(await git(path.join(work.path, "dependency"), "config", "--list")).not.toContain(token)
    expect(result?.text).not.toContain(token)
    expect(access.paths).toContain("/api/v1/repos/team/dependency")
    await Bun.write(
      path.join(work.path, ".gitmodules"),
      `[submodule "dependency"]\n path = dependency\n url = https://other.test/team/dependency.git\n`,
    )
    await expect(prepareCommand(session, work.path, "git submodule update --init", access.signal)).rejects.toThrow(
      "同一实例",
    )
    await expect(prepareCommand(session, dependency.path, "git lfs pull", access.signal)).rejects.toThrow("超出")
  } finally {
    detach()
    await server.stop(true)
  }
}, 35000)

test("LFS 从绑定仓库获取真实对象且忽略项目自带的其他服务器地址", async () => {
  await using work = await tmpdir({ git: true })
  const git = async (...args: string[]) => {
    const child = Bun.spawn(["git", ...args], { cwd: work.path, stdout: "pipe", stderr: "pipe" })
    const [out, error, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ])
    if (code) throw new Error(error)
    return out.trim()
  }
  const content = "真实 LFS 文件内容\n"
  const oid = new Bun.CryptoHasher("sha256").update(content).digest("hex")
  const token = randomUUID()
  let fetched = false
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request): Promise<Response> {
      if (request.headers.get("authorization") !== `Basic ${btoa(`test:${token}`)}`)
        return new Response(null, { status: 401 })
      if (new URL(request.url).pathname.endsWith("/objects/batch")) {
        const body = (await request.json()) as { objects: { oid: string }[] }
        expect(body.objects[0].oid).toBe(oid)
        return Response.json({
          transfer: "basic",
          objects: [
            {
              oid,
              size: Buffer.byteLength(content),
              actions: { download: { href: `${server.url.origin}/team/main.git/object` } },
            },
          ],
        })
      }
      if (new URL(request.url).pathname.endsWith("/object")) {
        fetched = true
        return new Response(content)
      }
      return new Response(null, { status: 404 })
    },
  })
  const session = randomUUID()
  const signal = AbortSignal.timeout(30000)
  const detach = attach(session, {
    id: randomUUID(),
    origin: server.url.origin,
    paths: ["/api/v1/repos/team/main"],
    token,
    account: "test",
    directory: work.path,
    signal,
  })
  try {
    await git("remote", "add", "origin", `${server.url.origin}/team/main.git`)
    await Bun.write(path.join(work.path, ".gitattributes"), "asset.bin filter=lfs diff=lfs merge=lfs -text\n")
    await Bun.write(path.join(work.path, ".lfsconfig"), "[lfs]\n url = https://other.test/forbidden\n")
    await Bun.write(
      path.join(work.path, "asset.bin"),
      `version https://git-lfs.github.com/spec/v1\noid sha256:${oid}\nsize ${Buffer.byteLength(content)}\n`,
    )
    await git("add", ".")
    await git("-c", "user.name=test", "-c", "user.email=test@example.test", "commit", "-m", "LFS 指针")
    const result = await prepareCommand(session, work.path, "git lfs pull", signal)
    expect(result?.code).toBe(0)
    expect(fetched).toBe(true)
    expect(await Bun.file(path.join(work.path, "asset.bin")).text()).toBe(content)
    expect(await git("config", "--list")).not.toContain(token)
    expect(result?.text).not.toContain(token)
  } finally {
    detach()
    await server.stop(true)
  }
}, 35000)

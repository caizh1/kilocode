/** daemon 与编辑器共享启动流程使用相同的认证健康检查。 */
export async function daemonHealth(url: string, password: string, timeout = 2_000) {
  try {
    const response = await fetch(`${url}/global/health`, {
      headers: { authorization: `Basic ${Buffer.from(`chipmate:${password}`).toString("base64")}` },
      signal: AbortSignal.timeout(timeout),
    })
    if (!response.ok) return undefined
    const data = await response.json() as { healthy?: unknown; version?: unknown }
    if (typeof data.healthy !== "boolean" || typeof data.version !== "string") return undefined
    return { healthy: data.healthy, version: data.version }
  } catch {
    return undefined
  }
}

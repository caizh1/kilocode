function storage(kind: "localStorage" | "sessionStorage") {
  const memory = new Map<string, string>()
  return {
    getItem(key: string) {
      try { return globalThis[kind].getItem(key) } catch { return memory.get(key) ?? null }
    },
    setItem(key: string, value: string) {
      memory.set(key, value)
      try { globalThis[kind].setItem(key, value) } catch { return }
    },
    removeItem(key: string) {
      memory.delete(key)
      try { globalThis[kind].removeItem(key) } catch { return }
    },
  }
}

export const localStore = storage("localStorage")
export const sessionStore = storage("sessionStorage")

type NativeLibrary = {
  symbols: Record<string, (...args: (number | null)[]) => number | bigint>
  close(): void
}
type NativeApi = {
  ptr(value: Uint8Array): number
  read: { i32(pointer: number): number }
  FFIType: Record<"ptr" | "u32" | "i32" | "i64" | "u64", number>
  dlopen(file: string, functions: Record<string, { args: number[]; returns: number }>): NativeLibrary
}
async function nativeApi(): Promise<NativeApi> {
  // 仅迁移 CLI 调用原生接口，扩展宿主解析公共类型时不依赖 Bun。
  const specifier = ["bun", "ffi"].join(":")
  return import(specifier)
}

export async function windowsLinkDirectory(file: string) {
  const { dlopen, FFIType, ptr } = await nativeApi()
  const library = dlopen("kernel32.dll", {
    GetFileAttributesW: { args: [FFIType.ptr], returns: FFIType.u32 },
  })
  const name = Buffer.from(`${file}\0`, "utf16le")
  try {
    const attributes = Number(library.symbols.GetFileAttributesW(ptr(name)))
    if (attributes === 0xffffffff) throw new Error("无法读取 Windows 链接属性，已停止迁移")
    return (attributes & 0x10) !== 0
  } finally {
    library.close()
  }
}

export async function renameWindows(source: string, target: string) {
  const { dlopen, FFIType, ptr } = await nativeApi()
  const library = dlopen("kernel32.dll", {
    MoveFileExW: { args: [FFIType.ptr, FFIType.ptr, FFIType.u32], returns: FFIType.i32 },
    GetLastError: { args: [], returns: FFIType.u32 },
  })
  const from = Buffer.from(`${source}\0`, "utf16le")
  const to = Buffer.from(`${target}\0`, "utf16le")
  try {
    if (library.symbols.MoveFileExW(ptr(from), ptr(to), 1 | 8) !== 0) return
    const code = Number(library.symbols.GetLastError())
    throw Object.assign(new Error(`目录切换失败，Windows 错误码 ${code}`), {
      code: code === 17 ? "EXDEV" : code === 5 || code === 32 ? "EACCES" : "EIO",
    })
  } finally {
    library.close()
  }
}

/** 在迁移进程内调用系统复制，避免外部复制进程在协调者退出后继续写入。 */
export async function copyDarwin(source: string, target: string, metadata = false) {
  const { dlopen, FFIType, ptr } = await nativeApi()
  const library = dlopen("/usr/lib/libSystem.B.dylib", {
    copyfile: { args: [FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.u32], returns: FFIType.i32 },
  })
  const from = Buffer.from(`${source}\0`)
  const to = Buffer.from(`${target}\0`)
  try {
    // COPYFILE_ALL=15，COPYFILE_METADATA=7，NOFOLLOW_SRC/DST 防止链接穿越。
    const result = library.symbols.copyfile(ptr(from), ptr(to), null, (metadata ? 7 : 15) | (1 << 18) | (1 << 19))
    if (result !== 0) throw new Error("系统复制无法完整保留文件数据、权限或扩展属性")
  } finally {
    library.close()
  }
}

export async function copyLinuxAttributes(source: string, target: string) {
  const { dlopen, FFIType, ptr, read } = await nativeApi()
  const library = dlopen("libc.so.6", {
    listxattr: { args: [FFIType.ptr, FFIType.ptr, FFIType.u64], returns: FFIType.i64 },
    getxattr: { args: [FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.u64], returns: FFIType.i64 },
    setxattr: { args: [FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.u64, FFIType.i32], returns: FFIType.i32 },
    __errno_location: { args: [], returns: FFIType.ptr },
  })
  const from = Buffer.from(`${source}\0`)
  const to = Buffer.from(`${target}\0`)
  try {
    const length = Number(library.symbols.listxattr(ptr(from), null, 0))
    if (length < 0) {
      const code = read.i32(Number(library.symbols.__errno_location()))
      // 文件系统未提供扩展属性接口时没有可复制的属性，权限和其他读取错误仍必须停止。
      if (code === 95 || code === 38) return
      throw new Error(`无法完整读取 Linux 文件扩展属性，系统错误码 ${code}`)
    }
    if (length > 65536) throw new Error("Linux 文件扩展属性超过安全读取上限")
    if (!length) return
    const names = Buffer.alloc(length)
    if (Number(library.symbols.listxattr(ptr(from), ptr(names), length)) !== length)
      throw new Error("文件扩展属性在复制时变化")
    for (const name of names.toString().split("\0").filter(Boolean)) {
      const key = Buffer.from(`${name}\0`)
      const size = Number(library.symbols.getxattr(ptr(from), ptr(key), null, 0))
      if (size < 0 || size > 65536) throw new Error("无法完整读取 Linux 文件属性值")
      const value = Buffer.alloc(Math.max(1, size))
      if (Number(library.symbols.getxattr(ptr(from), ptr(key), ptr(value), size)) !== size)
        throw new Error("文件属性值在复制时变化")
      if (library.symbols.setxattr(ptr(to), ptr(key), ptr(value), size, 0) !== 0)
        throw new Error("无法保留 Linux 文件扩展属性")
    }
  } finally {
    library.close()
  }
}

import { dlopen, FFIType, ptr } from "bun:ffi"
import path from "node:path"

const { ptr: pointer, i64: handle, u32, i32 } = FFIType
const readonly = 0x80000000
const deleteAccess = 0x00010000
const shareRead = 1
const shareWrite = 2
const attributes = 0x80
const directoryFlag = 0x10
const reparsePoint = 0x400
const openExisting = 3
const backupSemantics = 0x02000000
const openReparsePoint = 0x00200000

export function openWindowsRecoveryFiles() {
  const library = dlopen("kernel32.dll", {
    CreateFileW: { args: [pointer, u32, u32, pointer, u32, u32, handle], returns: handle },
    CloseHandle: { args: [handle], returns: i32 },
    GetFileInformationByHandle: { args: [handle, pointer], returns: i32 },
    GetLastError: { args: [], returns: u32 },
    GetDriveTypeW: { args: [pointer], returns: u32 },
    ReadFile: { args: [handle, pointer, u32, pointer, pointer], returns: i32 },
    SetFileInformationByHandle: { args: [handle, u32, pointer, u32], returns: i32 },
    MoveFileExW: { args: [pointer, pointer, u32], returns: i32 },
  })
  const api = library.symbols

  function wide(file: string) {
    return Buffer.from(`${file}\0`, "utf16le")
  }

  function local(file: string) {
    const full = path.win32.resolve(file)
    const root = path.win32.parse(full).root
    const drive = /^[a-z]:\\$/i.test(root) && api.GetDriveTypeW(ptr(wide(root)))
    if (drive !== 2 && drive !== 3) throw new Error("无法确认事务位于本机 Windows 卷，已保留现场")
    if (
      full
        .slice(root.length)
        .split("\\")
        .some((name) => /[:<>|?*"\x00-\x1f]|[ .]$/.test(name))
    ) {
      throw new Error("Windows Skill 恢复路径无效")
    }
    return wide(`\\\\?\\${full}`)
  }

  function error(action: string) {
    const status = api.GetLastError()
    const code =
      status === 2 || status === 3
        ? "ENOENT"
        : status === 32 || status === 33
          ? "EBUSY"
          : status === 80 || status === 183
            ? "EEXIST"
            : status === 5
              ? "EACCES"
              : "EIO"
    return Object.assign(new Error(`${action}失败，Windows 错误码 ${status}`), { code })
  }

  function open(file: string, directory: boolean, access: number, share: number) {
    const value = api.CreateFileW(
      ptr(local(file)),
      access,
      share,
      null,
      openExisting,
      openReparsePoint | (directory ? backupSemantics : 0),
      0n,
    )
    if (value === -1n) throw error("打开 Skill 恢复文件")
    const info = Buffer.alloc(52)
    try {
      if (!api.GetFileInformationByHandle(value, ptr(info))) throw error("读取 Skill 文件标识")
      const flags = info.readUInt32LE(0)
      if (
        Boolean(flags & directoryFlag) !== directory ||
        flags & reparsePoint ||
        (!directory && info.readUInt32LE(40) !== 1)
      ) {
        throw new Error("Skill 恢复位置含链接或文件类型不匹配")
      }
    } catch (cause) {
      api.CloseHandle(value)
      throw cause
    }
    let closed = false
    return {
      close() {
        if (closed) return
        closed = true
        if (!api.CloseHandle(value)) throw error("关闭 Skill 恢复文件")
      },
      read(limit: number) {
        const size = info.readUInt32LE(36)
        if (info.readUInt32LE(32) || size > limit) throw new Error("Skill 恢复文件超出可校验大小")
        if (!size) return Buffer.alloc(0)
        const data = Buffer.alloc(size)
        const count = Buffer.alloc(4)
        if (!api.ReadFile(value, ptr(data), size, ptr(count), null)) throw error("读取 Skill 恢复文件")
        if (count.readUInt32LE() !== size) throw new Error("Skill 恢复文件读取不完整")
        return data
      },
      move(to: string) {
        // FILE_RENAME_INFO 的 Win64 布局。ReplaceIfExists 和 RootDirectory 保持为零。
        const name = local(to)
        const info = Buffer.alloc(24 + name.length)
        info.writeUInt32LE(name.length - 2, 16)
        name.copy(info, 20)
        if (!api.SetFileInformationByHandle(value, 3, ptr(info), info.length)) throw error("移存旧版 Skill 锁")
      },
      remove() {
        const disposition = Buffer.from([1])
        if (!api.SetFileInformationByHandle(value, 4, ptr(disposition), disposition.length)) {
          throw error("移除已核实的 Skill 文件")
        }
      },
    }
  }

  return {
    close: () => library.close(),
    pin(file: string) {
      // FILE_LIST_DIRECTORY 让目录句柄参与共享检查，阻止旧卸载器重命名目录。
      return { close: open(file, true, attributes | 1, shareRead | shareWrite).close }
    },
    lock(file: string) {
      return open(file, false, readonly + deleteAccess, 0)
    },
    read(file: string, limit: number) {
      const entry = open(file, false, readonly, shareRead)
      try {
        return entry.read(limit)
      } finally {
        entry.close()
      }
    },
    publish(from: string, to: string) {
      // MOVEFILE_WRITE_THROUGH。无 REPLACE_EXISTING，用户新建的同名文件会保留。
      if (!api.MoveFileExW(ptr(local(from)), ptr(local(to)), 8)) throw error("提交 Skill 恢复文件")
    },
  }
}

export type WindowsRecoveryFiles = ReturnType<typeof openWindowsRecoveryFiles>

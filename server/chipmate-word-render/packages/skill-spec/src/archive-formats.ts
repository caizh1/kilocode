// 浏览器与服务端共用的输入格式清单；压缩流必须包含 TAR 归档。
export const SKILL_ARCHIVE_FORMATS = [
  { label: "ZIP", extensions: [".zip"], mime: "application/zip" },
  { label: "7Z", extensions: [".7z"], mime: "application/x-7z-compressed" },
  { label: "RAR", extensions: [".rar"], mime: "application/vnd.rar" },
  { label: "TAR", extensions: [".tar"], mime: "application/x-tar" },
  { label: "TAR.GZ", extensions: [".tar.gz", ".tgz", ".gz"], mime: "application/gzip" },
  { label: "TAR.BZ2", extensions: [".tar.bz2", ".tbz2", ".tbz", ".bz2"], mime: "application/x-bzip2" },
  { label: "TAR.XZ", extensions: [".tar.xz", ".txz", ".xz"], mime: "application/x-xz" },
  { label: "TAR.ZST", extensions: [".tar.zst", ".tzst", ".zst"], mime: "application/zstd" },
] as const

export const SKILL_ARCHIVE_ACCEPT = SKILL_ARCHIVE_FORMATS.flatMap((format) => format.extensions).join(",")
export const SKILL_ARCHIVE_LABELS = SKILL_ARCHIVE_FORMATS.map((format) => format.label).join("、")
export const SKILL_ARCHIVE_MIMES = SKILL_ARCHIVE_FORMATS.map((format) => format.mime)

export function skillArchiveFormat(name: string) {
  return SKILL_ARCHIVE_FORMATS.find((format) => format.extensions.some((extension) => name.toLowerCase().endsWith(extension)))
}

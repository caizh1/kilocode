"""在受限子进程内读取归档，只向内存 TAR 写入普通文件，绝不落盘解压。"""

import ctypes
import ctypes.util
import io
import os
import resource
import sys
import tarfile

LIMIT = 128 * 1024 * 1024
FILE_LIMIT = 10 * 1024 * 1024


def main():
    resource.setrlimit(resource.RLIMIT_CPU, (10, 10))
    if sys.platform.startswith("linux"):
        resource.setrlimit(resource.RLIMIT_AS, (512 * 1024 * 1024,) * 2)
    name = os.environ.get("CHIPMATE_ARCHIVE_LIBRARY") or ctypes.util.find_library("archive")
    if not name:
        raise ValueError("服务端缺少 libarchive 解压库")
    library = ctypes.CDLL(name)

    def bind(name, result, *arguments):
        function = getattr(library, name)
        function.restype = result
        function.argtypes = arguments
        return function

    pointer = ctypes.c_void_p
    integer = ctypes.c_int
    error = bind("archive_error_string", ctypes.c_char_p, pointer)
    new = bind("archive_read_new", pointer)
    free = bind("archive_read_free", integer, pointer)
    opened = bind("archive_read_open_memory", integer, pointer, pointer, ctypes.c_size_t)
    header = bind("archive_read_next_header", integer, pointer, ctypes.POINTER(pointer))
    read = bind("archive_read_data", ctypes.c_ssize_t, pointer, pointer, ctypes.c_size_t)
    skip = bind("archive_read_data_skip", integer, pointer)
    pathname = bind("archive_entry_pathname_utf8", ctypes.c_char_p, pointer)
    size = bind("archive_entry_size", ctypes.c_int64, pointer)
    kind = bind("archive_entry_filetype", ctypes.c_uint, pointer)
    mode = bind("archive_entry_perm", integer, pointer)
    encrypted = bind("archive_entry_is_encrypted", integer, pointer)
    symlink = bind("archive_entry_symlink", ctypes.c_char_p, pointer)
    hardlink = bind("archive_entry_hardlink", ctypes.c_char_p, pointer)
    archive = new()
    if not archive:
        raise ValueError("解压器初始化失败")

    def check(status):
        if status < 0:
            message = (error(archive) or b"").decode("utf-8", errors="replace")
            raise ValueError("归档损坏、加密或压缩方式不受支持：" + message)

    try:
        # 只注册内置解码器，不启用可能调用外部程序的通用过滤器。
        source = sys.stdin.buffer.read(50 * 1024 * 1024 + 1)
        if len(source) > 50 * 1024 * 1024:
            raise ValueError("归档超过 50 MiB")
        compression = "bzip2" if source.startswith(b"BZh") else "xz" if source.startswith(b"\xfd7zXZ\0") else "zstd" if source.startswith(b"\x28\xb5\x2f\xfd") else "none"
        check(bind("archive_read_support_filter_" + compression, integer, pointer)(archive))
        for value in ["tar", "7zip", "rar", "rar5"]:
            check(bind("archive_read_support_format_" + value, integer, pointer)(archive))
        data = ctypes.create_string_buffer(source)
        check(opened(archive, data, len(source)))
        output = io.BytesIO()
        block = ctypes.create_string_buffer(64 * 1024)
        count = 0
        total = 0
        with tarfile.open(fileobj=output, mode="w", format=tarfile.PAX_FORMAT) as target:
            while True:
                entry = pointer()
                status = header(archive, ctypes.byref(entry))
                if status == 1:
                    break
                check(status)
                count += 1
                if count > 10_000:
                    raise ValueError("归档原始条目超过 10000 个")
                rawpath = pathname(entry)
                if not rawpath:
                    raise ValueError("归档文件名为空或编码无效")
                path = rawpath.decode("utf-8")
                if len(rawpath) > 1089:
                    raise ValueError("归档文件路径过长")
                if encrypted(entry) or symlink(entry) or hardlink(entry):
                    raise ValueError("不允许加密条目、软链接或硬链接")
                entrytype = kind(entry)
                if entrytype not in (0o100000, 0o040000):
                    raise ValueError("不支持的归档条目类型")
                expected = size(entry)
                if expected < 0 or expected > FILE_LIMIT:
                    raise ValueError("单文件大小无效或超过 10 MiB")
                total += expected
                if total > LIMIT:
                    raise ValueError("归档展开大小超过 128 MiB")
                content = io.BytesIO()
                if entrytype == 0o040000:
                    if expected != 0:
                        raise ValueError("目录条目包含文件数据")
                    check(skip(archive))
                while entrytype == 0o100000:
                    length = read(archive, block, len(block))
                    check(length)
                    if length == 0:
                        break
                    if content.tell() + length > expected:
                        raise ValueError("解压大小与条目声明不一致")
                    content.write(block.raw[:length])
                if content.tell() != expected:
                    raise ValueError("归档条目被截断")
                info = tarfile.TarInfo(path)
                info.type = tarfile.DIRTYPE if entrytype == 0o040000 else tarfile.REGTYPE
                info.mode = mode(entry) & 0o777
                info.size = expected
                content.seek(0)
                target.addfile(info, content)
                if output.tell() > LIMIT - 10240:
                    raise ValueError("归档展开大小超过 128 MiB")
        sys.stdout.buffer.write(output.getvalue())
    finally:
        free(archive)


try:
    main()
except Exception as error:
    print(str(error), file=sys.stderr)
    sys.exit(1)

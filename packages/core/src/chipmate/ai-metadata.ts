/** 只读取 multipart 的短 model 字段，不把上传文件、提示词或其他表单字段转成日志文本。 */
export function multipartModel(body: unknown, contentType: string | undefined) {
  if (!Buffer.isBuffer(body)) return
  const match = /boundary=(?:"([^"\r\n]{1,70})"|([^;\s]{1,70}))/iu.exec(contentType ?? "")
  const boundary = match?.[1] ?? match?.[2]
  if (!boundary) return
  const marker = Buffer.from(`--${boundary}`)
  let start = body.indexOf(marker)
  while (start !== -1) {
    const headers = body.indexOf("\r\n\r\n", start)
    const next = body.indexOf(Buffer.from(`\r\n--${boundary}`), start + marker.length)
    if (headers === -1 || next === -1 || headers > next) return
    if (
      headers - start <= 8192 &&
      /content-disposition:\s*form-data;[^\r\n]*\bname="model"(?:;|\r|$)/imu.test(
        body.subarray(start, headers).toString("utf8"),
      )
    ) {
      const length = next - headers - 4
      if (length > 0 && length <= 256) return body.subarray(headers + 4, next).toString("utf8")
      return
    }
    start = next + 2
  }
}

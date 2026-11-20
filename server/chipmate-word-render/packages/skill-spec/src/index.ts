import { createHash } from "node:crypto"
import { parseDocument, YAMLMap } from "yaml"
import { parseZip } from "./zip.ts"
import { pathError } from "./paths.ts"
import { readTar, writeTar, RAW_ARCHIVE_LIMITS } from "./tar.ts"

export const SKILL_SPEC_VERSION = "agent-skills-1"
export const SKILL_RISK_POLICY_VERSION = "skill-risk-v3"
export const SKILL_ROOT_FILE = "SKILL.md"
export const SKILL_METADATA_FILE = "skill.json"
export const SKILL_ID_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
export const SKILL_IGNORES = [".DS_Store", ".git", "__MACOSX", "node_modules", "Thumbs.db"] as const
export const SKILL_LIMITS = {
  files: 500,
  fileBytes: 10 * 1024 * 1024,
  uploadBytes: 50 * 1024 * 1024,
  extractedBytes: 100 * 1024 * 1024,
  pathBytes: 1024,
} as const
export const DETERMINISTIC_REPAIRS = [
  { code: "skill-filename", target: "path", semantic: false },
  { code: "frontmatter-normalize", target: "SKILL.md", semantic: false },
  { code: "metadata-normalize", target: "frontmatter", semantic: false },
  { code: "skill-json-create", target: "skill.json", semantic: false },
  { code: "ignored-files-remove", target: "snapshot", semantic: false },
] as const

export interface SkillSpec {
  id: string
  name: string
  description: string
  category: string
  tags: string[]
}

export interface SkillIssue {
  code: string
  severity: "info" | "warning" | "error"
  file?: string
  line?: number
  field?: string
  message: string
  expected?: string
  actual?: string
  fixable: boolean
  repairKind: "none" | "deterministic" | "ai"
  riskLevel: "none" | "medium" | "critical"
}

export interface SkillRiskSummary {
  level: "none" | "medium" | "critical"
  issueCount: number
  policyVersion: string
}

export interface SnapshotChange {
  path: string
  beforeSha256: string
  afterSha256: string
  patch: string
}

export interface SkillSnapshot {
  spec: SkillSpec
  semver?: string
  archive: Buffer
  sourceSha256: string
  snapshotSha256: string
  changed: boolean
  valid: boolean
  stage: "format" | "deterministic" | "security" | "semantic" | "complete"
  issues: SkillIssue[]
  risk: SkillRiskSummary
  policyVersion: string
  changes: SnapshotChange[]
}

export interface SkillPatchInput {
  path: string
  beforeSha256: string
  afterSha256: string
  patch: string
}

export interface SkillInputFile {
  path: string
  data: Buffer
  mode?: number
}

interface Entry extends SkillInputFile {
  mode: number
}

export interface PortableMetadata {
  name?: string
  description?: string
  fields: Record<string, unknown>
  body: string
}

const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/
const TEXT =
  /\.(?:md|txt|json|ya?ml|toml|ini|cfg|conf|js|mjs|cjs|ts|tsx|jsx|py|rb|go|rs|java|c|cc|cpp|cxx|h|hh|hpp|hxx|sh|bash|zsh|ps1|sql|css|html?)$/i
const IMAGE = /\.(?:png|jpe?g|webp)$/i
const DOCUMENT = /\.(?:pdf|docx|xlsx|pptx)$/i
const OOXML = /\.(?:docx|xlsx|pptx)$/i
const ARCHIVE = /\.(?:zip|tar|tgz|gz|bz2|tbz2?|xz|txz|zst|tzst|7z|rar)$/i
const BINARY = /\.(?:exe|dll|dylib|so|bin|class|jar|wasm|node)$/i
const SECRET = [
  /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/,
  /AKIA[0-9A-Z]{16}/,
  /\bsk-[A-Za-z0-9_-]{16,}\b/,
]
const SECRET_ASSIGNMENT = /(?:api[_-]?key|password|passwd|secret|token)\s*[:=]\s*(?:"([^"\r\n]+)"|'([^'\r\n]+)'|([^\s#;,]+))/gi
const PLACEHOLDER = /(?:example|sample|dummy|placeholder|change[\s_-]?me|replace|your[\s_-]|redacted|fake|test|todo|not[\s_-]?a[\s_-]?real)/i

export function validateSkillArchive(input: Buffer): SkillSnapshot {
  const sourceSha256 = sha(input)
  const issues: SkillIssue[] = []
  if (input.length > SKILL_LIMITS.uploadBytes) throw new Error("VALIDATION_FAILED: Skill 压缩包超过 50 MiB（compressed size limit），请减少附件。")
  const parsed = parse(input, issues)
  const files = normalize(parsed, issues)
  const before = new Map(files.map((file) => [file.path, sha(file.data)]))
  const candidate = files.find((file) => file.path.toLocaleLowerCase() === "skill.md")
  if (!candidate) {
    issues.push(issue("skill-file-missing", "error", "SKILL.md is required at the skill root.", { file: "SKILL.md" }))
  } else if (candidate.path !== SKILL_ROOT_FILE) {
    candidate.path = SKILL_ROOT_FILE
    issues.push(
      issue("skill-filename", "info", "Renamed the root skill file to SKILL.md.", {
        file: candidate.path,
        fixable: true,
      }),
    )
  }

  const json = files.find((file) => file.path === SKILL_METADATA_FILE)
  const metadata = json ? readJson(json, issues) : {}
  const markdown = candidate ? decode(candidate, issues) : ""
  const source = frontmatter(markdown)
  if (source.invalid || (source.doc && (source.doc.errors.length || !(source.doc.contents instanceof YAMLMap))))
    issues.push(issue("metadata-yaml-invalid", "error", "SKILL.md 的 YAML 头格式无效，请检查缩进和字段。", { file: SKILL_ROOT_FILE }))
  const sourceName = clean(source.fields.name)
  const metadataId = clean(metadata.id)
  const frontmatterId = clean(source.fields.id)
  const explicitIds = [metadataId, frontmatterId].filter(Boolean).map(skillId)
  const explicitId = explicitIds[0]
  const nameId = sourceName ? skillId(sourceName) : undefined
  const wrapper = wrapperRoot(parsed)
  const id = nameId || explicitId || (wrapper ? skillId(wrapper) : "skill")
  if (new Set(explicitIds).size > 1) {
    issues.push(
      issue("identity-mismatch", "error", "skill.json id and SKILL.md id must match.", {
        field: "id",
        expected: explicitIds[0]!,
        actual: explicitIds[1]!,
      }),
    )
  }
  if (nameId && explicitId && nameId !== explicitId) {
    issues.push(
      issue("identity-mismatch", "error", "Skill name and explicit id must match.", {
        field: "name",
        expected: nameId,
        actual: explicitId,
      }),
    )
  }
  if (!nameId && !explicitId && !wrapper) {
    issues.push(
      issue("identity-missing", "error", "Skill identity is ambiguous; add a canonical name to SKILL.md.", {
        field: "name",
      }),
    )
  }
  const sourceDescription = clean(source.fields.description)
  const name = id
  const description = sourceDescription || bodyDescription(source.body) || "Reusable ChipMate skill."
  const category = slug(clean(metadata.category) || clean(source.fields.category) || "general")
  const tags = tagList(metadata.tags ?? source.fields.tags)
  const spec = { id, name, description, category, tags }
  if (!SKILL_ID_PATTERN.test(id) || pathError(id))
    issues.push(issue("invalid-id", "error", "Skill id is invalid.", { field: "id", actual: id }))
  const semver = clean(metadata.semver) || clean(source.fields.semver) || clean(source.fields.version)
  if (semver && !SEMVER.test(semver))
    issues.push(issue("invalid-semver", "error", "SemVer is invalid.", { field: "semver", actual: semver }))

  if (candidate) {
    const repair = sourceName !== spec.name || sourceDescription !== spec.description
    if (repair)
      issues.push(
        issue("frontmatter-normalize", "info", "Repaired portable name and description fields.", {
          file: SKILL_ROOT_FILE,
          fixable: true,
        }),
      )
    if (repair && !issues.some((item) => item.code === "metadata-yaml-invalid")) candidate.data = Buffer.from(repairPortableMetadata(markdown, spec))
  }
  if (candidate && source.body.replace(/[#\s]/g, "").length < 8) {
    issues.push(
      issue("semantic-body-too-short", "error", "Skill instructions are too short to be actionable.", {
        file: SKILL_ROOT_FILE,
        repairKind: "ai",
      }),
    )
  }
  const market: Record<string, unknown> = {
    ...metadata,
    id: spec.id,
    category: spec.category,
    tags: spec.tags,
    ...(semver ? { semver } : {}),
  }
  delete market.name
  delete market.description
  const normalizedMetadata = Buffer.from(`${JSON.stringify(market, null, 2)}\n`)
  if (json) json.data = normalizedMetadata
  else {
    files.push({ path: SKILL_METADATA_FILE, data: normalizedMetadata, mode: 0o644 })
    issues.push(
      issue("skill-json-create", "info", "Generated missing skill.json.", {
        file: SKILL_METADATA_FILE,
        fixable: true,
      }),
    )
  }

  if (files.length > SKILL_LIMITS.files)
    issues.push(issue("security-file-count", "error", "最终规范包超过 500 个文件（含生成的 skill.json）。"))
  if (files.some((file) => file.data.length > SKILL_LIMITS.fileBytes))
    issues.push(issue("security-file-size", "error", "规范化后的单文件超过 10 MiB。"))
  if (files.reduce((sum, file) => sum + file.data.length, 0) > SKILL_LIMITS.extractedBytes)
    issues.push(issue("security-total-size", "error", "最终文件内容合计超过 100 MiB。"))
  scan(files, issues)
  const archive = pack(id, files)
  if (archive.length > SKILL_LIMITS.uploadBytes)
    issues.push(issue("security-upload-size", "error", "规范化归档超过 50 MiB，请减少附件。"))
  const snapshotSha256 = sha(archive)
  const changes = files.flatMap((file) => {
    const afterSha256 = sha(file.data)
    const beforeSha256 = before.get(file.path) ?? "0".repeat(64)
    if (beforeSha256 === afterSha256) return []
    return [{ path: file.path, beforeSha256, afterSha256, patch: `replace-base64:${file.data.toString("base64")}` }]
  })
  const valid = !issues.some((item) => item.severity === "error")
  const critical = new Set(issues.filter((item) => item.riskLevel === "critical").map((item) => item.code))
  const medium = new Set(issues.filter((item) => item.riskLevel === "medium").map((item) => item.code))
  const risk: SkillRiskSummary = {
    level: critical.size ? "critical" : medium.size ? "medium" : "none",
    issueCount: new Set([...critical, ...medium]).size,
    policyVersion: SKILL_RISK_POLICY_VERSION,
  }
  const stage = valid
    ? "complete"
    : critical.size
      ? "security"
      : issues.some((item) => item.repairKind === "ai")
        ? "semantic"
        : "format"
  return {
    spec,
    ...(semver ? { semver } : {}),
    archive,
    sourceSha256,
    snapshotSha256,
    changed: changes.length > 0,
    valid,
    stage,
    issues,
    risk,
    policyVersion: SKILL_RISK_POLICY_VERSION,
    changes,
  }
}

export function createCanonicalArchive(id: string, input: SkillInputFile[]) {
  if (!SKILL_ID_PATTERN.test(id) || pathError(id)) throw new Error("Invalid Skill id")
  if (input.length > SKILL_LIMITS.files) throw new Error("Skill has too many files")
  const seen = new Set<string>()
  let total = 0
  const files = input.map((file) => {
    if (!safePath(file.path)) throw new Error(`Unsafe Skill path: ${file.path}`)
    const key = file.path.normalize("NFC").toLocaleLowerCase()
    if (seen.has(key)) throw new Error(`Duplicate or case-colliding Skill path: ${file.path}`)
    seen.add(key)
    if (file.data.length > SKILL_LIMITS.fileBytes) throw new Error(`Skill file is too large: ${file.path}`)
    total += file.data.length
    if (total > SKILL_LIMITS.extractedBytes) throw new Error("Skill exceeds extracted size limit")
    return {
      path: file.path,
      data: Buffer.from(file.data),
      mode: file.mode ?? (file.path.startsWith("scripts/") ? 0o755 : 0o644),
    }
  })
  return pack(id, files)
}

export function validateSkillFiles(id: string, files: SkillInputFile[]) {
  return validateSkillArchive(createCanonicalArchive(id, files))
}

export function readSkillArchive(input: Buffer) {
  const issues: SkillIssue[] = []
  const files = normalize(parse(input, issues), issues)
  const error = issues.find((item) => item.severity === "error")
  if (error) throw new Error(error.message)
  return files.map((file) => ({ ...file, data: Buffer.from(file.data) }))
}

export function readPortableMetadata(markdown: string): PortableMetadata {
  const source = frontmatter(markdown)
  return {
    ...(clean(source.fields.name) ? { name: clean(source.fields.name) } : {}),
    ...(clean(source.fields.description) ? { description: clean(source.fields.description) } : {}),
    fields: source.fields,
    body: source.body,
  }
}

export function repairPortableMetadata(markdown: string, values: { name: string; description: string }) {
  const source = frontmatter(markdown)
  const doc =
    source.doc?.errors.length === 0 && source.doc.contents instanceof YAMLMap ? source.doc : parseDocument("{}")
  doc.set("name", values.name)
  doc.set("description", values.description)
  return `---\n${doc.toString().trimEnd()}\n---\n\n${source.body}`
}

export function applySkillPatches(archive: Buffer, patches: SkillPatchInput[]) {
  const issues: SkillIssue[] = []
  const parsed = parse(archive, issues)
  if (issues.some((item) => item.severity === "error")) throw new Error("snapshot archive is unsafe")
  const root = parsed[0]?.path.split("/")[0] ?? "skill"
  const files = normalize(parsed, issues)
  for (const patch of patches) {
    if (!safePath(patch.path) || !patch.patch.startsWith("replace-base64:")) throw new Error("invalid repair patch")
    const file = files.find((item) => item.path === patch.path)
    const before = file ? sha(file.data) : "0".repeat(64)
    if (before !== patch.beforeSha256) throw new Error("repair patch before hash mismatch")
    const data = Buffer.from(patch.patch.slice("replace-base64:".length), "base64")
    if (data.length > SKILL_LIMITS.fileBytes || sha(data) !== patch.afterSha256)
      throw new Error("repair patch after hash mismatch")
    if (file) file.data = data
    else files.push({ path: patch.path, data, mode: 0o644 })
  }
  return validateSkillArchive(pack(root, files))
}

function parse(input: Buffer, issues: SkillIssue[]): Entry[] {
  if (input.subarray(0, 2).toString() === "PK") {
    try {
      return parseZip(input, {
        files: RAW_ARCHIVE_LIMITS.entries,
        fileBytes: SKILL_LIMITS.fileBytes,
        totalBytes: RAW_ARCHIVE_LIMITS.bytes,
        pathBytes: SKILL_LIMITS.pathBytes + 65,
      })
    } catch (err) {
      throw new Error(`VALIDATION_FAILED: ZIP 归档无法读取，请检查路径、校验和、加密和大小限制：${message(err)}`, { cause: err })
    }
  }
  try {
    const result = readTar(input, SKILL_LIMITS.fileBytes)
    issues.push(...result.issues.map((item) => issue(item.code, "error", item.message, item.file === undefined ? {} : { file: item.file })))
    return result.entries
  } catch (err) {
    throw new Error(`VALIDATION_FAILED: TAR 或 TAR.GZ 归档无法读取，请重新压缩后上传：${message(err)}`, { cause: err })
  }
}

function normalize(entries: Entry[], issues: SkillIssue[]) {
  let files = entries.filter((entry) => {
    if (!ignored(entry.path)) return true
    issues.push(issue("ignored-files-remove", "info", "已移除本地噪音。", { file: entry.path, fixable: true }))
    return false
  })
  while (files.length && !files.some((file) => file.path.toLocaleLowerCase() === "skill.md")) {
    const roots = new Set(files.map((file) => file.path.split("/")[0]))
    if (roots.size !== 1 || files.some((file) => !file.path.includes("/"))) break
    files = files.map((file) => ({ ...file, path: file.path.slice(file.path.indexOf("/") + 1) }))
  }
  const seen = new Set<string>()
  const paths = new Set(files.map((file) => file.path.normalize("NFC").toLocaleLowerCase()))
  return files.flatMap((entry) => {
    const error = pathError(entry.path)
    if (error) {
      issues.push(issue("security-path", "error", error, { file: entry.path }))
      return []
    }
    const key = entry.path.normalize("NFC").toLocaleLowerCase()
    if (seen.has(key) || key.split("/").slice(0, -1).some((_, index, parts) => paths.has(parts.slice(0, index + 1).join("/")))) {
      issues.push(issue("security-duplicate-path", "error", "文件路径存在冲突。", { file: entry.path }))
      return []
    }
    seen.add(key)
    return [{ ...entry, mode: entry.path.startsWith("scripts/") ? 0o755 : 0o644 }]
  })
}

function wrapperRoot(entries: Entry[]) {
  let files = entries.filter((entry) => !ignored(entry.path))
  let wrapper: string | undefined
  while (files.length && !files.some((file) => file.path.toLocaleLowerCase() === "skill.md")) {
    const roots = new Set(files.map((file) => file.path.split("/")[0]))
    if (roots.size !== 1 || files.some((file) => !file.path.includes("/"))) break
    wrapper = [...roots][0]
    files = files.map((file) => ({ ...file, path: file.path.slice(file.path.indexOf("/") + 1) }))
  }
  return wrapper
}

function scan(files: Entry[], issues: SkillIssue[]) {
  for (const file of files) {
    const document = DOCUMENT.test(file.path)
    if (!OOXML.test(file.path) && (ARCHIVE.test(file.path) || archiveMagic(file.data)))
      issues.push(issue("security-nested-archive", "error", "Nested archives are not allowed.", { file: file.path }))
    if (BINARY.test(file.path) || binaryMagic(file.data))
      issues.push(
        issue("security-executable", "error", "Executable binary content is not allowed.", { file: file.path }),
      )
    if (/^scripts\//.test(file.path))
      issues.push(
        issue("scripts-present", "warning", "The package contains scripts; the service will never execute them.", {
          file: file.path,
        }),
      )
    if (
      TEXT.test(file.path) ||
      file.path === SKILL_ROOT_FILE ||
      file.path === SKILL_METADATA_FILE ||
      (!IMAGE.test(file.path) && !document && utf8(file.data))
    ) {
      const value = decode(file, issues)
      if (secret(value))
        issues.push(
          issue("security-secret", "error", "Potential credential or private key detected.", { file: file.path }),
        )
      const rendered = /\.md$/i.test(file.path)
        ? value.replace(/^[ \t]{0,3}(`{3,}|~{3,})[^\r\n]*\r?\n[\s\S]*?^[ \t]{0,3}\1[ \t]*$/gm, "").replace(/`[^`\r\n]*`/g, "")
        : value
      if (/\.(?:md|html?|svg|xml)$/i.test(file.path) && (/\.svg$/i.test(file.path) ? !safeSvg(value) : unsafeMarkup(rendered))) {
        issues.push(
          issue("security-markdown-xss", "error", "Markdown contains unsafe HTML or URL content.", { file: file.path }),
        )
      }
    } else if (IMAGE.test(file.path)) scanImage(file, issues)
    else if (document) scanDocument(file, issues)
    else issues.push(issue("security-file-type", "error", "File type is not allowed.", { file: file.path }))
  }
}

function unsafeMarkup(value: string) {
  return /<\/?(?:script|iframe|object|embed|form|input|style|meta|link|svg|math)\b|\bon\w+\s*=|javascript\s*:|data\s*:\s*text\/html|expression\s*\(/i.test(value)
}

function safeSvg(value: string) {
  const source = value.replace(/<!--[^]*?-->/g, "").replace(/^\s*<\?xml[^?]*\?>/, "").trim()
  const closed = /<\/svg\s*>$/.test(source) || /^<svg\b[^<>]*\/>$/.test(source)
  if (!/^<svg\b/i.test(source) || !closed || /<!|<\?|\bon\w+\s*=|expression\s*\(|@import|\\/i.test(source)) return false
  if ([...source.matchAll(/url\s*\(([^)]*)\)/gi)].some((match) => !/^\s*(['"]?)#[A-Za-z_][\w:.-]*\1\s*$/.test(match[1]!))) return false
  if (/&(?!(?:amp|lt|gt|quot|apos);)/i.test(source)) return false
  const tags = new Set(["svg", "g", "path", "rect", "circle", "ellipse", "line", "polyline", "polygon", "text", "tspan", "defs", "lineargradient", "radialgradient", "stop", "clippath", "mask", "title", "desc", "use"])
  if ([...source.matchAll(/<\/?([\w:-]+)/g)].some((match) => !tags.has(match[1]!.toLowerCase()))) return false
  return ![...source.matchAll(/(?:\b|:)(?:href|src)\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi)]
    .some((match) => !/^['"]#[A-Za-z_][\w:.-]*['"]$/.test(match[1]!))
}

function utf8(data: Buffer) {
  try {
    const value = new TextDecoder("utf-8", { fatal: true }).decode(data)
    for (const char of value) {
      const code = char.charCodeAt(0)
      if (code !== 9 && code !== 10 && code !== 13 && (code < 32 || code === 127)) return false
    }
    return true
  } catch {
    return false
  }
}

function secret(value: string) {
  if (SECRET.some((pattern) => pattern.test(value))) return true
  for (const match of value.matchAll(SECRET_ASSIGNMENT)) {
    const candidate = (match[1] ?? match[2] ?? match[3] ?? "").trim()
    if (credible(candidate)) return true
  }
  return false
}

function credible(value: string) {
  if (value.length < 20 || PLACEHOLDER.test(value)) return false
  if (/^(?:https?|file):\/\//i.test(value) || /^(?:\.\.?\/|\/)/.test(value)) return false
  if (/^\$\{?[A-Z_][A-Z0-9_]*\}?$/i.test(value) || /^process\.env\b/i.test(value)) return false
  if (/^[x*_.-]+$/i.test(value) || /^\d+$/.test(value)) return false
  const compact = value.toLocaleLowerCase().replace(/[-_.]/g, "")
  if ("abcdefghijklmnopqrstuvwxyz".includes(compact) || /^(?:0123456789)+$/.test(compact)) return false
  if (new Set(value).size < 8) return false
  const classes = [/[a-z]/.test(value), /[A-Z]/.test(value), /\d/.test(value), /[^A-Za-z0-9]/.test(value)]
  return classes.filter(Boolean).length >= 2
}

function scanDocument(file: Entry, issues: SkillIssue[]) {
  if (/\.pdf$/i.test(file.path)) {
    scanPdf(file, issues)
    return
  }
  scanOoxml(file, issues)
}

function scanPdf(file: Entry, issues: SkillIssue[]) {
  const value = file.data.toString("latin1")
  if (!value.startsWith("%PDF-") || !/%%EOF\s*$/.test(value) || !/\bxref\b/.test(value) || !/\btrailer\b/.test(value)) {
    issues.push(
      issue("security-pdf-invalid", "error", "PDF structure is malformed or unsupported.", { file: file.path }),
    )
    return
  }
  const blocked =
    /\/(?:Encrypt|ObjStm|XRef|JavaScript|JS|Launch|EmbeddedFile|Filespec|OpenAction|AA|RichMedia|XFA|SubmitForm|GoToR|URI)\b/
  if (blocked.test(value)) {
    issues.push(
      issue("security-pdf-active-content", "error", "PDF contains encryption, compressed objects, or active content.", {
        file: file.path,
      }),
    )
  }
}

function scanOoxml(file: Entry, issues: SkillIssue[]) {
  let entries: ReturnType<typeof parseZip>
  try {
    entries = parseZip(file.data, {
      files: SKILL_LIMITS.files,
      fileBytes: SKILL_LIMITS.fileBytes,
      totalBytes: SKILL_LIMITS.extractedBytes,
      pathBytes: SKILL_LIMITS.pathBytes,
    })
  } catch (err) {
    issues.push(
      issue("security-office-invalid", "error", `Office document is malformed: ${message(err)}`, { file: file.path }),
    )
    return
  }
  const names = new Set(entries.map((entry) => entry.path.toLocaleLowerCase()))
  if (!names.has("[content_types].xml") || !names.has("_rels/.rels")) {
    issues.push(
      issue("security-office-invalid", "error", "Office document is missing required OOXML files.", {
        file: file.path,
      }),
    )
    return
  }
  const blocked = entries.find((entry) =>
    /(?:vbaproject\.bin|\/embeddings\/|\/oleobjects\/|\/activex\/|customui\/)/i.test(entry.path),
  )
  if (blocked) {
    issues.push(
      issue("security-office-active-content", "error", "Office document contains macros or embedded active content.", {
        file: `${file.path}:${blocked.path}`,
      }),
    )
  }
  for (const entry of entries.filter((item) => /\.rels$/i.test(item.path))) {
    const value = entry.data.toString("utf8")
    if (/TargetMode\s*=\s*["']External["']/i.test(value)) {
      issues.push(
        issue("security-office-external-link", "error", "Office document contains an external relationship.", {
          file: `${file.path}:${entry.path}`,
        }),
      )
    }
  }
}

function scanImage(file: Entry, issues: SkillIssue[]) {
  const dimensions = /\.png$/i.test(file.path)
    ? pngSize(file.data)
    : /\.jpe?g$/i.test(file.path)
      ? jpegSize(file.data)
      : webpSize(file.data)
  if (!dimensions) {
    issues.push(
      issue("security-image-invalid", "error", "Image bytes are malformed or do not match the file extension.", {
        file: file.path,
      }),
    )
    return
  }
  const [width, height] = dimensions
  if (width < 1 || height < 1 || width > 4096 || height > 4096 || width * height > 16_000_000) {
    issues.push(issue("security-image-size", "error", "Image dimensions exceed the limit.", { file: file.path }))
  }
}

function pngSize(data: Buffer): [number, number] | undefined {
  if (!data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return undefined
  const size =
    data.length >= 24 && data.readUInt32BE(8) === 13 && data.subarray(12, 16).toString() === "IHDR"
      ? ([data.readUInt32BE(16), data.readUInt32BE(20)] as [number, number])
      : undefined
  if (!size) return undefined
  for (let offset = 8; offset + 12 <= data.length; ) {
    const bytes = data.readUInt32BE(offset)
    const end = offset + 12 + bytes
    if (end > data.length) return undefined
    const type = data.subarray(offset + 4, offset + 8).toString()
    if (type === "IEND") return bytes === 0 && end === data.length ? size : undefined
    offset = end
  }
  return undefined
}

function jpegSize(data: Buffer): [number, number] | undefined {
  if (data.length < 4 || data[0] !== 0xff || data[1] !== 0xd8 || data.at(-2) !== 0xff || data.at(-1) !== 0xd9)
    return undefined
  for (let offset = 2; offset + 4 <= data.length - 2; ) {
    if (data[offset] !== 0xff) return undefined
    while (data[offset] === 0xff) offset++
    const marker = data[offset++]
    if (marker === undefined || marker === 0xd9) break
    if (marker === 0xda) break
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue
    if (offset + 2 > data.length) return undefined
    const bytes = data.readUInt16BE(offset)
    if (bytes < 2 || offset + bytes > data.length) return undefined
    const frame = marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)
    if (frame && bytes >= 7) return [data.readUInt16BE(offset + 5), data.readUInt16BE(offset + 3)]
    offset += bytes
  }
  return undefined
}

function webpSize(data: Buffer): [number, number] | undefined {
  if (
    data.length < 20 ||
    data.subarray(0, 4).toString() !== "RIFF" ||
    data.subarray(8, 12).toString() !== "WEBP" ||
    data.readUInt32LE(4) + 8 !== data.length
  )
    return undefined
  for (let offset = 12; offset + 8 <= data.length; ) {
    const type = data.subarray(offset, offset + 4).toString()
    const bytes = data.readUInt32LE(offset + 4)
    const start = offset + 8
    const end = start + bytes
    if (end > data.length) return undefined
    if (type === "VP8X" && bytes >= 10) return [data.readUIntLE(start + 4, 3) + 1, data.readUIntLE(start + 7, 3) + 1]
    if (type === "VP8 " && bytes >= 10 && data.subarray(start + 3, start + 6).equals(Buffer.from([0x9d, 0x01, 0x2a]))) {
      return [data.readUInt16LE(start + 6) & 0x3fff, data.readUInt16LE(start + 8) & 0x3fff]
    }
    if (type === "VP8L" && bytes >= 5 && data[start] === 0x2f) {
      const bits = data.readUInt32LE(start + 1)
      return [(bits & 0x3fff) + 1, ((bits >> 14) & 0x3fff) + 1]
    }
    offset = end + (bytes % 2)
  }
  return undefined
}

function frontmatter(value: string) {
  const match = value.match(/^---\s*\n([\s\S]*?)\n---\s*\n?/)
  if (!match) return { fields: {} as Record<string, unknown>, body: value, doc: undefined, invalid: false }
  const doc = parseDocument(match[1] ?? "")
  let fields: Record<string, unknown> = {}
  let invalid = doc.errors.length > 0 || !(doc.contents instanceof YAMLMap)
  if (!invalid) {
    try { fields = doc.toJS({ maxAliasCount: 20 }) as Record<string, unknown> }
    catch { invalid = true }
  }
  return {
    fields: typeof fields === "object" && fields !== null ? (fields as Record<string, unknown>) : {},
    body: value.slice(match[0].length),
    doc,
    invalid,
  }
}

function pack(id: string, files: Entry[]) {
  return writeTar(id, files)
}

const MEDIUM = new Set(["security-secret", "scripts-present", "security-office-external-link"])
const CRITICAL = new Set([
  "security-path",
  "security-link",
  "security-executable",
  "security-nested-archive",
  "security-markdown-xss",
  "security-office-active-content",
  "security-pdf-active-content",
])

const MESSAGES: Record<string, string> = {
  "skill-file-missing": "Skill 根目录必须包含 SKILL.md。",
  "skill-filename": "已将根目录技能文件规范化为 SKILL.md。",
  "invalid-id": "Skill ID 格式无效。",
  "identity-mismatch": "Skill 的 name、显式 id 与发布 ID 必须一致。",
  "identity-missing": "无法确定 Skill ID；请在 SKILL.md 中提供规范的 name。",
  "invalid-semver": "语义版本格式无效。",
  "frontmatter-normalize": "已规范化名称和描述字段。",
  "skill-json-create": "已生成缺失的 skill.json。",
  "metadata-json-invalid": "skill.json 必须是有效 JSON 对象，请修正后重新上传。",
  "metadata-yaml-invalid": "SKILL.md 的 YAML 头格式无效，请检查缩进和字段。",
  "security-total-size": "最终文件内容合计超过 100 MiB，请减少附件。",
  "security-upload-size": "规范化归档超过 50 MiB，请减少附件。",
  "semantic-body-too-short": "Skill 指令过短，无法形成可执行能力。",
  "ignored-files-remove": "已从发布快照中移除忽略文件或归档元数据。",
  "scripts-present": "包含脚本文件；市场服务不会执行这些脚本，使用前请自行审查。",
  "security-secret": "检测到可能的凭据、密码、令牌或密钥内容，请确认其中不包含真实敏感信息。",
  "security-office-external-link": "Office 文档包含外部链接，打开时可能访问外部资源。",
  "security-path": "路径不安全、不可移植或超过限制；请检查路径组件和 Windows 保留名称。",
  "security-link": "归档包含不允许的链接条目。",
  "security-executable": "归档包含不允许的可执行二进制内容。",
  "security-nested-archive": "归档包含无法继续安全扫描的嵌套归档。",
  "security-markdown-xss": "Markdown 包含不安全的 HTML 或 URL 内容。",
  "security-office-active-content": "Office 文档包含宏或嵌入式活动内容。",
  "security-pdf-active-content": "PDF 包含加密、压缩对象或活动内容。",
  "security-archive-header": "归档头校验失败。",
  "security-archive-truncated": "归档条目不完整或大小无效。",
  "security-duplicate-path": "归档包含重复或大小写冲突路径。",
  "security-entry-type": "归档包含不支持的条目类型。",
  "security-file-count": "最终规范包超过 500 个文件（含生成的 skill.json），请减少附件。",
  "security-file-size": "归档内单个文件超过大小限制。",
  "security-file-type": "归档包含不支持的文件类型。",
  "security-image-invalid": "图片内容损坏或与扩展名不匹配。",
  "security-image-size": "图片尺寸超过限制。",
  "security-office-invalid": "Office 文档结构损坏或不受支持。",
  "security-pdf-invalid": "PDF 结构损坏或不受支持。",
  "security-text-encoding": "文本文件不是有效的 UTF-8。",
}

function issue(
  code: string,
  severity: SkillIssue["severity"],
  message: string,
  extra: Partial<SkillIssue> = {},
): SkillIssue {
  const riskLevel = CRITICAL.has(code) ? "critical" : MEDIUM.has(code) ? "medium" : "none"
  return {
    code,
    severity: riskLevel === "medium" ? "warning" : severity,
    message: MESSAGES[code] ?? message,
    fixable: false,
    repairKind: extra.fixable ? "deterministic" : "none",
    riskLevel,
    ...extra,
  }
}

function decode(file: Entry, issues: SkillIssue[]) {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(file.data)
  } catch {
    issues.push(issue("security-text-encoding", "error", "Text file is not valid UTF-8.", { file: file.path }))
    return file.data.toString("utf8")
  }
}

function readJson(file: Entry, issues: SkillIssue[]) {
  const value = decode(file, issues)
  try {
    const parsed: unknown = JSON.parse(value)
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed))
      return parsed as Record<string, unknown>
    issues.push(issue("metadata-json-invalid", "error", "skill.json 必须是对象。", { file: file.path }))
  } catch (err) {
    issues.push(issue("metadata-json-invalid", "error", `skill.json is invalid: ${message(err)}`, { file: file.path }))
  }
  return {} as Record<string, unknown>
}

function safePath(path: string) {
  return pathError(path) === undefined
}

function ignored(path: string) {
  const parts = path.split("/")
  return parts.some((part) => part.startsWith("._") || (SKILL_IGNORES as readonly string[]).includes(part))
}

function binaryMagic(data: Buffer) {
  const magic = data.subarray(0, 4).toString("hex")
  return (
    magic === "7f454c46" ||
    data.subarray(0, 2).toString() === "MZ" ||
    ["feedface", "feedfacf", "cefaedfe", "cffaedfe", "0061736d"].includes(magic)
  )
}

function archiveMagic(data: Buffer) {
  return (
    data.subarray(0, 4).equals(Buffer.from([0x50, 0x4b, 0x03, 0x04])) ||
    data.subarray(0, 2).equals(Buffer.from([0x1f, 0x8b])) ||
    data.subarray(0, 6).equals(Buffer.from([0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c])) ||
    data.subarray(0, 6).toString() === "Rar!\u001a\u0007" ||
    data.subarray(0, 3).toString() === "BZh" ||
    data.subarray(0, 6).toString("hex") === "fd377a585a00" ||
    data.subarray(0, 4).toString("hex") === "28b52ffd" ||
    data.subarray(257, 262).toString() === "ustar"
  )
}

function bodyDescription(body: string) {
  return clean(body.split(/\r?\n/).find((line) => line.trim() && !line.trim().startsWith("#")) ?? "").slice(0, 240)
}

function tagList(value: unknown) {
  const raw = (
    Array.isArray(value)
      ? value.map(String)
      : String(value ?? "")
          .replace(/^\[|\]$/g, "")
          .split(",")
  )
    .map(unquote)
    .map((item) => item.trim())
    .filter(Boolean)
    .map(slug)
  return [...new Set(raw)].slice(0, 32)
}

function slug(value: string) {
  return (
    clean(value)
      .toLocaleLowerCase()
      .replace(/[^a-z0-9._-]+/g, "-")
      .replace(/^[._-]+|[._-]+$/g, "")
      .slice(0, 128) || "skill"
  )
}

function skillId(value: string) {
  return (
    clean(value)
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .replace(/-{2,}/g, "-")
      .slice(0, 64)
      .replace(/-+$/g, "") || "skill"
  )
}

function clean(value: unknown) {
  return unquote(String(value ?? ""))
    .replace(/\s+/g, " ")
    .trim()
}

function unquote(value: string) {
  const text = value.trim()
  if ((text.startsWith('"') && text.endsWith('"')) || (text.startsWith("'") && text.endsWith("'"))) {
    try {
      return text.startsWith('"') ? String(JSON.parse(text)) : text.slice(1, -1)
    } catch {
      return text.slice(1, -1)
    }
  }
  return text
}

function sha(value: Buffer) {
  return createHash("sha256").update(value).digest("hex")
}

function message(err: unknown) {
  return err instanceof Error ? err.message : String(err)
}

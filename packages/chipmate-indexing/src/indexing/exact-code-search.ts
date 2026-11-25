import { realpath } from "node:fs/promises"
import path from "node:path"
import { FileIgnore } from "../file/ignore"
import { disposeParsers } from "../tree-sitter/dispose-parsers"
import { type LanguageParser, loadRequiredLanguageParsers } from "../tree-sitter/languageParser"
import type { VectorStoreSearchResult } from "./interfaces"
import { findWordFiles } from "./processors/discovery"
import { functions, signatureName } from "./processors/function-definitions"
import { generateRelativeIgnorePath } from "./shared/get-relative-path"
import { readIndexableSource } from "./shared/indexable-file"
import { loadIgnore, type IgnoreMatcher } from "./shared/load-ignore"
import { withinSearchPath } from "./shared/search-path"
import { Log } from "../util/log"

const log = Log.create({ service: "exact-code-search" })

export class ExactCodeSearch {
  constructor(
    private readonly root: string,
    private readonly matcher?: IgnoreMatcher,
  ) {}

  async search(word: string, scope: string | undefined, extensions: ReadonlySet<string>, limit: number) {
    if (extensions.size === 0 || limit <= 0) return []
    const parsers = new Map<string, LanguageParser>()
    const definitions: VectorStoreSearchResult[] = []
    const declarations: VectorStoreSearchResult[] = []
    const calls: VectorStoreSearchResult[] = []
    try {
      const root = await realpath(this.root)
      if (scope) {
        const target = await realpath(path.join(root, scope))
        if (target !== root && !generateRelativeIgnorePath(target, root)) return []
      }
      const [files, ignore] = await Promise.all([
        findWordFiles(root, word, extensions, scope),
        this.matcher ?? loadIgnore(root),
      ])
      const deadline = Date.now() + 3_000
      for (const entry of files.sort()) {
        if (Date.now() >= deadline || definitions.length >= limit) break
        const relative = generateRelativeIgnorePath(path.resolve(root, entry), root)
        if (!relative || !withinSearchPath(relative, scope) || ignore.ignores(relative) || FileIgnore.match(relative))
          continue
        const file = path.join(root, relative)
        const extension = path.extname(file).toLowerCase()
        if (!extensions.has(extension)) continue
        const target = await realpath(file).catch(() => undefined)
        if (!target || !generateRelativeIgnorePath(target, root)) continue
        const source = await readIndexableSource(target).catch(() => undefined)
        if (!source || !("content" in source)) continue
        if (!parsers.has(extension)) {
          const loaded = await loadRequiredLanguageParsers([file]).catch((error) => {
            log.debug("无法解析候选源码", { extension, error })
            return
          })
          parsers.set(extension, loaded ?? {})
        }
        const tree = parsers.get(extension)?.[extension.slice(1)]?.parser.parse(source.content)
        if (!tree) continue
        const sourceLines = source.content.split("\n")
        const add = (list: VectorStoreSearchResult[], start: number, end: number, score: number, kind: string) => {
          if (list.length >= limit) return
          const lines = sourceLines.slice(start, Math.min(end + 1, start + 12))
          while (lines.length > 1 && lines.join("\n").length > 1150) lines.pop()
          list.push({
            id: JSON.stringify([relative, start, kind]),
            score,
            payload: {
              filePath: relative,
              fileHash: source.hash,
              startLine: start + 1,
              endLine: start + lines.length,
              codeChunk: lines.join("\n"),
              identifier: word,
              matchKind: kind,
            },
          })
        }
        try {
          for (const { node, leading, name } of functions(
            tree.rootNode,
            source.content,
            extension === ".c" || extension === ".h",
          )) {
            if (name === word) add(definitions, leading.startPosition.row, node.endPosition.row, 1, "definition")
          }
          for (const node of tree.rootNode.descendantsOfType(["function_declarator", "call_expression", "call"])) {
            if (!node) continue
            if (node.type === "function_declarator") {
              let parent = node.parent
              while (parent?.type.endsWith("_declarator")) parent = parent.parent
              if (parent?.type === "declaration" && signatureName(node) === word) {
                add(declarations, parent.startPosition.row, parent.endPosition.row, 0.9, "declaration")
              }
            } else {
              const callee = node.childForFieldName("function")
              if (callee && signatureName(callee) === word)
                add(calls, node.startPosition.row, node.endPosition.row, 0.8, "call")
            }
          }
        } finally {
          tree.delete()
        }
      }
      return definitions.length ? [...definitions, ...declarations, ...calls].slice(0, limit) : []
    } catch (error) {
      log.debug("精确代码搜索不可用，继续语义检索", { error })
      return []
    } finally {
      disposeParsers([...parsers.values()].flatMap((item) => Object.values(item)))
    }
  }
}

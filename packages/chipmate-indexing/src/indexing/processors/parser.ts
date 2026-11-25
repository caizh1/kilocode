import { readFile } from "fs/promises"
import { createHash } from "crypto"
import * as path from "path"
import { Node } from "web-tree-sitter"
import { type LanguageParser, loadRequiredLanguageParsers } from "../../tree-sitter/languageParser"
import { disposeParsers } from "../../tree-sitter/dispose-parsers"
import { parseMarkdown } from "../../tree-sitter/markdownParser"
import type { ICodeParser, CodeBlock } from "../interfaces"
import { parserExtensions, shouldUseFallbackChunking } from "../shared/supported-extensions"
import { MAX_BLOCK_CHARS, MIN_BLOCK_CHARS, MIN_CHUNK_REMAINDER_CHARS, MAX_CHARS_TOLERANCE_FACTOR } from "../constants"
import { Log } from "../../util/log"
import { sanitizeErrorMessage } from "../shared/validation-helpers"
import { functions, trivialBody } from "./function-definitions"

const log = Log.create({ service: "indexing-parser" })

/**
 * Implementation of the code parser interface
 */
export class CodeParser implements ICodeParser {
  private loadedParsers: LanguageParser = {}
  private pendingLoads: Map<string, Promise<LanguageParser>> = new Map()
  private failedParsers: Set<string> = new Set()
  private parserFallbackNotified: Set<string> = new Set()
  private disposed = false
  private disposal?: Promise<void>
  private readonly active = new Set<Promise<CodeBlock[]>>()
  private readonly extensions: ReadonlySet<string>

  constructor(extensions: readonly string[] = parserExtensions) {
    this.extensions = new Set(extensions)
  }
  parseFile(filePath: string, options?: { content?: string; fileHash?: string }): Promise<CodeBlock[]> {
    if (this.disposed) return Promise.reject(new Error("解析器已释放"))
    const task = this.readFile(filePath, options)
    this.active.add(task)
    return task.finally(() => this.active.delete(task))
  }

  dispose(): Promise<void> {
    if (this.disposal) return this.disposal
    this.disposed = true
    this.disposal = this.release()
    return this.disposal
  }

  private async release(): Promise<void> {
    await Promise.allSettled([...this.active])
    const entries = Object.values(this.loadedParsers)
    this.loadedParsers = {}
    this.pendingLoads.clear()
    this.failedParsers.clear()
    this.parserFallbackNotified.clear()
    disposeParsers(entries)
  }

  // Markdown files are now supported using the custom markdown parser
  // which extracts headers and sections for semantic indexing

  private _fallbackForUnavailableParser(
    ext: string,
    filePath: string,
    content: string,
    fileHash: string,
    seenSegmentHashes: Set<string>,
    error?: unknown,
  ): CodeBlock[] {
    this.failedParsers.add(ext)

    if (!this.parserFallbackNotified.has(ext)) {
      this.parserFallbackNotified.add(ext)
      log.warn("tree-sitter parser unavailable, using fallback chunking", {
        ext,
        filePath,
        reason: sanitizeErrorMessage(error instanceof Error ? error.message : String(error ?? "parser unavailable")),
      })
    }

    return this._performFallbackChunking(filePath, content, fileHash, seenSegmentHashes)
  }

  /**
   * Parses a code file into code blocks
   * @param filePath Path to the file to parse
   * @param options Optional parsing options
   * @returns Promise resolving to array of code blocks
   */
  private async readFile(
    filePath: string,
    options?: {
      content?: string
      fileHash?: string
    },
  ): Promise<CodeBlock[]> {
    // Get file extension
    const ext = path.extname(filePath).toLowerCase()

    // Skip if not a supported language
    if (!this.isSupportedLanguage(ext)) {
      return []
    }

    // Get file content
    let content: string
    let fileHash: string

    if (options?.content) {
      content = options.content
      fileHash = options.fileHash || this.createFileHash(content)
    } else {
      try {
        content = await readFile(filePath, "utf8")
        fileHash = this.createFileHash(content)
      } catch (error) {
        log.error(`error reading file ${filePath}`, { err: error })
        return []
      }
    }

    // Parse the file
    return this.parseContent(filePath, content, fileHash)
  }

  /**
   * Checks if a language is supported
   * @param extension File extension
   * @returns Boolean indicating if the language is supported
   */
  private isSupportedLanguage(extension: string): boolean {
    return this.extensions.has(extension)
  }

  /**
   * Creates a hash for a file
   * @param content File content
   * @returns Hash string
   */
  private createFileHash(content: string): string {
    return createHash("sha256").update(content).digest("hex")
  }

  /**
   * Parses file content into code blocks
   * @param filePath Path to the file
   * @param content File content
   * @param fileHash File hash
   * @returns Array of code blocks
   */
  private async parseContent(filePath: string, content: string, fileHash: string): Promise<CodeBlock[]> {
    const ext = path.extname(filePath).slice(1).toLowerCase()
    const seenSegmentHashes = new Set<string>()

    // Handle markdown files specially
    if (ext === "md" || ext === "markdown") {
      return this.parseMarkdownContent(filePath, content, fileHash, seenSegmentHashes)
    }

    // Check if this extension should use fallback chunking
    if (shouldUseFallbackChunking(`.${ext}`)) {
      return this._performFallbackChunking(filePath, content, fileHash, seenSegmentHashes)
    }

    if (this.failedParsers.has(ext)) {
      return this._performFallbackChunking(filePath, content, fileHash, seenSegmentHashes)
    }

    // Check if we already have the parser loaded
    if (!this.loadedParsers[ext]) {
      const pendingLoad = this.pendingLoads.get(ext)
      if (pendingLoad) {
        try {
          await pendingLoad
        } catch (error) {
          return this._fallbackForUnavailableParser(ext, filePath, content, fileHash, seenSegmentHashes, error)
        }
      } else {
        const loadPromise = loadRequiredLanguageParsers([filePath])
        this.pendingLoads.set(ext, loadPromise)
        try {
          const newParsers = await loadPromise
          if (newParsers) {
            this.loadedParsers = { ...this.loadedParsers, ...newParsers }
          }
        } catch (error) {
          return this._fallbackForUnavailableParser(ext, filePath, content, fileHash, seenSegmentHashes, error)
        } finally {
          this.pendingLoads.delete(ext)
        }
      }
    }

    const language = this.loadedParsers[ext]
    if (!language) {
      return this._fallbackForUnavailableParser(ext, filePath, content, fileHash, seenSegmentHashes)
    }

    const tree = language.parser.parse(content)

    try {
      // We don't need to get the query string from languageQueries since it's already loaded
      // in the language object
      const captures = tree ? language.query.captures(tree.rootNode) : []
      const definitions = tree ? functions(tree.rootNode, content, ext === "c" || ext === "h") : []

      // Check if captures are empty
      if (captures.length === 0 && definitions.length === 0) {
        if (content.length >= MIN_BLOCK_CHARS) {
          // Perform fallback chunking if content is large enough
          const blocks = this._performFallbackChunking(filePath, content, fileHash, seenSegmentHashes)
          return blocks
        } else {
          // Return empty if content is too small for fallback
          return []
        }
      }

      const results: CodeBlock[] = []
      const owned = new Set<number>()
      for (const { node, body, name, leading } of definitions) {
        owned.add(node.id)
        owned.add(leading.id)
        const source = content.slice(leading.startIndex, node.endIndex)
        const context = functionComment(leading)
        if (source.length < MIN_BLOCK_CHARS && trivialBody(body) && !context) continue
        results.push(
          ...this._chunkTextByLines(
            source.split("\n"),
            filePath,
            fileHash,
            node.type,
            seenSegmentHashes,
            leading.startPosition.row + 1,
            {
              identifier: name ?? null,
              preserve: true,
              column: leading.startPosition.column,
              boundaries: statementBoundaries(body, leading.startPosition.row),
              context,
            },
          ),
        )
      }

      // Process captures if not empty
      const queue: Node[] = Array.from(captures).map((capture: any) => capture.node)

      while (queue.length > 0) {
        const currentNode = queue.shift()!
        if (insideOwned(currentNode, owned)) continue

        // Check if the node meets the minimum character requirement
        if (currentNode.text.length >= MIN_BLOCK_CHARS) {
          // If it also exceeds the maximum character limit, try to break it down
          if (currentNode.text.length > MAX_BLOCK_CHARS * MAX_CHARS_TOLERANCE_FACTOR) {
            if (currentNode.children.filter((child) => child !== null).length > 0) {
              // If it has children, process them instead
              queue.push(...currentNode.children.filter((child) => child !== null))
            } else {
              // If it's a leaf node, chunk it
              const chunkedBlocks = this._chunkLeafNodeByLines(currentNode, filePath, fileHash, seenSegmentHashes)
              results.push(...chunkedBlocks)
            }
          } else {
            // Node meets min chars and is within max chars, create a block
            const identifier =
              currentNode.childForFieldName("name")?.text ||
              currentNode.children.find((c) => c?.type === "identifier")?.text ||
              null
            const type = currentNode.type
            const start_line = currentNode.startPosition.row + 1
            const end_line = currentNode.endPosition.row + 1
            const content = currentNode.text
            const contentPreview = content.slice(0, 100)
            const segmentHash = createHash("sha256")
              .update(`${filePath}-${start_line}-${end_line}-${content.length}-${contentPreview}`)
              .digest("hex")

            if (!seenSegmentHashes.has(segmentHash)) {
              seenSegmentHashes.add(segmentHash)
              results.push({
                file_path: filePath,
                identifier,
                type,
                start_line,
                end_line,
                content,
                segmentHash,
                fileHash,
              })
            }
          }
        }
        // Nodes smaller than minBlockChars are ignored
      }

      if (tree?.rootNode.hasError) {
        const lines = content.split("\n")
        const covered = new Set<number>()
        for (const block of results) {
          for (const [index, line] of block.content.split("\n").entries()) {
            const row = block.start_line - 1 + index
            if (line.trim() === lines[row]?.trim()) covered.add(row)
          }
        }
        const recovered = new Set<number>()
        for (const node of tree.rootNode.descendantsOfType("ERROR")) {
          if (!node || insideOwned(node, owned) || insideOwned(node, recovered)) continue
          recovered.add(node.id)
          const start = node.startPosition.row
          const end = node.endPosition.row + 1
          let pending = start
          for (let row = start; row <= end; row++) {
            if (row < end && !covered.has(row)) continue
            if (pending < row) {
              results.push(
                ...this._chunkTextByLines(
                  lines.slice(pending, row),
                  filePath,
                  fileHash,
                  "fallback_chunk",
                  seenSegmentHashes,
                  pending + 1,
                  { preserve: true },
                ),
              )
              for (let written = pending; written < row; written++) covered.add(written)
            }
            pending = row + 1
          }
        }
      }

      return results
    } finally {
      tree?.delete()
    }
  }

  /**
   * Common helper function to chunk text by lines, avoiding tiny remainders.
   */
  private _chunkTextByLines(
    lines: string[],
    filePath: string,
    fileHash: string,
    chunkType: string,
    seenSegmentHashes: Set<string>,
    baseStartLine = 1,
    options: {
      identifier?: string | null
      preserve?: boolean
      column?: number
      boundaries?: ReadonlySet<number>
      context?: string
    } = {},
  ): CodeBlock[] {
    const chunks: CodeBlock[] = []
    const max = Math.floor(MAX_BLOCK_CHARS * MAX_CHARS_TOLERANCE_FACTOR)
    const emit = (content: string, start: number, end: number, column: number, type: string) => {
      if (!content.trim()) return
      const startLine = baseStartLine + start
      const endLine = baseStartLine + end
      const segmentHash = createHash("sha256")
        .update(JSON.stringify([filePath, startLine, endLine, column, content]))
        .digest("hex")
      if (seenSegmentHashes.has(segmentHash)) return
      seenSegmentHashes.add(segmentHash)
      chunks.push({
        file_path: filePath,
        identifier: options.identifier ?? null,
        ...(options.context ? { embeddingContext: options.context } : {}),
        type,
        start_line: startLine,
        end_line: endLine,
        content,
        segmentHash,
        fileHash,
      })
    }

    // 正文和行号都由同一组原文边界生成。超长单行另外按列切分。
    let start = 0
    let length = 0
    let boundary = 0
    const flush = (end: number, preserve: boolean) => {
      if (end <= start || (!preserve && length < MIN_BLOCK_CHARS)) return
      emit(lines.slice(start, end).join("\n"), start, end - 1, start === 0 ? (options.column ?? 0) : 0, chunkType)
    }

    for (let index = 0; index < lines.length; index++) {
      const line = lines[index]
      if (line.length > max) {
        flush(index, true)
        const type = chunkType + "_segment"
        for (let column = 0; column < line.length; column += MAX_BLOCK_CHARS) {
          emit(
            line.slice(column, column + MAX_BLOCK_CHARS),
            index,
            index,
            column + (index === 0 ? (options.column ?? 0) : 0),
            type,
          )
        }
        start = index + 1
        length = 0
        continue
      }
      if (options.boundaries?.has(index) && length >= max * 0.65) boundary = index
      const added = line.length + (start < index ? 1 : 0)
      if (length + added > max) {
        // 末块只能从尚未提交的原文行借内容。回退后从新边界重新遍历。
        let end = boundary > start ? boundary : index
        let rest = line.length
        for (let next = index + 1; next < lines.length && rest < MIN_CHUNK_REMAINDER_CHARS; next++) {
          rest += 1 + lines[next].length
        }
        if (boundary <= start && rest < MIN_CHUNK_REMAINDER_CHARS && index - start > 1) {
          const last = lines[index - 1].length + 1
          if (length - last >= MIN_BLOCK_CHARS && last + rest <= max) end--
        }
        flush(end, true)
        start = end
        length = 0
        index = end - 1
        continue
      }
      length += added
    }

    flush(lines.length, options.preserve === true || chunks.length > 0)
    return chunks
  }

  private _performFallbackChunking(
    filePath: string,
    content: string,
    fileHash: string,
    seenSegmentHashes: Set<string>,
  ): CodeBlock[] {
    const lines = content.split("\n")
    return this._chunkTextByLines(lines, filePath, fileHash, "fallback_chunk", seenSegmentHashes)
  }

  private _chunkLeafNodeByLines(
    node: Node,
    filePath: string,
    fileHash: string,
    seenSegmentHashes: Set<string>,
  ): CodeBlock[] {
    const lines = node.text.split("\n")
    const baseStartLine = node.startPosition.row + 1
    return this._chunkTextByLines(
      lines,
      filePath,
      fileHash,
      node.type, // Use the node's type
      seenSegmentHashes,
      baseStartLine,
    )
  }

  /**
   * Helper method to process markdown content sections with consistent chunking logic
   */
  private processMarkdownSection(
    lines: string[],
    filePath: string,
    fileHash: string,
    type: string,
    seenSegmentHashes: Set<string>,
    startLine: number,
    identifier: string | null = null,
  ): CodeBlock[] {
    const content = lines.join("\n")

    if (content.trim().length < MIN_BLOCK_CHARS) {
      return []
    }

    // Check if content needs chunking (either total size or individual line size)
    const needsChunking =
      content.length > MAX_BLOCK_CHARS * MAX_CHARS_TOLERANCE_FACTOR ||
      lines.some((line) => line.length > MAX_BLOCK_CHARS * MAX_CHARS_TOLERANCE_FACTOR)

    if (needsChunking) {
      // Apply chunking for large content or oversized lines
      const chunks = this._chunkTextByLines(lines, filePath, fileHash, type, seenSegmentHashes, startLine)
      // Preserve identifier in all chunks if provided
      if (identifier) {
        chunks.forEach((chunk) => {
          chunk.identifier = identifier
        })
      }
      return chunks
    }

    // Create a single block for normal-sized content with no oversized lines
    const endLine = startLine + lines.length - 1
    const contentPreview = content.slice(0, 100)
    const segmentHash = createHash("sha256")
      .update(`${filePath}-${startLine}-${endLine}-${content.length}-${contentPreview}`)
      .digest("hex")

    if (!seenSegmentHashes.has(segmentHash)) {
      seenSegmentHashes.add(segmentHash)
      return [
        {
          file_path: filePath,
          identifier,
          type,
          start_line: startLine,
          end_line: endLine,
          content,
          segmentHash,
          fileHash,
        },
      ]
    }

    return []
  }

  private parseMarkdownContent(
    filePath: string,
    content: string,
    fileHash: string,
    seenSegmentHashes: Set<string>,
  ): CodeBlock[] {
    const lines = content.split("\n")
    const markdownCaptures = parseMarkdown(content) || []

    if (markdownCaptures.length === 0) {
      // No headers found, process entire content
      return this.processMarkdownSection(lines, filePath, fileHash, "markdown_content", seenSegmentHashes, 1)
    }

    const results: CodeBlock[] = []
    let lastProcessedLine = 0

    // Process content before the first header
    if (markdownCaptures.length > 0) {
      const firstHeaderLine = markdownCaptures[0].node.startPosition.row
      if (firstHeaderLine > 0) {
        const preHeaderLines = lines.slice(0, firstHeaderLine)
        const preHeaderBlocks = this.processMarkdownSection(
          preHeaderLines,
          filePath,
          fileHash,
          "markdown_content",
          seenSegmentHashes,
          1,
        )
        results.push(...preHeaderBlocks)
      }
    }

    // Process markdown captures (headers and sections)
    for (let i = 0; i < markdownCaptures.length; i += 2) {
      const nameCapture = markdownCaptures[i]
      // Ensure we don't go out of bounds when accessing the next capture
      if (i + 1 >= markdownCaptures.length) break
      const definitionCapture = markdownCaptures[i + 1]

      if (!definitionCapture) continue

      const startLine = definitionCapture.node.startPosition.row + 1
      const endLine = definitionCapture.node.endPosition.row + 1
      const sectionLines = lines.slice(startLine - 1, endLine)

      // Extract header level for type classification
      const headerMatch = nameCapture.name.match(/\.h(\d)$/)
      const headerLevel = headerMatch ? parseInt(headerMatch[1]) : 1
      const headerText = nameCapture.node.text

      const sectionBlocks = this.processMarkdownSection(
        sectionLines,
        filePath,
        fileHash,
        `markdown_header_h${headerLevel}`,
        seenSegmentHashes,
        startLine,
        headerText,
      )
      results.push(...sectionBlocks)

      lastProcessedLine = endLine
    }

    // Process any remaining content after the last header section
    if (lastProcessedLine < lines.length) {
      const remainingLines = lines.slice(lastProcessedLine)
      const remainingBlocks = this.processMarkdownSection(
        remainingLines,
        filePath,
        fileHash,
        "markdown_content",
        seenSegmentHashes,
        lastProcessedLine + 1,
      )
      results.push(...remainingBlocks)
    }

    return results
  }
}

// Export a singleton instance for convenience
export const codeParser = new CodeParser()

function insideOwned(node: Node, owned: ReadonlySet<number>): boolean {
  for (let current: Node | null = node; current; current = current.parent) {
    if (owned.has(current.id)) return true
  }
  return false
}

function statementBoundaries(body: Node, startRow: number): ReadonlySet<number> {
  const boundaries = new Set<number>()
  let previous: Node | null = null
  for (const child of body.namedChildren) {
    if (!child) continue
    if (previous?.type !== "comment" && (!previous || previous.endPosition.row < child.startPosition.row)) {
      boundaries.add(child.startPosition.row - startRow)
    }
    previous = child
  }
  return boundaries
}

function functionComment(node: Node): string | undefined {
  const comment = node.previousNamedSibling
  if (!comment || comment.type !== "comment" || comment.endPosition.row + 1 < node.startPosition.row) return
  if (!/^(\/\*\*|\/\/\/)/.test(comment.text)) return
  return comment.text.slice(0, 320)
}

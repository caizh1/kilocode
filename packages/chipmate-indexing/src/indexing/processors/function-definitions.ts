import type { Node } from "web-tree-sitter"

const kinds = [
  "function_definition",
  "function_declaration",
  "generator_function_declaration",
  "function_item",
  "method",
  "method_definition",
  "method_declaration",
  "constructor_declaration",
  "local_function_statement",
  "arrow_function",
  "function_expression",
  "generator_function",
]

function declaratorName(node: Node): string | undefined {
  const child = node.childForFieldName("name") ?? node.childForFieldName("declarator")
  if (child) return declaratorName(child)
  if (
    /^(identifier|field_identifier|property_identifier|type_identifier|destructor_name|operator_name)$/.test(node.type)
  ) {
    return node.text
  }
  if (node.type === "parenthesized_declarator" || node.type === "attributed_declarator") {
    return node.firstNamedChild ? declaratorName(node.firstNamedChild) : undefined
  }
  return undefined
}

export function functions(root: Node, content: string, c: boolean) {
  return root.descendantsOfType(kinds).flatMap((node) => {
    if (!node) return []
    const body = node.childForFieldName("body")
    if (!body || body.isMissing) return []
    if (node.type === "arrow_function" || node.type === "function_expression" || node.type === "generator_function") {
      const parent = node.parent
      if (parent?.type !== "variable_declarator" || parent.childForFieldName("value")?.id !== node.id) return []
      return [{ node, body, leading: parent, name: declaratorName(parent) }]
    }
    const signature = node.childForFieldName("declarator")
    const previous = node.previousNamedSibling
    // 带 __init 等修饰的 C 函数可能被拆成一条缺分号的声明和一个函数节点。
    const leading =
      c &&
      previous?.type === "declaration" &&
      previous.hasError &&
      previous.endPosition.row === node.startPosition.row &&
      !content.slice(previous.endIndex, node.startIndex).trim()
        ? previous
        : node
    const name =
      leading !== node && signature?.type === "parenthesized_declarator"
        ? node.childForFieldName("type")?.text
        : declaratorName(node)
    return [{ node, body, name, leading }]
  })
}

export function signatureName(node: Node) {
  return declaratorName(node)
}

export function trivialBody(node: Node): boolean {
  return /^(?:return\s+(?:false|true|null|nullptr|None|0|-1|1);?|pass)?$/.test(
    node.text
      .trim()
      .replace(/^\{\s*|\s*\}$/g, "")
      .trim(),
  )
}

import { mkdir } from "node:fs/promises"
import {
  COLLEAGUE_COMMAND,
  COLLEAGUE_UNREAD_CONTEXT,
  COLLEAGUE_UNREAD_OVERFLOW,
} from "../src/shared/colleague-messaging"

const root = new URL("../", import.meta.url)
const directory = "assets/colleague-unread"
const check = process.argv.includes("--check")
const states = Array.from({ length: COLLEAGUE_UNREAD_OVERFLOW }, (_, i) => {
  const count = i + 1
  const label = count === COLLEAGUE_UNREAD_OVERFLOW ? "99+" : String(count)
  const index = String(count).padStart(3, "0")
  return { count, label, index, command: `${COLLEAGUE_COMMAND}.unread${count}` }
})

const path = (index: string, theme: string) => `${directory}/badge-${index}-${theme}.svg`
const when = (count: number) =>
  `view == chipmate.v2.SidebarProvider && ${COLLEAGUE_UNREAD_CONTEXT} == ${count}`

function art(label: string, stroke: string) {
  const width = [0, 9, 12, 15][label.length]
  return `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 20 20">
  <path d="M3 5h9v7H7l-3 3v-3H2V6a1 1 0 0 1 1-1Zm9 3h5a1 1 0 0 1 1 1v7h-2v3l-3-3H8v-4" fill="none" stroke="${stroke}" stroke-width="1.3" stroke-linejoin="round"/>
  <rect x="${20 - width}" y="0" width="${width}" height="9.5" rx="4.75" fill="#005fa7"/>
  <text x="${20 - width / 2}" y="7.4" font-family="Arial,sans-serif" font-size="8" font-weight="700" text-anchor="middle" fill="#fff">${label}</text>
</svg>
`
}

async function sync(file: string, content: string) {
  const target = Bun.file(new URL(file, root))
  if (await target.exists() && await target.text() === content) return
  if (check) throw new Error(`私聊工具栏资源未同步：${file}`)
  await Bun.write(target, content)
}

const manifest = await Bun.file(new URL("package.json", root)).text()
const base = `"command": "${COLLEAGUE_COMMAND}",`
const commands = states.map(({ command, label, index }) => ({
  command, title: `私聊 · ${label} 条未读`,
  icon: { light: path(index, "light"), dark: path(index, "dark") },
}))
const palette = states.map(({ command }) => ({ command, when: "false" }))
const menus = states.map(({ command, count }) => ({ command, group: "navigation@1.5", when: when(count) }))
const variants = new RegExp(`^        \\{\\s*"command":\\s*"${COLLEAGUE_COMMAND.replaceAll(".", "\\.")}\\.unread\\d+".*\\},\\n`, "gmu")
const paletteStart = '      "commandPalette": [\n'
const commandEnd = '        "category": "ChipMate",\n        "icon": "$(comment-discussion)"\n      },\n'
const menuStart = `          ${base}\n          "group": "navigation@1.5",\n`
const menu = new RegExp(`${menuStart.replaceAll(".", "\\.")}[ ]+"when": "[^"]+"\\n        \\},\\n`, "u")
if (!manifest.includes(paletteStart) || !manifest.includes(commandEnd) || !menu.test(manifest))
  throw new Error("未找到私聊工具栏清单锚点")
const lines = (items: object[]) => items.map((item) => `        ${JSON.stringify(item)},\n`).join("")
const updated = manifest
  .replace(variants, "")
  .replace(paletteStart, paletteStart + lines(palette))
  .replace(commandEnd, () => commandEnd + lines(commands))
  .replace(
    menu,
    () => `${menuStart}          "when": "${when(0)}"\n        },\n${lines(menus)}`,
  )
JSON.parse(updated)
await sync("package.json", updated)

if (!check) await mkdir(new URL(directory, root), { recursive: true })
for (const { index, label } of states) {
  await sync(path(index, "light"), art(label, "#424242"))
  await sync(path(index, "dark"), art(label, "#dedede"))
}

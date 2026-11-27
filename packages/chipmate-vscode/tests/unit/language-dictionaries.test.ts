import { expect, test } from "bun:test"
import { chinese, english, loadDictionary } from "../../webview-ui/src/context/language-dictionaries"
import { dict as app } from "../../webview-ui/src/i18n/fr"
import { dict as ui } from "@chipmate/chipmate-ui/i18n/fr"
import { dict as chipmate } from "@chipmate/chipmate-i18n/fr"
import { dict as manager } from "../../webview-ui/agent-manager/i18n/fr"
import { dict as managerEnglish } from "../../webview-ui/agent-manager/i18n/en"
import { LOCALES } from "../../webview-ui/src/context/language-utils"

test("按需语言保留覆盖顺序、英文回退和设置双语检索", async () => {
  expect(await loadDictionary("en")).toBe(english)
  expect(await loadDictionary("zh")).toBe(chinese)
  const french = await loadDictionary("fr")
  expect(french).toEqual({ ...english, ...app, ...ui, ...chipmate, ...managerEnglish, ...manager })
  for (const locale of LOCALES) {
    const values = await loadDictionary(locale)
    expect(Object.keys(values).length).toBeGreaterThanOrEqual(Object.keys(english).length)
    expect(values["agentManager.local"]).toBeTruthy()
  }
})

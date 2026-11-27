import { dict as uiEn } from "@chipmate/chipmate-ui/i18n/en"
import { dict as appEn } from "../i18n/en"
import { dict as amEn } from "../../agent-manager/i18n/en"
import { dict as chipmateEn } from "@chipmate/chipmate-i18n/en"
import { dict as appZh } from "../i18n/zh"
import { dict as uiZh } from "@chipmate/chipmate-ui/i18n/zh"
import { dict as chipmateZh } from "@chipmate/chipmate-i18n/zh"
import { dict as amZh } from "../../agent-manager/i18n/zh"
import type { Locale } from "./language-utils"

export const english = { ...appEn, ...uiEn, ...chipmateEn, ...amEn }
export const chinese = { ...appEn, ...uiEn, ...chipmateEn, ...appZh, ...uiZh, ...chipmateZh, ...amEn, ...amZh }

// 只加载使用中的语言；保留原来的四层覆盖顺序与英文回退。
const loaders: Record<Exclude<Locale, "en" | "zh">, () => Promise<{ dict: Record<string, string> }[]>> = {
  zht: () => Promise.all([import("../i18n/zht"), import("@chipmate/chipmate-ui/i18n/zht"), import("@chipmate/chipmate-i18n/zht"), import("../../agent-manager/i18n/zht")]),
  ko: () => Promise.all([import("../i18n/ko"), import("@chipmate/chipmate-ui/i18n/ko"), import("@chipmate/chipmate-i18n/ko"), import("../../agent-manager/i18n/ko")]),
  de: () => Promise.all([import("../i18n/de"), import("@chipmate/chipmate-ui/i18n/de"), import("@chipmate/chipmate-i18n/de"), import("../../agent-manager/i18n/de")]),
  es: () => Promise.all([import("../i18n/es"), import("@chipmate/chipmate-ui/i18n/es"), import("@chipmate/chipmate-i18n/es"), import("../../agent-manager/i18n/es")]),
  fr: () => Promise.all([import("../i18n/fr"), import("@chipmate/chipmate-ui/i18n/fr"), import("@chipmate/chipmate-i18n/fr"), import("../../agent-manager/i18n/fr")]),
  da: () => Promise.all([import("../i18n/da"), import("@chipmate/chipmate-ui/i18n/da"), import("@chipmate/chipmate-i18n/da"), import("../../agent-manager/i18n/da")]),
  ja: () => Promise.all([import("../i18n/ja"), import("@chipmate/chipmate-ui/i18n/ja"), import("@chipmate/chipmate-i18n/ja"), import("../../agent-manager/i18n/ja")]),
  pl: () => Promise.all([import("../i18n/pl"), import("@chipmate/chipmate-ui/i18n/pl"), import("@chipmate/chipmate-i18n/pl"), import("../../agent-manager/i18n/pl")]),
  ru: () => Promise.all([import("../i18n/ru"), import("@chipmate/chipmate-ui/i18n/ru"), import("@chipmate/chipmate-i18n/ru"), import("../../agent-manager/i18n/ru")]),
  ar: () => Promise.all([import("../i18n/ar"), import("@chipmate/chipmate-ui/i18n/ar"), import("@chipmate/chipmate-i18n/ar"), import("../../agent-manager/i18n/ar")]),
  no: () => Promise.all([import("../i18n/no"), import("@chipmate/chipmate-ui/i18n/no"), import("@chipmate/chipmate-i18n/no"), import("../../agent-manager/i18n/no")]),
  br: () => Promise.all([import("../i18n/br"), import("@chipmate/chipmate-ui/i18n/br"), import("@chipmate/chipmate-i18n/br"), import("../../agent-manager/i18n/br")]),
  th: () => Promise.all([import("../i18n/th"), import("@chipmate/chipmate-ui/i18n/th"), import("@chipmate/chipmate-i18n/th"), import("../../agent-manager/i18n/th")]),
  bs: () => Promise.all([import("../i18n/bs"), import("@chipmate/chipmate-ui/i18n/bs"), import("@chipmate/chipmate-i18n/bs"), import("../../agent-manager/i18n/bs")]),
  tr: () => Promise.all([import("../i18n/tr"), import("@chipmate/chipmate-ui/i18n/tr"), import("@chipmate/chipmate-i18n/tr"), import("../../agent-manager/i18n/tr")]),
  nl: () => Promise.all([import("../i18n/nl"), import("@chipmate/chipmate-ui/i18n/nl"), import("@chipmate/chipmate-i18n/nl"), import("../../agent-manager/i18n/nl")]),
  uk: () => Promise.all([import("../i18n/uk"), import("@chipmate/chipmate-ui/i18n/uk"), import("@chipmate/chipmate-i18n/uk"), import("../../agent-manager/i18n/uk")]),
  it: () => Promise.all([import("../i18n/it"), import("@chipmate/chipmate-ui/i18n/it"), import("@chipmate/chipmate-i18n/it"), import("../../agent-manager/i18n/it")]),
}

export async function loadDictionary(locale: Locale): Promise<Record<string, string>> {
  if (locale === "en") return english
  if (locale === "zh") return chinese
  const [app, ui, chipmate, manager] = await loaders[locale]()
  return { ...appEn, ...uiEn, ...chipmateEn, ...app!.dict, ...ui!.dict, ...chipmate!.dict, ...amEn, ...manager!.dict }
}

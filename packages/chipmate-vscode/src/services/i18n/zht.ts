import { dict as autocompleteDict } from "./autocomplete/zht"

export { autocompleteDict }

export const dict = {
  "marketplace.skill.reloadAction": "重新載入工作區",
  "marketplace.skill.reloadWarning": "Skill 已寫入，但工作區尚未辨識。重新載入可能中斷該工作區正在執行的工作階段。",
  "marketplace.skill.reloadCancelled": "已取消重新載入，可在工作階段結束後重試。",
  ...autocompleteDict,
} as const

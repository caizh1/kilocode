import { dict as autocompleteDict } from "./autocomplete/zh"

export { autocompleteDict }

export const dict = {
  "attention.done": "ChipMate 本轮任务已完成。",
  "attention.question": "ChipMate 正在等待你回答问题。",
  "attention.permission": "ChipMate 正在等待你批准操作。",
  "attention.error": "ChipMate 任务遇到了错误。",
  "attention.default": "ChipMate 无法在当前窗口播放测试提示音。",
  "attention.subagent_done": "ChipMate 子任务已完成。",
  ...autocompleteDict,
} as const

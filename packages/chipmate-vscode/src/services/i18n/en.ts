import { dict as autocompleteDict } from "./autocomplete/en"

export { autocompleteDict }

export const dict = {
  "attention.done": "ChipMate finished this turn.",
  "attention.question": "ChipMate is waiting for your answer.",
  "attention.permission": "ChipMate needs your approval.",
  "attention.error": "A ChipMate task encountered an error.",
  "attention.default": "ChipMate could not play the test sound in this window.",
  "attention.subagent_done": "A ChipMate subagent finished its task.",
  ...autocompleteDict,
} as const

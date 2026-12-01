import { dict as autocompleteDict } from "./autocomplete/en"

export { autocompleteDict }

export const dict = {
  "marketplace.skill.reloadAction": "Reload workspace",
  "marketplace.skill.reloadWarning": "The Skill was saved, but this workspace has not detected it yet. Reloading may interrupt sessions running in this workspace.",
  "marketplace.skill.reloadCancelled": "Reload canceled. Try again after the sessions finish.",
  "attention.done": "ChipMate finished this turn.",
  "attention.question": "ChipMate is waiting for your answer.",
  "attention.permission": "ChipMate needs your approval.",
  "attention.error": "A ChipMate task encountered an error.",
  "attention.default": "ChipMate could not play the test sound in this window.",
  "attention.subagent_done": "A ChipMate subagent finished its task.",
  ...autocompleteDict,
} as const

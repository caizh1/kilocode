import * as vscode from "vscode"
import { COLLEAGUE_COMMAND, COLLEAGUE_UNREAD_CONTEXT, COLLEAGUE_UNREAD_OVERFLOW } from "../shared/colleague-messaging"

export function setColleagueToolbarUnread(value?: number) {
  const count = value === undefined ? undefined : Math.min(value, COLLEAGUE_UNREAD_OVERFLOW)
  void vscode.commands.executeCommand("setContext", COLLEAGUE_UNREAD_CONTEXT, count)
}

export function registerColleagueToolbar(open: () => void) {
  const commands = [vscode.commands.registerCommand(COLLEAGUE_COMMAND, open)]
  for (let value = 1; value <= COLLEAGUE_UNREAD_OVERFLOW; value++) {
    commands.push(vscode.commands.registerCommand(`${COLLEAGUE_COMMAND}.unread${value}`, open))
  }
  return commands
}

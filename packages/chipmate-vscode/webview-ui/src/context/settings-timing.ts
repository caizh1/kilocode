export function settingsOpenOperation() {
  const panel = (window as Window & {
    CHIPMATE_INITIAL_PANEL?: { view: string; operationId?: string }
  }).CHIPMATE_INITIAL_PANEL
  return panel?.view === "settings" ? panel.operationId : undefined
}

export const colleaguePrefix = "ses_colleague_"

export function colleagueSession(id: string) {
  return id.startsWith(colleaguePrefix)
}

export function importedColleagueMessage(row: { data: object }) {
  return "chipmateColleagueHistory" in row.data && row.data.chipmateColleagueHistory === true
}

import type { Binding, Feedback, FeedbackRef, Run, Snapshot } from "@opencode-ai/core/chipmate/pr-autopilot/types"
import { digest } from "./forge"

export function references(run: Pick<Run, "feedbackRefs" | "feedback" | "revision">): FeedbackRef[] {
  return run.feedbackRefs ?? (run.feedback ? [{ key: run.feedback, revision: run.revision }] : [])
}

export function feedback(snapshot: Snapshot, ref: FeedbackRef) {
  return snapshot.feedback.find((note) => note.key === ref.key && note.revision === ref.revision && !note.resolved)
}

export function pathsIn(text: string) {
  return [...text.slice(0, 6000).matchAll(/[\w./-]+\.[A-Za-z0-9]+/g)].map(([name]) => name.replace(/^\.\//, ""))
}

export function linesIn(text: string, file: string) {
  return [...text.matchAll(/([\w./-]+\.[A-Za-z0-9]+):(\d{1,7})(?!\d)/g)]
    .filter(([, name]) => name.replace(/^\.\//, "") === file)
    .map(([, , line]) => Number(line))
}

export function reviewWork(binding: Binding): Pick<Run, "kind" | "key" | "revision" | "feedbackRefs"> | undefined {
  const eligible = binding.snapshot.feedback.filter(
    (note) =>
      note.body.trim() &&
      !note.resolved &&
      note.authorID !== binding.snapshot.actorID &&
      binding.policy.reviewers.includes(note.author) &&
      !binding.processed.includes(note.revision) &&
      binding.runs.filter(
        (run) =>
          (run.status !== "cancelled" || (!!run.session && !run.decision)) &&
          references(run).some((ref) => ref.key === note.key && ref.revision === note.revision),
      ).length < 2,
  )
  const [first, ...rest] = eligible.sort((left, right) => left.key.localeCompare(right.key, "en", { numeric: true }))
  if (!first) return
  const group = [first, ...rest]
  const feedbackRefs = group.map(({ key, revision, comment, review }) => ({ key, revision, comment, review }))
  return {
    kind: "review",
    key: first.key,
    revision: group.length === 1 ? first.revision : digest(feedbackRefs),
    feedbackRefs,
  }
}

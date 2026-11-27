import { lazy, Suspense } from "solid-js"

const Markdown = lazy(async () => ({ default: (await import("@chipmate/chipmate-ui/markdown")).Markdown }))

export function DeferredMarkdown(props: { text: string }) {
  return <Suspense fallback={<p>{props.text}</p>}><Markdown text={props.text} /></Suspense>
}

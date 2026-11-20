import { Show } from "solid-js"
import { BasicTool } from "@chipmate/chipmate-ui/basic-tool"
import { Button } from "@chipmate/chipmate-ui/button"
import type { ToolProps } from "@chipmate/chipmate-ui/message-part"
import { getVSCodeAPI } from "../src/context/vscode"

export function PrToolCard(props: ToolProps) {
  return (
    <BasicTool
      {...props}
      icon="branch"
      defaultOpen
      trigger={{ title: props.input.action === "create" ? "创建 PR 并维护" : "接管 Gitea PR" }}
    >
      <Show when={props.status === "completed"} fallback={<p>{props.output}</p>}>
        <p>{String(props.metadata.url ?? "")}</p>
        <Button
          variant="secondary"
          onClick={() =>
            getVSCodeAPI().postMessage({
              type: "preparePrAutopilot",
              action: props.metadata.action,
              url: props.metadata.url,
              head: props.metadata.head,
              base: props.metadata.base,
              title: props.metadata.title,
              message: props.metadata.message,
              sessionID: props.metadata.session,
            })
          }
        >
          查看维护策略
        </Button>
      </Show>
    </BasicTool>
  )
}

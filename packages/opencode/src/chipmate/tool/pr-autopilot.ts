import { Effect, Schema } from "effect"
import { Tool } from "@/tool/tool"
import { isScheduledTurn } from "@/chipmate/scheduler/execution"
import { targetFromURL } from "@/chipmate/pr-autopilot/forge"

const Parameters = Schema.Struct({
  action: Schema.Literals(["bind", "create"]),
  url: Schema.String,
  head: Schema.optional(Schema.String),
  base: Schema.optional(Schema.String),
  title: Schema.optional(Schema.String),
})

export const PrAutopilotTool = Tool.define(
  "pr_autopilot",
  Effect.succeed({
    description:
      "为用户请求的 Gitea PR 创建或接管操作准备可点击的设置卡。用户在我的 PR 界面核对仓库和策略后提交。创建填写源分支、目标分支和标题，接管提供准确的 PR 链接。不要索取令牌。",
    parameters: Parameters,
    execute: (input: Schema.Schema.Type<typeof Parameters>, ctx: Tool.Context) =>
      Effect.sync(() => {
        if (isScheduledTurn(ctx.sessionID)) throw new Error("通用定时任务不能配置 PR 维护")
        targetFromURL(input.url, input.action === "create")
        if (input.action === "create" && (!input.head || !input.base || !input.title))
          throw new Error("创建 PR 需要标题、源分支和目标分支")
        return {
          title: input.action === "create" ? "创建 PR 并维护" : "接管 Gitea PR",
          metadata: {
            action: input.action,
            url: input.url,
            head: input.head,
            base: input.base,
            title: input.title,
            message: ctx.messageID,
            session: ctx.sessionID,
          },
          output: "已准备 PR 设置卡。请在页面确认仓库和维护策略后提交。",
        }
      }),
  }),
)

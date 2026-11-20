import { render } from "solid-js/web"
import "../../webview-ui/appearance"
import "@chipmate/chipmate-ui/styles"
import "../../webview-ui/src/styles/titanium-studio.css"
import { ScheduledTaskCard } from "../../webview-ui/scheduled-tasks/ScheduledTaskCard"
const task = {
  id: "schedule_card",
  name: "每日提交摘要",
  status: "enabled",
  nextAt: Date.parse("2026-11-16T01:00:00Z"),
  timezone: "Asia/Shanghai",
  schedule: { kind: "weekly", days: [1, 2, 3, 4, 5], time: "09:00" },
  sessionMode: "bound",
  sessionID: "session_bound",
  source: { sessionID: "session_bound", messageID: "message_source" },
  prompt: "检查 src 目录，排除 vendor，输出 Markdown 摘要。",
}
render(
  () => (
    <div class="chat-view" data-ui="qa-shell" style={{ padding: "24px", display: "grid", gap: "18px" }}>
      <ScheduledTaskCard
        tool="scheduled_task"
        input={{ action: "create" }}
        status="completed"
        metadata={{ result: task }}
      />
      <ScheduledTaskCard
        tool="scheduled_task"
        input={{ action: "pause" }}
        status="completed"
        metadata={{ result: { ...task, name: "测试结果汇总", status: "paused", nextAt: null } }}
      />
      <ScheduledTaskCard
        tool="scheduled_task"
        input={{ action: "create" }}
        status="error"
        output="请输入任务指令。"
        metadata={{}}
      />
      <ScheduledTaskCard
        tool="scheduled_task"
        input={{ action: "get" }}
        status="completed"
        metadata={{ result: { ...task, sessionMode: "new", sessionID: undefined } }}
      />
    </div>
  ),
  document.getElementById("root")!,
)

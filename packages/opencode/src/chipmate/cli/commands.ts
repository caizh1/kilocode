import type { Argv } from "yargs"
import { RunCommand } from "../../cli/cmd/run"
import { GenerateCommand } from "../../cli/cmd/generate"
import { ProvidersCommand } from "../../cli/cmd/providers"
import { AgentCommand } from "../../cli/cmd/agent"
import { UpgradeCommand } from "../../cli/cmd/upgrade"
import { UninstallCommand } from "../../cli/cmd/uninstall"
import { ModelsCommand } from "../../cli/cmd/models"
import { DebugCommand } from "../../cli/cmd/debug"
import { StatsCommand } from "../../cli/cmd/stats"
import { McpCommand } from "../../cli/cmd/mcp"
import { GithubCommand } from "../../cli/cmd/github"
import { ExportCommand } from "../../cli/cmd/export"
import { ImportCommand } from "../../cli/cmd/import"
import { AttachCommand } from "../../cli/cmd/attach"
import { TuiThreadCommand } from "../../cli/cmd/tui"
import { AcpCommand } from "../../cli/cmd/acp"
import { PrCommand } from "../../cli/cmd/pr"
import { SessionCommand } from "../../cli/cmd/session"
import { DbCommand } from "../../cli/cmd/db"
import { PluginCommand } from "../../cli/cmd/plug"
import { ServeCommand } from "../../cli/cmd/serve"

/** 非驻留命令按原顺序注册，服务入口不加载其依赖。 */
export function register<T>(cli: Argv<T>): Argv<T> {
  return cli
    .command(AcpCommand)
    .command(McpCommand)
    .command(TuiThreadCommand)
    .command(AttachCommand)
    .command(RunCommand)
    .command(GenerateCommand)
    .command(DebugCommand)
    .command(ProvidersCommand)
    .command(AgentCommand)
    .command(UpgradeCommand)
    .command(UninstallCommand)
    .command(ServeCommand)
    .command(ModelsCommand)
    .command(StatsCommand)
    .command(ExportCommand)
    .command(ImportCommand)
    .command(GithubCommand)
    .command(PrCommand)
    .command(SessionCommand)
    .command(PluginCommand)
    .command(DbCommand)
}

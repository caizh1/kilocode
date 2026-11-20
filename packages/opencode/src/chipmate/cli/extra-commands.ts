import type { Argv } from "yargs"
import { InstallationBuildKind } from "@opencode-ai/core/installation/version"
import { createHelpCommand } from "@/chipmate/help-command"
import { ChipMateConsoleCommand } from "@/chipmate/cli/cmd/console"
import { CloudCommand } from "@/chipmate/cli/cmd/cloud"
import { RollCallCommand } from "@/chipmate/cli/cmd/roll-call"
import { ProfileCommand } from "@/chipmate/cli/cmd/profile"
import { DaemonCommand } from "@/chipmate/cli/cmd/daemon"
import { DevSetupCommand, DevAliasCommand } from "@/chipmate/cli/dev-setup"
import { RemoteCommand } from "@/cli/cmd/remote"
import { ConfigCommand as ConfigCLICommand } from "@/cli/cmd/config"
import { HistoryCommand } from "@/chipmate/cli/cmd/history"
import {
  StorageCommand,
  StorageMigrateCommand,
  StorageLegacyCommand,
  StorageAuditCommand,
  StorageStatusCommand,
} from "@/chipmate/cli/cmd/storage"

/** 保留完整 ChipMate 命令及帮助注册，仅在非服务入口加载。 */
export function register<T>(cli: Argv<T>): Argv<T> {
  cli
    .command(ChipMateConsoleCommand)
    .command(CloudCommand)
    .command(RollCallCommand)
    .command(ProfileCommand)
    .command(RemoteCommand)
    .command(DaemonCommand)
    .command(HistoryCommand)
    .command(StorageCommand)
    .command(StorageMigrateCommand)
    .command(StorageLegacyCommand)
    .command(StorageAuditCommand)
    .command(StorageStatusCommand)
    .command(ConfigCLICommand)
  if (InstallationBuildKind !== "release") cli.command(DevSetupCommand).command(DevAliasCommand)
  // Safe self-reference: `cli` is a typed parameter and yargs `.command()` returns the same
  // instance, so the help command can resolve the fully-built root at handler time. This also
  // sidesteps the self-referential type error the old inline registration hit in index.ts.
  cli.command(createHelpCommand(() => cli))
  return cli
}

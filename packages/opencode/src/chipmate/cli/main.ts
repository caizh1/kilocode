import yargs from "yargs"
import { hideBin } from "yargs/helpers"
// chipmate_change - upstream account console intentionally omitted; ChipMateCli registers `chipmate console` for local settings
import { UI } from "@/cli/ui"
import { InstallationVersion } from "@opencode-ai/core/installation/version"
import { FormatError } from "@/cli/error"
import { ServeCommand } from "@/cli/cmd/serve"
import { EOL } from "os"
// chipmate_change - upstream web command intentionally omitted; ChipMate does not ship an embedded web UI
import { errorMessage } from "@/util/error"
import { Heap } from "@/cli/heap"
import { ChipMateCli } from "@/chipmate/cli/setup" // chipmate_change
import * as Log from "@opencode-ai/core/util/log" // chipmate_change
import { ensureProcessMetadata } from "@opencode-ai/core/util/opencode-process" // chipmate_change

const args = hideBin(process.argv)
const metadata = ensureProcessMetadata("main") // chipmate_change - correlate logs across the CLI and TUI worker

if (await ChipMateCli.runner()) process.exit() // chipmate_change - run persistent process guardians before CLI bootstrap

function show(out: string) {
  const text = out.trimStart()
  if (!text.startsWith("opencode ")) {
    process.stderr.write(UI.logo() + EOL + EOL)
    process.stderr.write(text + EOL)
    return
  }
  process.stderr.write(out)
}

let cli = yargs(args) // chipmate_change
  .parserConfiguration({ "populate--": true })
  .scriptName("chipmate") // chipmate_change
  .wrap(100)
  .help("help", "show help")
  .alias("help", "h")
  .version("version", "show version number", InstallationVersion)
  .alias("version", "v")
  .option("print-logs", {
    describe: "print logs to stderr",
    type: "boolean",
  })
  .option("log-level", {
    describe: "log level",
    type: "string",
    choices: ["DEBUG", "INFO", "WARN", "ERROR"],
  })
  .option("pure", {
    describe: "run without external plugins",
    type: "boolean",
  })
  .middleware(async (opts) => {
    if (opts.printLogs) process.env.CHIPMATE_PRINT_LOGS = "1"
    if (opts.logLevel) process.env.CHIPMATE_LOG_LEVEL = opts.logLevel
    if (opts.pure) {
      process.env.CHIPMATE_PURE = "1"
    }

    Heap.start()

    process.env.AGENT = "1"
    process.env.OPENCODE = "1"
    process.env.CHIPMATE_PID = String(process.pid)
    await ChipMateCli.bootstrap(opts) // chipmate_change - env tagging, telemetry init, legacy JSON-to-SQLite migration, and auth migration
    // chipmate_change start - retain ChipMate process/run correlation metadata in startup logs
    Log.Default.info("opencode", {
      version: InstallationVersion,
      command: args[0] ?? "", // avoid persisting prompts, passwords, tokens, headers, or environment values
      process_role: metadata.processRole,
      run_id: metadata.runID,
    })
    // chipmate_change end
  })
  .usage("")
  .completion("completion", "generate shell completion script")

// chipmate_change start - 常驻服务只注册自身，其他入口与完整帮助仍使用原命令集合
cli = args[0] === "serve" ? cli.command(ServeCommand) : (await import("@/chipmate/cli/commands")).register(cli)
// chipmate_change end

// chipmate_change start - register ChipMate-specific commands after the upstream chain
cli = await ChipMateCli.register(cli, args)
cli = cli
  // chipmate_change end
  .fail((msg, err) => {
    if (
      msg?.startsWith("Unknown argument") ||
      msg?.startsWith("Not enough non-option arguments") ||
      msg?.startsWith("Invalid values:")
    ) {
      if (err) throw err
      cli.showHelp(show)
    }
    if (err) throw err
    process.exit(1)
  })
  .strict()

try {
  if (args.includes("-h") || args.includes("--help")) {
    await cli.parse(args, (err: Error | undefined, _argv: unknown, out: string) => {
      if (err) throw err
      if (!out) return
      show(out)
    })
  } else {
    await cli.parse()
  }
} catch (e) {
  const formatted = FormatError(e)
  if (formatted) UI.error(formatted)
  if (formatted === undefined) {
    UI.error("Unexpected error" + EOL)
    process.stderr.write(errorMessage(e) + EOL)
  }
  process.exitCode = 1
} finally {
  await ChipMateCli.shutdown() // chipmate_change - telemetry/session-export shutdown + instance disposal

  // Some subprocesses don't react properly to SIGTERM and similar signals.
  // Most notably, some docker-container-based MCP servers don't handle such signals unless
  // run using `docker run --init`.
  // Explicitly exit to avoid any hanging subprocesses.
  process.exit()
}

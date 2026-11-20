import yargs from "yargs"
import { hideBin } from "yargs/helpers"
import {
  StorageCommand,
  StorageMigrateCommand,
  StorageLegacyCommand,
  StorageAuditCommand,
  StorageStatusCommand,
  StorageRegisterCommand,
  StorageRequestCommand,
  StorageControlCommand,
} from "./cmd/storage"

try {
  await yargs(hideBin(process.argv))
    .scriptName("chipmate")
    .command(StorageCommand)
    .command(StorageMigrateCommand)
    .command(StorageLegacyCommand)
    .command(StorageAuditCommand)
    .command(StorageStatusCommand)
    .command(StorageRegisterCommand)
    .command(StorageRequestCommand)
    .command(StorageControlCommand)
    .strict()
    .demandCommand()
    .help()
    .parseAsync()
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : "存储命令执行失败"}\n`)
  process.exitCode = 1
}

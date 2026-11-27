// chipmate_change - 存储命令在业务模块导入前执行，诊断不创建业务目录。
const command = process.argv[2] ?? ""
// chipmate_change start
if (command === "skill-recover-legacy-windows") {
  await import("./chipmate/cli/skill-recovery-entry")
} else if (command.startsWith("storage-")) {
  // chipmate_change end
  await import("./chipmate/cli/storage-entry")
} else {
  const { admitStorageRuntime } = await import("@opencode-ai/core/chipmate/storage-migration/admission")
  await admitStorageRuntime()
  await import("./chipmate/cli/main")
}

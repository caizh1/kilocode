import fs from "node:fs/promises"
import path from "node:path"
import { MarketplaceInstaller } from "../../src/services/marketplace/installer"
import { MarketplacePaths } from "../../src/services/marketplace/paths"

const profile = process.env.CHIPMATE_TEST_SKILL_PROFILE!
const project = process.env.CHIPMATE_TEST_SKILL_PROJECT!
const item = JSON.parse(process.env.CHIPMATE_TEST_SKILL_ARCHIVE!)
const installer = new MarketplaceInstaller(new MarketplacePaths(path.join(profile, "config")), {
  rename: async (from, to) => {
    await fs.rename(from, to)
    if (!path.basename(to).startsWith(".backup-")) return
    process.stdout.write("已移走旧版\n")
    await Bun.sleep(30_000)
    throw new Error("测试进程应在此之前被终止")
  },
})
await installer.installVerifiedSkill(item, "project", project)

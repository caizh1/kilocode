import { expect, test } from "@playwright/test"

for (const [scope, label] of [["project", "项目"], ["global", "全局"]]) {
  test(`收到其他仓库的忙碌状态后，安装${label} Skill 只需一次点击`, async ({ page }) => {
    const requests: string[] = []
    await page.exposeFunction("recordInstall", (target: string) => requests.push(target))
    await page.addInitScript(() => {
      Object.assign(window, {
        acquireVsCodeApi: () => ({
          getState() {},
          setState() {},
          postMessage(message: { type: string; mpInstallOptions?: { target: string } }) {
            if (message.type === "installMarketplaceItem" && message.mpInstallOptions) {
              void (window as Window & { recordInstall(target: string): Promise<void> }).recordInstall(message.mpInstallOptions.target)
            }
          },
        }),
      })
    })
    await page.goto("/iframe.html?id=marketplace--install-skill-modal&viewMode=story")
    const install = page.getByRole("button", { name: "安装", exact: true })
    await expect(install).toBeEnabled()
    await page.evaluate(() => {
      window.dispatchEvent(new MessageEvent("message", { data: { type: "workspaceDirectoryChanged", directory: "/repo-a" } }))
      window.dispatchEvent(new MessageEvent("message", { data: { type: "sessionStatus", sessionID: "repo-b-session", status: "busy" } }))
    })
    await page.getByText(label, { exact: true }).click()
    await install.click()
    await expect.poll(() => requests).toEqual([scope])
    await expect(page.getByText("一个会话正在运行，将被中断")).toHaveCount(0)
  })
}

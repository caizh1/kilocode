import { expect, test } from "@playwright/test"

const story = "/iframe.html?id=labs-tool-call-lab--working-indicator-zh&viewMode=story"

test("档位切换经过中间位置，滑钮和色带同步，拖动时跟手", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" })
  await page.goto("/iframe.html?id=prompt-input--qwen-38-thinking-zh")
  await page.evaluate(() => document.body.setAttribute("data-vscode-theme-id", "验收主题"))
  await page.locator(".composer-model-trigger").click()
  const slider = page.getByRole("slider")
  const thumb = page.locator(".composer-range-thumb")
  function centerOf(el: Element) {
    const box = el.getBoundingClientRect()
    return box.left + box.width / 2
  }
  const center = () => thumb.evaluate(centerOf)
  const first = await page.locator(".composer-range-stops > span").first().evaluate(centerOf)
  const last = await center()
  const samples = thumb.evaluate(async el => {
    const result = []
    const fill = el.parentElement!.querySelector(".composer-range-fill")!
    const start = performance.now()
    do {
      const box = el.getBoundingClientRect()
      result.push({ center: box.left + box.width / 2, edge: fill.getBoundingClientRect().right })
      await new Promise(requestAnimationFrame)
    } while (performance.now() - start < 500)
    return result
  })
  await slider.press("Home")
  await expect(slider).toHaveValue("0")
  const frames = await samples
  const intermediate = frames.filter(frame => frame.center > first + 2 && frame.center < last - 2)
  expect(intermediate.length).toBeGreaterThan(1)
  expect(frames.every(frame => Math.abs(frame.center - frame.edge) < 1)).toBe(true)
  expect(Math.abs(await center() - first)).toBeLessThan(1)

  const box = (await thumb.boundingBox())!
  const y = box.y + box.height / 2
  const midway = first + (last - first) * 0.43
  await page.mouse.move(first, y)
  await page.mouse.down()
  await page.mouse.move(midway, y, { steps: 5 })
  expect(Math.abs(await center() - midway)).toBeLessThan(2)
  await page.mouse.up()
  await expect(slider).toHaveValue("1")
  await expect.poll(async () => Math.abs(await center() - (first + (last - first) / 3))).toBeLessThan(1)

  await page.evaluate(() => document.body.classList.add("vscode-reduce-motion"))
  await page.mouse.click(last, y)
  await expect(slider).toHaveValue("3")
  expect(Math.abs(await center() - last)).toBeLessThan(1)
})

test("推理色带中的气泡向左移动，并遵循 VS Code 减少动态效果设置", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" })
  await page.goto("/iframe.html?id=prompt-input--qwen-38-thinking-zh", { waitUntil: "load" })
  await page.locator(".composer-model-trigger").click()
  const slider = page.getByRole("slider")
  const fill = page.locator(".composer-range-fill")
  const animation = () => fill.evaluate((el) => getComputedStyle(el, "::before").animationName)
  const offset = () => fill.evaluate((el) => new DOMMatrix(getComputedStyle(el, "::before").transform).m41)

  await page.evaluate(() => document.body.removeAttribute("data-vscode-theme-id"))
  await expect.poll(animation).toBe("none")
  await page.evaluate(() => document.body.setAttribute("data-vscode-theme-id", "验收主题"))
  await expect.poll(animation).toBe("composer-bubbles-left")
  const start = await offset()
  const frame = await slider.screenshot({ animations: "allow" })
  await expect.poll(offset).toBeLessThan(start - 2)
  expect((await slider.screenshot({ animations: "allow" })).equals(frame)).toBe(false)

  await slider.press("Home")
  await expect.poll(animation).toBe("none")
  await slider.press("End")
  await expect.poll(animation).toBe("composer-bubbles-left")
  await page.evaluate(() => document.body.classList.add("vscode-reduce-motion"))
  await expect.poll(animation).toBe("none")
  const still = await slider.screenshot({ animations: "allow" })
  expect((await slider.screenshot({ animations: "allow" })).equals(still)).toBe(true)
})

test("VS Code motion setting overrides the raw operating-system preference", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" })
  await page.goto(story, { waitUntil: "load" })

  const spinner = page.locator('.working-indicator [data-component="spinner"]').first()
  await expect(spinner).toHaveAttribute("data-spinner-variant", "reduced")

  const probe = page.locator('[data-motion-probe="true"]')
  await page.evaluate(() => {
    const shell = document.createElement("div")
    shell.className = "chat-view"
    shell.dataset.ui = "qa-shell"
    const root = document.createElement("span")
    root.dataset.component = "spinner"
    root.dataset.spinnerVariant = "orbital"
    root.dataset.motionProbe = "true"
    const motion = document.createElement("span")
    motion.dataset.slot = "spinner-motion"
    const signal = document.createElement("span")
    signal.dataset.motion = "signal"
    const capsule = document.createElement("img")
    capsule.dataset.layer = "capsule"
    capsule.dataset.index = "2"
    capsule.alt = ""
    signal.append(capsule)
    motion.append(signal)
    root.append(motion)
    shell.append(root)
    document.body.append(shell)
  })
  const capsule = probe.locator('[data-layer="capsule"]')
  await expect(probe.locator('[data-slot="spinner-motion"]')).toHaveCSS("display", "none")
  await expect(capsule).toHaveCSS("animation-duration", "1e-05s")
  await expect(capsule).toHaveCSS("animation-iteration-count", "1")

  await page.evaluate(() => document.body.setAttribute("data-vscode-theme-id", "Default Dark Modern"))
  await expect(spinner).not.toHaveAttribute("data-spinner-variant", "reduced")
  await expect(probe.locator('[data-slot="spinner-motion"]')).toHaveCSS("display", "grid")
  await expect(capsule).toHaveCSS("animation-duration", "1.2s")
  await expect(capsule).toHaveCSS("animation-iteration-count", "infinite")
  const firstTransform = await capsule.evaluate((element) => getComputedStyle(element).transform)
  await page.waitForTimeout(120)
  const secondTransform = await capsule.evaluate((element) => getComputedStyle(element).transform)
  expect(secondTransform).not.toBe(firstTransform)

  await page.evaluate(() => document.body.classList.add("vscode-reduce-motion"))
  await expect(spinner).toHaveAttribute("data-spinner-variant", "reduced")
  await expect(probe.locator('[data-slot="spinner-motion"]')).toHaveCSS("display", "none")
  await expect(capsule).toHaveCSS("animation-duration", "1e-05s")
  await expect(capsule).toHaveCSS("animation-iteration-count", "1")

  await page.evaluate(() => document.body.classList.remove("vscode-reduce-motion"))
  await expect(spinner).not.toHaveAttribute("data-spinner-variant", "reduced")
  await expect(probe.locator('[data-slot="spinner-motion"]')).toHaveCSS("display", "grid")
  await expect(capsule).toHaveCSS("animation-duration", "1.2s")
  await expect(capsule).toHaveCSS("animation-iteration-count", "infinite")
})

test("伸缩记录栏遵循 VS Code 动效设置", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" })
  await page.goto("/iframe.html?id=chat-按需修改记录--running&viewMode=story")
  const drawer = page.locator('[data-slot="turn-changes-drawer"]')
  await expect(drawer).toHaveCSS("transition-duration", "1e-05s")
  await page.evaluate(() => document.body.setAttribute("data-vscode-theme-id", "Default Dark Modern"))
  await expect(drawer).toHaveCSS("transition-duration", "0.15s, 0.15s")
  await page.evaluate(() => document.body.classList.add("vscode-reduce-motion"))
  await expect(drawer).toHaveCSS("transition-duration", "1e-05s")
})

for (const skin of ["default", "night-city"]) {
  test(`完整聊天状态动画遵循 VS Code 设置并实际变化 ${skin}`, async ({ page }) => {
    await page.emulateMedia({ reducedMotion: "reduce" })
    await page.goto(`/iframe.html?id=chat-按需修改记录--running&globals=skin:${skin}`)
    const spinner = page.locator('.working-indicator > [data-component="spinner"]')
    await expect(spinner).toBeVisible()
    await expect(spinner).toHaveAttribute("data-spinner-variant", "reduced")
    await page.evaluate(() => document.body.setAttribute("data-vscode-theme-id", "验收主题"))
    await expect(spinner).not.toHaveAttribute("data-spinner-variant", "reduced")
    // Storybook 未注入动画资源目录，验证生产组件实际采用的系统动画降级路径。
    const motion = spinner.locator('rect[style*="infinite"]').first()
    await expect(motion).toHaveCSS("animation-iteration-count", "infinite")
    expect(await motion.evaluate((element) => parseFloat(getComputedStyle(element).animationDuration))).toBeGreaterThan(
      0.1,
    )
    const first = await spinner.screenshot({ animations: "allow" })
    await expect.poll(async () => (await spinner.screenshot({ animations: "allow" })).equals(first)).toBe(false)
    await page.evaluate(() => document.body.classList.add("vscode-reduce-motion"))
    await expect(spinner).toHaveAttribute("data-spinner-variant", "reduced")
    await expect(motion).toHaveCSS("animation-duration", "1e-05s")
    await expect(motion).toHaveCSS("animation-iteration-count", "1")
    const still = await spinner.screenshot({ animations: "allow" })
    expect((await spinner.screenshot({ animations: "allow" })).equals(still)).toBe(true)
  })
}

test("登录页主视觉遵循 VS Code 动效设置", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" })
  await page.goto("/iframe.html?id=chipmate-enterprise-login--default&viewMode=story")
  const crystal = page.locator(".enterprise-login__crystal")
  await expect(crystal).toHaveCSS("animation-name", "none")

  await page.evaluate(() => document.body.setAttribute("data-vscode-theme-id", "验收主题"))
  await expect(crystal).toHaveCSS("animation-duration", "7s")
  await expect(crystal).toHaveCSS("animation-iteration-count", "infinite")
  const first = await crystal.evaluate((element) => getComputedStyle(element).transform)
  await expect.poll(() => crystal.evaluate((element) => getComputedStyle(element).transform)).not.toBe(first)

  await page.evaluate(() => document.body.classList.add("vscode-reduce-motion"))
  await expect(crystal).toHaveCSS("animation-name", "none")
  await expect(crystal).toHaveCSS("transform", "none")
})

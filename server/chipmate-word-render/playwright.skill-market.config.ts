import { defineConfig } from "@playwright/test"

const run = process.env.SKILL_MATRIX_RUN ?? new Date().toISOString().replaceAll(/[:.]/g, "-")

export default defineConfig({
  testDir: "./apps/web/e2e",
  testMatch: "skill-market-*.spec.ts",
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 60_000,
  reporter: [["list"], ["./scripts/market-browser-reporter.ts"], ["html", { open: "never", outputFolder: `.runtime/skill-market/runs/${run}/browser-report` }]],
  outputDir: `.runtime/skill-market/runs/${run}/browser-results`,
  use: { baseURL: "http://127.0.0.1:4175", viewport: { width: 1484, height: 1060 }, screenshot: "only-on-failure", trace: "retain-on-failure" },
  projects: [
    { name: "chrome", use: { browserName: "chromium", channel: "chrome" } },
    { name: "edge", use: { browserName: "chromium", channel: "msedge" } },
    { name: "firefox", use: { browserName: "firefox" } },
    { name: "webkit", use: { browserName: "webkit" } },
  ],
  webServer: [
    { command: "node --import tsx scripts/market-e2e-server.ts", url: "http://127.0.0.1:6123/api/v1/status", timeout: 30_000, reuseExistingServer: false },
    { command: "npm exec vite --workspace @chipmate/market-web -- --host 127.0.0.1 --port 4175 --strictPort", env: { MARKET_API_ORIGIN: "http://127.0.0.1:6123" }, url: "http://127.0.0.1:4175", timeout: 30_000, reuseExistingServer: false },
  ],
})

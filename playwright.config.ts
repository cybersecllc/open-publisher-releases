import { defineConfig, devices } from "@playwright/test";
import { pickE2ePort } from "./scripts/e2e-port.mjs";

// Two Windows runners share one host and both run this suite,
// so the dev-server port must be unique per run. A per-run port is not enough on Windows, though:
// the OS reserves ranges for system services (5357 is WSDAPI, and Hyper-V/WSL exclude blocks around
// 4900-5500), and binding one of those fails with EACCES before the server starts - the old
// `5178 + (GITHUB_RUN_ID % 200)` formula put every run inside that neighbourhood. CI therefore
// derives a high, uncommon base (18000) plus a per-run offset, bind-probes the candidate and steps
// on a refusal. Playwright evaluates this file again in every worker, so the chooser publishes its
// pick to a per-run memo file and the workers read it back: without that they re-probe the port
// their own run's server is holding, step to a free one, and page.goto a dead port (PR #109).
const { port: PORT } = pickE2ePort();
const BASE_URL = `http://127.0.0.1:${PORT}`;

export default defineConfig({
  testDir: "./tests/e2e",
  fullyParallel: false,
  // Cap Chromium concurrency on the shared 6-core CI rig so two overlapping runners do not spawn
  // 12 simultaneous headless browsers and thrash CPU/scheduler queues.
  workers: process.env.CI ? 3 : undefined,
  forbidOnly: !!process.env.CI,
  retries: 0,
  reporter: [["list"]],
  // Playwright's 30 s default test budget is the same 30 s as the suite's font-readiness ceiling in
  // `tests/e2e/helpers.ts`, so one cold-runner readiness wait could consume the whole test and fail
  // it as "Test timeout of 30000ms exceeded" before any assertion ran. The budget has to sit above
  // the ceiling it contains: 90 s = the 30 s ceiling + the work a test does once the editor is up.
  timeout: 90_000,
  use: {
    baseURL: BASE_URL,
    trace: "retain-on-failure",
  },
  // Display-scaling integrity (#654): the same focused spec runs at 125%, 150% and 200%
  // device-pixel ratios. Points are canonical, so stored geometry, guide/frame document
  // coordinates and exported PDF boxes must not move with the screen scale factor. The default
  // `chromium` project above still runs every spec (including this one at 1.0), and the port
  // chooser above is shared by all projects because Playwright starts one webServer per run.
  projects: [
    { name: "chromium", use: { ...devices["Desktop Chrome"] } },
    {
      name: "scaling-125",
      testMatch: /display-scaling\.spec\.ts/,
      use: { ...devices["Desktop Chrome"], deviceScaleFactor: 1.25 },
    },
    {
      name: "scaling-150",
      testMatch: /display-scaling\.spec\.ts/,
      use: { ...devices["Desktop Chrome"], deviceScaleFactor: 1.5 },
    },
    {
      name: "scaling-200",
      testMatch: /display-scaling\.spec\.ts/,
      use: { ...devices["Desktop Chrome"], deviceScaleFactor: 2 },
    },
  ],
  webServer: {
    // The wrapper re-probes the port immediately before spawning and the server keeps
    // --strictPort, so a lost race fails loudly on this port instead of drifting to one that
    // baseURL does not know about. The chooser is the only place allowed to step to another port.
    command: `node scripts/e2e-dev-server.mjs --port ${PORT}`,
    url: BASE_URL,
    reuseExistingServer: !process.env.CI,
    timeout: 120_000,
  },
});

import { spawn } from "node:child_process";
import process from "node:process";
import { verifyBindable } from "./e2e-port.mjs";

/**
 * Starts the web dev server on the port `playwright.config.ts` already chose and probed.
 *
 * The config's probe and this start are milliseconds apart, but not atomic: another listener can
 * take the port in between. Re-probe here, immediately before spawning, so a lost race fails with
 * one line naming the port and the reason instead of a bare vite `EACCES`/`EADDRINUSE` after the
 * webServer timeout. The server still runs with `--strictPort`: it may never silently drift to a
 * port the config's `baseURL` does not know about, and the chooser in `e2e-port.mjs` is the only
 * place that is allowed to step to the next candidate.
 */

const portIndex = process.argv.indexOf("--port");
const port = Number(portIndex === -1 ? NaN : process.argv[portIndex + 1]);

if (!Number.isInteger(port) || port <= 0 || port >= 65536) {
  console.error(`[e2e-port] e2e-dev-server needs --port <n>; got ${JSON.stringify(process.argv)}`);
  process.exit(1);
}

const probe = verifyBindable(port);
if (!probe.ok) {
  console.error(
    `[e2e-port] port ${port} is no longer bindable (${probe.error}) after the config probe; ` +
      `refusing to start with --strictPort. Rerun the job - the chooser will step to the next ` +
      `candidate and print it.`,
  );
  process.exit(1);
}

console.error(`[e2e-port] starting the dev server on 127.0.0.1:${port} (bind probe passed)`);

const viteArgs = [
  "--filter",
  "@opub/web",
  "dev",
  "--host",
  "127.0.0.1",
  "--port",
  String(port),
  "--strictPort",
];

// pnpm is a .cmd shim on Windows and node refuses to spawn one without a shell there. With
// `shell: true` the command must be one string: passing an args array alongside a shell is
// deprecated (DEP0190) and would be interpolated unescaped.
const child =
  process.platform === "win32"
    ? spawn(`pnpm ${viteArgs.join(" ")}`, { stdio: "inherit", shell: true })
    : spawn("pnpm", viteArgs, { stdio: "inherit" });

const shutdown = (signal) => {
  if (!child.killed) child.kill(signal);
};

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));

child.on("exit", (code, signal) => {
  if (signal) {
    console.error(`[e2e-port] dev server on ${port} killed by ${signal}`);
    process.exit(1);
  }
  process.exit(code ?? 1);
});

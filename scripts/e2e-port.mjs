import {
  closeSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";

/**
 * Dev-server port selection for the Playwright webServer.
 *
 * The port must be three things at once:
 *   1. unique per run, because both Windows runners share one
 *      host and run this suite concurrently (a fixed port collides with itself),
 *   2. outside every range Windows reserves for system services. Binding a reserved port fails
 *      with `EACCES` before the server ever starts: `5357` is WSDAPI (Web Services for Devices),
 *      and Hyper-V/WSL carve out dynamic exclusion blocks in the 4900-5500 neighbourhood, which is
 *      where the old `5178 + (GITHUB_RUN_ID % 200)` formula landed (PR #107 Windows job), and
 *   3. identical in every process that evaluates `playwright.config.ts`. Playwright loads the
 *      config in its main process *and again in each worker*, so a chooser that merely probes is
 *      not stable: the main process picks the free port and starts the server on it, then every
 *      worker re-evaluates, sees its own run's server holding that port (`EADDRINUSE`), steps to
 *      the next candidate, and tests `page.goto` a port nothing listens on. That is PR #109's
 *      failure: `[e2e-port] port 18537 chosen` beside
 *      `net::ERR_CONNECTION_REFUSED at http://127.0.0.1:18537/` for all 28 tests.
 *
 * So CI runs pick a high, uncommon base (18000) plus a per-run offset, probe the candidate with a
 * real bind, step to the next candidate when the bind is refused, and write the result to a
 * per-run memo file. The first evaluation decides; later evaluations (the workers) read the memo
 * and use the same port. Local runs keep 5178. `OPUB_E2E_PORT` overrides both.
 */

/** Local runs keep the historical port; `reuseExistingServer` makes a busy 5178 a reuse, not a fail. */
export const LOCAL_PORT = 5178;

/**
 * First port of the per-run block. Below the Windows dynamic/ephemeral start (49152) so the OS
 * never hands this port to an outbound socket, and far from the 4900-5500 service/Hyper-V zone.
 */
export const CI_BASE_PORT = 18000;

/** How many ports one run may walk before giving up (also the modulo span for the run offset). */
export const CI_PORT_SPAN = 1000;

/** Ports this project will never choose, whatever the offset computes to. */
const RESERVED_PORTS = new Set([
  5357, // WSDAPI, Windows Web Services for Devices - EACCES on bind (PR #107 Windows job).
]);

/** Windows starts handing out ephemeral ports here; a dev server must stay below it. */
const EPHEMERAL_START = 49152;

/** How long a worker waits for the main process's memo before deciding for itself. */
const MEMO_WAIT_MS = 20_000;

/** A lock older than this is presumed abandoned (its owner died before writing the memo). */
const LOCK_STALE_MS = 30_000;

/**
 * Runs in a child node process: bind the port for real, then close and exit 0. Any bind error
 * (EACCES for a reserved range, EADDRINUSE for a live listener) exits 2 with the error code on
 * stderr, which is the only reliable cross-platform way to ask "can I have this port?".
 */
const PROBE_SCRIPT = `
const net = require("node:net");
const port = Number(process.argv[1]);
const host = process.argv[2] || "127.0.0.1";
const server = net.createServer();
server.once("error", (err) => {
  process.stderr.write(String((err && err.code) || err));
  process.exit(2);
});
server.listen({ port, host, exclusive: true }, () => {
  server.close(() => process.exit(0));
});
`;

/**
 * Bind-probe a TCP port on the loopback interface.
 * @param {number} port
 * @param {string} [host]
 * @returns {{ ok: boolean, error?: string }}
 */
export function verifyBindable(port, host = "127.0.0.1") {
  const result = spawnSync(process.execPath, ["-e", PROBE_SCRIPT, String(port), host], {
    encoding: "utf8",
    timeout: 10_000,
    windowsHide: true,
  });
  if (result.status === 0) return { ok: true };
  const stderr = (result.stderr || "").trim();
  return { ok: false, error: stderr || `probe exited ${result.status ?? "by signal"}` };
}

/**
 * Is this port a legitimate candidate at all? Static guards catch the ranges we know about before
 * spending a bind probe on them.
 * @param {number} port
 */
function isCandidate(port) {
  if (!Number.isInteger(port) || port < 1024 || port >= EPHEMERAL_START) return false;
  if (RESERVED_PORTS.has(port)) return false;
  return true;
}

/**
 * Per-run files in the temp dir. The key carries the run *attempt* so a re-run of the same job
 * never inherits the previous attempt's port, and the run id so two concurrent runners on one host
 * never share one. `GITHUB_RUN_ID` is unset outside Actions, hence the `local` fallback.
 * @param {Record<string, string | undefined>} env
 */
function memoPaths(env) {
  const key = `${env.GITHUB_RUN_ID || "local"}-${env.GITHUB_RUN_ATTEMPT || "1"}-${env.GITHUB_JOB || "job"}`;
  const base = join(tmpdir(), `opub-e2e-port-${key}`);
  return { memo: `${base}.json`, lock: `${base}.lock` };
}

/**
 * @param {string} path
 * @returns {{ port: number, reason: string, skipped: string[] } | null}
 */
function readMemo(path) {
  let raw;
  try {
    raw = readFileSync(path, "utf8");
  } catch {
    return null;
  }
  try {
    const parsed = JSON.parse(raw);
    if (Number.isInteger(parsed?.port) && parsed.port > 0 && parsed.port < 65536) {
      return { port: parsed.port, reason: String(parsed.reason ?? "memo"), skipped: [] };
    }
  } catch {
    /* A half-written memo is no memo: fall through and let the owner rewrite it. */
  }
  return null;
}

/**
 * Write the memo atomically so a worker polling for it never reads a partial file.
 * @param {string} path
 * @param {string} body
 */
function writeMemo(path, body) {
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, body, "utf8");
  renameSync(temp, path);
}

/**
 * Take the single-writer lock. Returns false when another process already owns it and is still
 * alive; steals the lock when it is older than `LOCK_STALE_MS`, so a crashed owner cannot wedge
 * every later evaluation.
 * @param {string} path
 */
function acquireLock(path) {
  try {
    closeSync(openSync(path, "wx"));
    return true;
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
  }
  let age;
  try {
    age = Date.now() - statSync(path).mtimeMs;
  } catch {
    age = LOCK_STALE_MS + 1; // Vanished between the create failure and the stat: treat as stale.
  }
  if (age > LOCK_STALE_MS) {
    try {
      unlinkSync(path);
    } catch {
      /* Someone else stole it first; fall through and retry the exclusive create. */
    }
    try {
      closeSync(openSync(path, "wx"));
      return true;
    } catch {
      return false;
    }
  }
  return false;
}

/**
 * Block until the owner publishes the memo. Workers must not pick a port of their own: their
 * baseURL would then disagree with the running server, which is exactly the #109 regression.
 * @param {string} path
 */
function waitForMemo(path) {
  const deadline = Date.now() + MEMO_WAIT_MS;
  while (Date.now() < deadline) {
    const memo = readMemo(path);
    if (memo) return memo;
    // Synchronous sleep: any async work here would let the caller read the config early, and the
    // config load is single-threaded by contract. Atomics.wait needs no child process and no
    // async plumbing (setTimeout would return early and hand back the wrong port).
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
  }
  return null;
}

/**
 * Walk the per-run candidate block until a bind probe succeeds.
 * @param {number} runId
 * @param {(message: string) => void} log
 */
function selectPort(runId, log) {
  const start = CI_BASE_PORT + (runId % CI_PORT_SPAN);
  const skipped = [];

  for (let step = 0; step < 50; step += 1) {
    const port = CI_BASE_PORT + ((start - CI_BASE_PORT + step) % CI_PORT_SPAN);
    if (!isCandidate(port)) {
      skipped.push(`${port} (reserved/ephemeral range)`);
      log(`[e2e-port] skipping ${port} - statically reserved or above the ephemeral boundary`);
      continue;
    }
    const probe = verifyBindable(port);
    if (probe.ok) {
      const reason =
        `CI run ${runId || "unknown"}: ${CI_BASE_PORT} + ${runId % CI_PORT_SPAN} = ${start}, ` +
        `bind probe succeeded${skipped.length ? ` after skipping ${skipped.join(", ")}` : ""}`;
      log(`[e2e-port] port ${port} chosen - ${reason}`);
      return { port, reason, skipped };
    }
    skipped.push(`${port} (${probe.error})`);
    log(`[e2e-port] skipping ${port} - bind probe failed: ${probe.error}`);
  }

  throw new Error(
    `[e2e-port] no bindable dev-server port in ${CI_BASE_PORT}-${CI_BASE_PORT + CI_PORT_SPAN - 1} ` +
      `after 50 candidates; skipped: ${skipped.join(", ")}`,
  );
}

/**
 * Choose the dev-server port once per run, memoized across the processes that load the config.
 *
 * @param {{
 *   env?: Record<string, string | undefined>,
 *   log?: (message: string) => void,
 * }} [options]
 * @returns {{ port: number, reason: string, skipped: string[] }}
 */
export function pickE2ePort({ env = process.env, log = (message) => console.error(message) } = {}) {
  const override = Number(env.OPUB_E2E_PORT ?? 0);
  if (Number.isInteger(override) && override > 0 && override < 65536) {
    const probe = verifyBindable(override);
    const reason = `OPUB_E2E_PORT override${probe.ok ? "" : ` (NOT bindable: ${probe.error})`}`;
    log(`[e2e-port] port ${override} chosen - ${reason}`);
    return { port: override, reason, skipped: [] };
  }

  if (!env.CI) {
    const reason = `local run, fixed ${LOCAL_PORT} (reuseExistingServer handles a busy port)`;
    log(`[e2e-port] port ${LOCAL_PORT} chosen - ${reason}`);
    return { port: LOCAL_PORT, reason, skipped: [] };
  }

  const runId = Number(env.GITHUB_RUN_ID ?? 0) || 0;
  const { memo, lock } = memoPaths(env);

  // Fast path: the main process already decided for this run, so reuse its port verbatim. Never
  // re-probe here - the running server is supposed to be holding it, so a probe would fail and
  // start the drift that broke #109.
  const existing = readMemo(memo);
  if (existing) {
    const reason = `${existing.reason} (memo ${memo}, reused by this process)`;
    log(`[e2e-port] port ${existing.port} chosen - ${reason}`);
    return { port: existing.port, reason, skipped: [] };
  }

  if (!acquireLock(lock)) {
    log(`[e2e-port] another process owns ${lock}; waiting up to ${MEMO_WAIT_MS} ms for its choice`);
    const published = waitForMemo(memo);
    if (published) {
      const reason = `${published.reason} (memo ${memo}, waited for the owner)`;
      log(`[e2e-port] port ${published.port} chosen - ${reason}`);
      return { port: published.port, reason, skipped: [] };
    }
    log(`[e2e-port] memo never appeared; this process will choose and publish its own port`);
  }

  const chosen = selectPort(runId, log);
  writeMemo(memo, JSON.stringify({ port: chosen.port, reason: chosen.reason }));
  log(`[e2e-port] published port ${chosen.port} to ${memo}`);
  return chosen;
}

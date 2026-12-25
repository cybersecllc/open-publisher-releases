import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

import { describe, expect, it } from "vitest";

/**
 * `apps/desktop/frontend/bridge.js` is a webview script, not a module, so the scheduling policy
 * is exercised the same way `tests/desktop-bridge.test.ts` exercises the rest of the bridge: run
 * the real file in a `vm` context with a fake clock, fake timers and a stub Tauri IPC.
 *
 * The decision itself is a pure function (`shouldCheckUpdate`), so the policy assertions do not
 * touch timers at all; the second block drives the timer/focus wiring the policy feeds.
 */

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const bridgePath = path.join(root, "apps", "desktop", "frontend", "bridge.js");

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
/** Fixed launch instant so no assertion depends on the wall clock. */
const BOOT = Date.UTC(2026, 0, 15, 9, 0, 0);

interface Timer {
  id: number;
  delay: number;
  run: () => void;
}

interface Harness {
  /** Evaluates an expression inside the same global scope the bridge ran in. */
  evaluate: <T = unknown>(expression: string) => T;
  /** Dispatches a `window` event, e.g. `focus`. */
  emit: (type: string) => void;
  timers: Timer[];
  invokes: { command: string }[];
  events: { type: string; detail?: { version?: string } }[];
  setClock: (at: number) => void;
  /** Runs the timer arms that the fake clock has "reached". */
  advanceTo: (at: number) => Promise<void>;
  flush: () => Promise<void>;
}

async function loadBridge(
  answers: Record<string, unknown> = {},
  { clock = BOOT, storage = new Map<string, string>() } = {},
): Promise<Harness> {
  const source = await readFile(bridgePath, "utf8");
  const invokes: { command: string }[] = [];
  const events: Harness["events"] = [];
  const timers: Timer[] = [];
  const listeners = new Map<string, ((event?: unknown) => void)[]>();
  let now = clock;
  let nextTimerId = 1;

  class FakeDate {
    static now() {
      return now;
    }
  }

  const localStorageStub = {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => {
      storage.set(key, value);
    },
  };

  const windowStub: Record<string, unknown> = {
    Date: FakeDate,
    setTimeout: (run: () => void, delay: number) => {
      const id = nextTimerId++;
      timers.push({ id, delay, run });
      return id;
    },
    clearTimeout: (id: number) => {
      const index = timers.findIndex((timer) => timer.id === id);
      if (index >= 0) timers.splice(index, 1);
    },
    addEventListener: (type: string, handler: (event?: unknown) => void) => {
      listeners.set(type, [...(listeners.get(type) ?? []), handler]);
    },
    dispatchEvent: (event: { type: string; detail?: { version?: string } }) => {
      events.push({ type: event.type, detail: event.detail });
      return true;
    },
    localStorage: localStorageStub,
    CustomEvent: class {
      type: string;
      detail: unknown;

      constructor(type: string, init?: { detail?: unknown }) {
        this.type = type;
        this.detail = init?.detail;
      }
    },
  };

  const documentStub = {
    createElement: () => ({ style: { cssText: "" }, textContent: "", remove: () => {} }),
    body: { appendChild: () => {} },
  };
  windowStub.document = documentStub;

  windowStub.__TAURI__ = {
    core: {
      invoke: async (command: string) => {
        invokes.push({ command });
        return answers[command];
      },
    },
    event: { listen: async () => () => {} },
  };

  const context = vm.createContext({
    window: windowStub,
    document: documentStub,
    console,
    Date: FakeDate,
    Promise,
    Number,
    Set,
    Uint8Array,
    ArrayBuffer,
  });
  vm.runInContext(source, context, { filename: "bridge.js" });

  const flush = async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 0));
  };
  // Let `boot()` reach the watcher before any assertion looks at the timers.
  await flush();

  return {
    evaluate: <T>(expression: string) => vm.runInContext(expression, context) as T,
    emit: (type: string) => {
      for (const handler of listeners.get(type) ?? []) handler({ type });
    },
    timers,
    invokes,
    events,
    setClock: (at: number) => {
      now = at;
    },
    advanceTo: async (at: number) => {
      now = at;
      const due = [...timers].sort((a, b) => a.id - b.id);
      timers.length = 0;
      for (const timer of due) timer.run();
      await flush();
    },
    flush,
  };
}

/** Calls the bridge's own policy function from inside the vm global scope. */
function policy(
  harness: Harness,
  lastCheckAt: number | null,
  now: number,
  options: { bootedAt?: number; enabled?: boolean; reason?: string } = {},
): boolean {
  const args = JSON.stringify({ lastCheckAt, now, options });
  return harness.evaluate<boolean>(
    `shouldCheckUpdate(${args}.lastCheckAt, ${args}.now, ${args}.options)`,
  );
}

describe("update re-check policy: 24 h interval and a debounced focus path", () => {
  it("fires the periodic check 24 h after launch", async () => {
    const harness = await loadBridge();
    expect(policy(harness, BOOT, BOOT + DAY, { bootedAt: BOOT })).toBe(true);
    // No recorded check yet: the anchor is launch time, so a day after boot is still due.
    expect(policy(harness, null, BOOT + DAY, { bootedAt: BOOT })).toBe(true);
  });

  it("does not fire the periodic check at 23 h", async () => {
    const harness = await loadBridge();
    expect(policy(harness, BOOT, BOOT + 23 * HOUR, { bootedAt: BOOT })).toBe(false);
    // Still false one millisecond before the day is up: no eager off-by-one.
    expect(policy(harness, BOOT, BOOT + DAY - 1, { bootedAt: BOOT })).toBe(false);
  });

  it("lets a focus re-check through once the 1 h floor has passed", async () => {
    const harness = await loadBridge();
    expect(policy(harness, BOOT, BOOT + HOUR, { bootedAt: BOOT, reason: "focus" })).toBe(true);
    expect(policy(harness, BOOT, BOOT + 5 * HOUR, { bootedAt: BOOT, reason: "focus" })).toBe(true);
  });

  it("refuses a focus re-check inside the 1 h floor", async () => {
    const harness = await loadBridge();
    // A focus burst right after launch must not turn into a request per window switch.
    expect(policy(harness, BOOT, BOOT + 1, { bootedAt: BOOT, reason: "focus" })).toBe(false);
    expect(policy(harness, BOOT, BOOT + HOUR - 1, { bootedAt: BOOT, reason: "focus" })).toBe(false);
  });

  it("is disabled entirely when the user has opted out", async () => {
    const harness = await loadBridge();
    expect(policy(harness, BOOT, BOOT + DAY, { bootedAt: BOOT, enabled: false })).toBe(false);
    expect(
      policy(harness, BOOT, BOOT + 10 * DAY, { bootedAt: BOOT, enabled: false, reason: "focus" }),
    ).toBe(false);
  });
});

describe("bridge.js keeps checking while the app stays open", () => {
  it("arms a 24 h timer at boot and re-arms it after each check", async () => {
    const harness = await loadBridge({ check_for_updates: null });
    expect(harness.timers).toHaveLength(1);
    expect(harness.timers[0]!.delay).toBe(DAY);

    await harness.advanceTo(BOOT + DAY);
    const checks = harness.invokes.filter((call) => call.command === "check_for_updates");
    expect(checks, "the 24 h timer must run one check").toHaveLength(2);
    // A chain, not an interval: the next check is armed only after this one settles.
    expect(harness.timers).toHaveLength(1);
    expect(harness.timers[0]!.delay).toBe(DAY);
  });

  it("re-checks on focus only when the hour floor has passed", async () => {
    const harness = await loadBridge({ check_for_updates: null });
    const checks = () => harness.invokes.filter((call) => call.command === "check_for_updates");

    harness.setClock(BOOT + 5 * 60 * 1000);
    harness.emit("focus");
    await harness.flush();
    expect(checks(), "a focus 5 minutes after boot must not hit the endpoint").toHaveLength(1);

    harness.setClock(BOOT + 2 * HOUR);
    harness.emit("focus");
    await harness.flush();
    expect(checks()).toHaveLength(2);
  });

  it("stops the timer and ignores focus when the user opts out", async () => {
    const harness = await loadBridge({ check_for_updates: null });
    expect(harness.timers).toHaveLength(1);

    harness.evaluate("window.opubDesktop.updates.setEnabled(false)");
    expect(harness.timers, "opting out must clear the armed timer").toHaveLength(0);

    harness.setClock(BOOT + 3 * HOUR);
    harness.emit("focus");
    await harness.flush();
    expect(harness.invokes.filter((call) => call.command === "check_for_updates")).toHaveLength(1);
  });

  it("does not re-announce a version already showing or dismissed", async () => {
    const harness = await loadBridge({
      check_for_updates: { version: "0.2.0", current_version: "0.1.0", notes: "" },
    });
    const announced = () =>
      harness.events.filter((event) => event.type === "opub:update-available");
    expect(announced()).toHaveLength(1);

    // Re-check finds the same release: still on screen, so stay quiet.
    await harness.advanceTo(BOOT + DAY);
    expect(announced()).toHaveLength(1);

    // The user dismissed it: a later check must not bring the prompt back.
    harness.evaluate('window.opubDesktop.updates.dismiss("0.2.0")');
    await harness.advanceTo(BOOT + 2 * DAY);
    expect(announced()).toHaveLength(1);
  });
});

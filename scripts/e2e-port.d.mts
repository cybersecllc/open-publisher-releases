/**
 * Types for `scripts/e2e-port.mjs` - the implementation lives in plain ESM because the
 * dev-server wrapper (`scripts/e2e-dev-server.mjs`) runs it directly under node, before any
 * TypeScript transform is available. `playwright.config.ts` imports it through this declaration.
 */

export declare const LOCAL_PORT: number;
export declare const CI_BASE_PORT: number;
export declare const CI_PORT_SPAN: number;

export declare function verifyBindable(
  port: number,
  host?: string,
): { ok: boolean; error?: string };

export declare function pickE2ePort(options?: {
  env?: Record<string, string | undefined>;
  log?: (message: string) => void;
}): { port: number; reason: string; skipped: string[] };

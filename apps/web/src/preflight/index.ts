/** Preflight for #169: the checks (`./checks.js`) and the hook that runs them. */
export {
  PREFLIGHT_CODES,
  preflightHeadline,
  runPreflight,
  type PreflightCode,
  type PreflightFinding,
  type PreflightInput,
  type PreflightReport,
  type PreflightSeverity,
} from "./checks.js";
export { usePreflight } from "./usePreflight.js";

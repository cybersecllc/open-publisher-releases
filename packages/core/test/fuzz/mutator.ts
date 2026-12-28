/**
 * A small in-repo mutator for the malformed-input suites (#652).
 *
 * Deliberately not an external fuzzer: the whole surface is one seeded RNG, a dozen mutation
 * operators and a runner that turns "this case threw something that is not a structured refusal"
 * into a failure naming the seed and the mutation index, so any failing case is reproducible with
 * one number pair. Determinism is the point — the same seed walks the same corpus in the same order
 * on every machine, and no operator reads the clock or `Math.random`.
 *
 * The runner is generic over the input type: the archive formats mutate `Uint8Array`s, CSV mutates
 * a `string`, and both report the same `parsed` / `refused:<code>` vocabulary.
 */

/** Deterministic PRNG surface every operator draws from. */
export interface Rng {
  /** Uniform float in `[0, 1)`. */
  next(): number;
  /** Uniform integer in `[0, max)`. `max <= 0` returns 0. */
  int(max: number): number;
  /** True with probability `p` (default 1/2). */
  chance(p?: number): boolean;
  /** One element of `items`; `items` must not be empty. */
  pick<T>(items: readonly T[]): T;
}

/**
 * mulberry32 — 32-bit state, one multiply and a couple of shifts per draw. Small enough to read,
 * and its whole state is the seed, so a printed seed reproduces a run exactly.
 */
export function makeRng(seed: number): Rng {
  let state = seed >>> 0;
  const next = (): number => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
  return {
    next,
    int: (max: number): number => (max <= 0 ? 0 : Math.floor(next() * max)),
    chance: (p = 0.5): boolean => next() < p,
    pick: <T>(items: readonly T[]): T => items[Math.floor(next() * items.length)]!,
  };
}

/** Deterministic filler bytes (`length` bytes, distinct per `seed`) for corpora and junk spans. */
export function patternBytes(length: number, seed = 1): Uint8Array {
  const bytes = new Uint8Array(Math.max(0, length));
  const rng = makeRng(seed);
  for (let index = 0; index < bytes.length; index += 1) bytes[index] = rng.int(256);
  return bytes;
}

/** A mutation operator for one input type. */
export type Mutator<T> = (source: T, rng: Rng, boundaries: readonly number[]) => T;

/** The offset an operator will touch: a structural boundary most of the time, otherwise random. */
function targetOffset(length: number, rng: Rng, boundaries: readonly number[]): number {
  if (length === 0) return 0;
  const usable = boundaries.filter((offset) => offset >= 0 && offset < length);
  // 60% of the draws land on a structure the reader parses; the rest explore unclaimed bytes.
  if (usable.length > 0 && rng.chance(0.6)) return rng.pick(usable);
  return rng.int(length);
}

/** Operators that need a span pick its length here: short enough to stay local, long enough to matter. */
function spanLength(length: number, rng: Rng): number {
  if (length <= 1) return 1;
  const max = Math.max(1, Math.min(length, 64));
  return 1 + rng.int(max);
}

/**
 * Byte-level operators, in the order the picker weights them. Each is a pure function of
 * `(bytes, rng, boundaries)` so a case is reproducible from the seed alone.
 */
const BYTE_MUTATORS: readonly { name: string; apply: Mutator<Uint8Array> }[] = [
  {
    name: "bit-flip",
    apply: (bytes, rng, boundaries) => {
      const copy = bytes.slice();
      if (copy.length === 0) return copy;
      const offset = targetOffset(copy.length, rng, boundaries);
      copy[offset] = copy[offset]! ^ (1 << rng.int(8));
      return copy;
    },
  },
  {
    name: "byte-set",
    apply: (bytes, rng, boundaries) => {
      const copy = bytes.slice();
      if (copy.length === 0) return copy;
      copy[targetOffset(copy.length, rng, boundaries)] = rng.int(256);
      return copy;
    },
  },
  {
    name: "zero-run",
    apply: (bytes, rng, boundaries) => {
      const copy = bytes.slice();
      if (copy.length === 0) return copy;
      const start = targetOffset(copy.length, rng, boundaries);
      copy.fill(0, start, Math.min(copy.length, start + spanLength(copy.length - start, rng)));
      return copy;
    },
  },
  {
    name: "ones-run",
    apply: (bytes, rng, boundaries) => {
      const copy = bytes.slice();
      if (copy.length === 0) return copy;
      const start = targetOffset(copy.length, rng, boundaries);
      copy.fill(0xff, start, Math.min(copy.length, start + spanLength(copy.length - start, rng)));
      return copy;
    },
  },
  {
    name: "dword-huge",
    apply: (bytes, rng, boundaries) => {
      const copy = bytes.slice();
      if (copy.length < 4) return copy;
      const offset = Math.min(targetOffset(copy.length, rng, boundaries), copy.length - 4);
      new DataView(copy.buffer, copy.byteOffset, copy.byteLength).setUint32(
        offset,
        rng.chance(0.5) ? 0xffffffff : 0x7fffffff,
        rng.chance(0.5),
      );
      return copy;
    },
  },
  {
    name: "dword-zero",
    apply: (bytes, rng, boundaries) => {
      const copy = bytes.slice();
      if (copy.length < 4) return copy;
      const offset = Math.min(targetOffset(copy.length, rng, boundaries), copy.length - 4);
      new DataView(copy.buffer, copy.byteOffset, copy.byteLength).setUint32(offset, 0, true);
      return copy;
    },
  },
  {
    name: "truncate",
    apply: (bytes, rng, boundaries) => {
      if (bytes.length === 0) return bytes;
      const usable = boundaries.filter((offset) => offset > 0 && offset < bytes.length);
      const keep =
        usable.length > 0 && rng.chance(0.7) ? rng.pick(usable) : 1 + rng.int(bytes.length);
      return bytes.slice(0, keep);
    },
  },
  {
    name: "truncate-tail",
    apply: (bytes, rng) => {
      if (bytes.length === 0) return bytes;
      return bytes.slice(0, Math.max(0, bytes.length - 1 - rng.int(Math.min(bytes.length, 16))));
    },
  },
  {
    name: "delete-span",
    apply: (bytes, rng, boundaries) => {
      if (bytes.length === 0) return bytes;
      const start = targetOffset(bytes.length, rng, boundaries);
      const end = Math.min(bytes.length, start + spanLength(bytes.length - start, rng));
      const copy = new Uint8Array(bytes.length - (end - start));
      copy.set(bytes.subarray(0, start));
      copy.set(bytes.subarray(end), start);
      return copy;
    },
  },
  {
    name: "duplicate-span",
    apply: (bytes, rng, boundaries) => {
      if (bytes.length === 0) return bytes;
      const start = targetOffset(bytes.length, rng, boundaries);
      const end = Math.min(bytes.length, start + spanLength(bytes.length - start, rng));
      const copy = new Uint8Array(bytes.length + (end - start));
      copy.set(bytes.subarray(0, end));
      copy.set(bytes.subarray(start), end);
      return copy;
    },
  },
  {
    name: "insert-junk",
    apply: (bytes, rng, boundaries) => {
      const at = targetOffset(bytes.length, rng, boundaries);
      const junk = patternBytes(1 + rng.int(32), rng.int(1_000_000) + 1);
      const copy = new Uint8Array(bytes.length + junk.length);
      copy.set(bytes.subarray(0, at));
      copy.set(junk, at);
      copy.set(bytes.subarray(at), at + junk.length);
      return copy;
    },
  },
  {
    name: "swap-spans",
    apply: (bytes, rng, boundaries) => {
      if (bytes.length < 2) return bytes;
      const width = spanLength(bytes.length, rng);
      const first = targetOffset(bytes.length - 1, rng, boundaries);
      const second = targetOffset(bytes.length - 1, rng, boundaries);
      if (first === second) return bytes;
      const copy = bytes.slice();
      for (let index = 0; index < width; index += 1) {
        const left = first + index;
        const right = second + index;
        if (left >= copy.length || right >= copy.length) break;
        const held = copy[left]!;
        copy[left] = copy[right]!;
        copy[right] = held;
      }
      return copy;
    },
  },
  {
    name: "xor-block",
    apply: (bytes, rng, boundaries) => {
      const copy = bytes.slice();
      if (copy.length === 0) return copy;
      const start = targetOffset(copy.length, rng, boundaries);
      const end = Math.min(copy.length, start + 1 + rng.int(24));
      const mask = 1 + rng.int(255);
      for (let index = start; index < end; index += 1) copy[index] = copy[index]! ^ mask;
      return copy;
    },
  },
];

/** Text alphabet for the delimited-text suite: the characters a CSV/TSV reader actually branches on. */
const HOSTILE_TEXT_CHARS = [
  '"',
  '"',
  '"',
  ",",
  ",",
  "\t",
  "\r",
  "\n",
  "\0",
  "\\",
  "{{",
  "}}",
  "'",
  "\uFEFF",
  "é",
  "😀",
  "\uD800",
  "a",
  "1",
  " ",
] as const;

/**
 * Text-level operators. `boundaries` are line/record offsets — a truncation lands on one most of the
 * time, which is what tests "the reader ends cleanly between records".
 */
const TEXT_MUTATORS: readonly { name: string; apply: Mutator<string> }[] = [
  {
    name: "insert-char",
    apply: (text, rng, boundaries) => {
      const at = targetOffset(text.length, rng, boundaries);
      return text.slice(0, at) + rng.pick(HOSTILE_TEXT_CHARS) + text.slice(at);
    },
  },
  {
    name: "delete-span",
    apply: (text, rng, boundaries) => {
      if (text.length === 0) return text;
      const start = targetOffset(text.length, rng, boundaries);
      return (
        text.slice(0, start) +
        text.slice(Math.min(text.length, start + spanLength(text.length - start, rng)))
      );
    },
  },
  {
    name: "duplicate-span",
    apply: (text, rng, boundaries) => {
      if (text.length === 0) return text;
      const start = targetOffset(text.length, rng, boundaries);
      const end = Math.min(text.length, start + spanLength(text.length - start, rng));
      return text.slice(0, end) + text.slice(start, end) + text.slice(end);
    },
  },
  {
    name: "replace-span",
    apply: (text, rng, boundaries) => {
      if (text.length === 0) return text;
      const start = targetOffset(text.length, rng, boundaries);
      const end = Math.min(text.length, start + spanLength(text.length - start, rng));
      const replacement = Array.from({ length: 1 + rng.int(6) }, () =>
        rng.pick(HOSTILE_TEXT_CHARS),
      ).join("");
      return text.slice(0, start) + replacement + text.slice(end);
    },
  },
  {
    name: "truncate",
    apply: (text, rng, boundaries) => {
      if (text.length === 0) return text;
      const usable = boundaries.filter((offset) => offset > 0 && offset < text.length);
      const keep =
        usable.length > 0 && rng.chance(0.7) ? rng.pick(usable) : rng.int(text.length + 1);
      return text.slice(0, keep);
    },
  },
  {
    name: "truncate-tail",
    apply: (text, rng) => text.slice(0, Math.max(0, text.length - 1 - rng.int(8))),
  },
  {
    name: "open-quote",
    apply: (text, rng, boundaries) => {
      const at = targetOffset(text.length, rng, boundaries);
      return text.slice(0, at) + '"' + text.slice(at);
    },
  },
  {
    name: "close-quote",
    apply: (text, rng, boundaries) => {
      const at = targetOffset(text.length, rng, boundaries);
      return text.slice(0, at) + '"' + text.slice(at);
    },
  },
  {
    name: "insert-controls",
    apply: (text, rng, boundaries) => {
      const at = targetOffset(text.length, rng, boundaries);
      return text.slice(0, at) + rng.pick(["\0", "\r\n", "\r", "\t\t", "\n\n"]) + text.slice(at);
    },
  },
  {
    name: "swap-lines",
    apply: (text, rng) => {
      const lines = text.split("\n");
      if (lines.length < 2) return text;
      const first = rng.int(lines.length);
      const second = rng.int(lines.length);
      const held = lines[first]!;
      lines[first] = lines[second]!;
      lines[second] = held;
      return lines.join("\n");
    },
  },
  {
    name: "double-delimiter",
    apply: (text, rng, boundaries) => {
      const at = targetOffset(text.length, rng, boundaries);
      return text.slice(0, at) + rng.pick([",", ",,", "\t", "\t\t"]) + text.slice(at);
    },
  },
  {
    name: "append-junk",
    apply: (text, rng) => text + rng.pick(['"', ",", "\0", "\n", "😀", "{{", "}", '"x"']),
  },
];

/**
 * Byte/text mutations are the same 13-ish ideas twice; this picks the right table for `T` without
 * boxing either one behind a runtime check at the call site.
 */
export function mutateBytes(
  source: Uint8Array,
  rng: Rng,
  boundaries: readonly number[],
): { value: Uint8Array; kind: string } {
  const operator = rng.pick(BYTE_MUTATORS);
  return { value: operator.apply(source, rng, boundaries), kind: operator.name };
}

export function mutateText(
  source: string,
  rng: Rng,
  boundaries: readonly number[],
): { value: string; kind: string } {
  const operator = rng.pick(TEXT_MUTATORS);
  return { value: operator.apply(source, rng, boundaries), kind: operator.name };
}

/** Operator names, for the suites' anti-vacuity assertions ("every operator actually ran"). */
export const BYTE_OPERATORS: readonly string[] = BYTE_MUTATORS.map((entry) => entry.name);
export const TEXT_OPERATORS: readonly string[] = TEXT_MUTATORS.map((entry) => entry.name);

/** One case's outcome, as the suites want to reason about it. */
export interface FuzzReport {
  /** `parsed` or `refused:<code>` -> how many cases produced it. */
  readonly outcomes: ReadonlyMap<string, number>;
  /** Mutation operator -> how many cases it produced. */
  readonly operators: ReadonlyMap<string, number>;
  readonly cases: number;
  /** Longest single-case wall time, in ms. */
  readonly slowestMs: number;
}

export interface FuzzOptions<T> {
  /** Suite name, used in failure messages. */
  readonly label: string;
  /** Fixed seed: printed with every failure, so one number reproduces the run. */
  readonly seed: number;
  readonly cases: number;
  readonly corpus: () => T;
  /** Structural offsets to aim at (ZIP records, sector boundaries, line starts). */
  readonly boundaries?: (source: T) => readonly number[];
  readonly mutate: (
    source: T,
    rng: Rng,
    boundaries: readonly number[],
  ) => { value: T; kind: string };
  /**
   * Runs one mutated input. Returns `parsed` when the reader accepted it, `refused:<code>` when it
   * refused in the format's own vocabulary. Throwing is allowed only for a structured refusal,
   * which `refusalCode` classifies.
   */
  readonly run: (input: T) => string;
  /** Maps a thrown value to its code, or `undefined` when it is not a structured refusal. */
  readonly refusalCode: (error: unknown) => string | undefined;
  /** Per-case wall-time ceiling; a case that needs more is a defect, not a slow test. */
  readonly maxCaseMs?: number;
}

/**
 * Walks `cases` mutations of the corpus from `seed`, failing on the first case that either throws
 * something unstructured or runs past `maxCaseMs`. The throw carries the seed and the mutation
 * index, so a red run names its own reproducer.
 */
export function runFuzz<T>(options: FuzzOptions<T>): FuzzReport {
  const outcomes = new Map<string, number>();
  const operators = new Map<string, number>();
  const maxCaseMs = options.maxCaseMs ?? 2_000;
  const rng = makeRng(options.seed);
  const corpus = options.corpus();
  const boundaries = options.boundaries?.(corpus) ?? [];
  let slowestMs = 0;

  const record = (map: Map<string, number>, key: string): void => {
    map.set(key, (map.get(key) ?? 0) + 1);
  };

  for (let index = 0; index < options.cases; index += 1) {
    const { value, kind } = options.mutate(corpus, rng, boundaries);
    record(operators, kind);
    const started = performance.now();
    let outcome: string;
    try {
      outcome = options.run(value);
    } catch (error) {
      const code = options.refusalCode(error);
      if (code === undefined) {
        throw new Error(
          `[fuzz ${options.label}] unclassified throw — seed=${options.seed} case=${index} ` +
            `mutation=${kind}: ${describeThrown(error)}`,
          { cause: error },
        );
      }
      outcome = `refused:${code}`;
    }
    const elapsed = performance.now() - started;
    slowestMs = Math.max(slowestMs, elapsed);
    if (elapsed > maxCaseMs) {
      throw new Error(
        `[fuzz ${options.label}] case took ${elapsed.toFixed(0)} ms (limit ${maxCaseMs} ms) — ` +
          `seed=${options.seed} case=${index} mutation=${kind} outcome=${outcome}`,
      );
    }
    record(outcomes, outcome);
  }

  return { outcomes, operators, cases: options.cases, slowestMs };
}

function describeThrown(error: unknown): string {
  if (error instanceof Error) return `${error.name}: ${error.message}\n${error.stack ?? ""}`;
  return `${typeof error}: ${String(error)}`;
}

/** Total cases across a report, per outcome prefix (e.g. every `refused:` for a refusal count). */
export function countByPrefix(report: FuzzReport, prefix: string): number {
  let total = 0;
  for (const [outcome, count] of report.outcomes) {
    if (outcome.startsWith(prefix)) total += count;
  }
  return total;
}

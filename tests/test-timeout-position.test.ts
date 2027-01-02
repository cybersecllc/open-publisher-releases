/**
 * Static guard for GUARDS row 72: a test timeout must sit where vitest actually reads it.
 *
 * The hazard this test removes is a timeout argument in a position vitest ignores: the suite stays
 * green while the ceiling the author intended never applies. Measured against vitest 5.1.2:
 *
 *   - `it("n", 60_000, fn)` and `it.each(cases)("n", 60_000, fn)` — the number sits in the
 *     options/callback position and is ignored; the test runs at the 5 s default (a 1 ms timeout
 *     is not applied). Those are the positions this test refuses.
 *   - `it("n", fn, 60_000)`, `it.each(cases)("n", fn, 60_000)` and
 *     `it.each(cases)("n", { timeout: 60_000 }, fn)` are all read by vitest 5.1.2 (a 1 ms timeout
 *     fails the case), so they are the accepted forms. The trailing-number form is also what
 *     `packages/templates/test/templates.test.ts` uses for its 13 PDF-export cases.
 *
 * The scan is AST-based (`typescript`, already a devDependency), not a regex, so a numeric argument
 * is reported with `file:line` only when it is actually passed to an `it` / `test` / `describe` /
 * `suite` registration (or the `.each(...)` / `.for(...)` call it returns). Numeric constants —
 * a local `const ceiling = 60_000` — are resolved and refused in the same positions.
 */
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const BASE_NAMES = new Set(["it", "test", "describe", "suite"]);
const EACH_METHODS = new Set(["each", "for"]);
const CHAIN_MODIFIERS = new Set(["skip", "only", "concurrent", "sequential", "todo", "fails"]);
const SKIP_DIRS = new Set([
  "node_modules",
  "dist",
  "target",
  "test-results",
  "__artifacts__",
  ".git",
]);

export interface TimeoutOffense {
  readonly file: string;
  readonly line: number;
  readonly message: string;
}

function unwrap(expression: ts.Expression): ts.Expression {
  let current = expression;
  for (;;) {
    if (
      ts.isParenthesizedExpression(current) ||
      ts.isAsExpression(current) ||
      ts.isNonNullExpression(current) ||
      ts.isSatisfiesExpression(current) ||
      ts.isTypeAssertionExpression(current)
    ) {
      current = current.expression;
      continue;
    }
    return current;
  }
}

function accessName(
  node: ts.PropertyAccessExpression | ts.ElementAccessExpression,
): string | undefined {
  if (ts.isPropertyAccessExpression(node)) return node.name.text;
  if (ts.isElementAccessExpression(node) && node.argumentExpression) {
    const argument = unwrap(node.argumentExpression);
    if (ts.isStringLiteralLike(argument)) return argument.text;
  }
  return undefined;
}

interface CalleeInfo {
  readonly base: string;
  readonly isEach: boolean;
}

function calleeInfo(expression: ts.Expression): CalleeInfo | null {
  let current = unwrap(expression);
  const properties: string[] = [];
  while (ts.isPropertyAccessExpression(current) || ts.isElementAccessExpression(current)) {
    const name = accessName(current);
    if (name === undefined) return null;
    properties.unshift(name);
    current = unwrap(current.expression);
  }
  if (!ts.isIdentifier(current) || !BASE_NAMES.has(current.text)) return null;
  if (properties.length === 0) return { base: current.text, isEach: false };
  const last = properties[properties.length - 1]!;
  if (EACH_METHODS.has(last)) return { base: current.text, isEach: true };
  if (properties.every((property) => CHAIN_MODIFIERS.has(property))) {
    return { base: current.text, isEach: false };
  }
  return null;
}

function collectNumericConstants(sourceFile: ts.SourceFile): Set<string> {
  const constants = new Set<string>();
  const numeric = (expression: ts.Expression): boolean => {
    const inner = unwrap(expression);
    if (ts.isNumericLiteral(inner)) return true;
    if (
      ts.isPrefixUnaryExpression(inner) &&
      (inner.operator === ts.SyntaxKind.MinusToken || inner.operator === ts.SyntaxKind.PlusToken)
    ) {
      return numeric(inner.operand);
    }
    return false;
  };
  const visit = (node: ts.Node): void => {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer !== undefined &&
      numeric(node.initializer)
    ) {
      constants.add(node.name.text);
    }
    ts.forEachChild(node, visit);
  };
  ts.forEachChild(sourceFile, visit);
  return constants;
}

function isNumericArgument(argument: ts.Expression, constants: ReadonlySet<string>): boolean {
  const inner = unwrap(argument);
  if (ts.isNumericLiteral(inner)) return true;
  if (
    ts.isPrefixUnaryExpression(inner) &&
    (inner.operator === ts.SyntaxKind.MinusToken || inner.operator === ts.SyntaxKind.PlusToken)
  ) {
    return isNumericArgument(inner.operand, constants);
  }
  return ts.isIdentifier(inner) && constants.has(inner.text);
}

function isFunctionLike(argument: ts.Expression): boolean {
  const inner = unwrap(argument);
  return (
    ts.isArrowFunction(inner) ||
    ts.isFunctionExpression(inner) ||
    ts.isIdentifier(inner) ||
    ts.isPropertyAccessExpression(inner)
  );
}

/**
 * Every timeout-position offense in one TypeScript source text.
 *
 * Position rules for a registration call `(name, ...rest)`:
 *  - a numeric `rest[0]` (the callback/options position) is ignored by vitest: always refused;
 *  - a numeric `rest[1]` is a valid timeout only when `rest[0]` is the callback, not an options
 *    object (whose callback would be `rest[2]`); otherwise ignored and refused;
 *  - any numeric argument beyond `rest[1]` is ignored: refused.
 */
export function findTimeoutOffenses(file: string, sourceText: string): TimeoutOffense[] {
  const sourceFile = ts.createSourceFile(
    file,
    sourceText,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  );
  const constants = collectNumericConstants(sourceFile);
  const offenses: TimeoutOffense[] = [];

  const report = (
    argument: ts.Expression,
    call: ts.CallExpression,
    callee: string,
    shape: string,
  ): void => {
    const { line } = sourceFile.getLineAndCharacterOfPosition(argument.getStart(sourceFile));
    const callLine = sourceFile.getLineAndCharacterOfPosition(call.getStart(sourceFile)).line + 1;
    offenses.push({
      file,
      line: line + 1,
      message:
        `${file}:${line + 1} — ${shape}: numeric argument \`${argument.getText(sourceFile)}\` to ` +
        `${callee}(...) (call at line ${callLine}) sits in a position vitest ignores, not a timeout`,
    });
  };

  const checkRegistration = (call: ts.CallExpression, info: CalleeInfo): void => {
    const callee = info.isEach ? `${info.base}.each` : info.base;
    const args = call.arguments;
    for (let index = 1; index < args.length; index += 1) {
      const argument = args[index]!;
      if (!isNumericArgument(argument, constants)) continue;
      if (index === 1) {
        report(argument, call, callee, `argument 2 (${callee}(name, <number>, ...))`);
        continue;
      }
      if (index === 2) {
        const first = args[1]!;
        const firstInner = unwrap(first);
        if (!isFunctionLike(first) || ts.isObjectLiteralExpression(firstInner)) {
          report(
            argument,
            call,
            callee,
            `argument 3 after an options object (${callee}(name, options, <number>))`,
          );
        }
        continue;
      }
      report(
        argument,
        call,
        callee,
        `argument ${index + 1} (trailing ${callee}(name, fn, timeout, <number>))`,
      );
    }
  };

  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const callee = unwrap(node.expression);
      if (ts.isCallExpression(callee)) {
        // `it.each(cases)(name, ...)` — the outer call is the registration.
        const innerCallee = unwrap(callee.expression);
        const info = calleeInfo(innerCallee);
        if (info?.isEach === true) checkRegistration(node, info);
      } else {
        const info = calleeInfo(callee);
        if (info !== null && !info.isEach) checkRegistration(node, info);
      }
    }
    ts.forEachChild(node, visit);
  };
  ts.forEachChild(sourceFile, visit);
  return offenses;
}

async function testSourceFiles(): Promise<string[]> {
  const found: string[] = [];
  const walk = async (relative: string, underTest: boolean): Promise<void> => {
    let entries;
    try {
      entries = await readdir(path.join(root, relative), { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const child = path.posix.join(relative, entry.name);
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue;
        await walk(child, underTest || entry.name === "test");
        continue;
      }
      if (underTest && entry.name.endsWith(".test.ts")) found.push(child);
    }
  };
  await walk("tests", true);
  await walk("packages", false);
  return found.sort();
}

describe("test timeout argument position (GUARDS row 72)", () => {
  it("refuses a numeric timeout where vitest ignores it, with file:line", () => {
    const source = [
      'it.each(cases)("name", 60_000);',
      'it.each(cases)("name", 60_000, async () => {});',
      'test.each(cases)("name", async () => {}, 60_000, 120_000);',
      'describe.each(cases)("name", 60_000, () => {});',
      'it("name", 60_000, async () => {});',
      'describe("name", 60_000, () => {});',
      "const ceiling = 60_000;",
      'it("name", ceiling, async () => {});',
    ].join("\n");
    const offenses = findTimeoutOffenses("fixture.test.ts", source);
    expect(offenses.map((offense) => offense.line)).toEqual([1, 2, 3, 4, 5, 6, 8]);
  });

  it("accepts the valid timeout forms without false positives", () => {
    const source = [
      "const fn = async () => {};",
      "const cases = [1, 2];",
      'it("name", fn, 60_000);',
      'it("name", { timeout: 60_000 }, fn);',
      'it.each(cases)("name", { timeout: 60_000 }, fn);',
      'it.each(cases)("name", fn, 60_000);',
      'test.each(cases)("name", fn, 60_000);',
      'describe.each(cases)("name", { timeout: 60_000 }, fn);',
      'describe.each(cases)("name", fn, 60_000);',
      'it("name", async () => { expect(1).toBe(1); }, 60_000);',
    ].join("\n");
    expect(findTimeoutOffenses("fixture.test.ts", source)).toEqual([]);
  });

  // Headroom, not a relaxed assertion: the scan parses every *.test.ts in the repo with the
  // TypeScript AST (~1.7 s on an idle host) and reads >5 s inside the 4-worker CI unit lane, so the
  // 5 s default turned the guard itself into a TestTimeoutError. The assertion is unchanged; the
  // ceiling is 60 s, the same harness-headroom convention as the template PDF-export cases.
  it("flags no test in the repository today", async () => {
    const files = await testSourceFiles();
    expect(files.length, "no test files discovered — the scan roots are wrong").toBeGreaterThan(0);
    const offenses: TimeoutOffense[] = [];
    for (const file of files) {
      const source = await readFile(path.join(root, file), "utf8");
      offenses.push(...findTimeoutOffenses(file, source));
    }
    expect(
      offenses.map((offense) => offense.message),
      "a test timeout argument is in a position vitest ignores — move it to the third argument of it/test or to `{ timeout: ... }` before the callback",
    ).toEqual([]);
  }, 60_000);
});

/**
 * GUARDS row 86: a repository-scanning case declares its own timeout ceiling.
 *
 * The hazard is the mirror image of row 72's: there the number sat in a position vitest ignores;
 * here there is no number at all. A case whose cost scales with the repository — enumerate files,
 * then hand every one of them to a parser — runs against vitest's 5 s default, and inside the
 * 4-worker CI unit lane that default is a harness ceiling, not a result. The class has now reddened
 * `main` twice: `packages/layout/test/measure.test.ts` and the development repository's fontRegistry test
 * were pinned earlier, and `tests/test-timeout-position.test.ts` itself shipped at the 5 s default,
 * failing run 52620439834 with `TestTimeoutError: Test timed out in 5000ms` until #693 pinned 60 s.
 *
 * The rule: inside a case body — directly, or through a local helper of the same file, which is how
 * the row-72 scan reached `testSourceFiles()` and `findTimeoutOffenses()` — a call that enumerates a
 * directory (`readdir`/`readdirSync`/`opendir`/`opendirSync`/`glob`/`globSync`) *and* a call that
 * parses what it found (`ts.createSourceFile`/`createProgram`/`parseSourceFile`) require an explicit
 * ceiling: `it(name, fn, 60_000)`, `it(name, { timeout: 60_000 }, fn)`, or the `.each` forms.
 *
 * Both halves are demanded on purpose. "Touches a directory" alone flags ~25 cases that read five
 * small files in microseconds; "parses" alone flags single-fixture probes. Cost that crosses the
 * default needs both, which is exactly the shape that broke, so the guard stays honest instead of
 * sprinkling ceilings over cheap tests. Known limit, stated rather than papered over: a scan that
 * reads 300 large files without a compiler (`docs.test.ts`) is not caught here — its own ceiling is
 * still the author's job.
 */
const SCANNING_CALLS = new Set([
  "readdir",
  "readdirSync",
  "opendir",
  "opendirSync",
  "glob",
  "globSync",
]);
const PARSING_CALLS = new Set(["createSourceFile", "createProgram", "parseSourceFile"]);

function callName(expression: ts.Expression): string | undefined {
  const inner = unwrap(expression);
  if (ts.isIdentifier(inner)) return inner.text;
  if (ts.isPropertyAccessExpression(inner)) return inner.name.text;
  if (ts.isElementAccessExpression(inner) && inner.argumentExpression) {
    const argument = unwrap(inner.argumentExpression);
    if (ts.isStringLiteralLike(argument)) return argument.text;
  }
  return undefined;
}

function declaresCeiling(call: ts.CallExpression): boolean {
  return call.arguments.some((argument, index) => {
    if (index === 0) return false;
    const inner = unwrap(argument);
    if (ts.isNumericLiteral(inner)) return true;
    if (
      ts.isPrefixUnaryExpression(inner) &&
      (inner.operator === ts.SyntaxKind.MinusToken || inner.operator === ts.SyntaxKind.PlusToken)
    ) {
      return ts.isNumericLiteral(unwrap(inner.operand));
    }
    if (ts.isObjectLiteralExpression(inner)) {
      return inner.properties.some(
        (property) =>
          ts.isPropertyAssignment(property) &&
          ((ts.isIdentifier(property.name) && property.name.text === "timeout") ||
            (ts.isStringLiteralLike(property.name) && property.name.text === "timeout")),
      );
    }
    return false;
  });
}

/** Names in scope (call names) under any node, without entering nested test registrations. */
function calledNames(from: ts.Node): Set<string> {
  const names = new Set<string>();
  const scan = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const name = callName(node.expression);
      if (name !== undefined) names.add(name);
      // A nested `it`/`describe` owns its own ceiling; a suite holding a scanning case is not a scan.
      const callee = unwrap(node.expression);
      const nested = ts.isCallExpression(callee)
        ? calleeInfo(unwrap(callee.expression))
        : calleeInfo(callee);
      if (nested !== null) return;
    }
    ts.forEachChild(node, scan);
  };
  scan(from);
  return names;
}

/**
 * Local declarations whose body (transitively, through other locals of the same file) calls one of
 * `apis` — so a case that goes through a helper is judged by what the helper does.
 */
function localsReaching(sourceFile: ts.SourceFile, apis: ReadonlySet<string>): Set<string> {
  const bodies = new Map<string, ts.Node>();
  const visit = (node: ts.Node): void => {
    if (ts.isFunctionDeclaration(node) && node.name && node.body) {
      bodies.set(node.name.text, node.body);
    }
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer &&
      (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer))
    ) {
      bodies.set(node.name.text, node.initializer.body);
    }
    ts.forEachChild(node, visit);
  };
  ts.forEachChild(sourceFile, visit);

  const reached = new Set<string>();
  for (let changed = true; changed;) {
    changed = false;
    for (const [name, body] of bodies) {
      if (reached.has(name)) continue;
      const called = calledNames(body);
      if ([...apis, ...reached].some((candidate) => called.has(candidate))) {
        reached.add(name);
        changed = true;
      }
    }
  }
  return reached;
}

export interface CeilingOffense {
  readonly file: string;
  readonly line: number;
  readonly message: string;
}

/** Every repository-scanning case that declares no timeout ceiling. */
export function findCeilingOffenses(file: string, source: string): CeilingOffense[] {
  const sourceFile = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const scanners = localsReaching(sourceFile, SCANNING_CALLS);
  const parsers = localsReaching(sourceFile, PARSING_CALLS);
  const offenses: CeilingOffense[] = [];

  const registration = (node: ts.CallExpression, callee: string): void => {
    const callback = node.arguments.find((argument) => {
      const inner = unwrap(argument);
      return ts.isArrowFunction(inner) || ts.isFunctionExpression(inner);
    });
    if (callback === undefined) return;
    const called = calledNames(callback);
    const scans = [...SCANNING_CALLS, ...scanners].some((name) => called.has(name));
    const parses = [...PARSING_CALLS, ...parsers].some((name) => called.has(name));
    if (!scans || !parses || declaresCeiling(node)) return;
    const { line } = sourceFile.getLineAndCharacterOfPosition(node.getStart());
    offenses.push({
      file,
      line: line + 1,
      message: `${file}:${line + 1} ${callee}(...) enumerates the repository and parses what it finds without a timeout ceiling — pass 60_000 beside the unchanged assertion (or fix the case)`,
    });
  };

  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const callee = unwrap(node.expression);
      if (ts.isCallExpression(callee)) {
        const info = calleeInfo(unwrap(callee.expression));
        if (info !== null && info.isEach) registration(node, info.base);
      } else {
        const info = calleeInfo(callee);
        if (info !== null && !info.isEach) registration(node, info.base);
      }
    }
    ts.forEachChild(node, visit);
  };
  ts.forEachChild(sourceFile, visit);
  return offenses;
}

describe("test ceiling for repository scans (GUARDS row 86)", () => {
  it("flags a scanning-and-parsing case with no ceiling, directly or through a local helper", () => {
    const source = [
      "import { readdir } from 'node:fs/promises';",
      "import ts from 'typescript';",
      "const root = '.';",
      "async function walkAll() { return readdir(root); }", // 4: scanner helper
      "async function parseAll() { return ts.createSourceFile('x', 'x', 1); }", // 5: parser helper
      'it("direct scan, no parse", async () => { await readdir(root); });', // 6: not the class
      'it("parse only", async () => { ts.createSourceFile("x", "x", 1); });', // 7: not the class
      'it("scan and parse", async () => { await readdir(root); ts.createSourceFile("x", "x", 1); });', // 8: offence
      'it("ceilinged", async () => { await readdir(root); ts.createSourceFile("x", "x", 1); }, 60_000);', // 9: accepted
      'it("object form", async () => { await readdir(root); ts.createSourceFile("x", "x", 1); }, { timeout: 60_000 });', // 10: accepted
      'it("via helpers", async () => { await walkAll(); await parseAll(); });', // 11: offence
      'describe("suite", () => { it("nested", async () => { await readdir(root); ts.createSourceFile("x", "x", 1); }); });', // 12: the case owns it
    ].join("\n");
    const offenses = findCeilingOffenses("fixture.test.ts", source);
    expect(offenses.map((offense) => offense.line)).toEqual([8, 11, 12]);
  });

  it("accepts every scanning-and-parsing case that declares a ceiling", () => {
    const source = [
      "import { readdirSync } from 'node:fs';",
      "import ts from 'typescript';",
      "function scan() { return readdirSync('.'); }",
      'it("one", () => { scan(); ts.createSourceFile("x", "x", 1); }, 60_000);',
      'it("two", () => { scan(); ts.createSourceFile("x", "x", 1); }, { timeout: 60_000 });',
    ].join("\n");
    expect(findCeilingOffenses("fixture.test.ts", source)).toEqual([]);
  });

  // Headroom, not a relaxed assertion: this scan parses every *.test.ts in the repo with the
  // TypeScript AST, the same cost profile as the row-72 case beside it.
  it("flags no test in the repository today", async () => {
    const files = await testSourceFiles();
    expect(files.length, "no test files discovered — the scan roots are wrong").toBeGreaterThan(0);
    const offenses: CeilingOffense[] = [];
    for (const file of files) {
      const source = await readFile(path.join(root, file), "utf8");
      offenses.push(...findCeilingOffenses(file, source));
    }
    expect(
      offenses.map((offense) => offense.message),
      "a case that scans the repository and parses every file must declare its own timeout ceiling",
    ).toEqual([]);
  }, 60_000);
});

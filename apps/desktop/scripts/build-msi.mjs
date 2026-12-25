#!/usr/bin/env node
/**
 * Builds the WiX MSI **and** the NSIS setup `.exe`, with an opt-in fallback for machines
 * where `light.exe` cannot run ICE validation.
 *
 * Both installers come from one bundler invocation (`--bundles nsis,msi`), NSIS first: Tauri
 * packages the requested targets in the order given and stops at the first failure, so the
 * `.exe` is already on disk by the time WiX's linker runs and fails below (issue #437).
 *
 * `cargo tauri build --bundles msi` ends in WiX's linker, and that linker validates the
 * finished package with the ICE suite. The ICE custom actions open the MSI through the
 * Windows Installer service; an unprivileged / service account (a self-hosted CI runner
 * running as NetworkService) cannot reach that service, so every ICE action fails with
 *
 *   light.exe : error LGHT0217 : Error executing ICE action 'ICE03'. ... The following
 *   string format was not expected by the external UI message logger: "The Windows
 *   Installer Service could not be accessed. ..."
 *   light.exe : error LGHT0216 : An unexpected Win32 exception with error code 0x643
 *   occurred: Action - 'ICE09' Fatal error during installation
 *
 * and the bundle step dies even though the app, the WiX sources and the object files are
 * all fine.
 *
 * Tauri exposes no switch for this: `bundle.windows.wix` (tauri-utils `WixConfig`) has
 * `upgradeCode`, `language`, `template`, `fragmentPaths`, `componentGroupRefs`,
 * `bannerPath`, `dialogImagePath`, `fipsCompliant`, `enableElevatedUpdateTask`, `version`,
 * `license` - no validation knob - and tauri-bundler invokes `light.exe` with a fixed
 * argument list (`-o <msi> -cultures:.. -loc locale.wxl *.wixobj` plus `-ext`), honouring
 * no environment variable for extra arguments. So the only way to drop ICE is to relink
 * the object files ourselves with `-sval` (WiX: "skip all ICE validation").
 *
 * That is what `--skip-ice` does, and only after the normal bundler run has failed with
 * the two errors above: the first attempt is untouched, so a real WiX/candle error is
 * still reported as a real error. The relink reuses the exact sources the bundler
 * generated in `src-tauri/target/release/wix/<arch>/` (main.wxs, *.wixobj, locale.wxl),
 * so only ICE validation is lost - not the schema validation candle already performed,
 * and not the MSI itself.
 *
 * Usage:
 *   node scripts/build-msi.mjs             # full validation; fails if ICE cannot run
 *   node scripts/build-msi.mjs --skip-ice  # CI: relink with -sval if the ICE run fails
 *
 * Either way both installers must exist afterwards: `bundle/msi/*.msi` (WiX) and
 * `bundle/nsis/*-setup.exe` (NSIS). A run that produced only one of them fails here, before
 * the workflow tries to upload it.
 *
 * Windows only: the MSI and WiX are Windows-only (see README).
 */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, open, readFile, readdir, rename, rm, stat } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const desktopDir = resolve(here, "..");
const tauriDir = join(desktopDir, "src-tauri");
const releaseDir = join(tauriDir, "target", "release");
const bundleMsiDir = join(releaseDir, "bundle", "msi");
const bundleNsisDir = join(releaseDir, "bundle", "nsis");
const skipIce = process.argv.includes("--skip-ice");

/**
 * The errors `light.exe` raises when it cannot reach the Windows Installer service.
 *
 * Both markers must be read off the same line, because the bundler wraps the whole WiX
 * transcript into one `Error failed to bundle project:` message and may interleave stdout and
 * stderr; matching per line also keeps a generic "failed to bundle" from being mistaken for ICE.
 */
const ICE_LINE =
  /LGHT021[67][^\r\n]*(?:ICE action 'ICE\d+'|unexpected Win32 exception with error code 0x643)/i;
/** Fallback when the bundler re-wrapped light's line: the code plus any of its causes. */
const ICE_CODE = /LGHT021[67]/;
const ICE_CAUSE =
  /ICE action 'ICE\d+'|unexpected Win32 exception with error code 0x643|Windows Installer Service could not be accessed/i;

/** Strips ANSI colour codes, which the bundler inherits from cargo when the log is a tty. */
function plain(text) {
  // eslint-disable-next-line no-control-regex
  return text.replace(/\u001b\[[0-9;]*m/g, "");
}

/** True when the bundler output is light.exe unable to reach the Windows Installer service. */
export function isIceUnavailable(output) {
  const text = plain(output);
  return ICE_LINE.test(text) || (ICE_CODE.test(text) && ICE_CAUSE.test(text));
}

/** The last line that looks like a real error, for one-line "why did we not relink" messages. */
export function lastErrorLine(output) {
  const lines = plain(output)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => /\b(error|failed|fatal)\b/i.test(line));
  return lines.at(-1) ?? "";
}

/** Runs a command, streaming its output and resolving with `{ code, output }`. */
function run(command, args, options = {}) {
  return new Promise((resolvePromise) => {
    const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"], ...options });
    let output = "";
    const forward = (stream, sink) => {
      stream.on("data", (chunk) => {
        const text = chunk.toString();
        output += text;
        sink.write(text);
      });
    };
    forward(child.stdout, process.stdout);
    forward(child.stderr, process.stderr);
    child.on("error", (error) => {
      output += `${error.message}\n`;
      resolvePromise({ code: 1, output, error });
    });
    child.on("close", (code) => resolvePromise({ code: code ?? 1, output }));
  });
}

/** Reads the bundle settings this script has to reproduce (product name, version, language). */
async function readBundleConfig() {
  const config = JSON.parse(await readFile(join(tauriDir, "tauri.conf.json"), "utf8"));
  const wix = config.bundle?.windows?.wix ?? {};
  // `WixLanguage` is "en-US" | ["en-US", ...] | [{ "en-US": { localePath } }, ...] |
  // { "en-US": { localePath } }. The first culture is the one the bundler names the MSI after.
  const languages = wixLanguageCultures(wix.language);
  return {
    productName: config.productName,
    version: config.version,
    language: languages[0],
    languages,
  };
}

/** Normalises every `WixLanguage` shape to the ordered list of culture names it declares. */
export function wixLanguageCultures(language) {
  const entries =
    language === undefined || language === null
      ? []
      : typeof language === "string"
        ? [language]
        : Array.isArray(language)
          ? language.flatMap((entry) =>
              typeof entry === "string" ? [entry] : Object.keys(entry ?? {}),
            )
          : Object.keys(language);
  const cultures = [];
  for (const entry of entries) {
    // A culture is a bare name ("en-US"); anything else (an object, an empty key) is not.
    if (typeof entry === "string" && /^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$/.test(entry)) {
      if (!cultures.some((name) => name.toLowerCase() === entry.toLowerCase()))
        cultures.push(entry);
    }
  }
  return cultures.length > 0 ? cultures : ["en-US"];
}

/**
 * Orders `WixTools-<version>` directory names by version, not by string.
 *
 * `tauri` caches one directory per toolset version, and a runner that has built for several
 * tauri releases keeps more than one. `Array#sort()` on the names puts `WixTools-3.9.0` after
 * `WixTools-3.14.0` (…'9' > '1'), so the relink would drive an older `light.exe` than the
 * bundler just used. Only names that actually look like a toolset version take part.
 *
 * @param {string[]} dirs full paths of candidate toolset directories
 * @returns {string | undefined} the highest-versioned path, or undefined if none qualify
 */
export function pickNewestWixTools(dirs) {
  const versioned = [];
  for (const dir of dirs) {
    const name = basename(dir);
    const match = /^WixTools-(\d+(?:\.\d+)*)$/i.exec(name);
    if (!match) continue;
    versioned.push({ dir, parts: match[1].split(".").map((part) => Number(part)) });
  }
  versioned.sort((left, right) => {
    const length = Math.max(left.parts.length, right.parts.length);
    for (let index = 0; index < length; index++) {
      const delta = (left.parts[index] ?? 0) - (right.parts[index] ?? 0);
      if (delta !== 0) return delta;
    }
    return 0;
  });
  return versioned.at(-1)?.dir;
}

/** Finds the WiX toolset directory tauri-bundler downloaded (tauri caches it per user). */
async function findWixTools() {
  const root = process.env.LOCALAPPDATA;
  if (!root) throw new Error("LOCALAPPDATA is not set; WiX tools are Windows-only");
  const tauriCache = join(root, "tauri");
  if (!existsSync(tauriCache)) throw new Error(`no WiX tools: ${tauriCache} does not exist`);
  const dirs = (await readdir(tauriCache, { withFileTypes: true }))
    .filter((entry) => entry.isDirectory() && entry.name.startsWith("WixTools-"))
    .map((entry) => join(tauriCache, entry.name))
    .filter((dir) => existsSync(join(dir, "light.exe")));
  if (dirs.length === 0) throw new Error(`no light.exe under ${tauriCache}`);
  // Highest version wins, compared as a version: a name sort would pick 3.9.0 over 3.14.0.
  return pickNewestWixTools(dirs) ?? dirs.sort().at(-1);
}

/**
 * The MSI file name tauri's `app_installer_output_path` uses, with the architecture taken from
 * the WiX output directory the bundler actually wrote.
 *
 * The relink used to hard-code `x64`, which would have filed an arm64 build under a name that
 * claims x64 — an installer that fails with "this package is not supported on this processor".
 *
 * @param {{ productName: string, version: string, language: string }} bundle
 * @param {string} archDir basename of `src-tauri/target/release/wix/<arch>/`
 */
export function msiTargetName(bundle, archDir) {
  const arch = String(archDir ?? "").toLowerCase();
  if (!["x64", "x86", "arm64", "aarch64"].includes(arch)) {
    throw new Error(
      `unrecognised architecture directory "${archDir}" under target/release/wix; ` +
        "expected x64, x86 or arm64 - refusing to guess it for the MSI name",
    );
  }
  return `${bundle.productName}_${bundle.version}_${arch}_${bundle.language}.msi`;
}

/** Finds the directory the bundler generated `main.wxs` / `*.wixobj` / `locale.wxl` into. */
async function findWixOutput() {
  const wixRoot = join(releaseDir, "wix");
  if (!existsSync(wixRoot)) return null;
  const candidates = (await readdir(wixRoot, { withFileTypes: true }))
    .filter((entry) => entry.isDirectory())
    .map((entry) => join(wixRoot, entry.name));
  for (const dir of candidates) {
    const files = await readdir(dir);
    const objects = files.filter((name) => name.endsWith(".wixobj"));
    if (objects.length > 0) {
      return {
        dir,
        arch: basename(dir),
        objects: objects.sort(),
        hasLocale: files.includes("locale.wxl"),
      };
    }
  }
  return null;
}

/**
 * The extensions the bundler passes to light: WixUI/WixUtil always, plus one per
 * `xmlns="http://schemas.microsoft.com/wix/<Name>"` in the generated sources (same rule
 * tauri-bundler applies in `build_wix_app_installer`).
 *
 * The namespace suffix is not always the file name (`.../wix/UI` is `WixUIExtension.dll`),
 * and a `-ext` pointing at a DLL that is not in the toolset makes light.exe fail before it
 * links anything, so only DLLs that exist are passed; the rest are reported, not guessed at.
 */
export function extensionDlls(wixTools, mainWxs) {
  const names = new Set(["WixUIExtension", "WixUtilExtension"]);
  for (const match of mainWxs.matchAll(
    /xmlns:[^=\s]+="http:\/\/schemas\.microsoft\.com\/wix\/(\w+)"/g,
  )) {
    const suffix = match[1];
    names.add(suffix.endsWith("Extension") ? `Wix${suffix}` : `Wix${suffix}Extension`);
  }
  const present = [];
  const missing = [];
  for (const name of names) {
    const dll = join(wixTools, `${name}.dll`);
    if (existsSync(dll)) present.push(dll);
    else missing.push(`${name}.dll`);
  }
  return { present, missing };
}

/** The exact `light.exe` argument list for the relink (exported so it can be checked off Windows). */
export function lightArgs({ extensions, languages, objects, hasLocale }) {
  // WiX 3 spells cultures lower-case and separated by `;`; the default en-US table is always
  // present in the bundler's output, so it is always linked in.
  const cultures = [];
  for (const culture of languages) {
    const lower = culture.toLowerCase();
    if (!cultures.includes(lower)) cultures.push(lower);
  }
  if (!cultures.includes("en-us")) cultures.push("en-us");
  const args = [];
  for (const dll of extensions) args.push("-ext", dll);
  args.push(`-cultures:${cultures.join(";")}`);
  if (hasLocale) args.push("-loc", "locale.wxl");
  // -sval: skip all ICE validation. Nothing else about the link changes.
  args.push("-sval", "-o", "output.msi", ...objects);
  return args;
}

/** Renders a command the way the runner would have to type it, for the log. */
function describeCommand(command, args) {
  return [command, ...args].map((part) => (/\s/.test(part) ? `"${part}"` : part)).join(" ");
}

/** MSI files are OLE compound documents; this catches a truncated or empty relink. */
async function assertMsi(path) {
  const info = await stat(path);
  const handle = await open(path, "r");
  const header = Buffer.alloc(8);
  try {
    await handle.read(header, 0, 8, 0);
  } finally {
    await handle.close();
  }
  const ole = "d0cf11e0a1b11ae1";
  if (header.toString("hex") !== ole) {
    throw new Error(`${path} is not an MSI (bad OLE header, ${info.size} bytes)`);
  }
  return info.size;
}

/** Relinks the bundler's own object files with `-sval`, then files the result where tauri would. */
export async function relinkWithoutIce(bundle) {
  const wixTools = await findWixTools();
  const generated = await findWixOutput();
  if (!generated) {
    throw new Error(
      "the bundler failed before it generated WiX sources (no *.wixobj under " +
        `${join(releaseDir, "wix")}) - this is not an ICE failure, fix the build error above`,
    );
  }
  const mainWxs = await readFile(join(generated.dir, "main.wxs"), "utf8");
  const { present: extensions, missing } = extensionDlls(wixTools, mainWxs);
  if (missing.length > 0) {
    console.warn(
      `build-msi: not passing -ext for ${missing.join(", ")} (not in ${wixTools}); ` +
        `if the sources need one, light.exe will say so below`,
    );
  }
  const args = lightArgs({
    extensions,
    languages: bundle.languages ?? [bundle.language],
    objects: generated.objects,
    hasLocale: generated.hasLocale,
  });
  const light = join(wixTools, "light.exe");
  const command = describeCommand(light, args);

  console.warn(
    "build-msi: light.exe could not run ICE validation on this account (on this service-account " +
      "runner that is the unreachable Windows Installer service); relinking the bundler's own " +
      ".wixobj with -sval - ICE checks are skipped, see " +
      "apps/desktop/README.md#msi-build-on-the-ci-runner",
  );
  console.log(`build-msi: relink command (cwd ${generated.dir}): ${command}`);
  // tauri-bundler clears the environment before calling WiX for the same reason it is done
  // here: inherited variables make light.exe's external UI logger mis-parse its own errors.
  const env = {};
  for (const name of ["SystemRoot", "SYSTEMROOT", "TEMP", "TMP"]) {
    if (process.env[name] !== undefined) env[name] = process.env[name];
  }
  const result = await run(light, args, { cwd: generated.dir, env });
  if (result.code !== 0) {
    const why = lastErrorLine(result.output) || "(light.exe printed no recognizable error line)";
    throw new Error(
      `relink with -sval failed: light.exe exited ${result.code}; command: ${command}; ` +
        `light.exe said: ${why}`,
    );
  }
  const relinked = join(generated.dir, "output.msi");
  if (!existsSync(relinked)) {
    throw new Error(`relink reported success but wrote no output.msi; command: ${command}`);
  }

  // Same name `app_installer_output_path` gives the MSI: <productName>_<version>_<arch>_<lang>.msi
  const target = join(bundleMsiDir, msiTargetName(bundle, generated.arch));
  // Drop a stale MSI first: the cargo target cache can carry one over from an earlier run, and
  // `if-no-files-found: error` must not be satisfied by yesterday's package.
  await mkdir(bundleMsiDir, { recursive: true });
  await rm(target, { force: true });
  await rename(relinked, target);
  const size = await assertMsi(target);
  console.log(`build-msi: wrote ${target} (${Math.round(size / 1024)} KiB)`);
  console.log(
    "::warning title=MSI built without ICE validation::light.exe could not run ICE validation " +
      "on this runner (a service account cannot reach the Windows Installer service), so the MSI " +
      "was relinked with -sval. The package is built from the same WiX sources but its ICE " +
      "checks (file/registry/component rules, upgrade rules) did not run. See " +
      "apps/desktop/README.md#msi-build-on-the-ci-runner.",
  );
  return target;
}

/**
 * Both installers the bundler was asked for must exist: the WiX `.msi` and the NSIS
 * `*-setup.exe`.
 *
 * Tauri packages the requested targets in the order given and stops at the first failure, so a
 * run that produced only one of them would otherwise reach the upload step, where
 * `if-no-files-found: error` names the missing file but not the cause. The check is a pure
 * function over file names so it can be exercised off Windows.
 *
 * @param {string[]} msiNames file names found under `bundle/msi`
 * @param {string[]} setupNames file names found under `bundle/nsis`
 */
export function installerOutputProblems(msiNames, setupNames) {
  const problems = [];
  if (!msiNames.some((name) => name.endsWith(".msi")))
    problems.push("no .msi in src-tauri/target/release/bundle/msi");
  if (!setupNames.some((name) => name.endsWith("-setup.exe")))
    problems.push("no *-setup.exe in src-tauri/target/release/bundle/nsis");
  return problems;
}

/** File names in `dir` that satisfy `predicate`; an absent directory is an empty list. */
async function fileNames(dir, predicate) {
  try {
    const entries = await readdir(dir, { withFileTypes: true });
    return entries.filter((entry) => entry.isFile() && predicate(entry.name)).map((e) => e.name);
  } catch {
    return [];
  }
}

/** Fails when the bundler produced only one of the two installers it was asked for. */
async function assertInstallers() {
  const msi = await fileNames(bundleMsiDir, (name) => name.endsWith(".msi"));
  const setup = await fileNames(bundleNsisDir, (name) => name.endsWith("-setup.exe"));
  const problems = installerOutputProblems(msi, setup);
  if (problems.length > 0) {
    throw new Error(`${problems.join("; ")} - the bundler did not produce both installers`);
  }
  console.log(`build-msi: installers on disk: ${msi.join(", ")} and ${setup.join(", ")}`);
}

async function main() {
  if (process.platform !== "win32") {
    throw new Error("build-msi: the MSI bundle is Windows-only (see apps/desktop/README.md)");
  }
  const bundle = await readBundleConfig();

  // NSIS first: the `.exe` has no ICE step to fail, and Tauri stops at the first failing target,
  // so listing it first guarantees the setup executable survives the MSI relink below.
  const bundling = await run("cargo", ["tauri", "build", "--bundles", "nsis,msi"], {
    cwd: desktopDir,
    shell: process.platform === "win32",
  });
  if (bundling.code === 0) {
    console.log("build-msi: the bundler produced the MSI with full ICE validation");
    await assertInstallers();
    return;
  }
  if (!skipIce) {
    process.exitCode = bundling.code;
    return;
  }
  if (!isIceUnavailable(bundling.output)) {
    // Some other failure: candle, cargo, config. Do not hide it behind a relink.
    const why =
      lastErrorLine(bundling.output) || "(the bundler printed no recognizable error line)";
    console.error(
      `build-msi: not relinking: the bundler exited ${bundling.code} without the ` +
        `ICE-unavailable marker (LGHT0217 "Error executing ICE action" or LGHT0216 "0x643"). ` +
        `This is a real build failure, not the runner's service account. Last error line: ${why}`,
    );
    process.exitCode = bundling.code;
    return;
  }

  await relinkWithoutIce(bundle);
  await assertInstallers();
}

// Importable for tests (the ICE detection is the part worth checking off Windows).
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(`build-msi: ${error.message}`);
    process.exitCode = 1;
  });
}

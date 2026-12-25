/**
 * Fetches the bundled open-source font faces into packages/templates/fonts/.
 *
 * Sources are pinned by commit/release so that font metrics (and therefore
 * line-break decisions) never drift silently. Run `pnpm fonts:verify` to check
 * the vendored binaries against the recorded SHA-256 digests.
 *
 * Usage: pnpm fonts:fetch
 */
import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { unzipSync } from "fflate";

const here = path.dirname(fileURLToPath(import.meta.url));
const fontDir = path.join(here, "..", "packages", "templates", "fonts");

// Pinned google/fonts commits that still carry static TTF instances. Every family here was later
// replaced upstream by a variable font, so the commit (not the branch) is what keeps the bytes and
// therefore the advance widths reproducible.
const GF = {
  lora: "5d3408b6aca8b7367e232c4900c7b27b2c320466",
  merriweather: "e9263a54d43d89ddcf351c5ae8ab2179f1aebc89",
  montserrat: "9548902f8a5a0b4a0bb7427d93347a9ba9fd0f2e",
  oswald: "6e03a1eb25b837c82068de7e9521a62b6ccf742c",
  playfairDisplay: "c778ad7561ec09bb553e6a6569d893b1cb52372f",
  caveat: "52c319f5d50c762f3d5730ccc78aeac8167abbb7",
};

/** @type {{file: string, url?: string, fromZip?: {url: string, entry: string}}[]} */
const FACES = [
  ...["Regular", "Italic", "Bold", "BoldItalic"].map((w) => ({
    file: `Inter-${w}.ttf`,
    fromZip: {
      url: "https://github.com/rsms/inter/releases/download/v4.1/Inter-4.1.zip",
      entry: `extras/ttf/Inter-${w}.ttf`,
    },
  })),
  ...["Regular", "Italic", "Bold", "BoldItalic"].map((w) => ({
    file: `Merriweather-${w}.ttf`,
    url: `https://raw.githubusercontent.com/google/fonts/${GF.merriweather}/ofl/merriweather/Merriweather-${w}.ttf`,
  })),
  ...["Regular", "Italic", "Bold", "BoldItalic"].map((w) => ({
    file: `Lora-${w}.ttf`,
    url: `https://raw.githubusercontent.com/google/fonts/${GF.lora}/ofl/lora/Lora-${w}.ttf`,
  })),
  ...["Regular", "Italic", "Bold", "BoldItalic"].map((w) => ({
    file: `JetBrainsMono-${w}.ttf`,
    url: `https://raw.githubusercontent.com/JetBrains/JetBrainsMono/v2.304/fonts/ttf/JetBrainsMono-${w}.ttf`,
  })),
  ...["Regular", "Italic", "Bold", "BoldItalic"].map((w) => ({
    file: `Montserrat-${w}.ttf`,
    url: `https://raw.githubusercontent.com/google/fonts/${GF.montserrat}/ofl/montserrat/Montserrat-${w}.ttf`,
  })),
  ...["Regular", "Bold"].map((w) => ({
    file: `Oswald-${w}.ttf`,
    url: `https://raw.githubusercontent.com/google/fonts/${GF.oswald}/ofl/oswald/static/Oswald-${w}.ttf`,
  })),
  ...["Regular", "Italic", "Bold", "BoldItalic"].map((w) => ({
    file: `PlayfairDisplay-${w}.ttf`,
    url: `https://raw.githubusercontent.com/google/fonts/${GF.playfairDisplay}/ofl/playfairdisplay/PlayfairDisplay-${w}.ttf`,
  })),
  ...["Regular", "Bold"].map((w) => ({
    file: `Caveat-${w}.ttf`,
    url: `https://raw.githubusercontent.com/google/fonts/${GF.caveat}/ofl/caveat/Caveat-${w}.ttf`,
  })),
];

const zipCache = new Map();

async function fetchBytes(url) {
  const res = await fetch(url, { redirect: "follow" });
  if (!res.ok) throw new Error(`GET ${url} -> ${res.status}`);
  return new Uint8Array(await res.arrayBuffer());
}

async function bytesFor(face) {
  if (face.url) return fetchBytes(face.url);
  const { url, entry } = face.fromZip;
  let archive = zipCache.get(url);
  if (!archive) {
    archive = unzipSync(await fetchBytes(url));
    zipCache.set(url, archive);
  }
  const hit = archive[entry];
  if (!hit) throw new Error(`zip entry not found: ${entry}`);
  return hit;
}

await mkdir(fontDir, { recursive: true });

const manifest = [];
for (const face of FACES) {
  const bytes = await bytesFor(face);
  if (bytes.length < 10_000) throw new Error(`${face.file} looks truncated (${bytes.length} B)`);
  const magic = String.fromCharCode(...bytes.subarray(0, 4));
  if (!["\u0000\u0001\u0000\u0000", "OTTO", "true", "ttcf"].includes(magic)) {
    throw new Error(`${face.file} is not a TTF/OTF (magic ${JSON.stringify(magic)})`);
  }
  await writeFile(path.join(fontDir, face.file), bytes);
  manifest.push({ file: face.file, bytes: bytes.length, sha256: sha256(bytes) });
  console.log(`wrote ${face.file} (${bytes.length} B)`);
}

await writeFile(
  path.join(fontDir, "manifest.json"),
  `${JSON.stringify({ generatedBy: "scripts/fetch-fonts.mjs", faces: manifest }, null, 2)}\n`,
);

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

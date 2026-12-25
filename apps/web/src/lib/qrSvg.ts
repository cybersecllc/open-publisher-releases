/**
 * Built-in, offline QR Code generation (issue #206).
 *
 * `SPEC.md` §3.2 asks for a vector QR generator so flyers, postcards and business cards stay
 * local-first: no third-party site, no blurry PNG. This module is a small pure-TypeScript QR
 * encoder (byte mode, ISO/IEC 18004) plus an SVG writer whose output is deliberately inside the
 * documented subset `@opub/pdf` renders as **vector** geometry (`packages/pdf/src/svg.ts`):
 * `<svg viewBox>`, `<g fill>`, `<rect>`, `#RRGGBB` colours. No text, no `style`, no transform, no
 * raster. The same bytes render crisply on `PageCanvas` and in PDF exports with zero schema
 * changes — a QR code is just an `image/mime-type="image/svg+xml"` asset on an image frame.
 *
 * Determinism: the encoder reads no clock, no random source and no locale. The mask is chosen by
 * the standard penalty score with a lowest-index tie-break, so the same content always produces
 * byte-identical SVG. Content is never embedded as text (a URL full of `&`/`<` only changes which
 * modules are dark), and colours are validated against a tiny allowlist, so the generated document
 * cannot smuggle markup into the SVG.
 */

/** Error-correction levels, ordered as the format-information table expects (L=0 … H=3). */
export type QrErrorCorrection = "L" | "M" | "Q" | "H";

/** RGB hex (`#RGB`/`#RRGGBB`) or one of the two background sentinels. */
export type QrColour = string;

export interface QrSvgOptions {
  /** Dark-module colour. Default `#111827` (the app's default ink). */
  readonly foreground?: QrColour;
  /** Light background colour, or `"transparent"` to leave the page showing through. */
  readonly background?: QrColour;
  /** Error correction level. Default `"M"` (the usual balance for print). */
  readonly errorCorrection?: QrErrorCorrection;
  /** Quiet-zone width in modules. Default 4, the ISO minimum. */
  readonly quietZone?: number;
}

/** The MIME type an inserted QR code is stored as. */
export const QR_SVG_MIME = "image/svg+xml";

/** The default ink and paper colours the editor inserts QR codes with. */
export const DEFAULT_QR_FOREGROUND = "#111827";
export const DEFAULT_QR_BACKGROUND = "transparent";

/** Minimum and maximum symbol versions (1 = 21 modules, 40 = 177 modules). */
const MIN_VERSION = 1;
const MAX_VERSION = 40;

const EC_LEVEL_INDEX: Record<QrErrorCorrection, number> = { L: 0, M: 1, Q: 2, H: 3 };

/** Format bits per EC level, as the two/three-bit value placed in the symbol. */
const EC_FORMAT_BITS: readonly number[] = [1, 0, 3, 2];

/**
 * Error-correction codewords per block, indexed by `[ecLevel][version]`.
 * Source: ISO/IEC 18004 Table 9 (identical to the widely used Nayuki table).
 */
const ECC_CODEWORDS_PER_BLOCK: readonly (readonly number[])[] = [
  // 0    1    2    3    4    5    6    7    8    9   10   11   12   13   14   15   16   17   18   19   20   21   22   23   24   25   26   27   28   29   30   31   32   33   34   35   36   37   38   39   40
  [
    -1, 7, 10, 15, 20, 26, 18, 20, 24, 30, 18, 20, 24, 26, 30, 22, 24, 28, 30, 28, 28, 28, 28, 30,
    30, 26, 28, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30,
  ],
  [
    -1, 10, 16, 26, 18, 24, 16, 18, 22, 22, 26, 30, 22, 22, 24, 24, 28, 28, 26, 26, 26, 26, 28, 28,
    28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28,
  ],
  [
    -1, 13, 22, 18, 26, 18, 24, 18, 22, 20, 24, 28, 26, 24, 20, 30, 24, 28, 28, 26, 30, 28, 30, 30,
    30, 30, 28, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30,
  ],
  [
    -1, 17, 28, 22, 16, 22, 28, 26, 26, 24, 28, 24, 28, 22, 24, 24, 30, 28, 28, 26, 28, 30, 24, 30,
    30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30,
  ],
];

/**
 * Reed-Solomon blocks per symbol, indexed by `[ecLevel][version]`.
 * Source: ISO/IEC 18004 Table 9 (identical to the widely used Nayuki table).
 */
const NUM_ERROR_CORRECTION_BLOCKS: readonly (readonly number[])[] = [
  // 0  1  2  3  4  5  6  7  8  9 10 11 12 13 14 15 16 17 18 19 20 21 22 23 24 25 26 27 28 29 30 31 32 33 34 35 36 37 38 39 40
  [
    -1, 1, 1, 1, 1, 1, 2, 2, 2, 2, 4, 4, 4, 4, 4, 6, 6, 6, 6, 7, 8, 8, 9, 9, 10, 12, 12, 12, 13, 14,
    15, 16, 17, 18, 19, 19, 20, 21, 22, 24, 25,
  ],
  [
    -1, 1, 1, 1, 2, 2, 4, 4, 4, 5, 5, 5, 8, 9, 9, 10, 10, 11, 13, 14, 16, 17, 17, 18, 20, 21, 23,
    25, 26, 28, 29, 31, 33, 35, 37, 38, 40, 43, 45, 47, 49,
  ],
  [
    -1, 1, 1, 2, 2, 4, 4, 6, 6, 8, 8, 8, 10, 12, 16, 12, 17, 16, 18, 21, 20, 23, 23, 25, 27, 29, 34,
    34, 35, 38, 40, 43, 45, 48, 51, 53, 56, 59, 62, 65, 68,
  ],
  [
    -1, 1, 1, 2, 4, 4, 4, 5, 6, 8, 8, 11, 11, 16, 16, 18, 16, 19, 21, 25, 25, 25, 34, 30, 32, 35,
    37, 40, 42, 45, 48, 51, 54, 57, 60, 63, 66, 70, 74, 77, 81,
  ],
];

/** Raw data modules (data + ECC, before function patterns) for a version. */
function getNumRawDataModules(version: number): number {
  let result = (16 * version + 128) * version + 64;
  if (version >= 2) {
    const numAlign = Math.floor(version / 7) + 2;
    result -= (25 * numAlign - 10) * numAlign - 55;
    if (version >= 7) result -= 36;
  }
  return result;
}

/** Data codewords available in a version at an EC level. */
function getNumDataCodewords(version: number, ec: QrErrorCorrection): number {
  const level = EC_LEVEL_INDEX[ec];
  const eccPerBlock = ECC_CODEWORDS_PER_BLOCK[level]?.[version] as number;
  const blocks = NUM_ERROR_CORRECTION_BLOCKS[level]?.[version] as number;
  return Math.floor(getNumRawDataModules(version) / 8) - eccPerBlock * blocks;
}

// ---------------------------------------------------------------------------------------------
// Reed-Solomon over GF(2^8), polynomial 0x11D
// ---------------------------------------------------------------------------------------------

function gfMultiply(x: number, y: number): number {
  let z = 0;
  for (let i = 7; i >= 0; i--) {
    z = (z << 1) ^ ((z >>> 7) * 0x11d);
    z ^= ((y >>> i) & 1) * x;
  }
  return z & 0xff;
}

/** The generator polynomial's coefficients (omitting the leading 1), highest degree first. */
function reedSolomonDivisor(degree: number): Uint8Array {
  if (degree < 1 || degree > 255) throw new RangeError(`Invalid Reed-Solomon degree ${degree}`);
  const result = new Uint8Array(degree);
  result[degree - 1] = 1;
  let root = 1;
  for (let i = 0; i < degree; i++) {
    for (let j = 0; j < result.length; j++) {
      const scaled = gfMultiply(result[j] as number, root);
      result[j] = j + 1 < result.length ? scaled ^ (result[j + 1] as number) : scaled;
    }
    root = gfMultiply(root, 0x02);
  }
  return result;
}

function reedSolomonRemainder(data: Uint8Array, divisor: Uint8Array): Uint8Array {
  const result = new Uint8Array(divisor.length);
  for (const byte of data) {
    const factor = byte ^ (result[0] as number);
    result.copyWithin(0, 1);
    result[result.length - 1] = 0;
    for (let i = 0; i < divisor.length; i++) {
      result[i] = (result[i] as number) ^ gfMultiply(divisor[i] as number, factor);
    }
  }
  return result;
}

// ---------------------------------------------------------------------------------------------
// Data encoding (byte mode)
// ---------------------------------------------------------------------------------------------

/** Number of bits the byte-mode character-count field occupies for a version. */
function byteModeCountBits(version: number): number {
  return version <= 9 ? 8 : 16;
}

function pushBits(bits: number[], value: number, length: number): void {
  for (let i = length - 1; i >= 0; i--) bits.push((value >>> i) & 1);
}

/** The data codewords for `payload` in a fixed version, including terminator and padding bytes. */
function buildDataCodewords(
  payload: Uint8Array,
  version: number,
  ec: QrErrorCorrection,
): Uint8Array {
  const capacityBits = getNumDataCodewords(version, ec) * 8;
  const bits: number[] = [];
  pushBits(bits, 0b0100, 4); // byte mode
  pushBits(bits, payload.length, byteModeCountBits(version));
  for (const byte of payload) pushBits(bits, byte, 8);
  if (bits.length > capacityBits) throw new RangeError("QR payload does not fit the version");

  // Terminator, then pad to a codeword boundary, then the standard 0xEC/0x11 pad codewords.
  const terminator = Math.min(4, capacityBits - bits.length);
  for (let i = 0; i < terminator; i++) bits.push(0);
  while (bits.length % 8 !== 0) bits.push(0);

  const codewords = new Uint8Array(bits.length / 8);
  for (let i = 0; i < bits.length; i++) {
    if (bits[i] === 1) codewords[i >>> 3] = (codewords[i >>> 3] as number) | (1 << (7 - (i & 7)));
  }
  const result = new Uint8Array(capacityBits / 8);
  result.set(codewords);
  for (let i = codewords.length, pad = 0xec; i < result.length; i++, pad ^= 0xec ^ 0x11) {
    result[i] = pad;
  }
  return result;
}

/** Splits codewords into blocks, appends ECC and interleaves them, as the symbol needs. */
function addEccAndInterleave(data: Uint8Array, version: number, ec: QrErrorCorrection): Uint8Array {
  const level = EC_LEVEL_INDEX[ec];
  const numBlocks = NUM_ERROR_CORRECTION_BLOCKS[level]?.[version] as number;
  const blockEccLength = ECC_CODEWORDS_PER_BLOCK[level]?.[version] as number;
  const rawCodewords = Math.floor(getNumRawDataModules(version) / 8);
  const numShortBlocks = numBlocks - (rawCodewords % numBlocks);
  const shortBlockLength = Math.floor(rawCodewords / numBlocks);

  const divisor = reedSolomonDivisor(blockEccLength);
  const blocks: Uint8Array[] = [];
  let dataIndex = 0;
  for (let blockIndex = 0; blockIndex < numBlocks; blockIndex++) {
    const dataLength = shortBlockLength - blockEccLength + (blockIndex < numShortBlocks ? 0 : 1);
    const blockData = data.subarray(dataIndex, dataIndex + dataLength);
    dataIndex += dataLength;
    const ecc = reedSolomonRemainder(blockData, divisor);
    const block = new Uint8Array(shortBlockLength + 1);
    block.set(blockData);
    // Short blocks leave one zero placeholder between data and ECC so every row has equal length.
    block.set(ecc, blockData.length + (blockIndex < numShortBlocks ? 1 : 0));
    blocks.push(block);
  }
  if (dataIndex !== data.length)
    throw new Error("QR block split did not consume all data codewords");

  const firstBlock = blocks[0];
  if (firstBlock === undefined) throw new Error("QR block split produced no blocks");
  const result = new Uint8Array(rawCodewords);
  let resultIndex = 0;
  for (let i = 0; i < firstBlock.length; i++) {
    for (let j = 0; j < blocks.length; j++) {
      if (i !== shortBlockLength - blockEccLength || j >= numShortBlocks) {
        result[resultIndex++] = blocks[j]?.[i] as number;
      }
    }
  }
  if (resultIndex !== result.length) throw new Error("QR interleave produced the wrong length");
  return result;
}

// ---------------------------------------------------------------------------------------------
// Symbol construction
// ---------------------------------------------------------------------------------------------

function getAlignmentPatternPositions(version: number): number[] {
  if (version === 1) return [];
  const numAlign = Math.floor(version / 7) + 2;
  const step = version === 32 ? 26 : Math.ceil((version * 4 + 4) / (numAlign * 2 - 2)) * 2;
  const size = version * 4 + 17;
  const result = [6];
  for (let pos = size - 7; result.length < numAlign; pos -= step) result.splice(1, 0, pos);
  return result;
}

function getBit(value: number, index: number): boolean {
  return ((value >>> index) & 1) !== 0;
}

class QrMatrixBuilder {
  readonly size: number;
  readonly modules: boolean[][];
  private readonly isFunction: boolean[][];

  constructor(readonly version: number) {
    this.size = version * 4 + 17;
    this.modules = Array.from({ length: this.size }, () =>
      new Array<boolean>(this.size).fill(false),
    );
    this.isFunction = Array.from({ length: this.size }, () =>
      new Array<boolean>(this.size).fill(false),
    );
    this.drawFunctionPatterns();
  }

  private isDark(x: number, y: number): boolean {
    return this.modules[y]?.[x] ?? false;
  }

  private isFunctionAt(x: number, y: number): boolean {
    return this.isFunction[y]?.[x] ?? false;
  }

  private setFunctionModule(x: number, y: number, dark: boolean): void {
    (this.modules[y] as boolean[])[x] = dark;
    (this.isFunction[y] as boolean[])[x] = true;
  }

  private drawFunctionPatterns(): void {
    for (let i = 0; i < this.size; i++) {
      this.setFunctionModule(6, i, i % 2 === 0);
      this.setFunctionModule(i, 6, i % 2 === 0);
    }
    this.drawFinderPattern(3, 3);
    this.drawFinderPattern(this.size - 4, 3);
    this.drawFinderPattern(3, this.size - 4);

    const alignPositions = getAlignmentPatternPositions(this.version);
    const last = alignPositions.length - 1;
    for (let i = 0; i < alignPositions.length; i++) {
      for (let j = 0; j < alignPositions.length; j++) {
        if ((i === 0 && j === 0) || (i === 0 && j === last) || (i === last && j === 0)) continue;
        this.drawAlignmentPattern(alignPositions[i] as number, alignPositions[j] as number);
      }
    }
    this.drawFormatBits(0); // placeholder; the real mask is chosen later
    this.drawVersion();
  }

  private drawFinderPattern(x: number, y: number): void {
    for (let dy = -4; dy <= 4; dy++) {
      for (let dx = -4; dx <= 4; dx++) {
        const distance = Math.max(Math.abs(dx), Math.abs(dy));
        const xx = x + dx;
        const yy = y + dy;
        if (xx >= 0 && xx < this.size && yy >= 0 && yy < this.size) {
          this.setFunctionModule(xx, yy, distance !== 2 && distance !== 4);
        }
      }
    }
  }

  private drawAlignmentPattern(x: number, y: number): void {
    for (let dy = -2; dy <= 2; dy++) {
      for (let dx = -2; dx <= 2; dx++) {
        this.setFunctionModule(x + dx, y + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
      }
    }
  }

  private drawFormatBits(mask: number, ec: QrErrorCorrection = "M"): void {
    const data = ((EC_FORMAT_BITS[EC_LEVEL_INDEX[ec]] as number) << 3) | mask;
    let remainder = data;
    for (let i = 0; i < 10; i++) remainder = (remainder << 1) ^ ((remainder >>> 9) * 0x537);
    const bits = ((data << 10) | remainder) ^ 0x5412;
    if (bits >>> 15 !== 0) throw new Error("QR format bits overflowed");

    for (let i = 0; i <= 5; i++) this.setFunctionModule(8, i, getBit(bits, i));
    this.setFunctionModule(8, 7, getBit(bits, 6));
    this.setFunctionModule(8, 8, getBit(bits, 7));
    this.setFunctionModule(7, 8, getBit(bits, 8));
    for (let i = 9; i < 15; i++) this.setFunctionModule(14 - i, 8, getBit(bits, i));

    for (let i = 0; i < 8; i++) this.setFunctionModule(this.size - 1 - i, 8, getBit(bits, i));
    for (let i = 8; i < 15; i++) this.setFunctionModule(8, this.size - 15 + i, getBit(bits, i));
    this.setFunctionModule(8, this.size - 8, true); // always-dark module
  }

  private drawVersion(): void {
    if (this.version < 7) return;
    let remainder = this.version;
    for (let i = 0; i < 12; i++) remainder = (remainder << 1) ^ ((remainder >>> 11) * 0x1f25);
    const bits = (this.version << 12) | remainder;
    for (let i = 0; i < 18; i++) {
      const bit = getBit(bits, i);
      const a = this.size - 11 + (i % 3);
      const b = Math.floor(i / 3);
      this.setFunctionModule(a, b, bit);
      this.setFunctionModule(b, a, bit);
    }
  }

  private drawCodewords(data: Uint8Array): void {
    let i = 0;
    for (let right = this.size - 1; right >= 1; right -= 2) {
      if (right === 6) right = 5;
      for (let vertical = 0; vertical < this.size; vertical++) {
        for (let j = 0; j < 2; j++) {
          const x = right - j;
          const upward = ((right + 1) & 2) === 0;
          const y = upward ? this.size - 1 - vertical : vertical;
          if (!this.isFunctionAt(x, y) && i < data.length * 8) {
            (this.modules[y] as boolean[])[x] = getBit(data[i >>> 3] as number, 7 - (i & 7));
            i++;
          }
        }
      }
    }
    if (i !== data.length * 8) throw new Error("QR codewords did not fill the symbol");
  }

  private applyMask(mask: number): void {
    for (let y = 0; y < this.size; y++) {
      for (let x = 0; x < this.size; x++) {
        let invert: boolean;
        switch (mask) {
          case 0:
            invert = (x + y) % 2 === 0;
            break;
          case 1:
            invert = y % 2 === 0;
            break;
          case 2:
            invert = x % 3 === 0;
            break;
          case 3:
            invert = (x + y) % 3 === 0;
            break;
          case 4:
            invert = (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0;
            break;
          case 5:
            invert = ((x * y) % 2) + ((x * y) % 3) === 0;
            break;
          case 6:
            invert = (((x * y) % 2) + ((x * y) % 3)) % 2 === 0;
            break;
          case 7:
            invert = (((x + y) % 2) + ((x * y) % 3)) % 2 === 0;
            break;
          default:
            throw new RangeError(`Invalid QR mask ${mask}`);
        }
        if (!this.isFunctionAt(x, y) && invert) {
          (this.modules[y] as boolean[])[x] = !this.isDark(x, y);
        }
      }
    }
  }

  private drawFormatForMask(mask: number, ec: QrErrorCorrection): void {
    this.drawFormatBits(mask, ec);
  }

  private finderPenaltyAddHistory(runLength: number, history: number[]): void {
    if (history[0] === 0) runLength += this.size; // the light border before the first run
    history.pop();
    history.unshift(runLength);
  }

  private finderPenaltyCountPatterns(history: readonly number[]): number {
    const n = history[1] as number;
    const core =
      n > 0 && history[2] === n && history[3] === n * 3 && history[4] === n && history[5] === n;
    return (
      (core && (history[0] as number) >= n * 4 && (history[6] as number) >= n ? 1 : 0) +
      (core && (history[6] as number) >= n * 4 && (history[0] as number) >= n ? 1 : 0)
    );
  }

  private finderPenaltyTerminateAndCount(
    runColor: boolean,
    runLength: number,
    history: number[],
  ): number {
    if (runColor) {
      this.finderPenaltyAddHistory(runLength, history);
      runLength = 0;
    }
    runLength += this.size; // trailing light border
    this.finderPenaltyAddHistory(runLength, history);
    return this.finderPenaltyCountPatterns(history);
  }

  /** The standard four penalty rules; lower is better. */
  penaltyScore(): number {
    const N1 = 3;
    const N2 = 3;
    const N3 = 40;
    const N4 = 10;
    let result = 0;

    for (let y = 0; y < this.size; y++) {
      let runColor = false;
      let runLength = 0;
      const history = [0, 0, 0, 0, 0, 0, 0];
      for (let x = 0; x < this.size; x++) {
        const color = this.isDark(x, y);
        if (color === runColor) {
          runLength++;
          if (runLength === 5) result += N1;
          else if (runLength > 5) result++;
        } else {
          this.finderPenaltyAddHistory(runLength, history);
          if (!runColor) result += this.finderPenaltyCountPatterns(history) * N3;
          runColor = color;
          runLength = 1;
        }
      }
      result += this.finderPenaltyTerminateAndCount(runColor, runLength, history) * N3;
    }

    for (let x = 0; x < this.size; x++) {
      let runColor = false;
      let runLength = 0;
      const history = [0, 0, 0, 0, 0, 0, 0];
      for (let y = 0; y < this.size; y++) {
        const color = this.isDark(x, y);
        if (color === runColor) {
          runLength++;
          if (runLength === 5) result += N1;
          else if (runLength > 5) result++;
        } else {
          this.finderPenaltyAddHistory(runLength, history);
          if (!runColor) result += this.finderPenaltyCountPatterns(history) * N3;
          runColor = color;
          runLength = 1;
        }
      }
      result += this.finderPenaltyTerminateAndCount(runColor, runLength, history) * N3;
    }

    for (let y = 0; y < this.size - 1; y++) {
      for (let x = 0; x < this.size - 1; x++) {
        const color = this.isDark(x, y);
        if (
          color === this.isDark(x + 1, y) &&
          color === this.isDark(x, y + 1) &&
          color === this.isDark(x + 1, y + 1)
        ) {
          result += N2;
        }
      }
    }

    let dark = 0;
    for (const row of this.modules) for (const cell of row) if (cell) dark++;
    const total = this.size * this.size;
    const k = Math.ceil(Math.abs(dark * 20 - total * 10) / total) - 1;
    result += k * N4;
    return result;
  }

  /** Encodes `data` with the chosen mask, returning the final modules. */
  finish(data: Uint8Array, ec: QrErrorCorrection): boolean[][] {
    this.drawCodewords(data);
    let bestMask = 0;
    let bestPenalty = Number.POSITIVE_INFINITY;
    for (let mask = 0; mask < 8; mask++) {
      this.applyMask(mask);
      this.drawFormatForMask(mask, ec);
      const penalty = this.penaltyScore();
      if (penalty < bestPenalty) {
        bestPenalty = penalty;
        bestMask = mask;
      }
      this.applyMask(mask); // XOR again to undo
    }
    this.applyMask(bestMask);
    this.drawFormatForMask(bestMask, ec);
    return this.modules;
  }
}

/** The smallest version that holds `byteLength` bytes at `ec`, or `null` when nothing fits. */
function chooseVersion(byteLength: number, ec: QrErrorCorrection): number | null {
  for (let version = MIN_VERSION; version <= MAX_VERSION; version++) {
    const countBits = byteModeCountBits(version);
    if (byteLength >= 1 << countBits) continue;
    const capacityBits = getNumDataCodewords(version, ec) * 8;
    if (4 + countBits + byteLength * 8 <= capacityBits) return version;
  }
  return null;
}

function normalizeEc(ec: QrErrorCorrection | undefined): QrErrorCorrection {
  if (ec === undefined) return "M";
  if (!(ec in EC_LEVEL_INDEX))
    throw new RangeError(`Unknown QR error-correction level ${String(ec)}`);
  return ec;
}

/**
 * The QR module matrix for `content` (byte mode, UTF-8): `true` is a dark module.
 *
 * The outer array is rows, top to bottom; no quiet zone is included. The version is the smallest
 * that fits; content longer than a version-40 symbol at the chosen EC level throws `RangeError`.
 */
export function qrModuleMatrix(
  content: string,
  errorCorrection: QrErrorCorrection = "M",
): boolean[][] {
  const ec = normalizeEc(errorCorrection);
  if (typeof content !== "string") throw new TypeError("QR content must be a string");
  const payload = new TextEncoder().encode(content);
  const version = chooseVersion(payload.length, ec);
  if (version === null) {
    throw new RangeError(
      `QR content is too long (${payload.length} bytes at level ${ec}; maximum is ${maxPayloadBytes(ec)})`,
    );
  }
  const builder = new QrMatrixBuilder(version);
  const data = addEccAndInterleave(buildDataCodewords(payload, version, ec), version, ec);
  return builder.finish(data, ec);
}

/** Maximum UTF-8 payload bytes that fit at `ec`, for validation messages. */
function maxPayloadBytes(ec: QrErrorCorrection): number {
  for (let version = MAX_VERSION; version >= MIN_VERSION; version--) {
    const capacityBits = getNumDataCodewords(version, ec) * 8;
    let bytes = Math.floor((capacityBits - 4 - byteModeCountBits(version)) / 8);
    // Trim until the chosen version really is this one (character-count field can change bound).
    while (bytes >= 0 && chooseVersion(bytes, ec) !== version) bytes--;
    if (bytes >= 0) return bytes;
  }
  return 0;
}

// ---------------------------------------------------------------------------------------------
// SVG writer
// ---------------------------------------------------------------------------------------------

const HEX_COLOUR = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;

function normalizeColour(value: string, fallback: string, allowTransparent: boolean): string {
  const trimmed = value.trim();
  if (trimmed === "transparent" && allowTransparent) return "transparent";
  if (HEX_COLOUR.test(trimmed)) return trimmed.toLowerCase();
  if (trimmed === fallback) return fallback;
  throw new RangeError(
    `Unsupported QR colour ${JSON.stringify(value)}; use #RGB, #RRGGBB${
      allowTransparent ? " or transparent" : ""
    }`,
  );
}

/**
 * Renders `content` as a standalone, sanitized-safe SVG string.
 *
 * Dark modules are merged into horizontal runs so a symbol costs a few hundred `<rect>` elements
 * instead of one per module — small enough to embed, still plain vector geometry both renderers
 * paint identically. `quietZone` defaults to the ISO minimum of 4 modules; a transparent
 * background omits the backing rect entirely, so the page (and PDF) shows through.
 */
export function qrSvg(content: string, options: QrSvgOptions = {}): string {
  const ec = normalizeEc(options.errorCorrection);
  const foreground = normalizeColour(
    options.foreground ?? DEFAULT_QR_FOREGROUND,
    DEFAULT_QR_FOREGROUND,
    false,
  );
  const background = normalizeColour(
    options.background ?? DEFAULT_QR_BACKGROUND,
    DEFAULT_QR_BACKGROUND,
    true,
  );
  const quietZone = options.quietZone ?? 4;
  if (!Number.isInteger(quietZone) || quietZone < 0 || quietZone > 64) {
    throw new RangeError(`QR quiet zone must be an integer between 0 and 64 modules`);
  }

  const modules = qrModuleMatrix(content, ec);
  const size = modules.length;
  const total = size + quietZone * 2;

  const parts: string[] = [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${total} ${total}" role="img" aria-label="QR code">`,
  ];
  if (background !== "transparent") {
    parts.push(`<rect width="${total}" height="${total}" fill="${background}"/>`);
  }
  parts.push(`<g fill="${foreground}">`);
  for (let y = 0; y < size; y++) {
    const row = modules[y] ?? [];
    let x = 0;
    while (x < size) {
      if (!row[x]) {
        x++;
        continue;
      }
      const start = x;
      while (x < size && row[x]) x++;
      parts.push(
        `<rect x="${start + quietZone}" y="${y + quietZone}" width="${x - start}" height="1"/>`,
      );
    }
  }
  parts.push("</g>", "</svg>");
  return parts.join("");
}

/** Encodes `qrSvg` output as the bytes an image asset stores (UTF-8, no BOM). */
export function qrSvgBytes(content: string, options: QrSvgOptions = {}): Uint8Array {
  return new TextEncoder().encode(qrSvg(content, options));
}

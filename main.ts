import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { constants, crc32, deflateSync } from 'node:zlib';
import { optimizedDeflate } from './deflate.ts';
import { inflateScanlines, paeth, readScreenshot, signature } from './png-input.ts';

const maxAnswerBytes = 4 * 1024 * 1024;
const houseDeflate = { chunkSize: 32 * 1024, level: 9, strategy: constants.Z_DEFAULT_STRATEGY };
const rgba = { type: 6, channels: 4 } as const;

type ColourEncoding =
  | { type: 0; channels: 1; transparency?: Buffer }
  | { type: 2; channels: 3; transparency?: Buffer }
  | { type: 3; channels: 1; palette: Buffer; transparency?: Buffer }
  | { type: 4; channels: 2 }
  | { type: 6; channels: 4 };
type Form = ColourEncoding & { pixels: Buffer };
type ChunkType = 'IHDR' | 'PLTE' | 'tRNS' | 'IDAT' | 'IEND';

function packChunk(type: ChunkType, data: Buffer) {
  const out = Buffer.allocUnsafe(data.length + 12);
  out.writeUInt32BE(data.length);
  out.write(type, 4, 4, 'ascii');
  out.set(data, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
}

const endChunk = packChunk('IEND', Buffer.alloc(0));

function packPng(width: number, height: number, form: ColourEncoding, compressed: Buffer) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = form.type;
  const chunks = [signature, packChunk('IHDR', header)];
  if (form.type === 3) chunks.push(packChunk('PLTE', form.palette));
  if ('transparency' in form && form.transparency) chunks.push(packChunk('tRNS', form.transparency));
  chunks.push(packChunk('IDAT', compressed), endChunk);
  return Buffer.concat(chunks);
}

function sideChunkSize(form: ColourEncoding): number {
  return (form.type === 3 ? form.palette.length + 12 : 0) +
    ('transparency' in form && form.transparency ? form.transparency.length + 12 : 0);
}

function colourForms(pixels: Buffer): Form[] {
  const colours = new Map<number, number>();
  let grey = true;
  let opaque = true;
  let canUseKey = true;
  let key = -1;
  for (let p = 0; p < pixels.length; p += 4) {
    const colour = pixels.readUInt32BE(p);
    const rgb = colour >>> 8;
    const alpha = colour & 255;
    // Count full RGBA tuples, including RGB samples where alpha is zero.
    if (colours.size <= 256) colours.set(colour, (colours.get(colour) ?? 0) + 1);
    grey &&= pixels[p] === pixels[p + 1] && pixels[p] === pixels[p + 2];
    opaque &&= alpha === 255;
    if (alpha !== 255) {
      canUseKey &&= alpha === 0 && (key < 0 || key === rgb);
      key = rgb;
    }
  }
  // A tRNS key makes every occurrence of that RGB value transparent.
  if (canUseKey && key >= 0) {
    if (colours.size <= 256) {
      canUseKey = !colours.has((key * 256) + 255);
    } else {
      const opaqueKey = (key * 256) + 255;
      for (let p = 0; p < pixels.length; p += 4) {
        if (pixels.readUInt32BE(p) === opaqueKey) {
          canUseKey = false;
          break;
        }
      }
    }
  }

  const forms: Form[] = [];
  function addDirect(encoding: Exclude<ColourEncoding, { type: 3 }>) {
    if (encoding.type === 6) {
      forms.push({ ...encoding, pixels });
      return;
    }
    const samples = Buffer.allocUnsafe((pixels.length / 4) * encoding.channels);
    for (let src = 0, dest = 0; src < pixels.length; src += 4) {
      samples[dest++] = pixels[src];
      if (encoding.type === 2) {
        samples[dest++] = pixels[src + 1];
        samples[dest++] = pixels[src + 2];
      }
      if (encoding.type === 4) samples[dest++] = pixels[src + 3];
    }
    forms.push({ ...encoding, pixels: samples });
  }

  if (grey) {
    addDirect(opaque ? { type: 0, channels: 1 } : { type: 4, channels: 2 });
  } else {
    addDirect(opaque ? { type: 2, channels: 3 } : { type: 6, channels: 4 });
  }
  if (!opaque && canUseKey) {
    const transparency = Buffer.alloc(grey ? 2 : 6);
    transparency.writeUInt16BE(key >>> 16);
    if (!grey) {
      transparency.writeUInt16BE((key >>> 8) & 255, 2);
      transparency.writeUInt16BE(key & 255, 4);
    }
    addDirect(grey ? { type: 0, channels: 1, transparency } : { type: 2, channels: 3, transparency });
  }

  if (colours.size <= 256) {
    const values = Array.from(colours.keys());
    const alphaOrder = (a: number, b: number) => Number((a & 255) === 255) - Number((b & 255) === 255);
    const luminance = (c: number) => (c >>> 24) * 299 + ((c >>> 16) & 255) * 587 + ((c >>> 8) & 255) * 114;
    const orders = [
      values.toSorted(alphaOrder),
      values.toSorted((a, b) => alphaOrder(a, b) || colours.get(b)! - colours.get(a)!),
      values.toSorted((a, b) => alphaOrder(a, b) || luminance(a) - luminance(b) || a - b),
    ];
    const seen = new Set<string>();
    for (const order of orders) {
      const id = order.join(',');
      if (seen.has(id)) continue;
      seen.add(id);
      const palette = Buffer.allocUnsafe(order.length * 3);
      const alpha = Buffer.allocUnsafe(order.length);
      const indices = new Map<number, number>();
      let lastAlpha = -1;
      for (let i = 0; i < order.length; i++) {
        const colour = order[i];
        indices.set(colour, i);
        palette[3 * i] = colour >>> 24;
        palette[3 * i + 1] = colour >>> 16;
        palette[3 * i + 2] = colour >>> 8;
        alpha[i] = colour;
        if (alpha[i] !== 255) lastAlpha = i;
      }
      const indexed = Buffer.allocUnsafe(pixels.length / 4);
      for (let i = 0; i < indexed.length; i++) indexed[i] = indices.get(pixels.readUInt32BE(4 * i))!;
      forms.push({ type: 3, channels: 1, pixels: indexed, palette,
        transparency: lastAlpha < 0 ? undefined : alpha.subarray(0, lastAlpha + 1) });
    }
  }
  return forms;
}

function filterRows(pixels: Buffer, channels: number, width: number, height: number, paethOnly = false) {
  const stride = width * channels;
  const span = stride + 1;
  const streams = Array.from({ length: paethOnly ? 1 : 5 }, () => Buffer.allocUnsafe(span * height));
  const paethStream = streams[paethOnly ? 0 : 4];
  for (let y = 0; y < height; y++) {
    const row = y * stride;
    const out = y * span;
    paethStream[out] = 4;
    if (!paethOnly) {
      for (let f = 0; f < 4; f++) streams[f][out] = f;
      streams[0].set(pixels.subarray(row, row + stride), out + 1);
    }
    for (let x = 0; x < stride; x++) {
      const p = row + x;
      const left = x >= channels ? pixels[p - channels] : 0;
      const up = y ? pixels[p - stride] : 0;
      const corner = y && x >= channels ? pixels[p - stride - channels] : 0;
      const value = pixels[p];
      const i = out + 1 + x;
      paethStream[i] = value - paeth(left, up, corner);
      if (!paethOnly) {
        streams[1][i] = value - left;
        streams[2][i] = value - up;
        streams[3][i] = value - ((left + up) >>> 1);
      }
    }
  }
  return streams;
}

function adaptiveRows(streams: Buffer[], height: number) {
  const span = streams[0].length / height;
  const costs = Array.from({ length: 4 }, () => new Float64Array(height * 5));
  const pairs = new Uint32Array(65536);
  const counts = new Uint16Array(256);
  const entropy = Float64Array.from({ length: span + 1 }, (_, n) => n ? n * Math.log2(n) : 0);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    for (let f = 0; f < 5; f++) {
      const stream = streams[f];
      let sum = 0;
      let uniquePairs = 0;
      let changes = 0;
      let previous = stream[y * span];
      counts.fill(0);
      stamp++;
      for (let i = y * span + 1, end = (y + 1) * span; i < end; i++) {
        const v = stream[i];
        sum += v <= 128 ? v : 256 - v;
        counts[v]++;
        if (v !== previous) changes++;
        const pair = (previous << 8) | v;
        if (pairs[pair] !== stamp) {
          pairs[pair] = stamp;
          uniquePairs++;
        }
        previous = v;
      }
      let entropySum = 0;
      for (let v = 0; v < 256; v++) entropySum += entropy[counts[v]];
      const cell = y * 5 + f;
      costs[0][cell] = sum;
      costs[1][cell] = uniquePairs;
      costs[2][cell] = -entropySum;
      costs[3][cell] = 5 * uniquePairs + changes * 0.25 - entropySum * 0.025;
    }
  }

  function select(cost: Float64Array, switchCost: number) {
    // Viterbi over the five filters. A switch penalty rewards reuse across rows.
    const parent = new Uint8Array(height * 5);
    let previous = cost.slice(0, 5);
    for (let y = 1; y < height; y++) {
      let cheapest = 0;
      for (let f = 1; f < 5; f++) if (previous[f] < previous[cheapest]) cheapest = f;
      const current = new Float64Array(5);
      for (let f = 0; f < 5; f++) {
        const from = previous[f] <= previous[cheapest] + switchCost ? f : cheapest;
        parent[y * 5 + f] = from;
        current[f] = cost[y * 5 + f] + previous[from] + (from === f ? 0 : switchCost);
      }
      previous = current;
    }
    let filter = 0;
    for (let f = 1; f < 5; f++) if (previous[f] < previous[filter]) filter = f;
    const raw = Buffer.allocUnsafe(streams[0].length);
    for (let y = height - 1; y >= 0; y--) {
      streams[filter].copy(raw, y * span, y * span, (y + 1) * span);
      filter = parent[y * 5 + filter];
    }
    return raw;
  }
  return [select(costs[0], 0), select(costs[1], 0), select(costs[1], 7),
    select(costs[2], 100), select(costs[3], 24)];
}

function blockFilters(streams: Buffer[], stride: number, height: number, rowsPerBlock: number) {
  const raw = Buffer.allocUnsafe(height * stride);
  for (let y = 0; y < height; y += rowsPerBlock) {
    const start = y * stride;
    const end = Math.min(height, y + rowsPerBlock) * stride;
    const dictionary = raw.subarray(Math.max(0, start - 32768), start);
    let bestLength = Infinity;
    let best = streams[0];
    for (const stream of streams) {
      const size = deflateSync(stream.subarray(start, end), { level: 2, dictionary }).length;
      if (size < bestLength) {
        bestLength = size;
        best = stream;
      }
    }
    best.copy(raw, start, start, end);
  }
  return raw;
}

function verifies(stream: Buffer, raw: Buffer) {
  try {
    return inflateScanlines(stream, raw.length).equals(raw);
  } catch {
    return false;
  }
}

type Trial = { encoding: ColourEncoding; raw: Buffer; levelThreeSize: number; order: number };
type BestEncoding = { encoding: ColourEncoding; size: number; stream?: Buffer };

function searchEncodings({ width, height, pixels }: ReturnType<typeof readScreenshot>, best: BestEncoding) {
  const consider = (encoding: ColourEncoding, stream: Buffer) => {
    const size = stream.length + sideChunkSize(encoding);
    if (size < best.size) {
      best.size = size;
      best.encoding = encoding;
      best.stream = stream;
    }
  };

  const forms = colourForms(pixels);
  // Start with the house's exact settings. Every replacement must shrink the
  // complete PNG, including any palette or transparency chunk it adds.
  const rgbaFilters = forms.some(form => form.type === 6) ? filterRows(pixels, 4, width, height) : undefined;
  const baselineRaw = rgbaFilters?.[4] ?? filterRows(pixels, 4, width, height, true)[0];
  const baseline = deflateSync(baselineRaw, houseDeflate);
  consider(rgba, baseline);

  const trials: Trial[] = [];
  let order = 0;
  let triedUnfilteredPalette = false;
  for (const form of forms) {
    const { pixels: samples, ...encoding } = form;
    const stride = width * encoding.channels + 1;
    const filtered = encoding.type === 6 && rgbaFilters
      ? rgbaFilters : filterRows(samples, encoding.channels, width, height);
    const candidates = encoding.type === 3 ? filtered.slice() : filtered.concat(adaptiveRows(filtered, height));
    if (encoding.type !== 3 || !triedUnfilteredPalette) {
      candidates.push(blockFilters(candidates, stride, height, 12));
    }
    if (encoding.type === 3 && triedUnfilteredPalette) candidates.shift();
    triedUnfilteredPalette ||= encoding.type === 3;
    for (const [index, raw] of candidates.entries()) {
      if (candidates.slice(0, index).some(other => other.equals(raw))) continue;
      const levelThreeSize = deflateSync(raw, { level: 3 }).length + sideChunkSize(encoding);
      trials.push({ encoding, raw, levelThreeSize, order: order++ });
      trials.sort((a, b) => a.levelThreeSize - b.levelThreeSize || a.order - b.order);
      if (trials.length > 6) trials.pop();
    }
  }
  const ranked = trials.map(trial => {
    const stream = deflateSync(trial.raw, { level: 6 });
    consider(trial.encoding, stream);
    return { ...trial, size: stream.length + sideChunkSize(trial.encoding) };
  }).sort((a, b) => a.size - b.size || a.levelThreeSize - b.levelThreeSize || a.order - b.order);
  const first = ranked[0];
  consider(first.encoding, deflateSync(first.raw, { level: 9 }));
  if (first.levelThreeSize < first.raw.length * 0.07) {
    consider(first.encoding, deflateSync(first.raw, { level: 9, strategy: constants.Z_FILTERED }));
  }
  // Charge a full scanline byte for each LZ77 parse and Huffman refinement
  // pass. Small trial streams can afford more refinement and an RGBA alternate.
  const compressible = first.levelThreeSize < first.raw.length * 0.045;
  const tryRgbaAlternate = compressible && first.encoding.channels === 4;
  const passes = tryRgbaAlternate ? 3.25 : compressible ? 2 : 1.5;
  const work = { remaining: Math.floor(baselineRaw.length * passes) };
  const optimizedTrials = [];
  // Near-incompressible streams rarely benefit enough to justify another parse.
  if (first.size < first.raw.length * 0.94) optimizedTrials.push(first);
  if (optimizedTrials.length && (first.encoding.channels <= 2 || tryRgbaAlternate)) {
    const alternate = ranked.find(trial => trial.encoding.type !== first.encoding.type ||
      !trial.raw.equals(first.raw));
    if (alternate && alternate.size < 1.10 * first.size) optimizedTrials.push(alternate);
  }
  for (const { encoding, raw, levelThreeSize } of optimizedTrials) {
    if (work.remaining < raw.length) continue;
    const dense = levelThreeSize > raw.length * (encoding.channels === 1 ? 0.15 : 0.10);
    const optimized = optimizedDeflate(raw, width * encoding.channels + 1, encoding.channels,
      (best.stream ?? baseline).length, work, dense);
    if (optimized.length + sideChunkSize(encoding) < best.size && verifies(optimized, raw)) {
      consider(encoding, optimized);
    }
  }
}

function plainRgba(pixels: Buffer, width: number, height: number) {
  const stride = width * 4;
  const raw = Buffer.allocUnsafe((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    const row = y * (stride + 1);
    raw[row] = 0;
    pixels.copy(raw, row + 1, y * stride, (y + 1) * stride);
  }
  return deflateSync(raw, { level: 0 });
}

function compressScreenshot(png: Buffer, id: string) {
  const screenshot = readScreenshot(png);
  const { width, height, pixels } = screenshot;
  const best: BestEncoding = { encoding: rgba, size: Infinity };
  try {
    searchEncodings(screenshot, best);
  } catch (error) {
    const fallback = best.stream ? 'best completed encoding' : 'unfiltered RGBA';
    console.error(`${id}: compression search stopped, using ${fallback}`, error);
  }

  const answer = packPng(width, height, best.encoding, best.stream ?? plainRgba(pixels, width, height));
  if (answer.length > maxAnswerBytes) throw new Error('The PNG exceeds the contest answer limit');
  return answer;
}

const input = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const output = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
const ids = readdirSync(input, { withFileTypes: true })
  .filter(entry => entry.isDirectory() && /^i\d{3}$/.test(entry.name))
  .map(entry => entry.name)
  .sort();
for (const id of ids) {
  const directory = join(output, id);
  try {
    mkdirSync(directory, { recursive: true });
    const encoded = compressScreenshot(readFileSync(join(input, id, 'image.png')), id);
    writeFileSync(join(directory, 'image.png'), encoded);
  } catch (error) {
    console.error(`${id}: could not write an answer`, error);
  }
}

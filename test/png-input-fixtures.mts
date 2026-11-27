// node test/png-input-fixtures.mts generate /tmp/png-fixtures
// MAKEFUN_INPUT_DIR=/tmp/png-fixtures/input MAKEFUN_OUTPUT_DIR=/tmp/png-fixtures/output node main.ts
// node test/png-input-fixtures.mts verify /tmp/png-fixtures /path/to/checker/png.mjs
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { crc32, deflateSync } from 'node:zlib';
import { readScreenshot } from '../png-input.ts';

const width = 1280;
const height = 720;
const dimensions = { width, height };
type Pixel = number[];
type Sample = (x: number, y: number) => Pixel;
type Chunk = [string, Buffer];
type Fixture = {
  name: string;
  type: number;
  depth: number;
  channels: number;
  sample: Sample;
  rgba: (pixel: Pixel) => Pixel;
  palette?: Pixel[];
  alpha?: number[];
  key?: number[];
  interlaced?: boolean;
  split?: boolean;
};

const palette = [
  [18, 43, 70], [41, 56, 102], [228, 208, 50], [25, 200, 159],
  [12, 25, 31], [167, 48, 80], [108, 69, 210], [38, 150, 93],
];
const alpha = [0, 113, 0, 235, 255];
const tile = (x: number, y: number) => (x >>> 5) + 3 * (y >>> 4) + ((x + y) >>> 7);
const grey = (x: number, y: number) => (x + (y >>> 1) + tile(x, y)) & 255;
const rgb = (x: number, y: number) => [grey(x, y), (x + 2 * y) & 255, (y + tile(x, y)) & 255];
const transparentRgb = [3, 45, 127];
const fixtures: Fixture[] = [
  { name: '2-bit palette', type: 3, depth: 2, channels: 1, palette: palette.slice(0, 4),
    sample: (x, y) => [tile(x, y) & 3], rgba: ([i]) => [...palette[i], 255] },
  { name: '4-bit palette with tRNS, Adam7', type: 3, depth: 4, channels: 1, palette, alpha, interlaced: true,
    sample: (x, y) => [tile(x, y) & 7], rgba: ([i]) => [...palette[i], alpha[i] ?? 255] },
  { name: '2-bit greyscale with tRNS', type: 0, depth: 2, channels: 1, key: [1],
    sample: (x, y) => [tile(x, y) & 3], rgba: ([i]) => [i * 85, i * 85, i * 85, i === 1 ? 0 : 255] },
  { name: '8-bit greyscale with alpha', type: 4, depth: 8, channels: 2,
    sample: (x, y) => [grey(x, y), tile(x, y) % 7 === 0 ? 0 : (y + x % 5) & 255],
    rgba: ([g, a]) => [g, g, g, a] },
  { name: '16-bit RGBA with exact 8-bit equivalents', type: 6, depth: 16, channels: 4,
    sample: (x, y) => [...rgb(x, y), (tile(x, y) & 3) ? 255 : 0].map(v => v * 257),
    rgba: pixel => pixel.map(v => v / 257) },
  { name: '16-bit RGB with tRNS', type: 2, depth: 16, channels: 3,
    key: transparentRgb.map(v => v * 257),
    sample: (x, y) => ((tile(x, y) & 3) ? rgb(x, y) : transparentRgb).map(v => v * 257),
    rgba: pixel => [...pixel.map(v => v / 257), pixel.every((v, i) => v === transparentRgb[i] * 257) ? 0 : 255] },
  { name: '8-bit RGBA, Adam7', type: 6, depth: 8, channels: 4, interlaced: true,
    sample: (x, y) => [...rgb(x, y), (x + y) % 5 === 0 ? 0 : (x ^ y) & 255], rgba: pixel => pixel },
  { name: '8-bit RGB, split IDAT and ancillary chunks', type: 2, depth: 8, channels: 3, split: true,
    sample: rgb, rgba: pixel => [...pixel, 255] },
];
const irreducible: Fixture = {
  ...fixtures[4], name: '16-bit sample requiring more than 8 bits',
  sample: (x, y) => x === 0 && y === 0 ? [1, 0, 0, 65535] : fixtures[4].sample(x, y),
};

// Each number identifies which Adam7 pass transmits that cell of the 8x8 tile.
const adam7Tile = [
  '05351535', '66666666', '45454545', '66666666',
  '25352535', '66666666', '45454545', '66666666',
];

function chunk([name, data]: Chunk) {
  const label = Buffer.from(name, 'ascii');
  const output = Buffer.alloc(data.length + 12);
  output.writeUInt32BE(data.length);
  output.set(label, 4);
  output.set(data, 8);
  output.writeUInt32BE(crc32(output.subarray(4, output.length - 4)), output.length - 4);
  return output;
}

function sourcePng(fixture: Fixture) {
  const { type, depth, channels, sample, interlaced, palette, alpha, key, split } = fixture;
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(height, 4);
  header[8] = depth;
  header[9] = type;
  header[12] = Number(!!interlaced);
  const chunks: Chunk[] = [['IHDR', header]];
  if (palette) chunks.push(['PLTE', Buffer.from(palette.flat())]);
  if (alpha) chunks.push(['tRNS', Buffer.from(alpha)]);
  if (key) {
    const data = Buffer.alloc(2 * key.length);
    key.forEach((value, i) => data.writeUInt16BE(value, i * 2));
    chunks.push(['tRNS', data]);
  }

  const rows: Buffer[] = [];
  const step = Math.ceil(depth * channels / 8);
  for (let pass = 0; pass < (interlaced ? 7 : 1); pass++) {
    let previous: Buffer | undefined;
    for (let y = 0; y < height; y++) {
      const columns: number[] = [];
      for (let x = 0; x < width; x++) {
        if (!interlaced || Number(adam7Tile[y % 8][x % 8]) === pass) columns.push(x);
      }
      if (columns.length === 0) continue;

      const row = Buffer.alloc(Math.ceil(columns.length * channels * depth / 8));
      let i = 0;
      for (const x of columns) {
        for (const value of sample(x, y)) {
          if (depth === 16) row.writeUInt16BE(value, i * 2);
          else if (depth === 8) row[i] = value;
          else row[Math.floor(i * depth / 8)] |= value << (8 - depth - i * depth % 8);
          i++;
        }
      }
      const filtered = Buffer.alloc(row.length + 1);
      const filter = filtered[0] = (rows.length + pass) % 5;
      for (let i = 0; i < row.length; i++) {
        const a = row[i - step] ?? 0;
        const b = previous?.[i] ?? 0;
        const c = previous?.[i - step] ?? 0;
        const p = a + b - c;
        let paeth = a;
        if (Math.abs(p - b) < Math.abs(p - paeth)) paeth = b;
        if (Math.abs(p - c) < Math.abs(p - paeth)) paeth = c;
        filtered[1 + i] = row[i] - [0, a, b, (a + b) >> 1, paeth][filter];
      }
      rows.push(filtered);
      previous = row;
    }
  }

  const zlib = deflateSync(Buffer.concat(rows), { level: 0 });
  if (split) {
    const gamma = Buffer.alloc(4);
    gamma.writeUInt32BE(45455);
    const middle = Math.floor(zlib.length / 2);
    chunks.push(['gAMA', gamma], ['tEXt', Buffer.from('Description\0Input fixture')],
      ['IDAT', zlib.subarray(0, 1)], ['IDAT', Buffer.alloc(0)], ['IDAT', zlib.subarray(1, middle)],
      ['IDAT', Buffer.concat([zlib.subarray(middle), Buffer.alloc(2)])],
      ['tEXt', Buffer.from('Comment\0After the image stream')]);
  } else {
    chunks.push(['IDAT', zlib]);
  }
  chunks.push(['IEND', Buffer.alloc(0)]);
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), ...chunks.map(chunk)]);
}

function expectedPixels(fixture: Fixture) {
  const pixels = Buffer.allocUnsafe(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) pixels.set(fixture.rgba(fixture.sample(x, y)), (y * width + x) * 4);
  }
  return pixels;
}

const [command, root, checker] = process.argv.slice(2);
assert(root, 'Give the directory for the generated fixtures');
const id = (index: number) => 'i' + String(index + 1).padStart(3, '0');
if (command === 'generate') {
  for (const [index, fixture] of fixtures.entries()) {
    const directory = join(root, 'input', id(index));
    mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, 'image.png'), sourcePng(fixture));
  }
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, 'irreducible-16bit.png'), sourcePng(irreducible));
} else if (command === 'verify') {
  assert(checker, 'Give the kit checker/png.mjs path');
  const { decodePng } = await import(pathToFileURL(resolve(checker)).href);
  for (const [index, fixture] of fixtures.entries()) {
    const input = readFileSync(join(root, 'input', id(index), 'image.png'));
    const output = readFileSync(join(root, 'output', id(index), 'image.png'));
    const expected = expectedPixels(fixture);
    assert(readScreenshot(input).pixels.equals(expected), fixture.name);
    const decoded = decodePng(output, dimensions);
    assert(decoded.ok, decoded.why);
    assert(Buffer.from(decoded.rgba).equals(expected), fixture.name);
    assert(output.length < input.length, fixture.name);
    const chunks: string[] = [];
    for (let i = 8; i < output.length; i += 12 + output.readUInt32BE(i)) chunks.push(output.toString('ascii', i + 4, i + 8));
    assert.equal(chunks.filter(name => name === 'IDAT').length, 1, fixture.name);
    console.log(`${id(index)} ${fixture.name}  ${input.length} -> ${output.length} bytes`);
  }
  const negative = readFileSync(join(root, 'irreducible-16bit.png'));
  assert.throws(() => readScreenshot(negative), /cannot be represented losslessly at 8 bits/);
  console.log('Rejected the nonrepresentable 16-bit sample');
} else {
  throw new Error('Expected generate or verify');
}

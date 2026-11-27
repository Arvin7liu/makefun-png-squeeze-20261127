import { crc32, inflateSync, type Inflate } from 'node:zlib';

export const signature = Buffer.from('89504e470d0a1a0a', 'hex');

const formats = new Map([
  [0, { channels: 1, depths: [1, 2, 4, 8, 16] }],
  [2, { channels: 3, depths: [8, 16] }],
  [3, { channels: 1, depths: [1, 2, 4, 8] }],
  [4, { channels: 2, depths: [8, 16] }],
  [6, { channels: 4, depths: [8, 16] }],
]);
const straight = [[0, 0, 1, 1]];
const adam7 = [
  [0, 0, 8, 8], [4, 0, 8, 8], [0, 4, 4, 8], [2, 0, 4, 4],
  [0, 2, 2, 4], [1, 0, 2, 2], [0, 1, 1, 2],
];

export function paeth(left: number, up: number, corner: number): number {
  const dl = Math.abs(up - corner);
  const du = Math.abs(left - corner);
  const dc = Math.abs(left + up - 2 * corner);
  if (dl <= du && dl <= dc) return left;
  return du <= dc ? up : corner;
}

export function inflateScanlines(stream: Buffer, length: number, paddingFrom = stream.length): Buffer {
  const result = inflateSync(stream, { maxOutputLength: length, info: true });
  const { buffer, engine } = result as unknown as { buffer: Buffer; engine: Inflate };
  if (buffer.length !== length || engine.bytesWritten < paddingFrom) {
    throw new Error('PNG IDAT must contain one complete zlib stream of the expected size');
  }
  return buffer;
}

function readChunks(png: Buffer) {
  if (!png.subarray(0, 8).equals(signature) || png.length < 33 ||
      png.readUInt32BE(8) !== 13 || png.toString('ascii', 12, 16) !== 'IHDR') {
    throw new Error('Invalid PNG header');
  }
  const width = png.readUInt32BE(16);
  const height = png.readUInt32BE(20);
  const depth = png[24];
  const type = png[25];
  const interlace = png[28];
  const format = formats.get(type);
  if (!width || !height || !format?.depths.includes(depth) || png[26] || png[27] || interlace > 1) {
    throw new Error('Invalid PNG dimensions or format');
  }

  let palette: Buffer | undefined;
  let transparency: Buffer | undefined;
  const parts: Buffer[] = [];
  let idatEnded = false;
  for (let offset = 8; offset + 12 <= png.length;) {
    const size = png.readUInt32BE(offset);
    const end = offset + 8 + size;
    if (size > 0x7fffffff || end + 4 > png.length) throw new Error('Truncated PNG chunk');
    const name = png.toString('latin1', offset + 4, offset + 8);
    if (!/^[A-Za-z]{4}$/.test(name) ||
        crc32(png.subarray(offset + 4, end)) !== png.readUInt32BE(end)) {
      throw new Error('Invalid PNG chunk name or CRC');
    }
    const data = png.subarray(offset + 8, end);
    if (name !== 'IDAT' && parts.length) idatEnded = true;
    switch (name) {
      case 'IHDR':
        if (offset !== 8) throw new Error('Duplicate PNG header');
        break;
      case 'PLTE':
        if (palette || transparency || parts.length || type === 0 || type === 4 || !size ||
            size % 3 || size > 3 * (type === 3 ? 1 << depth : 256)) {
          throw new Error('Invalid PNG palette');
        }
        palette = data;
        break;
      case 'tRNS':
        if (transparency || parts.length ||
            (type === 3 ? !palette || !size || size > palette.length / 3 :
              type === 0 ? size !== 2 : type === 2 ? size !== 6 : true)) {
          throw new Error('Invalid PNG transparency chunk');
        }
        transparency = data;
        break;
      case 'IDAT':
        if (idatEnded || (type === 3 && !palette)) throw new Error('Invalid PNG IDAT order');
        parts.push(data);
        break;
      case 'IEND':
        if (size || end + 4 !== png.length || !parts.length) throw new Error('Invalid PNG end chunk');
        return { width, height, depth, type, interlace, channels: format.channels, palette, transparency, parts };
      default:
        if (name.charCodeAt(0) < 97) throw new Error(`Unsupported critical PNG chunk ${name}`);
    }
    offset = end + 4;
  }
  throw new Error('Missing PNG end chunk');
}

function unfilter(data: Buffer, start: number, length: number, step: number, hasPrevious: boolean) {
  const filter = data[start - 1];
  if (filter === 0) return;
  if (filter > 4) throw new Error('Unknown PNG scanline filter');
  const previous = start - length - 1;
  for (let x = 0; x < length; x++) {
    const left = x >= step ? data[start + x - step] : 0;
    const up = hasPrevious ? data[previous + x] : 0;
    const corner = hasPrevious && x >= step ? data[previous + x - step] : 0;
    const prediction = filter === 1 ? left : filter === 2 ? up :
      filter === 3 ? (left + up) >>> 1 : paeth(left, up, corner);
    data[start + x] += prediction;
  }
}

export function readScreenshot(png: Buffer) {
  const { width, height, depth, type, interlace, channels, palette, transparency, parts } = readChunks(png);
  const bitsPerPixel = depth * channels;
  const filterStep = Math.ceil(bitsPerPixel / 8);
  const passes = (interlace ? adam7 : straight).map(([x, y, dx, dy]) => {
    const columns = Math.ceil((width - x) / dx);
    const rows = Math.ceil((height - y) / dy);
    return { x, y, dx, dy, columns, rows, rowBytes: Math.ceil(columns * bitsPerPixel / 8) };
  }).filter(pass => pass.columns > 0 && pass.rows > 0);
  const length = passes.reduce((sum, pass) => sum + pass.rows * (1 + pass.rowBytes), 0);
  const stream = parts.length === 1 ? parts[0] : Buffer.concat(parts);
  // A decoder can ignore padding after zlib in the final input IDAT.
  const scanlines = inflateScanlines(stream, length, stream.length - parts[parts.length - 1].length);
  const pixels = Buffer.allocUnsafe(width * height * 4);
  const maxSample = (1 << depth) - 1;
  const keys: number[] = [];
  if (transparency && type !== 3) {
    for (let i = 0; i < transparency.length; i += 2) {
      keys.push(transparency.readUInt16BE(i) & maxSample);
    }
  }

  function sample(row: number, index: number) {
    if (depth === 8) return scanlines[row + index];
    if (depth === 16) return scanlines.readUInt16BE(row + index * 2);
    const bit = index * depth;
    return (scanlines[row + (bit >>> 3)] >>> (8 - depth - (bit & 7))) & maxSample;
  }

  function eightBit(value: number) {
    if (depth === 8) return value;
    if (depth < 8) return value * (255 / maxSample);
    // A 16-bit sample is exactly representable at 8 bits if expanding the
    // output byte to 16 bits reproduces the source sample.
    if (value % 257) throw new Error('A 16-bit PNG sample cannot be represented losslessly at 8 bits');
    return value / 257;
  }

  let offset = 0;
  for (const { x, y, dx, dy, columns, rows, rowBytes } of passes) {
    for (let row = 0; row < rows; row++) {
      const start = offset + 1;
      offset += 1 + rowBytes;
      unfilter(scanlines, start, rowBytes, filterStep, row > 0);
      let out = ((y + row * dy) * width + x) * 4;
      if (type === 6 && depth === 8 && dx === 1) {
        scanlines.copy(pixels, out, start, offset);
        continue;
      }
      for (let column = 0, index = 0; column < columns; column++, index += channels, out += dx * 4) {
        const value = sample(start, index);
        if (type === 3) {
          const entry = value * 3;
          if (!palette || entry + 2 >= palette.length) throw new Error('PNG palette index is out of bounds');
          pixels[out] = palette[entry];
          pixels[out + 1] = palette[entry + 1];
          pixels[out + 2] = palette[entry + 2];
          pixels[out + 3] = transparency?.[value] ?? 255;
        } else if (type === 0 || type === 4) {
          const grey = eightBit(value);
          pixels[out] = pixels[out + 1] = pixels[out + 2] = grey;
          pixels[out + 3] = type === 4 ? eightBit(sample(start, index + 1)) : value === keys[0] ? 0 : 255;
        } else {
          const green = sample(start, index + 1);
          const blue = sample(start, index + 2);
          pixels[out] = eightBit(value);
          pixels[out + 1] = eightBit(green);
          pixels[out + 2] = eightBit(blue);
          pixels[out + 3] = type === 6 ? eightBit(sample(start, index + 3)) :
            value === keys[0] && green === keys[1] && blue === keys[2] ? 0 : 255;
        }
      }
    }
  }
  return { width, height, pixels };
}

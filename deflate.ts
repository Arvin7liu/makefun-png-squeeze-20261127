// A bounded LZ77 search and a bit-cost parser for the DEFLATE streams in PNG.
const lengthBase = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31,
  35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const lengthExtra = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2,
  3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const distanceBase = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193,
  257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const distanceExtra = distanceBase.map((_, i) => Math.max(0, (i >>> 1) - 1));

function symbolTable(bases: number[], limit: number) {
  const table = new Uint8Array(limit + 1);
  for (let i = 0; i < bases.length; i++) table.fill(i, bases[i], bases[i + 1] ?? limit + 1);
  return table;
}

const lengthCode = symbolTable(lengthBase, 258);
const distanceCode = symbolTable(distanceBase, 32768);
const rangeLog = Uint8Array.from({ length: 33 }, (_, i) => Math.floor(Math.log2(i || 1)));
const lengthEnd = lengthBase.slice(1).concat(259);
const fullRangeLog = lengthBase.map((start, code) => rangeLog[lengthEnd[code] - start]);
const fullRangeStart = lengthBase.map((start, code) => start * 6 + fullRangeLog[code]);
const fullRangeEnd = lengthEnd.map((end, code) => (end - (1 << fullRangeLog[code])) * 6 + fullRangeLog[code]);

function codeLengths(frequencies: Int32Array, maximum: number) {
  // Halving nonzero weights if an unconstrained tree is too deep keeps all symbols in the tree.
  const weights = new Int32Array(frequencies.length * 2);
  const parent = new Int32Array(weights.length);
  const result = new Uint8Array(frequencies.length);
  const leaves: number[] = [];
  for (let symbol = 0; symbol < frequencies.length; symbol++) {
    if (frequencies[symbol]) leaves.push(symbol);
  }
  if (leaves.length < 2) {
    result[leaves[0] ?? 0] = 1;
    return result;
  }
  for (let shift = 0; ; shift++) {
    for (const symbol of leaves) weights[symbol] = 1 + ((frequencies[symbol] - 1) >>> shift);
    leaves.sort((a, b) => weights[a] - weights[b] || a - b);
    let leaf = 0;
    let branch = frequencies.length;
    let next = branch;
    function take() {
      if (leaf === leaves.length || (branch < next && weights[branch] < weights[leaves[leaf]])) {
        return branch++;
      }
      return leaves[leaf++];
    }
    for (let i = 1; i < leaves.length; i++) {
      const a = take();
      const b = take();
      parent[a] = parent[b] = next;
      weights[next++] = weights[a] + weights[b];
    }
    const root = next - 1;
    parent[root] = 0;
    let largest = 0;
    for (const symbol of leaves) {
      let depth = 0;
      for (let node = symbol; node !== root; node = parent[node]) depth++;
      result[symbol] = depth;
      largest = Math.max(largest, depth);
    }
    if (largest <= maximum) return result;
  }
}

function treeCodes(lengths: Uint8Array) {
  const counts = new Uint16Array(16);
  const next = new Uint16Array(16);
  for (const length of lengths) if (length) counts[length]++;
  for (let i = 1; i < next.length; i++) next[i] = (next[i - 1] + counts[i - 1]) << 1;
  return Uint16Array.from(lengths, length => {
    if (length === 0) return 0;
    let code = next[length]++;
    let written = 0;
    for (let bit = 0; bit < length; bit++, code >>>= 1) written = (written << 1) | (code & 1);
    return written;
  });
}

class BitWriter {
  bytes: Buffer;
  offset = 2;
  bits = 0;
  pending = 0;

  constructor(capacity: number) {
    this.bytes = Buffer.allocUnsafe(capacity);
    // CM=8 (DEFLATE), CINFO=7 (32 KiB), FDICT=0, and valid FCHECK.
    this.bytes[0] = 0x78;
    this.bytes[1] = 0xda;
  }

  write(value: number, count: number) {
    this.pending |= value << this.bits;
    this.bits += count;
    while (this.bits >= 8) {
      if (this.offset >= this.bytes.length) {
        const larger = Buffer.allocUnsafe(this.bytes.length * 2);
        larger.set(this.bytes);
        this.bytes = larger;
      }
      this.bytes[this.offset++] = this.pending & 255;
      this.pending >>>= 8;
      this.bits -= 8;
    }
  }

  finish(source: Buffer) {
    if (this.bits) this.write(0, 8 - this.bits);
    let low = 1;
    let high = 0;
    for (let i = 0; i < source.length;) {
      const end = Math.min(i + 5552, source.length);
      while (i < end) {
        low += source[i++];
        high += low;
      }
      low %= 65521;
      high %= 65521;
    }
    return Buffer.concat([this.bytes.subarray(0, this.offset),
      Buffer.from([high >>> 8, high & 255, low >>> 8, low & 255])]);
  }
}

type Matches = {
  nearLength: Uint16Array;
  nearDistance: Uint16Array;
  middleLength: Uint16Array;
  middleDistance: Uint16Array;
  longest: Uint16Array;
  distance: Uint16Array;
};

const windowSize = 32768;
const hashMask = (1 << 17) - 1;

function matchFinder(raw: Buffer, stride: number, period: number, blockSize: number, dense: boolean) {
  const words = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  const heads = new Int32Array(hashMask + 1).fill(-1);
  const links = new Int32Array(windowSize);
  const runHeads = new Int32Array(hashMask + 1).fill(-1);
  const runLinks = new Int32Array(windowSize);
  const longHeads = new Int32Array(hashMask + 1).fill(-1);
  const longLinks = new Int32Array(windowSize);
  const repeats = new Uint16Array(raw.length);
  const shortDepth = dense ? 16 : period === 1 ? 72 : 30;
  const longDepth = dense ? 8 : period === 1 ? 32 : 16;
  const rowDepth = dense ? 2 : period === 1 ? 12 : 3;
  const matches: Matches = {
    nearLength: new Uint16Array(blockSize),
    nearDistance: new Uint16Array(blockSize),
    middleLength: new Uint16Array(blockSize),
    middleDistance: new Uint16Array(blockSize),
    longest: new Uint16Array(blockSize),
    distance: new Uint16Array(blockSize),
  };
  const { nearLength, nearDistance, middleLength, middleDistance, longest, distance } = matches;
  for (let i = raw.length - period - 1; i >= 0; i--) {
    if (raw[i] === raw[i + period]) repeats[i] = Math.min(258, repeats[i + 1] + 1);
  }
  function extend(p: number, source: number, limit: number, length: number) {
    while (length + 4 <= limit && words.getUint32(p + length) === words.getUint32(source + length)) {
      length += 4;
    }
    while (length < limit && raw[p + length] === raw[source + length]) length++;
    return length;
  }

  return function findBlock(start: number, end: number): Matches {
    for (const array of Object.values(matches)) array.fill(0, 0, end - start);
    for (let p = start; p < end && p + 2 < raw.length; p++) {
      const index = p - start;
      const limit = Math.min(258, end - p);
      const prefix = (raw[p] << 16) | (raw[p + 1] << 8) | raw[p + 2];
      const hash = (Math.imul(prefix, 0x9e3779b1) >>> 15) & hashMask;
      const ring = p & (windowSize - 1);
      const repeat = repeats[p];
      const runHash = (hash ^ (Math.imul(repeat, 0x85ebca6b) >>> 15)) & hashMask;
      let near = 2;
      let closest = 0;
      let best = 2;
      let bestDistance = 0;
      let middle = 2;
      let middleDist = 0;
      const previous = p - 1;
      if (limit >= 3 && previous >= 0 && raw[p] === raw[previous] &&
          raw[p + 1] === raw[p] && raw[p + 2] === raw[p]) {
        near = best = period === 1 ? Math.min(limit, repeats[previous]) : extend(p, previous, limit, 3);
        closest = bestDistance = 1;
      }
      if (best < limit && p >= period && repeats[p - period] > best) {
        best = Math.min(limit, repeats[p - period]);
        bestDistance = period;
      }
      const earliest = Math.max(0, p - windowSize);
      let source = heads[hash];
      for (let depth = 0; best < limit && source >= earliest && depth < shortDepth; depth++) {
        if (raw[source] === raw[p] && raw[source + 1] === raw[p + 1] && raw[source + 2] === raw[p + 2]) {
          const dist = p - source;
          if (!closest || dist < closest || raw[source + best] === raw[p + best]) {
            let known = 3;
            if (repeat >= 4 && repeats[source] >= 4 && (period < 4 || raw[source + 3] === raw[p + 3])) {
              known = Math.min(limit, repeat + period, repeats[source] + period);
            }
            const length = extend(p, source, limit, known);
            if (!closest || dist < closest) {
              near = length;
              closest = dist;
            }
            if (length > best || (length === best && dist < bestDistance)) {
              if (length > best && bestDistance < dist) {
                middle = best;
                middleDist = bestDistance;
              }
              best = length;
              bestDistance = dist;
            }
          }
        }
        if (source === earliest) break;
        source = links[source & (windowSize - 1)];
      }

      if (p + 8 <= raw.length) {
        const first = words.getUint32(p);
        const next = words.getUint32(p + 4);
        const longHash = (Math.imul(first, 0x9e3779b1) ^ Math.imul(next, 0x85ebca6b)) >>> 15;
        let source = longHeads[longHash];
        for (let depth = 0; best < limit && source >= earliest && depth < longDepth; depth++) {
          if (raw[source + best] === raw[p + best] &&
              words.getUint32(source) === first && words.getUint32(source + 4) === next) {
            const length = extend(p, source, limit, Math.min(limit, 8));
            const dist = p - source;
            if (length > best || (length === best && dist < bestDistance)) {
              if (length > best && bestDistance < dist) {
                middle = best;
                middleDist = bestDistance;
              }
              best = length;
              bestDistance = dist;
            }
          }
          if (source === earliest) break;
          source = longLinks[source & (windowSize - 1)];
        }
        longLinks[ring] = longHeads[longHash];
        longHeads[longHash] = p;
      }

      // Row-aligned matches and matches at the same place in a repeated run
      // reach useful predecessors even when the ordinary hash chain is crowded.
      const availableRows = Math.min(rowDepth, Math.floor((p - earliest) / stride));
      for (let row = 1; best < limit && row <= availableRows; row++) {
        const dist = stride * row;
        const source = p - dist;
        if (raw[source + best] === raw[p + best] &&
            raw[source] === raw[p] && raw[source + 1] === raw[p + 1] && raw[source + 2] === raw[p + 2]) {
          const length = extend(p, source, limit, 3);
          if (length > best) {
            if (bestDistance < dist) {
              middle = best;
              middleDist = bestDistance;
            }
            best = length;
            bestDistance = dist;
          }
        }
      }
      if (repeat >= 6 && repeat < 258) {
        let source = runHeads[runHash];
        for (let depth = 0; best < limit && source >= earliest && depth < 8; depth++) {
          if (repeats[source] === repeat && (period < 4 || raw[source + 3] === raw[p + 3]) &&
              raw[source + best] === raw[p + best] &&
              raw[source] === raw[p] && raw[source + 1] === raw[p + 1] && raw[source + 2] === raw[p + 2]) {
            // The periodic prefix and its length agree. Check the following bytes.
            const length = extend(p, source, limit, Math.min(limit, repeat + period));
            if (length > best) {
              if (bestDistance < p - source) {
                middle = best;
                middleDist = bestDistance;
              }
              best = length;
              bestDistance = p - source;
            }
          }
          if (source === earliest) break;
          source = runLinks[source & (windowSize - 1)];
        }
        runLinks[ring] = runHeads[runHash];
        runHeads[runHash] = p;
      }
      links[ring] = heads[hash];
      heads[hash] = p;
      if (limit < 3) continue;
      if (closest && closest !== bestDistance) {
        nearLength[index] = near;
        nearDistance[index] = closest;
      }
      if (middleDist && middleDist !== closest && middleDist < bestDistance) {
        middleLength[index] = middle;
        middleDistance[index] = middleDist;
      }
      if (bestDistance) {
        longest[index] = best;
        distance[index] = bestDistance;
      }
    }
    return matches;
  };
}

type Tokens = { values: Uint32Array; used: number; literals: Int32Array; distances: Int32Array };

function collect(raw: Buffer, start: number, size: number, lengths: Uint16Array, distances: Uint16Array): Tokens {
  const values = new Uint32Array(size);
  const literalFreq = new Int32Array(286);
  const distanceFreq = new Int32Array(30);
  let used = 0;
  for (let i = 0; i < size;) {
    const length = lengths[i];
    if (length >= 3) {
      const distance = distances[i];
      values[used++] = (distance << 9) | length;
      literalFreq[257 + lengthCode[length]]++;
      distanceFreq[distanceCode[distance]]++;
      i += length;
    } else {
      const byte = raw[start + i++];
      values[used++] = byte;
      literalFreq[byte]++;
    }
  }
  literalFreq[256]++;
  return { values, used, literals: literalFreq, distances: distanceFreq };
}

function parseWorkspace(blockSize: number) {
  return {
    costs: new Int32Array(blockSize + 33),
    minima: new Int32Array((blockSize + 33) * 6),
    chosenLength: new Uint16Array(blockSize),
    chosenDistance: new Uint16Array(blockSize),
  };
}

function parse(raw: Buffer, start: number, n: number, matches: Matches, model: Tokens,
  workspace: ReturnType<typeof parseWorkspace>) {
  const lengthPrices = codeLengths(model.literals, 15);
  const distancePrices = codeLengths(model.distances, 15);
  const literalPrice = Uint8Array.from(lengthPrices.subarray(0, 256), cost => cost || 13);
  const lengthPrice = Uint8Array.from(lengthExtra, (extra, i) => extra + (lengthPrices[257 + i] || 12));
  const distancePrice = Uint8Array.from(distanceExtra, (extra, symbol) =>
    extra + (distancePrices[symbol] || 11));

  // Each length symbol covers a short interval. A sparse table of suffix costs
  // finds the best end position in that interval without visiting every length.
  const { costs, minima, chosenLength, chosenDistance } = workspace;
  costs.fill(0x3fffffff, n + 1, n + 33);
  for (let p = n; p < n + 33; p++) minima.fill(p, p * 6, p * 6 + 6);
  costs[n] = 0;
  function priceRange(position: number, start: number, end: number, distanceCost: number) {
    let best = 0x7fffffff;
    for (let symbol = lengthCode[start]; start <= end; symbol++) {
      const next = lengthEnd[symbol];
      const offset = position * 6;
      let left: number;
      let right: number;
      if (start === lengthBase[symbol] && next <= end + 1) {
        left = minima[offset + fullRangeStart[symbol]];
        right = minima[offset + fullRangeEnd[symbol]];
      } else {
        const stop = Math.min(end + 1, next);
        const log = rangeLog[stop - start];
        left = minima[(position + start) * 6 + log];
        right = minima[(position + stop - (1 << log)) * 6 + log];
      }
      const target = costs[left] < costs[right] ? left : right;
      const price = (costs[target] + distanceCost + lengthPrice[symbol]) * 512 + 258 - (target - position);
      if (price < best) best = price;
      start = next;
    }
    return best;
  }
  for (let i = n - 1; i >= 0; i--) {
    let best = (costs[i + 1] + literalPrice[raw[start + i]]) * 512 + 257;
    let bestDistance = 0;
    const long = matches.longest[i];
    const longDistance = matches.distance[i];
    const near = matches.nearLength[i];
    const nearDistance = matches.nearDistance[i];
    const mid = matches.middleLength[i];
    const midDistance = matches.middleDistance[i];
    const longPrice = distancePrice[distanceCode[longDistance]];
    const nearPrice = distancePrice[distanceCode[nearDistance]];
    const midPrice = distancePrice[distanceCode[midDistance]];
    let length = 3;
    while (length <= long) {
      let distance = longDistance;
      let end = long;
      let price = longPrice;
      if (length <= mid && midPrice < price) {
        distance = midDistance;
        end = mid;
        price = midPrice;
      }
      if (length <= near && nearPrice < price) {
        distance = nearDistance;
        end = near;
        price = nearPrice;
      }
      const candidate = priceRange(i, length, end, price);
      if (candidate < best) {
        best = candidate;
        bestDistance = distance;
      }
      length = end + 1;
    }
    costs[i] = best >>> 9;
    chosenLength[i] = 258 - (best & 511);
    chosenDistance[i] = bestDistance;
    const entry = i * 6;
    let left = i;
    minima[entry] = left;
    for (let level = 1, delta = 6; level < 6; level++, delta <<= 1) {
      const right = minima[entry + delta + level - 1];
      if (costs[right] <= costs[left]) left = right;
      minima[entry + level] = left;
    }
  }
  return collect(raw, start, n, chosenLength, chosenDistance);
}

const headerOrder = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
const repeatBits = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 2, 3, 7];

function dynamicBlock(tokens: Tokens) {
  const literals = codeLengths(tokens.literals, 15);
  const distances = codeLengths(tokens.distances, 15);
  let lc = literals.length;
  let dc = distances.length;
  while (lc > 257 && !literals[lc - 1]) lc--;
  while (dc > 1 && !distances[dc - 1]) dc--;
  const lengths = Uint8Array.from([...literals.subarray(0, lc), ...distances.subarray(0, dc)]);
  const symbols: number[] = [];
  const repeats: number[] = [];
  const counts = new Int32Array(19);
  function push(symbol: number, extra = 0) {
    symbols.push(symbol);
    repeats.push(extra);
    counts[symbol]++;
  }
  for (let i = 0; i < lengths.length;) {
    const value = lengths[i];
    let end = i + 1;
    while (end < lengths.length && lengths[end] === value) end++;
    let count = end - i;
    i = end;
    if (value === 0) {
      while (count >= 11) {
        const size = Math.min(count, 138);
        push(18, size - 11);
        count -= size;
      }
      if (count >= 3) {
        push(17, count - 3);
        count = 0;
      }
    } else {
      push(value);
      count--;
      while (count >= 3) {
        const size = Math.min(count, 6);
        push(16, size - 3);
        count -= size;
      }
    }
    while (count-- > 0) push(value);
  }
  // Inflate requires a complete code-length tree even when the stream only uses one code.
  if (symbols.every(symbol => symbol === symbols[0])) counts[(symbols[0] + 1) % 19] = 1;
  const header = codeLengths(counts, 7);
  let hc = headerOrder.length;
  while (hc > 4 && !header[headerOrder[hc - 1]]) hc--;
  let bits = 17 + hc * 3;
  for (const symbol of symbols) bits += header[symbol] + repeatBits[symbol];
  for (let i = 0; i < lc; i++) {
    bits += tokens.literals[i] * (literals[i] + (i >= 257 ? lengthExtra[i - 257] : 0));
  }
  for (let i = 0; i < dc; i++) bits += tokens.distances[i] * (distances[i] + distanceExtra[i]);
  return { values: tokens.values, used: tokens.used, literals, distances,
    lc, dc, header, hc, symbols, repeats, bits };
}

function writeBlock(out: BitWriter, block: ReturnType<typeof dynamicBlock>, last: boolean) {
  const { values, used, literals, distances, lc, dc, header, hc, symbols, repeats } = block;
  const headerCode = treeCodes(header);
  out.write(last ? 5 : 4, 3);
  out.write(lc - 257, 5);
  out.write(dc - 1, 5);
  out.write(hc - 4, 4);
  for (let i = 0; i < hc; i++) out.write(header[headerOrder[i]], 3);
  for (let i = 0; i < symbols.length; i++) {
    const symbol = symbols[i];
    out.write(headerCode[symbol], header[symbol]);
    out.write(repeats[i], repeatBits[symbol]);
  }

  const literalCode = treeCodes(literals);
  const distCode = treeCodes(distances);
  for (let i = 0; i < used; i++) {
    const token = values[i];
    if (token < 256) {
      out.write(literalCode[token], literals[token]);
      continue;
    }
    const length = token & 511;
    const distance = token >>> 9;
    const l = lengthCode[length];
    const d = distanceCode[distance];
    out.write(literalCode[l + 257], literals[l + 257]);
    out.write(length - lengthBase[l], lengthExtra[l]);
    out.write(distCode[d], distances[d]);
    out.write(distance - distanceBase[d], distanceExtra[d]);
  }
  out.write(literalCode[256], literals[256]);
}

function writePartition(out: BitWriter, blocks: ReturnType<typeof dynamicBlock>[]) {
  const tokenCount = blocks.reduce((sum, block) => sum + block.used, 0);
  const values = new Uint32Array(tokenCount);
  const cuts = [0];
  let offset = 0;
  for (const block of blocks) {
    values.set(block.values.subarray(0, block.used), offset);
    const pieces = Math.ceil(block.used / 3072);
    for (let i = 1; i <= pieces; i++) cuts.push(offset + Math.floor(i * block.used / pieces));
    offset += block.used;
  }

  // Make the next DEFLATE block end at one of the nearby token boundaries.
  // Match distances stay valid when a block is split or merged.
  const costs = new Float64Array(cuts.length);
  const edges: { to: number; block: ReturnType<typeof dynamicBlock> }[] = [];
  for (let i = cuts.length - 2; i >= 0; i--) {
    const literals = new Int32Array(286);
    const distances = new Int32Array(30);
    literals[256] = 1;
    let best = Infinity;
    let from = cuts[i];
    for (let j = i + 1; j < cuts.length && j <= i + 7; j++) {
      const end = cuts[j];
      if (end - cuts[i] > 18000) break;
      for (; from < end; from++) {
        const token = values[from];
        if (token < 256) {
          literals[token]++;
        } else {
          literals[257 + lengthCode[token & 511]]++;
          distances[distanceCode[token >>> 9]]++;
        }
      }
      const tokens = { values: values.subarray(cuts[i], end), used: end - cuts[i], literals, distances };
      const block = dynamicBlock(tokens);
      const cost = block.bits + costs[j];
      if (cost < best) {
        best = cost;
        edges[i] = { to: j, block };
      }
    }
    costs[i] = best;
  }
  const originalBits = blocks.reduce((sum, block) => sum + block.bits, 0);
  if (costs[0] >= originalBits) {
    blocks.forEach((block, index) => writeBlock(out, block, index === blocks.length - 1));
    return;
  }
  for (let i = 0; i < cuts.length - 1;) {
    const { to, block } = edges[i];
    writeBlock(out, block, to === cuts.length - 1);
    i = to;
  }
}

export function optimizedDeflate(raw: Buffer, stride: number, channels: number, estimate: number,
  work = { remaining: raw.length * 2 }, dense = false) {
  const out = new BitWriter(estimate + 32);
  if (raw.length === 0) {
    out.write(3, 3); // A final fixed-Huffman block.
    out.write(0, 7); // Fixed Huffman symbol 256, end of block.
    return out.finish(raw);
  }
  const target = channels === 1 ? 210000 : 150000;
  const blockSize = Math.min(raw.length, target < stride ? target : Math.round(target / stride) * stride);
  const finder = matchFinder(raw, stride, channels, blockSize, dense);
  const workspace = parseWorkspace(blockSize);
  work.remaining -= raw.length;
  const blockCount = Math.ceil(raw.length / blockSize);
  // Spread the refinement allowance across the stream. A block costs its
  // uncompressed byte length, so the budget applies to any image dimensions.
  const refinements = Math.min(blockCount, Math.floor(Math.max(0, work.remaining) / blockSize));
  const blocks: ReturnType<typeof dynamicBlock>[] = [];
  for (let start = 0, index = 0; start < raw.length; start += blockSize, index++) {
    const end = Math.min(raw.length, start + blockSize);
    const size = end - start;
    const matches = finder(start, end);
    const greedy = collect(raw, start, size, matches.longest, matches.distance);
    const first = parse(raw, start, size, matches, greedy, workspace);
    let block = dynamicBlock(first);
    const refine = Math.floor((index + 1) * refinements / blockCount) >
      Math.floor(index * refinements / blockCount);
    if (refine) {
      work.remaining -= size;
      const revision = dynamicBlock(parse(raw, start, size, matches, first, workspace));
      if (revision.bits < block.bits) block = revision;
    }
    const original = dynamicBlock(greedy);
    if (original.bits < block.bits) block = original;
    block.values = block.values.slice(0, block.used);
    blocks.push(block);
  }
  writePartition(out, blocks);
  return out.finish(raw);
}

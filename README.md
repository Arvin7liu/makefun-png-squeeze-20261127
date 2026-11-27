# PNG Squeeze

PNG Squeeze is a lossless compressor for the make.fun contest `png-squeeze-01-run-20261127`. It reads each instance's `image.png` and writes a smaller PNG when it finds one, preserving every RGBA sample, including RGB under fully transparent pixels. Answers use the contest's 8-bit, non-interlaced format with a single IDAT chunk. [Contest rules](https://make.fun/bounty/png-squeeze-01-run-20261127)

## Run

Use Node.js 22.18 or newer in the Node 22 series. The program uses Node's built-in modules and TypeScript type stripping.

```sh
node main.ts
```

By default, the program reads `/input/iNNN/image.png` and writes `/output/iNNN/image.png`. It creates each output directory. Set `MAKEFUN_INPUT_DIR` and `MAKEFUN_OUTPUT_DIR` to use other directories.

Each instance runs independently. If its compression search throws, the program writes the best completed encoding or falls back to unfiltered RGBA. If an input cannot be read or decoded, the program reports the error and continues without writing a new PNG for that instance.

To run the published practice set locally, set `KIT` to the root of the extracted contest kit, then run the compressor and the kit's scorer from this repository:

```sh
KIT=/path/to/png-squeeze-01-run-20261127-kit

MAKEFUN_INPUT_DIR="$KIT/practice/input" \
  MAKEFUN_OUTPUT_DIR="$PWD/out/practice" \
  node main.ts

MAKEFUN_OUTPUT_DIR="$PWD/out/practice" \
  MAKEFUN_REFERENCE_DIR="$KIT/practice/reference" \
  MAKEFUN_SCORES_DIR="$PWD/out/practice-score" \
  node "$KIT/program/scorer/score.ts"

cat out/practice-score/scores.json
```

## Compression

The reader expands inputs to exact 8-bit RGBA samples. It handles packed palettes, greyscale, transparency keys, Adam7, and split IDAT streams. A 16-bit input is accepted when each stored sample has an exact 8-bit equivalent. Metadata that the contest checker excludes is dropped.

Each image starts with the house encoding, RGBA with the Paeth row filter and zlib level 9. The search compares lossless greyscale, palette, RGB, and alpha representations where the samples allow them. It tries fixed and adaptive row filters, ranks candidates with zlib, and refines promising streams with a bounded LZ77 and Huffman search.

Candidates compete on total PNG bytes, including palette and transparency chunks. A custom DEFLATE stream must round-trip to the original scanlines before it can win. Search effort depends on scanline sizes and trial compression results, which keeps output deterministic across runs.

## Results

These are whole-set wall times on one pinned CPU with Node.js 22.23.4. The official practice score was 768,167 against fixed-paeth's 420,399. All eight practice images and all eight heavy-set images were smaller than their house counterparts.

| Set | Score or validation | Output bytes | Time |
|---|---:|---:|---:|
| Official practice | 768,167 | 510,711 | 26.1 s |
| Heavy screenshots | 741,229 | 1,839,604 | 32.3 s |
| Synthetic PNG edge cases | 8 of 8 exact | 667,825 | 27.7 s |

The slowest measured run was a mixed stress set at 35.0 seconds. See [the fixture generator](test/png-input-fixtures.mts) for commands to recreate and verify the synthetic set.

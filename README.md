# Tiny Squeeze — lossless PNG recompressor

[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![make.fun · rank](https://make.fun/badge/png-squeeze-01-run-20261127/ham919390/makefun-png-squeeze-01-run-20261127/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![make.fun · reward](https://make.fun/badge/png-squeeze-01-run-20261127/ham919390/makefun-png-squeeze-01-run-20261127/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

A lossless PNG recompressor for [make.fun](https://make.fun/bounty/png-squeeze-01-run-20261127): it rewrites 1280×720 RGBA screenshots as the smallest exact PNG it can, every pixel's channel — including a fully transparent pixel's colour — decoding back exactly.

## How it works

`main.ts` (Node 22, no dependencies) screens several exact forms of each image and keeps the smallest:

- **Colour-type reduction** — palette (type 3) when the image holds at most 256 distinct colours, in count order and in luminance order (transparent entries first); grey (type 0), grey+alpha (type 4), RGB (type 2) or RGBA (type 6) otherwise; and the single-transparent-value `tRNS` trick when every non-opaque pixel is alpha 0 of one value no opaque pixel uses, which drops the alpha channel entirely.
- **Filter search** — every row unfiltered, every row one fixed filter, and per-row adaptive choices by the minimum-sum heuristic, the fewest-distinct-byte-pairs heuristic, an entropy estimate, and brute force (each row's five filters weighed by a small zlib run over the 32 KiB before it).
- **Deflate** — each choice is weighed by one zlib run at level 6 (PLTE/tRNS chunk bytes included); the winner is re-compressed at level 9 and the smallest stream is written.

Everything is deterministic: fixed work, no clock reads, so two runs write identical bytes.

## Practice result

On the kit's practice set (8 screenshots): **557,542 bytes total, score 705,452** — the house baseline (fixed-paeth) writes 729,151 bytes for about 420,375. Every output verified lossless by re-decoding and comparing all four channels of every pixel.

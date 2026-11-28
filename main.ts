// png-squeeze-01-run-20261127: a lossless PNG recompressor for 1280x720 RGBA screenshots.
// Node 22, no dependencies. Reads /input/<id>/image.png, writes /output/<id>/image.png.
//
// Strategy (all deterministic, no clock reads):
//  1. Decode the stored PNG (filter 0 rows) to RGBA pixels.
//  2. Screen several exact forms of the image:
//     - palette (colour type 3) when it holds at most 256 distinct RGBA colours,
//       in two orders: by count (transparent entries first) and by luminance;
//     - grey (type 0), grey+alpha (type 4), RGB (type 2) or RGBA (type 6), with the
//       single-transparent-value tRNS trick when every non-opaque pixel is alpha 0
//       of one value no opaque pixel uses (drops the alpha channel entirely).
//  3. For each form, screen filter choices: every row unfiltered, every row one fixed
//     filter (0-4), and per-row adaptive choices by the minimum-sum heuristic, the
//     fewest-distinct-byte-pairs heuristic, an entropy estimate, and brute force
//     (each row's five filters weighed by a small zlib run over the 32 KiB before it).
//     Each choice is weighed by one zlib run at level 6, PLTE/tRNS chunk bytes included.
//  4. The winner's filtered data is re-compressed at zlib level 9 (default, memLevel 9
//     and filtered strategies); the smallest stream is written.
// Only IHDR, PLTE, tRNS, IDAT and IEND chunks are written, bit depth 8, never interlaced.
import { readFileSync, writeFileSync, mkdirSync, readdirSync } from 'node:fs';
import { inflateSync, deflateSync, constants } from 'node:zlib';
import { join } from 'node:path';

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

function crc32(buf) {
  let table = crc32.t;
  if (!table) {
    table = crc32.t = new Int32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
      table[n] = c;
    }
  }
  let c = 0xFFFFFFFF;
  for (let i = 0; i < buf.length; i++) c = table[(c ^ buf[i]) & 0xFF] ^ (c >>> 8);
  return (c ^ 0xFFFFFFFF) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}

function decodePng(buf) {
  let pos = 8;
  let w = 0, h = 0, bitDepth = 0, colorType = 0;
  const idat = [];
  while (pos < buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString('ascii', pos + 4, pos + 8);
    const data = buf.subarray(pos + 8, pos + 8 + len);
    if (type === 'IHDR') { w = data.readUInt32BE(0); h = data.readUInt32BE(4); bitDepth = data[8]; colorType = data[9]; }
    else if (type === 'IDAT') idat.push(data);
    pos += 12 + len;
  }
  const raw = inflateSync(Buffer.concat(idat));
  const bpp = colorType === 6 ? 4 : colorType === 2 ? 3 : colorType === 4 ? 2 : 1;
  const stride = w * bpp;
  const out = Buffer.alloc(w * h * bpp);
  let prev = Buffer.alloc(stride);
  for (let y = 0; y < h; y++) {
    const f = raw[y * (stride + 1)];
    const row = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    const dst = out.subarray(y * stride, (y + 1) * stride);
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? dst[x - bpp] : 0;
      const b = prev[x];
      const c = x >= bpp ? prev[x - bpp] : 0;
      const v = row[x];
      let r;
      if (f === 0) r = v;
      else if (f === 1) r = v + a;
      else if (f === 2) r = v + b;
      else if (f === 3) r = v + ((a + b) >> 1);
      else { const p = a + b - c; const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c); r = v + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c); }
      dst[x] = r & 0xFF;
    }
    prev = dst;
  }
  return { w, h, bitDepth, colorType, data: out };
}

function scoreFiltered(buf) {
  let s = 0;
  for (let i = 0; i < buf.length; i++) { const v = buf[i]; s += v > 127 ? 256 - v : v; }
  return s;
}
function pairsOf(row, seen, stamp) {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) { seen[pair] = stamp; n++; }
  }
  return n;
}
function entropyCost(row, hist) {
  hist.fill(0);
  for (let i = 0; i < row.length; i++) hist[row[i]]++;
  let s = 0;
  for (let i = 0; i < 256; i++) { const c = hist[i]; if (c) s -= c * Math.log2(c); }
  return s;
}
function filterRowInto(row, prev, bpp, f, out) {
  const n = row.length;
  out[0] = f;
  for (let x = 0; x < n; x++) {
    const a = x >= bpp ? row[x - bpp] : 0;
    const b = prev ? prev[x] : 0;
    const c = x >= bpp && prev ? prev[x - bpp] : 0;
    let pred;
    if (f === 0) pred = 0;
    else if (f === 1) pred = a;
    else if (f === 2) pred = b;
    else if (f === 3) pred = (a + b) >> 1;
    else { const p = a + b - c; const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c); pred = pa <= pb && pa <= pc ? a : pb <= pc ? b : c; }
    out[x + 1] = (row[x] - pred) & 0xFF;
  }
  return out;
}
function filteredData(samples, w, h, bpp, choice) {
  const stride = w * bpp;
  const raw = Buffer.alloc(h * (stride + 1));
  const trials = Array.from({ length: 5 }, () => Buffer.alloc(stride + 1));
  const seen = new Uint32Array(65536);
  const hist = new Uint32Array(256);
  let stamp = 0;
  for (let y = 0; y < h; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      filterRowInto(cur, prev, bpp, choice, raw.subarray(at, at + stride + 1));
      continue;
    }
    const before = raw.subarray(Math.max(0, at - 32768), at);
    let type = 0, best = Infinity;
    for (let t = 0; t < 5; t++) {
      const tr = filterRowInto(cur, prev, bpp, t, trials[t]);
      let cost;
      if (choice === 'minsum') cost = scoreFiltered(tr.subarray(1));
      else if (choice === 'pairs') cost = pairsOf(tr.subarray(1), seen, ++stamp);
      else if (choice === 'entropy') cost = entropyCost(tr.subarray(1), hist);
      else cost = deflateSync(tr, before.length === 0 ? { level: 4, memLevel: 9 } : { level: 4, memLevel: 9, dictionary: before }).length;
      if (cost < best) { best = cost; type = t; }
    }
    trials[type].copy(raw, at);
  }
  return raw;
}
function transparentKey(data, grey) {
  let key = -1;
  for (let d = 0; d < data.length; d += 4) {
    const a = data[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? data[d] : (data[d] << 16) | (data[d + 1] << 8) | data[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < data.length; d += 4) {
    if (data[d + 3] !== 255) continue;
    const v = grey ? data[d] : (data[d] << 16) | (data[d + 1] << 8) | data[d + 2];
    if (v === key) return null;
  }
  return key;
}
function encodePng(w, h, colorType, idat, plte, trns) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; ihdr[9] = colorType; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  const parts = [Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]), chunk('IHDR', ihdr)];
  if (plte) parts.push(chunk('PLTE', plte));
  if (trns) parts.push(chunk('tRNS', trns));
  parts.push(chunk('IDAT', idat));
  parts.push(chunk('IEND', Buffer.alloc(0)));
  return Buffer.concat(parts);
}

function compressImage(dec) {
  const { w, h, data } = dec;
  const npix = w * h;
  let grey = true, opaque = true;
  const counts = new Map();
  let many = false;
  for (let i = 0; i < npix; i++) {
    const r = data[i * 4], g = data[i * 4 + 1], b = data[i * 4 + 2], a = data[i * 4 + 3];
    if (r !== g || g !== b) grey = false;
    if (a !== 255) opaque = false;
    if (!many) {
      const key = (r << 24) | (g << 16) | (b << 8) | a;
      const k = counts.get(key);
      if (k === undefined) { if (counts.size === 256) many = true; else counts.set(key, 1); }
      else counts.set(key, k + 1);
    }
  }
  const colours = many ? null : [...counts.entries()].map(([key, count]) => ({
    rgba: [(key >>> 24) & 0xFF, (key >>> 16) & 0xFF, (key >>> 8) & 0xFF, key & 0xFF], word: key, count,
  }));
  const forms = [];
  const chunkOverhead = (f) => (f.plte ? 12 + f.plte.length : 0) + (f.trns ? 12 + f.trns.length : 0);
  if (colours !== null) {
    for (const order of ['count', 'luminance']) {
      const lum = (c) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
      const entries = [...colours].sort((x, y) => {
        const ta = x.rgba[3] === 255 ? 1 : 0, tb = y.rgba[3] === 255 ? 1 : 0;
        if (ta !== tb) return ta - tb;
        if (ta === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
        if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
        return y.count - x.count || x.word - y.word;
      });
      const index = new Map(entries.map((c, i) => [c.word, i]));
      const plte = Buffer.alloc(entries.length * 3);
      let transparent = 0;
      entries.forEach((c, i) => {
        plte[i * 3] = c.rgba[0]; plte[i * 3 + 1] = c.rgba[1]; plte[i * 3 + 2] = c.rgba[2];
        if (c.rgba[3] !== 255) transparent = i + 1;
      });
      const trns = transparent === 0 ? null : Buffer.from(entries.slice(0, transparent).map((c) => c.rgba[3]));
      const indices = Buffer.alloc(npix);
      for (let i = 0; i < npix; i++) {
        const key = (data[i * 4] << 24) | (data[i * 4 + 1] << 16) | (data[i * 4 + 2] << 8) | data[i * 4 + 3];
        indices[i] = index.get(key);
      }
      forms.push({
        colourType: 3, bpp: 1, samples: indices, plte, trns,
        filters: order === 'count' ? [0] : [0, 3, 'minsum', 'pairs', 'entropy', 'brute'],
      });
    }
  }
  if (colours === null || grey) {
    const key = opaque ? null : transparentKey(data, grey);
    let ct, trns = null;
    if (grey) {
      ct = opaque || key !== null ? 0 : 4;
      if (key !== null) trns = Buffer.from([0, key]);
    } else {
      ct = opaque || key !== null ? 2 : 6;
      if (key !== null) trns = Buffer.from([0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff]);
    }
    const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
    const samples = ct === 6 ? data : Buffer.alloc(npix * bpp);
    if (ct !== 6) {
      for (let i = 0; i < npix; i++) {
        if (ct === 0) samples[i] = data[i * 4];
        else if (ct === 4) { samples[i * 2] = data[i * 4]; samples[i * 2 + 1] = data[i * 4 + 3]; }
        else { samples[i * 3] = data[i * 4]; samples[i * 3 + 1] = data[i * 4 + 1]; samples[i * 3 + 2] = data[i * 4 + 2]; }
      }
    }
    forms.push({ colourType: ct, bpp, samples, plte: null, trns, filters: [0, 1, 2, 3, 4, 'minsum', 'pairs', 'entropy', 'brute'] });
  }
  let best = null;
  for (const form of forms) {
    for (const choice of form.filters) {
      const raw = filteredData(form.samples, w, h, form.bpp, choice);
      const z = deflateSync(raw, { level: 6 });
      const bytes = z.length + chunkOverhead(form);
      if (best === null || bytes < best.bytes) best = { form, choice, data: raw, bytes };
    }
  }
  const cands = [
    deflateSync(best.data, { level: 9 }),
    deflateSync(best.data, { level: 9, memLevel: 9 }),
    deflateSync(best.data, { level: 9, strategy: constants.Z_FILTERED }),
    deflateSync(best.data, { level: 6 }),
  ];
  cands.sort((a, b) => a.length - b.length);
  return encodePng(w, h, best.form.colourType, cands[0], best.form.plte, best.form.trns);
}

for (const id of readdirSync(I).sort()) {
  const dec = decodePng(readFileSync(join(I, id, 'image.png')));
  const png = compressImage(dec);
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), png);
}

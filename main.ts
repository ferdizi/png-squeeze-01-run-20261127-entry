// Squeeze: a lossless PNG recompressor for 1280x720 screenshots.
//
// Reads every /input/<id>/image.png, writes the same image back as the
// smallest exact PNG it can find, and nothing else. The search is small and
// fixed: colour reduction (palette, grey, RGB, RGBA, tRNS key), several
// palette orders, and a per-row filter choice weighed by its real deflate
// cost, finished with zlib level 9. Deterministic: no clock, no network,
// no input besides the image bytes, so two runs write the same bytes.
//
// Node 22 built-ins only. Run as: node main.ts
//   MAKEFUN_INPUT_DIR (default /input)  MAKEFUN_OUTPUT_DIR (default /output)

import { deflateSync, inflateSync, constants } from 'node:zlib';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

// ---------------------------------------------------------------- PNG file

const SIGNATURE = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
const CHUNK_TYPES = ['IHDR', 'PLTE', 'tRNS', 'IDAT', 'IEND'];

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function crc32(bytes, start, end) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function ascii(text) {
  return Uint8Array.from(text, (ch) => ch.charCodeAt(0));
}

// One PNG file from [type, data] chunks: signature, then each chunk with
// its length and CRC, IEND last, nothing after it.
function pngOf(chunks) {
  let size = SIGNATURE.length;
  for (const pair of chunks) size += 12 + pair[1].length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set(SIGNATURE, 0);
  let at = SIGNATURE.length;
  for (const pair of chunks) {
    const type = pair[0];
    const data = pair[1];
    view.setUint32(at, data.length);
    out.set(ascii(type), at + 4);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}

function ihdrOf(width, height, colourType) {
  const data = new Uint8Array(13);
  const view = new DataView(data.buffer);
  view.setUint32(0, width);
  view.setUint32(4, height);
  data[8] = 8;
  data[9] = colourType;
  return data;
}

// ---------------------------------------------------------------- PNG decode

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = p > a ? p - a : a - p;
  const pb = p > b ? p - b : b - p;
  const pc = p > c ? p - c : c - p;
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

// A PNG's pixels as RGBA (4 bytes a pixel, rows top to bottom), or throws
// when it is not one this contest reads: 8-bit, non-interlaced, colour type
// 0, 2, 3, 4 or 6, only IHDR, PLTE, tRNS, IDAT and IEND chunks.
function decodePng(bytes) {
  if (!(bytes instanceof Uint8Array)) throw new Error('not bytes');
  if (bytes.length < SIGNATURE.length) throw new Error('too short for a PNG');
  for (let i = 0; i < SIGNATURE.length; i++) {
    if (bytes[i] !== SIGNATURE[i]) throw new Error('no PNG signature');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = SIGNATURE.length;
  let header = null;
  let palette = null;
  let trns = null;
  const idat = [];
  let idatDone = false;
  let ended = false;
  while (at < bytes.length) {
    if (ended) throw new Error('bytes after IEND');
    if (at + 12 > bytes.length) throw new Error('chunk cut short at byte ' + at);
    const len = view.getUint32(at);
    if (len > 0x7fffffff || at + 12 + len > bytes.length) {
      throw new Error('chunk at byte ' + at + ' claims bytes the file does not hold');
    }
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    if (!/^[A-Za-z]{4}$/.test(type)) throw new Error('chunk at byte ' + at + ' has no type');
    if (crc32(bytes, at + 4, at + 8 + len) !== view.getUint32(at + 8 + len)) {
      throw new Error(type + ' chunk at byte ' + at + ' fails its CRC');
    }
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (!CHUNK_TYPES.includes(type)) throw new Error('holds a ' + type + ' chunk, not read here');
    if (header === null && type !== 'IHDR') throw new Error('first chunk is ' + type + ', not IHDR');
    if (type !== 'IDAT' && idat.length > 0) idatDone = true;
    if (type === 'IHDR') {
      if (header !== null) throw new Error('IHDR twice');
      if (len !== 13) throw new Error('IHDR is not 13 bytes');
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      header = {
        width: dv.getUint32(0),
        height: dv.getUint32(4),
        depth: data[8],
        colourType: data[9],
        compression: data[10],
        filter: data[11],
        interlace: data[12],
      };
      if (header.width === 0 || header.height === 0) throw new Error('width or height is 0');
      if (header.depth !== 8) throw new Error('bit depth is ' + header.depth + ', not 8');
      if (!Object.hasOwn(CHANNELS, header.colourType)) {
        throw new Error('colour type is ' + header.colourType);
      }
      if (header.compression !== 0 || header.filter !== 0) {
        throw new Error('compression or filter method is not 0');
      }
      if (header.interlace !== 0) throw new Error('interlaced');
    } else if (type === 'PLTE') {
      if (palette !== null) throw new Error('PLTE twice');
      if (header.colourType !== 3) throw new Error('PLTE with colour type ' + header.colourType);
      if (idat.length > 0) throw new Error('PLTE follows IDAT');
      if (len === 0 || len % 3 !== 0 || len > 768) throw new Error('PLTE is not 1 to 256 entries');
      palette = data;
    } else if (type === 'tRNS') {
      if (trns !== null) throw new Error('tRNS twice');
      if (idat.length > 0) throw new Error('tRNS follows IDAT');
      const ct = header.colourType;
      if (ct === 3) {
        if (palette === null) throw new Error('tRNS comes before PLTE');
        if (len > palette.length / 3) throw new Error('tRNS holds more entries than the palette');
      } else if (ct === 0 || ct === 2) {
        if (len !== (ct === 0 ? 2 : 6)) throw new Error('tRNS is not the right size for colour type ' + ct);
        for (let i = 0; i < len; i += 2) {
          if (data[i] !== 0) throw new Error('tRNS names a sample over 255');
        }
      } else {
        throw new Error('tRNS with colour type ' + ct);
      }
      trns = data;
    } else if (type === 'IDAT') {
      if (idatDone) throw new Error('IDAT chunks are not in a row');
      if (header.colourType === 3 && palette === null) throw new Error('IDAT comes before PLTE');
      idat.push(data);
    } else {
      if (len !== 0) throw new Error('IEND is not empty');
      ended = true;
    }
  }
  if (!ended) throw new Error('no IEND');
  if (idat.length === 0) throw new Error('no IDAT');
  const width = header.width;
  const height = header.height;
  const colourType = header.colourType;
  const bpp = CHANNELS[colourType];
  const stride = width * bpp;
  const expected = height * (stride + 1);
  if (!Number.isSafeInteger(expected) || expected > 1 << 30) throw new Error('image too large to read');
  let raw;
  try {
    const stream = idat.length === 1 ? idat[0] : Buffer.concat(idat);
    raw = inflateSync(stream, { maxOutputLength: expected + 1 });
  } catch (err) {
    throw new Error('IDAT is not one whole zlib stream: ' + String(err && err.message).split('\n')[0]);
  }
  if (raw.length !== expected) {
    throw new Error('IDAT inflates to ' + raw.length + ' bytes, not ' + expected);
  }
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    if (ft > 4) throw new Error('row ' + y + ' has filter type ' + ft);
    const src = y * (stride + 1) + 1;
    const o = y * stride;
    const p = o - stride;
    if (ft === 0) {
      samples.set(raw.subarray(src, src + stride), o);
    } else if (ft === 1) {
      for (let i = 0; i < stride; i++) {
        samples[o + i] = raw[src + i] + (i >= bpp ? samples[o + i - bpp] : 0);
      }
    } else if (ft === 2) {
      for (let i = 0; i < stride; i++) {
        samples[o + i] = raw[src + i] + (y > 0 ? samples[p + i] : 0);
      }
    } else if (ft === 3) {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? samples[o + i - bpp] : 0;
        const b = y > 0 ? samples[p + i] : 0;
        samples[o + i] = raw[src + i] + ((a + b) >> 1);
      }
    } else {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? samples[o + i - bpp] : 0;
        const b = y > 0 ? samples[p + i] : 0;
        const c = y > 0 && i >= bpp ? samples[p + i - bpp] : 0;
        samples[o + i] = raw[src + i] + paeth(a, b, c);
      }
    }
  }
  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  if (colourType === 6) {
    rgba.set(samples);
  } else if (colourType === 2) {
    const key = trns === null ? -1 : (trns[1] << 16) | (trns[3] << 8) | trns[5];
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s + 1];
      rgba[d + 2] = samples[s + 2];
      const v = (samples[s] << 16) | (samples[s + 1] << 8) | samples[s + 2];
      rgba[d + 3] = v === key ? 0 : 255;
    }
  } else if (colourType === 0) {
    const key = trns === null ? -1 : trns[1];
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const g = samples[i];
      rgba[d] = g;
      rgba[d + 1] = g;
      rgba[d + 2] = g;
      rgba[d + 3] = g === key ? 0 : 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s];
      rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  } else {
    const entries = palette.length / 3;
    const lut = new Uint8Array(entries * 4);
    for (let e = 0; e < entries; e++) {
      lut[e * 4] = palette[e * 3];
      lut[e * 4 + 1] = palette[e * 3 + 1];
      lut[e * 4 + 2] = palette[e * 3 + 2];
      lut[e * 4 + 3] = trns !== null && e < trns.length ? trns[e] : 255;
    }
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i];
      if (e >= entries) throw new Error('pixel names palette entry ' + e + ' of ' + entries);
      rgba[d] = lut[e * 4];
      rgba[d + 1] = lut[e * 4 + 1];
      rgba[d + 2] = lut[e * 4 + 2];
      rgba[d + 3] = lut[e * 4 + 3];
    }
  }
  return { width, height, rgba };
}

// ---------------------------------------------------------------- Filters

// Row `cur` (stride samples, bpp a pixel, `prev` the row above or null)
// filtered by `type` into out.
function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) {
    out.set(cur);
  } else if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  } else if (type === 2) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]);
  } else if (type === 3) {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      out[i] = cur[i] - ((a + b) >> 1);
    }
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      out[i] = cur[i] - paeth(a, b, c);
    }
  }
}

// The sum of a filtered row's bytes read as signed (-128 to 127), absolute:
// the minimum-sum heuristic's cost.
function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

// How many distinct pairs of neighbouring bytes a filtered row holds.
function pairsOf(row, seen, stamp) {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) {
      seen[pair] = stamp;
      n++;
    }
  }
  return n;
}

// ---------------------------------------------------------------- Analysis

// The image's pixels as 32-bit words (a copy when its bytes do not start
// on a word boundary).
function wordsOf(rgba) {
  const at = rgba.byteOffset % 4 === 0 ? rgba : rgba.slice();
  return new Uint32Array(at.buffer, at.byteOffset, at.length >>> 2);
}

// What the image holds: whether every pixel is opaque, whether every pixel
// is grey, and its colours when at most 256 (each with its count and the
// position it first appears at).
function analyse(rgba) {
  const n = rgba.length >>> 2;
  const u32 = wordsOf(rgba);
  let opaque = true;
  let grey = true;
  const counts = new Map();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = u32[i];
      const k = counts.get(c);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(c, { count: 1, first: i });
      } else {
        k.count++;
      }
    }
  }
  let colours = null;
  if (!many) {
    colours = [...counts.keys()].map((c) => {
      const b = new Uint8Array(Uint32Array.of(c).buffer);
      const info = counts.get(c);
      return { rgba: [b[0], b[1], b[2], b[3]], word: c, count: info.count, first: info.first };
    });
  }
  return { opaque, grey, colours };
}

// The one fully transparent value (grey or RGB) the image may key by tRNS
// instead of an alpha channel: every pixel opaque or that exact value at
// alpha 0, and no opaque pixel of the same value. Null when there is none.
function transparentKey(rgba, grey) {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}

// The image's samples in colour type `ct` (0, 2, 4 or 6) from its RGBA.
function samplesOf(rgba, ct) {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) {
      out[s] = rgba[d];
    } else if (ct === 4) {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 3];
    } else {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 1];
      out[s + 2] = rgba[d + 2];
    }
  }
  return out;
}

// ---------------------------------------------------------------- Palettes

const luminanceOf = (c) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];

// A palette's entries in the order a trial writes them: the transparent
// ones first (by alpha, so tRNS stays short), then by `order`:
//   count       most used first
//   luminance   darkest first
//   first       first appearance in scan order
//   walk        a greedy walk through colour space: each next entry the
//               unused colour nearest the last one, so neighbouring indices
//               hold neighbouring colours and the Sub filter sees small
//               steps. Seeded by the most used colour; ties break by word,
//               so the walk is the same every run.
function paletteOrder(colours, order) {
  const transparentFirst = (x, y) => {
    const ta = x.rgba[3] === 255 ? 1 : 0;
    const tb = y.rgba[3] === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    return 0;
  };
  if (order === 'count') {
    return [...colours].sort((x, y) => transparentFirst(x, y) || y.count - x.count || x.word - y.word);
  }
  if (order === 'luminance') {
    return [...colours].sort((x, y) => transparentFirst(x, y) || luminanceOf(x) - luminanceOf(y) || x.word - y.word);
  }
  if (order === 'first') {
    return [...colours].sort((x, y) => transparentFirst(x, y) || x.first - y.first);
  }
  const clear = colours.filter((c) => c.rgba[3] === 255);
  const mist = colours.filter((c) => c.rgba[3] !== 255).sort((x, y) => x.rgba[3] - y.rgba[3] || x.word - y.word);
  const walked = [];
  const rest = [...clear].sort((x, y) => y.count - x.count || x.word - y.word);
  let seed = rest.shift();
  if (seed !== undefined) walked.push(seed);
  while (rest.length > 0) {
    const last = walked[walked.length - 1].rgba;
    let best = 0;
    let bestCost = Infinity;
    for (let i = 0; i < rest.length; i++) {
      const c = rest[i].rgba;
      const dr = c[0] - last[0];
      const dg = c[1] - last[1];
      const db = c[2] - last[2];
      const cost = dr * dr + dg * dg + db * db;
      if (cost < bestCost || (cost === bestCost && rest[i].word < rest[best].word)) {
        bestCost = cost;
        best = i;
      }
    }
    walked.push(rest.splice(best, 1)[0]);
  }
  return [...mist, ...walked];
}

// The palette form: {plte, trns, indices}.
function paletteForm(rgba, colours, order) {
  const entries = paletteOrder(colours, order);
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.rgba[0];
    plte[i * 3 + 1] = c.rgba[1];
    plte[i * 3 + 2] = c.rgba[2];
    if (c.rgba[3] !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.rgba[3]);
  const n = rgba.length >>> 2;
  const u32 = wordsOf(rgba);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(u32[i]);
  return { plte, trns, indices };
}

// ---------------------------------------------------------------- Filtering

// The zlib setting every choice is screened by.
const SCREEN = Object.freeze({ level: 6, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY });
// How many bytes written before a row brute force compresses its trials after.
const BRUTE_CONTEXT = 32768;
// The zlib level brute force weighs a row's trials at.
const BRUTE_LEVEL = 4;

// The raw data of an image of `samples` (height rows of width x bpp
// samples), each row behind its filter byte, by `choice`: a filter type
// (0 to 4) for every row, or 'minsum', 'pairs' or 'brute' (the header);
// the lower type on a tie.
function filtered(samples, width, height, bpp, choice, raw) {
  const stride = width * bpp;
  if (raw === undefined || raw.length !== height * (stride + 1)) {
    raw = new Uint8Array(height * (stride + 1));
  }
  const trial = Array.from({ length: 5 }, (_, t) => {
    const row = new Uint8Array(stride + 1);
    row[0] = t;
    return row;
  });
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      raw[at] = choice;
      filterRow(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    const before = raw.subarray(Math.max(0, at - BRUTE_CONTEXT), at);
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t].subarray(1));
      let cost;
      if (choice === 'minsum') {
        cost = signedSum(trial[t].subarray(1));
      } else if (choice === 'pairs') {
        cost = pairsOf(trial[t].subarray(1), seen, ++stamp);
      } else {
        const opts = { level: BRUTE_LEVEL, memLevel: 9 };
        if (before.length > 0) opts.dictionary = before;
        cost = deflateSync(trial[t], opts).length;
      }
      if (cost < best) {
        best = cost;
        type = t;
      }
    }
    raw.set(trial[type], at);
  }
  return raw;
}

// ---------------------------------------------------------------- Screening

// The filter choices each form is screened with.
const FILTERS = Object.freeze({
  palette: Object.freeze([0, 'minsum', 'brute']),
  channels: Object.freeze([0, 1, 2, 4, 'minsum', 'pairs', 'brute']),
});

// The forms the screen tries for an image: each
// {colourType, bpp, samples, plte, trns, filters}.
function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    for (const order of ['count', 'luminance', 'first', 'walk']) {
      const p = paletteForm(rgba, colours, order);
      forms.push({ colourType: 3, bpp: 1, samples: p.indices, plte: p.plte, trns: p.trns, filters: FILTERS.palette });
    }
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct;
  let trns = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns, filters: FILTERS.channels });
  return forms;
}

// The bytes a form's PLTE and tRNS chunks take in its file (each 12 bytes
// of length, type and CRC around its data).
function chunkBytes(form) {
  return (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);
}

// The screen's best few for an image: each {form, choice, data, bytes},
// by its level-6 weight (that stream's bytes and its form's PLTE and tRNS
// chunks), the first on a tie, at most KEPT of them. The winner at level 6
// is not always the winner at level 9, so the final round re-weighs the
// best few at the levels it actually writes.
const KEPT = 3;

function screen(rgba, width, height) {
  const kept = [];
  for (const form of formsOf(rgba)) {
    const chunks = chunkBytes(form);
    for (const choice of form.filters) {
      const data = filtered(form.samples, width, height, form.bpp, choice);
      const zlib = deflateSync(data, SCREEN);
      const bytes = zlib.length + chunks;
      kept.push({ form, choice, data, bytes });
      kept.sort((a, b) => a.bytes - b.bytes);
      if (kept.length > KEPT) kept.length = KEPT;
    }
  }
  return kept;
}

// The PNG of an image of `form` whose IDAT holds the zlib stream `idat`.
function pngOfForm(width, height, form, idat) {
  const chunks = [['IHDR', ihdrOf(width, height, form.colourType)]];
  if (form.plte !== null) chunks.push(['PLTE', form.plte]);
  if (form.trns !== null) chunks.push(['tRNS', form.trns]);
  chunks.push(['IDAT', idat]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

// The Paeth-filtered RGBA stream of an image: the house baseline's shape,
// tried as a finalist of its own. On photo-like rows Paeth beats the
// screened filters, and its alpha channel is one constant where the image
// is opaque, so it costs almost nothing.
function paethRgba(rgba, width, height) {
  const bpp = 4;
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 4;
    const cur = rgba.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : rgba.subarray((y - 1) * stride, y * stride);
    filterRow(4, cur, prev, bpp, raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1)));
  }
  return raw;
}

// The final round: every kept candidate's filtered data, and the Paeth
// RGBA stream, each tried at the levels the file is actually written at
// (level 9, and level 6 for the best candidate, which sometimes wins),
// with the default and filtered strategies. The smallest whole file wins.
const FINAL_TRIALS = Object.freeze([
  { level: 9, memLevel: 9, strategy: constants.Z_DEFAULT_STRATEGY },
  { level: 9, memLevel: 9, strategy: constants.Z_FILTERED },
]);

function finalise(candidates, rgba, width, height) {
  const rgbaForm = { colourType: 6, bpp: 4, samples: rgba, plte: null, trns: null };
  const rounds = candidates.map((c) => ({ form: c.form, data: c.data }));
  rounds.push({ form: rgbaForm, data: paethRgba(rgba, width, height) });
  let best = null;
  let bestData = null;
  let bestForm = null;
  for (let r = 0; r < rounds.length; r++) {
    const round = rounds[r];
    const trials = r === 0 ? [...FINAL_TRIALS, { level: 6, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY }] : FINAL_TRIALS;
    for (const opts of trials) {
      const stream = deflateSync(round.data, opts);
      const file = pngOfForm(width, height, round.form, stream);
      if (best === null || file.length < best.length) {
        best = file;
        bestData = round.data;
        bestForm = round.form;
      }
    }
  }
  // The optimal parser on the winning stream: it finds matches zlib's
  // greedy search misses and prices every literal and match exactly, so
  // its stream is smaller whenever it finds anything better. Guarded:
  // any failure, a stream no smaller, or one that does not inflate back
  // to the same bytes keeps zlib's.
  try {
    const stream = optimalDeflate(bestData);
    const file = pngOfForm(width, height, bestForm, stream);
    if (file.length < best.length) {
      const back = inflateSync(stream);
      if (back.length === bestData.length && Buffer.from(bestData).equals(back)) best = file;
    }
  } catch (err) {
    // Keep zlib's stream.
  }
  return best;
}

// One image squeezed: its smallest exact PNG.
function squeeze(image) {
  const { width, height, rgba } = image;
  return finalise(screen(rgba, width, height), rgba, width, height);
}

// ---------------------------------------------------------------- Optimal deflate
//
// A bounded optimal-parsing DEFLATE encoder in the manner of zopfli: for
// each 256 KiB block it prices every literal and match with a shortest
// path (first under fixed Huffman costs, then under the dynamic costs the
// first pass's frequencies give), and writes the block with its own
// dynamic Huffman tree. A hash-chain match finder with lazy handling
// through the path itself finds the matches. It only ever replaces zlib's
// stream when its own is smaller, and any failure keeps zlib's.
//
// DEFLATE's length and distance code tables (RFC 1951).
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];

function lenCodeOf(len) {
  // Length 258 belongs to code 28 alone: code 27 spans 227-257 even
  // though its 5 extra bits could reach 258, so the table's top end
  // must not swallow it.
  if (len === 258) return 28;
  for (let i = 0; i < 29; i++) {
    if (len <= LEN_BASE[i] + (1 << LEN_EXTRA[i]) - 1) return i;
  }
  return 28;
}

function distCodeOf(dist) {
  for (let i = 0; i < 30; i++) {
    if (dist <= DIST_BASE[i] + (1 << DIST_EXTRA[i]) - 1) return i;
  }
  return 29;
}

// A bit writer: Huffman codes go in most-significant bit first, plain
// values least-significant bit first, both into the same byte stream.
// The buffer grows as needed, so no estimate of the output size is ever
// trusted.
function bitWriter(capacity) {
  const w = {
    out: new Uint8Array(capacity),
    at: 0,
    acc: 0,
    nbits: 0,
    bits(value, len) {
      if (this.at + 8 >= this.out.length) {
        const bigger = new Uint8Array(this.out.length * 2);
        bigger.set(this.out);
        this.out = bigger;
      }
      this.acc |= (value & ((1 << len) - 1)) << this.nbits;
      this.nbits += len;
      while (this.nbits >= 8) {
        this.out[this.at++] = this.acc & 0xff;
        this.acc >>>= 8;
        this.nbits -= 8;
      }
    },
    code(code, len) {
      for (let i = len - 1; i >= 0; i--) this.bits((code >>> i) & 1, 1);
    },
    flush() {
      if (this.nbits > 0) {
        this.out[this.at++] = this.acc & 0xff;
        this.acc = 0;
        this.nbits = 0;
      }
      return this.out.subarray(0, this.at);
    },
  };
  return w;
}

function adler32(bytes) {
  let a = 1;
  let b = 0;
  for (let i = 0; i < bytes.length; ) {
    const end = Math.min(bytes.length, i + 5552);
    for (; i < end; i++) {
      a += bytes[i];
      b += a;
    }
    a %= 65521;
    b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

// Code lengths for `freq` (counts, 0 for unused) of at most `maxBits`
// bits: the optimal Huffman tree for the frequencies (a min-heap build,
// so the code is complete by construction), its depths limited to
// maxBits by zlib's overflow move, and the lengths reassigned so the
// smallest frequencies take the longest codes. A single used symbol
// shares its length with one unused symbol, and an all-zero alphabet
// gets one code of length 1, so the tree is never empty.
function codeLengths(freq, maxBits) {
  const n = freq.length;
  const lengths = new Uint8Array(n);
  const used = [];
  for (let i = 0; i < n; i++) if (freq[i] > 0) used.push(i);
  if (used.length === 0) {
    lengths[0] = 1;
    return lengths;
  }
  if (used.length === 1) {
    lengths[used[0]] = 1;
    lengths[used[0] === 0 ? 1 : 0] = 1;
    return lengths;
  }
  // A Huffman tree over the used symbols: nodes hold a frequency and
  // the parent's index (-1 for the root); leaves are the symbols.
  const nodeFreq = [];
  const parent = [];
  const leafOf = new Map();
  for (const s of used) {
    leafOf.set(s, nodeFreq.length);
    nodeFreq.push(freq[s]);
    parent.push(-1);
  }
  const alive = used.map((s) => leafOf.get(s));
  while (alive.length > 1) {
    let bi = 0;
    let bj = 1;
    if (nodeFreq[alive[bj]] < nodeFreq[alive[bi]] || (nodeFreq[alive[bj]] === nodeFreq[alive[bi]] && alive[bj] < alive[bi])) {
      const t = bi;
      bi = bj;
      bj = t;
    }
    for (let k = 2; k < alive.length; k++) {
      const a = alive[k];
      if (nodeFreq[a] < nodeFreq[alive[bi]] || (nodeFreq[a] === nodeFreq[alive[bi]] && a < alive[bi])) {
        bj = bi;
        bi = k;
      } else if (nodeFreq[a] < nodeFreq[alive[bj]] || (nodeFreq[a] === nodeFreq[alive[bj]] && a < alive[bj])) {
        bj = k;
      }
    }
    const x = alive[bi];
    const y = alive[bj];
    alive.splice(Math.max(bi, bj), 1);
    alive.splice(Math.min(bi, bj), 1);
    const node = nodeFreq.length;
    nodeFreq.push(nodeFreq[x] + nodeFreq[y]);
    parent.push(-1);
    parent[x] = node;
    parent[y] = node;
    alive.push(node);
  }
  const root = alive[0];
  const depth = new Map();
  for (const s of used) {
    let d = 0;
    let node = leafOf.get(s);
    while (node !== root) {
      node = parent[node];
      d++;
    }
    depth.set(s, d);
  }
  const count = new Uint16Array(maxBits + 1);
  let overflow = 0;
  for (const s of used) {
    const d = depth.get(s);
    if (d > maxBits) overflow++;
    count[Math.min(d, maxBits)]++;
  }
  // zlib's overflow move: while a depth past maxBits stands, move one
  // leaf down from the deepest populated depth and two overflow items
  // up to maxBits as its brothers.
  let guard = 0;
  while (overflow > 0 && guard++ < 1000) {
    let bits = maxBits - 1;
    while (bits > 0 && count[bits] === 0) bits--;
    if (bits === 0) break;
    count[bits]--;
    count[bits + 1] += 2;
    count[maxBits]--;
    overflow -= 2;
  }
  // The smallest frequencies take the longest codes.
  const ordered = [...used].sort((a, b) => freq[a] - freq[b] || a - b);
  let at = 0;
  for (let d = maxBits; d >= 1; d--) {
    for (let k = 0; k < count[d]; k++) lengths[ordered[at++]] = d;
  }
  return lengths;
}

// Canonical Huffman codes for `lengths`: codes[i] is the code of symbol
// i, of lengths[i] bits, or 0 when the symbol is unused.
function canonicalCodes(lengths) {
  const n = lengths.length;
  const codes = new Uint32Array(n);
  const count = new Uint16Array(16);
  for (let i = 0; i < n; i++) count[lengths[i]]++;
  count[0] = 0;
  let code = 0;
  const next = new Uint32Array(16);
  for (let bits = 1; bits < 16; bits++) {
    code = (code + count[bits - 1]) << 1;
    next[bits] = code;
  }
  for (let i = 0; i < n; i++) {
    const len = lengths[i];
    if (len > 0) codes[i] = next[len]++;
  }
  return codes;
}

// Fixed Huffman costs: literal 0-143 cost 8 bits, 144-255 cost 9,
// 256-279 cost 7, 280-287 cost 8; every distance code costs 5.
const FIXED_LIT = new Float64Array(288);
const FIXED_DIST = new Float64Array(30).fill(5);
for (let s = 0; s < 288; s++) FIXED_LIT[s] = s < 144 ? 8 : s < 256 ? 9 : s < 280 ? 7 : 8;

// The optimal deflate of `data` (a Uint8Array): one zlib stream whose
// blocks hold the shortest path through the literals and matches, priced
// first under fixed Huffman costs and then under the dynamic costs the
// first pass's frequencies give. A match is the longest the hash chain
// finds at its position (the first found wins a tie, so the nearest);
// the path itself decides literal against match, so a literal now can
// reach a better match later. Blocks are 256 KiB of input.
function optimalDeflate(data) {
  const n = data.length;
  if (n < 4096) {
    return deflateSync(data, { level: 9, memLevel: 9, strategy: constants.Z_DEFAULT_STRATEGY });
  }
  const BLOCK = 262144;
  const MAX_CHAIN = 128;
  const head = new Int32Array(32768).fill(-1);
  const prev = new Int32Array(n).fill(-1);
  let inserted = 0;
  const hashAt = (p) => ((data[p] << 10) ^ (data[p + 1] << 5) ^ data[p + 2]) & 32767;
  const insert = (p) => {
    if (p + 2 >= n) return;
    const h = hashAt(p);
    prev[p] = head[h];
    head[h] = p;
  };
  const ensureInserted = (upto) => {
    while (inserted < upto) {
      insert(inserted);
      inserted++;
    }
  };
  const cacheLen = new Int16Array(n);
  const cacheDist = new Int32Array(n);

  // The longest match at absolute position `i` (at most maxLen bytes),
  // or null when there is none of 3 or more. The chain is walked newest
  // first, so the first candidate of a length is the nearest of it.
  const findBest = (i, maxLen) => {
    if (i + 2 >= n) return null;
    const h = hashAt(i);
    let cand = head[h];
    let bestLen = 0;
    let bestDist = 0;
    let count = 0;
    while (cand !== -1 && count < MAX_CHAIN) {
      const dist = i - cand;
      if (dist > 32768) break;
      if (bestLen > 0 && data[cand + bestLen] !== data[i + bestLen]) {
        cand = prev[cand];
        count++;
        continue;
      }
      let len = 0;
      while (len < maxLen && data[cand + len] === data[i + len]) len++;
      if (len > bestLen) {
        bestLen = len;
        bestDist = dist;
        if (len >= maxLen) break;
      }
      cand = prev[cand];
      count++;
    }
    return bestLen >= 3 ? { len: bestLen, dist: bestDist } : null;
  };

  // The cheapest path through block [b0, b1): cost[i] the cheapest price
  // of the block's first i bytes, chLen/chDist the choice that reaches
  // each position (0 for a literal, else the match's length and distance).
  // litCost prices a literal symbol, lenLen a length symbol, distLen a
  // distance symbol. With useCache the matches of the first pass are
  // reused instead of searched again.
  const shortestPath = (b0, b1, litCost, lenLen, distLen, useCache) => {
    const m = b1 - b0;
    const cost = new Float64Array(m + 1).fill(Infinity);
    const chLen = new Int16Array(m + 1);
    const chDist = new Int32Array(m + 1);
    cost[0] = 0;
    for (let i = 0; i < m; i++) {
      const abs = b0 + i;
      ensureInserted(abs);
      if (!Number.isFinite(cost[i])) continue;
      const literal = cost[i] + litCost[data[abs]];
      if (literal < cost[i + 1]) {
        cost[i + 1] = literal;
        chLen[i + 1] = 0;
      }
      const maxLen = Math.min(258, b1 - abs);
      if (maxLen < 3) continue;
      let mt;
      if (useCache) {
        const cached = cacheLen[abs];
        mt = cached >= 3 ? { len: cached, dist: cacheDist[abs] } : null;
      } else {
        mt = findBest(abs, maxLen);
        if (mt !== null) {
          cacheLen[abs] = mt.len;
          cacheDist[abs] = mt.dist;
        }
      }
      if (mt === null) continue;
      const dc = distCodeOf(mt.dist);
      const distCost = distLen[dc] + DIST_EXTRA[dc];
      const low = Math.max(3, mt.len - 2);
      for (let len = mt.len; len >= low; len--) {
        const lc = lenCodeOf(len);
        const c = cost[i] + lenLen[257 + lc] + LEN_EXTRA[lc] + distCost;
        if (c < cost[i + len]) {
          cost[i + len] = c;
          chLen[i + len] = len;
          chDist[i + len] = mt.dist;
        }
      }
    }
    return { chLen, chDist };
  };

  // The path's symbols, from the block's start: syms holds a literal byte
  // or a length symbol (257-285), lens the match's length (0 for a
  // literal), dists the match's distance (0 for a literal).
  const backtrack = (b0, b1, chLen, chDist) => {
    const syms = [];
    const lens = [];
    const dists = [];
    let pos = b1 - b0;
    while (pos > 0) {
      const len = chLen[pos];
      if (len === 0) {
        syms.push(data[b0 + pos - 1]);
        lens.push(0);
        dists.push(0);
        pos--;
      } else {
        syms.push(257 + lenCodeOf(len));
        lens.push(len);
        dists.push(chDist[pos]);
        pos -= len;
      }
    }
    syms.reverse();
    lens.reverse();
    dists.reverse();
    return { syms, lens, dists };
  };

  // One dynamic block: the header (HLIT, HDIST, HCLEN, the code-length
  // code and the run-length coded lengths) and the body (the symbols,
  // each length and distance with its extra bits, then end of block).
  const emitBlock = (w, syms, lens, dists, litLen, litCode, distLen, distCode, isLast) => {
    let hlit = 286;
    while (hlit > 257 && litLen[hlit - 1] === 0) hlit--;
    let hdist = 30;
    while (hdist > 1 && distLen[hdist - 1] === 0) hdist--;
    const seq = [];
    for (let i = 0; i < hlit; i++) seq.push(litLen[i]);
    for (let i = 0; i < hdist; i++) seq.push(distLen[i]);
    const clSyms = [];
    const clExtra = [];
    let i = 0;
    while (i < seq.length) {
      const v = seq[i];
      let run = 1;
      while (i + run < seq.length && seq[i + run] === v) run++;
      if (v === 0) {
        let left = run;
        while (left >= 11) {
          const take = Math.min(left, 138);
          clSyms.push(18);
          clExtra.push(take - 11);
          left -= take;
        }
        if (left >= 3) {
          clSyms.push(17);
          clExtra.push(left - 3);
          left = 0;
        }
        while (left > 0) {
          clSyms.push(0);
          clExtra.push(0);
          left--;
        }
      } else {
        clSyms.push(v);
        clExtra.push(0);
        let left = run - 1;
        while (left >= 3) {
          const take = Math.min(left, 6);
          clSyms.push(16);
          clExtra.push(take - 3);
          left -= take;
        }
        while (left > 0) {
          clSyms.push(v);
          clExtra.push(0);
          left--;
        }
      }
      i += run;
    }
    const clFreq = new Array(19).fill(0);
    for (const s of clSyms) clFreq[s]++;
    const clLen = codeLengths(clFreq, 7);
    const clCode = canonicalCodes(clLen);
    const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
    let hclen = 19;
    while (hclen > 4 && clLen[CL_ORDER[hclen - 1]] === 0) hclen--;
    w.bits(isLast ? 1 : 0, 1);
    w.bits(2, 2);
    w.bits(hlit - 257, 5);
    w.bits(hdist - 1, 5);
    w.bits(hclen - 4, 4);
    for (let k = 0; k < hclen; k++) w.bits(clLen[CL_ORDER[k]], 3);
    for (let k = 0; k < clSyms.length; k++) {
      const s = clSyms[k];
      w.code(clCode[s], clLen[s]);
      if (s === 16) w.bits(clExtra[k], 2);
      else if (s === 17) w.bits(clExtra[k], 3);
      else if (s === 18) w.bits(clExtra[k], 7);
    }
    for (let k = 0; k < syms.length; k++) {
      const s = syms[k];
      w.code(litCode[s], litLen[s]);
      if (s >= 257) {
        const lc = s - 257;
        w.bits(lens[k] - LEN_BASE[lc], LEN_EXTRA[lc]);
        const dc = distCodeOf(dists[k]);
        w.code(distCode[dc], distLen[dc]);
        w.bits(dists[k] - DIST_BASE[dc], DIST_EXTRA[dc]);
      }
    }
    w.code(litCode[256], litLen[256]);
  };

  const w = bitWriter(Math.ceil(n * 1.25) + 8192);
  w.bits(0x78, 8);
  w.bits(0xda, 8);
  for (let b0 = 0; b0 < n; b0 += BLOCK) {
    const b1 = Math.min(n, b0 + BLOCK);
    const isLast = b1 === n;
    const pass1 = shortestPath(b0, b1, FIXED_LIT, FIXED_LIT, FIXED_DIST, false);
    const seq1 = backtrack(b0, b1, pass1.chLen, pass1.chDist);
    const litFreq = new Array(286).fill(0);
    const distFreq = new Array(30).fill(0);
    for (let k = 0; k < seq1.syms.length; k++) {
      const s = seq1.syms[k];
      litFreq[s]++;
      if (s >= 257) distFreq[distCodeOf(seq1.dists[k])]++;
    }
    litFreq[256]++;
    for (let s = 257; s < 286; s++) litFreq[s]++;
    for (let d = 0; d < 30; d++) distFreq[d]++;
    const litLen = codeLengths(litFreq, 15);
    const distLen = codeLengths(distFreq, 15);
    const litCode = canonicalCodes(litLen);
    const distCode = canonicalCodes(distLen);
    const litCost = new Float64Array(286);
    for (let s = 0; s < 286; s++) litCost[s] = litLen[s] === 0 ? Infinity : litLen[s];
    const distCost = new Float64Array(30);
    for (let d = 0; d < 30; d++) distCost[d] = distLen[d] === 0 ? Infinity : distLen[d];
    const pass2 = shortestPath(b0, b1, litCost, litCost, distCost, true);
    const seq2 = backtrack(b0, b1, pass2.chLen, pass2.chDist);
    emitBlock(w, seq2.syms, seq2.lens, seq2.dists, litLen, litCode, distLen, distCode, isLast);
  }
  const body = w.flush();
  const adler = adler32(data);
  const out = new Uint8Array(body.length + 4);
  out.set(body, 0);
  out[body.length] = (adler >>> 24) & 0xff;
  out[body.length + 1] = (adler >>> 16) & 0xff;
  out[body.length + 2] = (adler >>> 8) & 0xff;
  out[body.length + 3] = adler & 0xff;
  return out;
}

// ---------------------------------------------------------------- Main

// The house baseline's shape, as a fallback: every row Paeth-filtered
// RGBA at zlib level 9. Exact, and always an answer.
function baselinePng(image) {
  const { width, height, rgba } = image;
  const bpp = 4;
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 4;
    const cur = rgba.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : rgba.subarray((y - 1) * stride, y * stride);
    filterRow(4, cur, prev, bpp, raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1)));
  }
  const stream = deflateSync(raw, { level: 9, memLevel: 9, strategy: constants.Z_DEFAULT_STRATEGY });
  return pngOfForm(width, height, { colourType: 6, bpp: 4, samples: rgba, plte: null, trns: null }, stream);
}

for (const id of readdirSync(INPUT_DIR).sort()) {
  let image = null;
  try {
    image = decodePng(new Uint8Array(readFileSync(join(INPUT_DIR, id, 'image.png'))));
  } catch (err) {
    // No image to squeeze: leave this instance unanswered and carry on
    // with the rest of the set.
    continue;
  }
  let out;
  try {
    out = squeeze(image);
  } catch (err) {
    out = baselinePng(image);
  }
  mkdirSync(join(OUTPUT_DIR, id), { recursive: true });
  writeFileSync(join(OUTPUT_DIR, id, 'image.png'), out);
}

// Finds the drawings that a scan cut into two images (left half / right half),
// so the reader can show both halves together.
//
// How: for each pair of consecutive pages, compare the strip of pixels along the
// edge where the two halves would touch. If the drawing continues across that
// edge, the strips look alike. Calibrated on a real manga volume.

// Raise it when the detection changes: books analysed by an older one are redone once.
export const SPREADS_VERSION = 2;

const H = 300; // pages are shrunk to this height for the comparison

async function edges(blob) {
  const bmp = await createImageBitmap(blob);
  const wide = bmp.width > bmp.height * 1.15;
  const w = Math.max(4, Math.round((bmp.width * H) / bmp.height));
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = H;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.imageSmoothingQuality = 'high'; // the thresholds below were measured with this setting
  ctx.drawImage(bmp, 0, 0, w, H);
  bmp.close();
  // Average brightness of a 2-pixel column, row by row.
  const column = (x) => {
    const d = ctx.getImageData(x, 0, 2, H).data;
    const out = new Float32Array(H);
    for (let y = 0; y < H; y++) {
      const i = y * 8;
      out[y] = (d[i] + d[i + 1] + d[i + 2] + d[i + 4] + d[i + 5] + d[i + 6]) / 6;
    }
    return out;
  };
  return { left: column(0), right: column(w - 2), wide };
}

const mean = (a) => a.reduce((s, v) => s + v, 0) / a.length;
const spreadOf = (a) => { const m = mean(a); return Math.sqrt(mean(a.map((v) => (v - m) ** 2))); };
const whiteShare = (a) => a.filter((v) => v > 235).length / a.length;

// Compares two touching edges. d = average difference (lower = more alike),
// c = correlation (1 = same pattern). null = cannot be a cut drawing
// (plain margin or flat colour on that edge).
function score(a, b) {
  const sa = spreadOf(a);
  const sb = spreadOf(b);
  if (sa < 15 || sb < 15) return null;
  const white = Math.max(whiteShare(a), whiteShare(b));
  if (white > 0.9) return null;
  const ma = mean(a);
  const mb = mean(b);
  return {
    white,
    d: mean(a.map((v, i) => Math.abs(v - b[i]))),
    c: mean(a.map((v, i) => (v - ma) * (b[i] - mb))) / (sa * sb),
  };
}

// Keeps the clear matches, plus the weaker ones that fall on the same side of the
// printed book as the clear ones: within one volume, cut drawings always do.
// side = odd/even position in the printed book (a full double image counts for two pages).
function pick(scores) {
  const strong = scores.filter((s) => s.d < 22 && s.white <= 0.8);
  if (!strong.length) return [];
  const odd = strong.filter((s) => s.side === 1).length;
  const side = odd * 2 >= strong.length ? 1 : 0;
  return scores.filter((s) => s.side === side && ((s.d < 38 && s.white <= 0.8) || (s.c > 0.35 && s.d < 60))).map((s) => s.p);
}

// Returns the first page of each cut drawing, for both reading directions,
// and the pages that are already a full double page on their own.
export async function analyze(images, onProgress) {
  const e = [];
  for (let i = 0; i < images.length; i++) {
    e.push(await edges(images[i]));
    if (i % 10 === 0) {
      onProgress?.(i / images.length);
      await new Promise((r) => setTimeout(r)); // keep the reader responsive
    }
  }
  const rtl = [];
  const ltr = [];
  let wideBefore = 0;
  for (let i = 0; i < e.length - 1; i++) {
    if (e[i].wide) wideBefore++;
    if (e[i].wide || e[i + 1].wide) continue;
    const at = { p: i + 1, side: (i + 1 + wideBefore) % 2 };
    // Manga: page n is on the right, n+1 on the left, they touch at n's left edge.
    const r = score(e[i].left, e[i + 1].right);
    if (r !== null) rtl.push({ ...at, ...r });
    const l = score(e[i].right, e[i + 1].left);
    if (l !== null) ltr.push({ ...at, ...l });
  }
  return {
    v: SPREADS_VERSION,
    rtl: pick(rtl),
    ltr: pick(ltr),
    wide: e.map((x, i) => (x.wide ? i + 1 : 0)).filter(Boolean),
  };
}

// Direction in which the book was printed, according to its cut drawings:
// 'rtl' (manga), 'ltr', or null when there are too few of them to tell.
export function printedDirection(spreads) {
  const r = spreads?.rtl.length || 0;
  const l = spreads?.ltr.length || 0;
  if (r >= 3 && r > l * 1.5) return 'rtl';
  if (l >= 3 && l > r * 1.5) return 'ltr';
  return null;
}

// Groups the pages into what is shown at once.
// Single mode: one page, except the two halves of a cut drawing.
// Double mode: always two pages, paired as in the printed book. The cut drawings tell
// which page starts a pair; without any, the cover is alone.
export function groupPages(total, { double, cut = [], wide = [] }) {
  const groups = [];
  const starts = new Set(cut);
  // Pages between two full double images are paired independently.
  const addRun = (from, to) => {
    const known = cut.find((p) => p >= from && p < to);
    const first = known ?? (from === 1 ? 2 : from);
    for (let i = from; i <= to;) {
      const pair = i < to && (starts.has(i) || (double && (i - first) % 2 === 0 && !starts.has(i + 1)));
      groups.push(pair ? [i, i + 1] : [i]);
      i += pair ? 2 : 1;
    }
  };
  let from = 1;
  for (const w of wide) {
    addRun(from, w - 1);
    groups.push([w]);
    from = w + 1;
  }
  addRun(from, total);
  return groups;
}

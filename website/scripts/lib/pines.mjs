// Pines made of straight cuts, in the manner of the header image. Every tree has its base at 0,0 and grows up.
export function random(seed) {
  let a = seed >>> 0;
  return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
const n = value => { const text = (Math.round(value * 10) / 10).toString(); return text.replace(/^(-?)0\./, '$1.'); };
/** Closed polygon as a short relative path. All polygons turn the same way, so that overlaps never open a hole. */
export function polygon(points, digits = 0) {
  const round = v => Math.round(v * 10 ** digits) / 10 ** digits;
  let p = points.map(([x, y]) => [round(x), round(y)]);
  let area = 0;
  for (let i = 0; i < p.length; i++) { const q = p[(i + 1) % p.length]; area += p[i][0] * q[1] - q[0] * p[i][1]; }
  if (area < 0) p = p.reverse();
  let out = `M${n(p[0][0])} ${n(p[0][1])}l`, first = true;
  for (let i = 1; i < p.length; i++) {
    const dx = round(p[i][0] - p[i - 1][0]), dy = round(p[i][1] - p[i - 1][1]);
    if (!dx && !dy) continue;
    const a = n(dx), b = n(dy);
    out += (first || a.startsWith('-') ? '' : ' ') + a + (b.startsWith('-') ? '' : ' ') + b;
    first = false;
  }
  return out + 'z';
}

/** A small pine, 100 high: ragged tiers with drooping tips, never the same on both sides. */
export function smallPine(seed, { tiers = 7, width = 27, power = .9, notch = .5, droop = 5, trunk = 2, clear = 9 } = {}) {
  const r = random(seed);
  const side = sign => {
    const points = [];
    for (let i = 0; i < tiers; i++) {
      const t = (i + 1) / tiers;
      const y = -100 + (100 - clear) * (t ** 1.08) + (r() - .5) * 4;
      const w = (3 + (width - 3) * t ** power) * (.82 + r() * .32);
      points.push([sign * w, y]);
      if (i < tiers - 1) points.push([sign * w * (notch + (r() - .5) * .25), y - droop * (.35 + t * .5) + r()]);
    }
    return points;
  };
  const right = side(1), left = side(-1).reverse();
  return [[0, -100], ...right, [trunk, -clear - 3], [trunk, 0], [-trunk, 0], [-trunk, -clear - 3], ...left];
}

/** A bough is a wedge: thick at the trunk, a point at the tip, with needles cut into its lower edge. */
export function bough(r, sign, y0, length, fall, depth, { lift = .35, teeth, tufts = .5, step = 23 } = {}) {
  const at = s => [length * s, y0 + length * fall * (s * (1 + lift) - lift * s * s * 1.6)];
  const count = teeth ?? Math.max(2, Math.round(length / step));
  depth = Math.min(depth, length * .62);
  const points = [[0, y0]];
  for (let i = 1; i <= count; i++) {
    const s = (i - .1 + (r() - .5) * .3) / (count + .8);
    if (i > 1 && r() < tufts) { // a tuft on the upper edge
      const [x, y] = at(s), h = depth * (.08 + r() * .1);
      points.push([sign * (x - 3), y - 1], [sign * (x + 7), y - h + 2], [sign * (x + 6), y + 2.5]);
    }
  }
  points.push([sign * at(1)[0], at(1)[1]]);
  for (let i = count; i >= 1; i--) { // the needles, short at the tip and long near the trunk
    const s = (i - .7 + (r() - .5) * .25) / (count + .35);
    const [x, y] = at(s);
    const d = depth * (.78 + r() * .44) * (1 - s) ** .9;
    points.push([sign * (x + 2 + d * .4), y + d + 1.5]);
    points.push([sign * (x - 3 - r() * 4), y + 1.5 + d * (.36 + r() * .2)]);
  }
  points.push([0, y0 + depth * .8]);
  return points;
}

/** A pine with real boughs and gaps between them. `list` can change single boughs: { l5: [length, fall, depth] } as factors, 0 leaves one out. */
export function tallPine(seed, { height = 660, left = 146, right = 116, bare = .12, rows = 17, fall = [.55, .4], thick = 1, vary = .34, power = 1, trunk = 9, step = 23, spread = 1.22, crown = .13, tune = {} } = {}) {
  const r = random(seed), boughs = [];
  // the top is one small ragged spire
  const tiers = 5, spire = [[0, -height - height * .012]], half = sign => Array.from({ length: tiers }, (_, i) => {
    const t = (i + 1) / tiers, w = height * .03 * t ** .8 * (.8 + r() * .4), y = -height + height * crown * (t ** 1.1) + r() * 3;
    return i < tiers - 1 ? [[sign * w, y], [sign * w * .35, y - height * .006]] : [[sign * w, y], [sign * 1.5, y - height * .008]];
  }).flat();
  spire.push(...half(1), ...half(-1).reverse());
  for (const sign of [-1, 1]) {
    const reach = sign < 0 ? left : right, ys = [], from = crown * .8;
    for (let i = 0; i <= rows; i++) ys.push(-height + height * (from + (1 - bare - from) * ((i + (sign > 0 ? .45 : 0)) / (rows + .5)) ** spread));
    ys.forEach((y, i) => {
      const t = (y + height) / (height * (1 - bare));
      const next = (ys[i + 1] ?? y + height * .06) - y;
      let length = Math.max(height * (.036 + .02 * r()), (reach * Math.min(1, t * 1.12) ** power) * (1 - vary * r()) * (t > .9 ? .86 : 1));
      let slope = (t < .3 ? 1.1 - (1.1 - fall[0]) / .3 * t : fall[0] - (fall[0] - fall[1]) * (t - .3) / .7) + (r() - .5) * .1;
      let depth = next * thick * (i % 4 === 3 ? .7 : 1) * (.85 + r() * .35);
      const [a, b = 1, c = 1] = [].concat(tune[`${sign < 0 ? 'l' : 'r'}${i}`] ?? 1);
      const made = bough(r, sign, y, length * (a || 1), slope * b, depth * c, { step });
      if (a) boughs.push(made);
    });
  }
  return [[[-1, -height], [1, -height], [trunk, 0], [-trunk, 0]], spire, ...boughs];
}
export const tree = polygons => polygons.map(p => polygon(p)).join('');

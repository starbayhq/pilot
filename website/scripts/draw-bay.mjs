#!/usr/bin/env node
// Draw the bay at the top of the homepage: src/assets/art/bay.svg.
//
//   pnpm draw
//
// The large shapes are drawn by hand below. The pines and the light on the water come from small
// functions. The colors are in src/styles/art.css, and Hero.astro lifts the ship off.
import { illustrate } from './lib/illustrations.mjs';
import { writeFileSync } from 'node:fs';
import { random, polygon, smallPine, tallPine, tree } from './lib/pines.mjs';

const f = v => (Math.round(v * 10) / 10).toString().replace(/^(-?)0\./, '$1.');
const f2 = v => (Math.round(v * 100) / 100).toString().replace(/^(-?)0\./, '$1.');
const path = (fill, d, extra = '') => `<path fill="var(--art-${fill})"${extra} d="${d}"/>`;

/* Pines */
const pines = {
  a: polygon(smallPine(1)), b: polygon(smallPine(2, { tiers: 9, width: 19, notch: .45 })), c: polygon(smallPine(3, { tiers: 6, width: 25, notch: .3, droop: 8 })),
  d: polygon(smallPine(4, { tiers: 5, width: 30 })), e: polygon(smallPine(5, { tiers: 11, width: 15 })), f: polygon(smallPine(6, { tiers: 8, width: 23, notch: .25, droop: 7 })),
  g: tree(tallPine(12, { height: 300, left: 60, right: 66, rows: 11, trunk: 4.5, step: 17, vary: .4 })),
  h: tree(tallPine(27, { height: 300, left: 62, right: 58, rows: 11, trunk: 4.5, step: 17, vary: .3, thick: 1.1, power: .72 })),
};
const use = (id, x, y, h, flip = 1, wide = 1) => { const s = h / (id > 'f' ? 300 : 100); return `<use href="#bay-pine-${id}" transform="translate(${Math.round(x)} ${Math.round(y)}) scale(${f2(flip * s * wide)} ${f2(s)})"/>`; };
/** Height of a polyline at x, so that trees stand on their ground. */
const ground = line => x => { for (let i = 1; i < line.length; i++) if (x <= line[i][0]) { const [a, b] = [line[i - 1], line[i]]; return a[1] + (b[1] - a[1]) * (x - a[0]) / (b[0] - a[0]); } return line.at(-1)[1]; };
/** Trees under a skyline: `tops` says how tall the tallest tree may be at x. Dense, so that they grow into one wood. */
function wood(seed, line, tops, { dense = .3, low = .3 } = {}) {
  const r = random(seed), g = ground(line), top = ground(tops), out = [];
  let last = '', x = tops[0][0] + 6 * r();
  while (x < tops.at(-1)[0]) {
    const most = top(x);
    const h = most * (low + (1 - low) * r() ** 1.5);
    let id; do id = 'abcdef'[Math.floor(r() * 6)]; while (id === last); last = id;
    if (h > 9) out.push(use(id, x, g(x) + 1 + h * .125, h, r() < .5 ? -1 : 1, .85 + r() * .35));
    x += Math.max(8, (most * .4 + h * .6) * dense * (.5 + r() * 1.1));
  }
  return out.join('\n    ');
}
/** Six or seven trees as one group, 200 wide, for the sides of the picture that few people see. */
function grove(seed) {
  const r = random(seed), out = [];
  let x = 6, last = '';
  while (x < 200) {
    const h = 34 + 66 * r() ** 1.3;
    let id; do id = 'abcdef'[Math.floor(r() * 6)]; while (id === last); last = id;
    out.push(use(id, x, h * .13 + r() * 2, h, r() < .5 ? -1 : 1, .9 + r() * .35));
    x += 8 + h * .2 * (.5 + r());
  }
  return out.join('');
}
/** Groves along a line, scaled by `tops`. */
function sides(seed, line, tops) {
  const r = random(seed), g = ground(line), top = ground(tops), out = [];
  let x = tops[0][0], k = 0;
  while (x < tops.at(-1)[0]) {
    const s = top(x) / 100 * (.82 + r() * .36), wide = s * (.8 + r() * .25), end = x + 200 * wide;
    const slope = Math.atan2(g(end) - g(x), end - x) * 180 / Math.PI, flip = r() < .5;
    out.push(`<use href="#bay-grove-${k++ % 2 + 1}" transform="translate(${Math.round(flip ? end : x)} ${Math.round(flip ? g(end) : g(x)) + 2})${Math.abs(slope) > .4 ? ` skewY(${f(slope)})` : ''} scale(${f2(flip ? -wide : wide)} ${f2(s)})"/>`);
    x += 200 * wide * (.86 + r() * .1);
  }
  return out.join('\n    ');
}
const poly = line => line.map(([x, y], i) => `${i ? 'L' : 'M'}${x} ${y}`).join('');

/* Light on the water */
function shards(seed) {
  const r = random(seed), out = { ivory: [], gold: [], sun: [], rose: [] };
  const rows = 21, spread = (a, b) => a + (b - a) * r();
  for (let k = 0; k < rows; k++) {
    const t = k / (rows - 1), y = 734 + 4.6 * k + .31 * k * k;
    const h = 1.5 + 1.9 * t, reach = 350 - 235 * t ** .7, middle = 2006 + 14 * t + spread(-16, 16);
    const long = 1 - .42 * t, gap = 6 + 13 * t;
    const add = (tone, x, w, dy = 0) => out[tone].push([x, y + dy + spread(-1, 1), w, h * spread(.75, 1.35), r()]);
    const core = (74 + 46 * Math.sin(k * .85 + 1) ** 2) * spread(.8, 1.25) * long;
    add(r() < .84 ? 'ivory' : 'gold', middle - core / 2, core);
    for (const side of [-1, 1]) {
      const shift = (side > 0 ? .5 : -.15) * (4.6 + .6 * k);
      let from = core / 2 + gap * spread(.3, 1.2);
      while (from < reach) {
        const share = from / reach;
        const tone = share < .3 ? (r() < .66 ? 'gold' : 'sun') : share < .66 ? (r() < .84 ? 'sun' : 'gold') : 'rose';
        const w = spread(46, 165) * long * (tone === 'rose' ? .8 : 1);
        if (r() > .06 + .4 * t * share + .2 * share) add(tone, side > 0 ? middle + from : middle - from - w, w, shift);
        from += w + gap * spread(.5, 2.2);
      }
    }
  }
  const draw = list => list.map(([x, y, w, h, a]) => a < .5
    ? `M${Math.round(x)} ${f(y)}l${f(w * (.2 + a))} ${f(-h)} ${f(w * (.8 - a))} ${f(h * .5)} ${f(-w * (.25 + a * .5))} ${f(h)}z`
    : `M${Math.round(x)} ${f(y)}l${f(w)} ${f(-h * .7)} ${f(-w * (.1 + (1 - a) * .8))} ${f(h * 1.7)}z`).join('');
  return Object.fromEntries(Object.entries(out).map(([k, v]) => [k, draw(v)]));
}
const light = shards(4);

/* Land */
const farLeft = [[-1700, 560], [-1420, 520], [-1180, 586], [-900, 548], [-640, 604], [-420, 576], [-180, 622], [60, 590], [300, 640], [520, 618], [700, 660], [860, 652], [1010, 682], [1160, 668], [1300, 692], [1410, 684], [1560, 706], [1690, 718]];
const nearLeft = [[-1700, 620], [-1300, 600], [-900, 644], [-500, 624], [-100, 664], [240, 650], [560, 690], [760, 676], [980, 702], [1110, 696], [1290, 712], [1400, 718]];
const farRight = [[2184, 718], [2246, 690], [2286, 672], [2328, 636], [2384, 610], [2446, 560], [2524, 524], [2596, 472], [2704, 452], [2790, 404], [2920, 424], [3080, 372], [3300, 420], [3560, 380], [3800, 440], [4100, 420]];
const nearRight = [[2226, 724], [2300, 696], [2360, 680], [2430, 644], [2506, 620], [2620, 566], [2760, 548], [2900, 506], [3100, 540], [3400, 500], [3700, 560], [4100, 540]];
const point = [[-1700, 770], [-900, 754], [-200, 780], [400, 770], [860, 800], [1060, 792], [1220, 802], [1340, 824], [1430, 828], [1520, 807], [1590, 800], [1680, 819], [1752, 840], [1816, 857]];
const cape = [[2158, 838], [2230, 822], [2300, 812], [2400, 786], [2600, 748], [2900, 724], [4100, 700]];
const front = [[-1700, 850], [-600, 838], [200, 856], [700, 866], [900, 884], [1050, 908], [1240, 934], [1480, 952], [1760, 962], [2060, 964], [2190, 954], [2300, 932], [2390, 908], [2560, 888], [2800, 868], [3400, 850], [4100, 860]];

const big = tallPine(34, { rows: 14, thick: .95, vary: .3, left: 148, right: 118 });

const ship = `${path('ship-bell', 'M-10 243H10C11 253 14 261 16 268H-16C-14 261-11 253-10 243Z')}
      ${path('ship-bell-dark', 'M2 243H10C11 253 14 261 16 268H5C5 260 4 251 2 243Z')}
      ${path('ship-dark', 'M-23 229H23L19.500 246H-19.500Z')}
      ${path('ship-bell', 'M-20.700 235H20.700L20.100 237.500H-20.100Z')}
      ${path('ship-hull', 'M0 0C-10 15-24 58-24 106V156L-58 220V262L-19 246L-22 231H9V106C9 62 6 22 0 0Z')}
      ${path('ship-shade', 'M0 0C10 15 24 58 24 106V156L58 220V262L19 246L22 231H9V106C9 62 6 22 0 0Z')}
      ${path('ship-dim', 'M0 0C-10 15-24 58-24 106V156L-58 262L-19 246L-22 231L-18.500 156V106C-18.500 60-8 18 0 0Z')}
      ${path('ship-deep', 'M0 0C10 15 24 58 24 106V156L58 262L19 246L22 231L18 156V106C18 60 8 18 0 0Z')}
      ${path('gold', 'M-58 262L-19 246L-19.500 242L-56 257ZM58 262L19 246L19.500 242L56 257Z')}
      ${path('ship-edge', 'M0 0C6 22 9 62 9 106V231H6.800V106C6.800 62 5 22 0 0Z')}
      <path fill="none" stroke="var(--art-ship-seam)" stroke-width="1.200" d="M-24 150Q0 146.500 24 150M-22 224Q0 220.500 22 224M9 72Q16 73 21.500 75"/>
      ${path('ship-pane', 'M-13 84H3V130H-13Z')}
      ${path('ship-glint', 'M-13 113L3 95V104L-13 122Z')}
      ${path('ship-dim', 'M-1 166L-4 220V262H-1Z')}
      ${path('ship-deep', 'M-1 166L2.500 220V262H-1Z')}`;

const svg = `<svg viewBox="-1600 0 5600 1000" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
  <defs>
    ${Object.entries(pines).map(([id, d]) => `<path id="bay-pine-${id}" d="${d}"/>`).join('\n    ')}
    <g id="bay-grove-1">${grove(3)}</g>
    <g id="bay-grove-2">${grove(14)}</g>
  </defs>

  <!-- Sky and sun -->
  <path fill="var(--art-sky)" d="M-1700-10H4100V1010H-1700Z"/>
  <g fill="var(--art-star)">
    ${[[1806, 96, 1.7], [1884, 172, 1.2], [1932, 78, 1.4], [2098, 128, 1.5], [2176, 206, 1.2], [2262, 104, 1.9], [2338, 178, 1.3], [2436, 82, 1.5], [2472, 226, 1.7], [2566, 142, 1.3], [2660, 208, 1.6], [2720, 74, 1.4], [2900, 150, 1.8], [3140, 90, 1.5], [3400, 170, 1.7], [3720, 100, 1.4], [700, 92, 1.5], [612, 218, 1.8], [488, 126, 1.3], [392, 292, 1.5], [286, 170, 1.9], [176, 82, 1.4], [60, 236, 1.6], [-140, 120, 1.8], [-420, 210, 1.4], [-700, 90, 1.7], [-1100, 180, 1.5]].map(([x, y, r]) => `<circle cx="${x}" cy="${y}" r="${r}"/>`).join('')}
  </g>
  <g fill="none" stroke="var(--art-ring)">
    <circle cx="2064" cy="598" r="335" opacity=".5" stroke-width="1.2"/>
    <circle cx="2064" cy="598" r="317" opacity=".7" stroke-width="2.4" stroke-dasharray="1.4 12"/>
  </g>
  <circle fill="var(--art-sun)" cx="2064" cy="598" r="288"/>
  ${path('streak', 'M2204 404l170-8 140 5-150 9Z')}
  ${path('streak-sun', 'M1792 528l112-7 70 8zM2106 470l170-8 56 7Z')}

  <!-- Far clouds: mauve and rose near the light, cool slate where it does not reach -->
  ${path('mauve', 'M-1700 470C-1620 380-1460 390-1420 470Q-1320 420-1230 450C-1170 320-960 310-900 440Q-800 400-720 450C-650 350-450 350-400 470Q-300 430-200 480C-150 340 40 330 110 460Q180 420 260 460C310 380 420 380 470 480C520 430 620 440 640 520Q700 520 750 580L900 720H-1700Z')}
  ${path('rose', 'M380 720C390 600 440 540 500 540C520 460 640 450 680 530Q740 520 760 580Q820 580 850 640L900 720Z')}
  ${path('mauve', 'M2190 718C2190 570 2226 506 2280 498C2298 432 2360 412 2392 430C2400 318 2540 268 2610 338Q2660 296 2740 320C2780 230 2966 222 3020 318Q3110 280 3180 336C3230 262 3400 256 3460 344Q3560 296 3660 352C3720 290 3900 286 3960 360Q4030 336 4100 356V718Z')}
  ${path('rose', 'M1180 718Q1250 688 1330 694Q1348 678 1386 682Q1450 656 1556 672Q1574 660 1604 664Q1690 648 1744 668C1758 616 1800 604 1822 612C1844 566 1924 572 1940 624Q1962 642 1990 682L2010 718ZM2078 718C2084 652 2126 602 2186 594C2200 532 2284 510 2322 550Q2332 504 2376 496C2396 416 2514 390 2556 456Q2588 424 2648 436C2690 366 2800 360 2850 430Q2920 400 2990 440L3200 718Z')}
  ${path('lilac', 'M1822 612C1844 566 1924 572 1940 624C1916 590 1860 586 1822 612Z')}
  ${path('blush', 'M2376 496C2396 416 2514 390 2556 456C2510 412 2412 430 2376 496Z')}
  ${path('slate', 'M-1700 560C-1640 440-1440 420-1380 520Q-1300 470-1200 510C-1140 380-900 370-860 500Q-780 460-700 510C-640 420-440 420-400 540Q-300 500-220 540C-160 400 60 390 110 520Q180 490 240 530C290 440 440 436 480 560Q560 530 620 590C660 560 750 560 780 626Q840 610 880 646Q930 640 970 664Q1030 654 1080 672Q1150 664 1196 690Q1240 686 1262 718H-1700Z')}
  ${path('slate', 'M2560 718C2570 560 2640 500 2720 500C2750 420 2900 410 2950 480Q3040 440 3120 500C3170 400 3380 400 3430 490Q3540 450 3640 510C3700 430 3860 430 3920 520Q4020 490 4100 520V718Z')}
  ${path('slate-deep', 'M-1700 640C-1620 540-1400 540-1360 640Q-1200 580-1060 640C-980 540-760 540-720 640Q-600 590-480 650C-420 560-180 560-130 650Q-60 600 40 610C80 520 250 500 292 590Q340 570 392 588C430 540 540 548 566 624Q640 610 700 668L760 718H-1700ZM2760 718C2780 610 2900 580 2980 620Q3100 560 3200 620C3260 540 3460 540 3520 630Q3700 580 4100 640V718Z')}

  <!-- The far shore on the left: the launch cloud rolls past its end -->
  ${path('ridge', poly(farLeft) + 'H-1700Z')}
  ${path('lit', 'M1010 682L1160 668L1300 692L1162 675ZM1300 692L1410 684L1500 697L1412 690ZM700 660L860 652L1010 682L862 659Z')}
  ${path('ridge-near', poly(nearLeft) + 'H-1700Z')}

  <!-- The launch cloud -->
  <g class="bay-steam">
  ${path('coral', 'M1400 718Q1450 708 1492 706Q1512 694 1532 698C1540 682 1562 682 1570 693Q1578 684 1592 690C1612 666 1692 664 1724 684Q1732 670 1752 674Q1760 656 1784 662C1794 600 1876 586 1906 630Q1914 644 1908 654Q1932 636 1958 654Q1982 668 2000 692Q2026 656 2070 650Q2080 630 2108 634C2124 578 2206 570 2234 614Q2246 592 2274 596C2296 524 2400 514 2426 572Q2446 546 2490 556V718Z')}
  ${path('pink', 'M1572 718Q1622 711 1652 709Q1662 700 1676 702C1684 687 1702 687 1710 698Q1718 690 1730 694C1746 676 1794 674 1810 692Q1818 676 1840 680C1850 634 1914 634 1932 668Q1954 656 1974 680L2000 708Q2030 680 2060 686Q2070 668 2096 672C2110 626 2178 624 2200 660Q2212 644 2238 648C2258 598 2334 600 2352 654Q2378 642 2404 658V718Z')}
  </g>

  <!-- The headland on the right -->
  ${path('ridge', poly(farRight) + 'V718Z')}
  ${path('lit-bright', 'M2246 690L2286 672L2328 636L2384 610L2336 643L2294 679ZM2446 560L2524 524L2596 472L2532 532Z')}

  <!-- The flame -->
  <g class="bay-flame">
    ${path('coral', 'M1987 460C1982 528 1966 620 1938 706H2062C2034 620 2018 528 2013 460Z')}
    ${path('gold', 'M1989 460C1986 528 1976 620 1958 706H2042C2024 620 2014 528 2011 460Z')}
    ${path('ivory', 'M1987 460H2013L2009.5 486L2004.5 472V706H1995.500V472L1990.500 486Z')}
  </g>
  <!-- The pad: low and solid. The cloud covers it, and only its lip shows. -->
  ${path('pad', 'M1934 709H2066L2090 719H1910Z')}
  <g class="bay-burst">
    ${path('orange', 'M1796 718Q1806 690 1846 695Q1854 676 1880 680C1888 640 1930 634 1946 662C1944 602 2032 586 2052 646Q2062 630 2082 638C2098 604 2164 610 2168 662Q2186 654 2202 672Q2238 674 2252 718Z')}
    ${path('gold', 'M1848 718Q1856 696 1886 699Q1894 678 1924 684C1928 636 2024 622 2036 676Q2050 660 2072 670C2082 646 2126 652 2126 688Q2156 688 2170 718Z')}
    ${path('ivory', 'M1890 718Q1896 700 1920 702C1922 688 1944 684 1950 694C1952 656 2014 648 2020 690Q2036 678 2058 690C2070 680 2088 686 2090 702Q2106 704 2112 718Z')}
  </g>
  ${path('ridge-near', poly(nearRight) + 'V724Z')}

  ${path('pad-lip', 'M1920 715.500H2080L2090 719H1910Z')}

  <!-- The bay: lighter toward the horizon, deeper toward us -->
  ${path('water', 'M-1700 718H4100V1010H-1700Z')}
  ${path('water-far', 'M-1700 718H4100V744L3420 748L2960 740L2380 749L2130 741L1770 750L1480 742L1120 756L640 746L120 760L-520 748L-1700 764Z')}
  ${path('water-near', 'M-1700 900L-600 884L300 902L1010 890L1420 878L1690 886L1930 874L2240 884L2560 870L3200 884L4100 868V1010H-1700Z')}
  <g class="bay-light">
    ${path('gold', 'M1650 718H2376L2226 722L2286 726L2016 730L2056 725L1776 724L1836 721Z')}
    ${path('ivory', 'M1884 718H2124L2056 721L2092 724L1950 725L1984 721.500Z')}
    ${path('shard-rose', light.rose)}
    ${path('sun', light.sun)}
    ${path('gold', light.gold)}
    ${path('ivory', light.ivory)}
  </g>
  ${path('shard-gray', 'M1090 742l210-5 60 4-150 4ZM1330 768l170-4 70 3-110 4Z')}
  ${path('shard-sea', 'M1420 748l130-4 40 2-90 5ZM1610 770l90-3-30 6Z')}
  ${path('shard-blue', 'M1240 756l220-6-50 7Z')}

  <!-- The ship -->
  <g transform="translate(2000 194)">
    <g class="bay-ship">
      ${ship}
    </g>
  </g>

  <!-- A wooded point reaches into the bay -->
  <g fill="var(--art-land)">
    <path d="${poly(point)}L1700 867L1570 873L1460 860L1380 863L1250 886L1100 914V1010H-1700Z"/>
    <path d="${poly(cape)}V1010H2600L2420 872L2290 852Z"/>
    ${sides(2, point, [[-1700, 180], [840, 130]])}
    ${wood(11, point, [[830, 130], [1000, 116], [1160, 96], [1250, 62], [1330, 26], [1440, 20], [1500, 40]])}
    ${[['e', 1508, 46], ['a', 1530, 66], ['f', 1553, 88, -1], ['c', 1578, 118], ['b', 1600, 92], ['d', 1620, 62], ['f', 1646, 104], ['e', 1664, 72], ['a', 1684, 50, -1], ['b', 1704, 58], ['e', 1722, 30], ['c', 1740, 38], ['f', 1764, 22], ['a', 1786, 13]].map(([id, x, h, flip]) => use(id, x, ground(point)(x) + 1 + h * .12, h, flip)).join('\n    ')}
    ${wood(5, cape, [[2190, 14], [2230, 40], [2290, 90], [2420, 110], [2520, 130]])}
    ${use('h', 2306, 834, 236, -1)}
    ${sides(6, cape, [[2500, 130], [4100, 190]])}
  </g>

  <!-- The nearest land is the page itself -->
  <g fill="var(--art-near)">
    <path d="${poly(front)}V1010H-1700Z"/>
    ${sides(9, front, [[-1700, 260], [820, 220]])}
    ${use('h', 846, 884, 226)}
    ${use('g', 908, 890, 272)}
    ${use('h', 962, 898, 236, -1)}
    ${use('g', 1012, 905, 178, -1)}
    ${wood(23, front, [[860, 120], [1040, 150], [1130, 104], [1290, 62], [1450, 44], [1640, 58], [1760, 26], [1840, 14]])}
    ${wood(31, front, [[2110, 14], [2200, 50], [2290, 104], [2360, 66], [2470, 90], [2560, 130]])}
    ${sides(12, front, [[2540, 150], [2800, 240], [4100, 270]])}
    <path transform="translate(2390 912)" d="${tree(big)}"/>
  </g>
</svg>
`.replace(/(\d*\.\d)00(?=\D)/g, '$1');
writeFileSync(new URL('../src/assets/art/bay.svg', import.meta.url), svg);
console.log(`src/assets/art/bay.svg: ${(svg.length / 1024).toFixed(1)} KB, ${svg.match(/<use/g).length} trees`);

illustrate({ ship, pines, path });

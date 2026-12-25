// The same coastline at different hours. Regenerate the inline SVGs with pnpm draw.
import { mkdirSync, writeFileSync } from 'node:fs';
import { random } from './pines.mjs';

const art = new URL('../../src/assets/art/', import.meta.url);
const color = name => `var(--art-${name})`;
const circle = (x, y, r, fill) => `<circle cx="${x}" cy="${y}" r="${r}" fill="${color(fill)}"/>`;
const group = (transform, content) => `<g transform="${transform}">${content}</g>`;
const place = (x, y, scale, content) => group(`translate(${x} ${y}) scale(${scale})`, content);
const repeat = (n, draw) => Array.from({ length: n }, (_, i) => draw(i)).join('');
const sun = (x, y, r) => `
  <g fill="none" stroke="var(--art-ring)" stroke-width="2">
    <circle cx="${x}" cy="${y}" r="${r + 26}" opacity=".6"/>
    <circle cx="${x}" cy="${y}" r="${r + 14}" stroke-dasharray="2 11"/>
  </g>
  ${circle(x, y, r, 'sun')}`;

function stars(seed, left, right, height, count) {
  const rng = random(seed);
  return repeat(count, () => circle(Math.round(left + rng() * (right - left)), Math.round(20 + rng() * height), rng() < .2 ? 3 : 1.6, 'star'));
}

// A loose column of scattered light. The broken edges get wider toward the viewer.
function glints(x, y, count, step, width) {
  const rng = random(x);
  return repeat(count, i => {
    const w = Math.round(width * (.35 + rng() * .85));
    const left = Math.round(x - w / 2 + (rng() - .5) * width * .65);
    const h = 2 + Math.floor(i / 4);
    return `<path fill="${color(['gold', 'sun', 'ivory', 'pink'][i % 4])}" d="M${left} ${y + step * i}l${w} -${h} -${Math.round(w / 3)} ${h * 2}Z"/>`;
  });
}

export function illustrate({ ship, pines, path }) {
  mkdirSync(new URL('plates/', art), { recursive: true });
  function draw(name, body, wide = false) {
    const file = wide ? name : 'plates/' + name;
    const box = wide ? '-1600 0 5600 1000' : '0 0 960 640';
    const definitions = Object.entries(pines).filter(([id]) => body.includes(`#pine-${id}"`))
      .map(([id, d]) => `<path id="pine-${id}" d="${d}"/>`).join('\n    ');
    const svg = `<svg viewBox="${box}" preserveAspectRatio="xMidYMid slice" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">${definitions ? `
  <defs>
    ${definitions}
  </defs>` : ''}${body}
</svg>
`.replaceAll('pine-', name + '-pine-').replace(/(\d*\.\d)00(?=\D)/g, '$1').replace(/ +$/gm, '');
    writeFileSync(new URL(file + '.svg', art), svg);
  }

  const pine = (id, x, y, scale) => place(x, y, scale, `<use href="#pine-${id}"/>`);
  const wood = (fill, trees) => `<g fill="${color(fill)}">${trees.map(tree => pine(...tree)).join('')}</g>`;
  const sky = path('sky', 'M0 0H960V640H0Z');
  const hills = `
  ${path('ridge', 'M0 265L104 289L156 285L326 345L500 363L717 303L764 259L839 241L960 166V410H0Z')}
  ${path('lit', 'M717 303L764 259L839 241L960 166L843 248L769 266Z')}
  ${path('ridge-near', 'M0 302L168 342L222 337L380 381L635 375L741 340L777 342L960 254V405H0Z')}`;
  const sea = `
  ${path('water', 'M0 386H960V640H0Z')}
  ${path('water-far', 'M0 386H960V412L791 424L675 417L370 441L0 423Z')}
  ${path('water-near', 'M0 535L209 520L327 544L640 523L730 538L960 508V640H0Z')}
  ${path('shard-gray', 'M68 447L284 442L169 454ZM645 463L844 454L781 466ZM672 587L825 581L716 592Z')}`;
  const woodedPoint = `
  ${path('land', 'M0 364L119 394L190 385L278 427L335 439L162 449L0 440Z')}
  ${wood('land', [['a',0,391,1.2],['b',39,390,1.6],['a',73,402,.8],['a',96,411,.5],['b',122,402,.6],['a',157,404,.9],['b',185,403,1.2],['a',216,408,.8],['b',239,417,.7],['a',264,427,.4],['a',290,437,.3]])}`;

  draw('start', `
  ${sky}${stars(4, 10, 940, 190, 13)}
  ${sun(525, 396, 195)}
  ${path('streak-sun', 'M69 240L361 227L418 236ZM679 215L810 208L872 219Z')}
  ${hills}${sea}
  <g opacity=".36" transform="translate(485 637) scale(.88 -.88)">${ship}</g>
  ${glints(513, 396, 13, 19, 180)}
  ${path('pad','M393 379H577L604 390H366Z')}
  ${place(485, 144, .88, ship)}
  ${woodedPoint}
  ${path('ground', 'M589 640L691 568L741 574L857 502L960 481V640Z')}
  ${wood('ground', [['a',727,599,.9],['a',774,574,1.5],['b',831,561,2.4],['a',933,533,4.2]])}`);

  draw('pi', `
  ${sky}
  ${sun(268, 204, 102)}
  ${place(0, -160, 1, hills)}
  ${path('ridge','M600 196L768 128L850 119L960 69V248H600Z')}
  ${path('ridge-near','M0 176L320 227L632 199L960 145V240H0Z')}
  ${place(540, -54, 1, ship)}
  ${path('pad', 'M427 212H653L692 248H388Z')}
  ${path('water-far','M0 231H960V640H0Z')}
  ${path('water','M0 245Q187 277 506 254T960 266V640H0Z')}
  ${path('water-near','M0 351Q266 309 522 352T960 300V640H0Z')}
  ${path('ridge-near','M0 374Q258 344 540 426T960 386V640H0Z')}
  ${path('land','M0 480L150 443L364 494L732 501L960 412V640H0Z')}
  ${path('ground','M400 232H677L710 391H741L772 482H814V533H299V478H337L362 392H380Z')}
  ${path('ridge-near','M400 232H514L498 391H380ZM362 392H498L480 477H337ZM299 478H480L470 530H299Z')}
  ${path('lit','M0 229H960V235H0ZM381 392H718L379 398ZM339 477H742L336 485Z')}
  ${path('ground','M0 552L119 512L257 537L363 511L470 533L716 494L960 543V640H0Z')}
  ${glints(210, 242, 4, 10, 140)}
  ${repeat(8, i => circle(742 + i * 11, 279 + 21 * i, i % 3 + 2, 'shard-gray'))}`);

  const ripple = `<g fill="none" stroke="var(--art-gold)" stroke-width="4">
    <ellipse rx="160" ry="24" stroke-dasharray="239 25 74 8"/><ellipse rx="115" ry="15"/><ellipse rx="48" ry="7"/>
  </g>${path('ivory','M-30 0L-76 -29L-22 -10L-31 -50L8 -11L38 -35L32 -13L71 -22L26 0Z')}`;
  draw('message', `
  ${sky}
  ${sun(677, 258, 128)}
  ${path('streak-sun', 'M587 210L765 206L944 212ZM52 163L334 155L453 166Z')}
  ${place(0, -105, 1, hills)}
  ${place(0, -105, 1, sea)}
  ${path('water-near', 'M0 531H960V640H0Z')}
  ${glints(666, 293, 15, 20, 153)}
  ${place(0,-105,1,woodedPoint)}
  ${place(163, 508, 1, ripple)}
  ${place(393, 411, .72, ripple)}
  ${place(552, 352, .48, ripple)}
  ${group('translate(696 312) rotate(-12)', '<ellipse rx="34" ry="10" fill="var(--art-ground)"/>')}
  ${path('ivory','M618 315L662 313L635 319ZM589 326L636 320L608 326Z')}`);

  draw('workspace', `
  ${sky}
  ${sun(557, 297, 112)}
  ${hills}${sea}${glints(553, 395, 10, 15, 122)}
  ${place(156, 0, .98, woodedPoint)}
  ${path('land', 'M584 480L724 401L915 349V509Z')}
  ${path('ground', 'M0 0H960V640H0Z M316 63Q236 63 236 143V495Q236 575 316 575H644Q724 575 724 495V143Q724 63 644 63Z', ' fill-rule="evenodd"')}
  <rect x="211" y="38" width="538" height="562" rx="105" fill="none" stroke="var(--art-ridge-near)" stroke-width="44"/>
  ${path('slate','M254 111Q274 65 332 65H631Q684 65 704 107Q672 84 626 84H340Q289 84 254 111Z')}
  ${path('ivory','M236 285L458 82H540L236 364ZM236 393L565 82H594L236 427Z',' opacity=".15"')}
  ${path('land','M0 0H105V640H0ZM862 0H960V640H862Z')}
  ${[148,812].map(x => [98,320,542].map(y => circle(x, y, 9, 'slate-deep')).join('')).join('')}`);

  // Two wing positions, staggered in two lines.
  const goose = path('ground', 'M-77 3L-38 -4L-71 -40L-100 -61L-60 -48L-18 -13Q-7 -7 9 -7L-3 -46L-28 -77L3 -61L40 -5L82 -8Q96 -20 105 -7L121 -4L105 1L38 6Q3 23 -32 9Z');
  const glide = path('ground', 'M-74 1L-23 -7L-94 -24L-51 -27L18 -10L75 -13Q91 -23 98 -12L112 -9L97 -5L36 2L-10 43L-58 54L-25 31L-6 8L-34 6Z');
  draw('abilities', `
  ${sky}
  ${sun(630, 327, 208)}
  ${path('streak-sun', 'M4 334L260 321L509 337ZM578 384L819 369L962 381ZM109 106L232 98L310 105Z')}
  ${place(0, 132, 1, hills)}
  ${place(0, 132, 1, sea)}
  ${glints(634, 527, 8, 15, 228)}
  ${place(0, 132, 1, woodedPoint)}
  ${place(703, 287, 1.24, goose)}
  ${place(466, 226, .87, glide)}
  ${place(301, 167, .65, goose)}
  ${place(157, 117, .47, glide)}
  ${place(472, 344, .85, goose)}
  ${place(282, 393, .64, glide)}
  ${place(123, 438, .48, goose)}`);

  const island = `${path('water-far', 'M-172 9L-65 -24L76 -28L181 -7L163 9L51 26L-94 24Z')}
    ${path('land','M-150 4L-82 -20L-63 -48L-19 -57L22 -34L102 -22L155 4L39 16Z')}
    ${path('lit', 'M-81 -20L-63 -48L-19 -57L-58 -42Z')}
    ${wood('land', [['b',-67,-21,.92],['a',-43,-32,1.2],['b',-15,-34,1.54],['a',16,-13,.86],['b',47,-9,1.03],['a',77,-16,.53]])}`;
  draw('projects', `
  ${sky}
  ${sun(182, 136, 75)}
  ${place(0,-203,1,hills)}
  ${path('water','M0 182H960V640H0Z')}
  ${path('water-far','M0 182H960V206L737 212L375 203L180 223L0 209Z')}
  ${path('water-near','M0 513L186 508L421 535L728 493L960 500V640H0Z')}
  ${glints(152, 198, 10, 18, 134)}
  ${place(542, 264, .57, island)}
  ${place(277, 370, .91, island)}
  ${path('water-far','M491 440Q662 370 840 393L930 424L893 469L730 498L544 483Z')}
  ${path('land','M509 442L609 405L763 385L854 408L911 438L855 466L725 485L561 469Z')}
  ${path('water','M582 438L652 418L770 408L843 437L735 462L639 457Z')}
  ${wood('land', [['b',727,407,.81],['a',765,407,1.19],['b',800,419,.76],['a',839,425,.53]])}
  ${path('land', 'M0 443L107 430L201 364L222 370L112 456L0 498Z')}
  ${path('ground','M0 412L64 454L101 459L250 572L572 640H0Z')}
  ${wood('ground', [['a',31,463,1.9],['b',93,490,1.12],['a',152,530,1.38],['b',188,551,.8]])}`);

  draw('running', `
  ${path('ground','M0 0H960V640H0Z')}
  ${stars(15, 6, 954, 330, 26).replaceAll('art-star', 'art-ivory')}
  ${circle(268, 149, 70, 'ivory')}
  ${circle(296, 123, 66, 'ground')}
  ${path('land','M0 332L240 358L400 347L600 415H0Z')}
  ${path('ridge-near','M0 398H960V640H0Z')}
  ${path('land','M0 485L212 495L470 486L960 510V640H0Z')}
  ${glints(229,412,13,16,134)}
  ${path('gold','M668 216L0 103V333L668 241Z',' opacity=".22"')}
  ${path('ivory','M631 391L652 248H704L725 399Z')}
  ${path('coral','M644 302L647 280H709L712 302ZM635 360L639 338H717L720 360Z')}
  ${path('ground','M687 248H704L725 399H690Z',' opacity=".36"')}
  ${path('ridge','M625 241H731V252H625ZM633 208L678 172L723 208Z')}
  ${path('gold','M645 212H711V241H645Z')}
  ${path('ground','M674 210H682V243H674ZM660 318H672V334H660Z')}
  ${path('ground','M960 280L847 348L786 343L698 380L606 388L574 437L388 493L567 553L774 540L876 613L960 634Z')}
  ${path('lit','M574 437L606 388L697 381L616 397ZM388 493L574 437L479 478Z')}
  ${wood('ground', [['a',789,385,.86],['a',838,379,1.57],['b',892,349,2.83],['a',951,372,1.94]])}`);

  // The chart and the view above the clouds share the same outlines.
  const coast = 'M-510 85L92 129L198 104L332 152L343 184L232 223L160 208L141 241L183 283L117 339L55 325L-510 402Z M1310 23L908 80L820 174L815 235L728 303L752 342L858 313L921 355L1310 311Z M-510 690V469L52 411L140 431L246 395L354 459L396 442L487 504L417 546L196 511L110 579L34 573L92 690Z M1310 424L889 465L866 524L782 559L677 555L641 594L522 636L545 690H1310Z';
  const islands = 'M364 298L398 242L458 233L477 279L416 318Z M552 156L635 137L681 170L660 207L582 198Z M535 360L606 290L686 339L655 417L553 408Z M572 361L609 328L652 350L629 388L586 381Z';
  const chart = `<path d="${coast} ${islands}" fill-rule="evenodd"/>`;
  draw('reference', `
  ${path('water-near', 'M0 0H960V640H0Z')}
  <g stroke-linejoin="round" fill="var(--art-land)">
    ${[['water', 105], ['water-far', 63], ['slate', 25], ['lit', 6]].map(([tone, width]) =>
      `<g stroke="${color(tone)}" stroke-width="${width}">${chart}</g>`).join('\n    ')}
  </g>
  <path d="M0 164H960M0 470H960M242 0V640M732 0V640" stroke="var(--art-ivory)" stroke-width="2" opacity=".48" stroke-dasharray="7 8"/>
  ${path('gold','M241 131L247 157L278 164L247 170L241 199L235 170L204 164L235 157Z')}
  ${circle(498,351,16,'ground')}${circle(498,351,9,'gold')}
  <circle cx="498" cy="351" r="36" stroke="var(--art-gold)" fill="none" stroke-width="3"/>`);

  // At altitude the coast is foreshortened. Low banks of cloud leave the bay in view.
  draw('cover', `
  ${path('sky','M-1700 0H4100V1010H-1700Z')}
  ${stars(67,1720,3620,330,31)}
  ${sun(2040,473,215)}
  ${path('streak-sun','M2130 365L2484 338L2605 349ZM1775 429L2082 420L2200 427Z')}
  ${path('streak','M2450 257L2600 238L2860 246ZM3234 318L3406 296L3893 303Z')}
  ${path('gold','M-1700 1040Q1760 -38 4100 788V1010H-1700Z')}
  ${path('water-far','M-1700 1075Q1760 -72 4100 841V1010H-1700Z')}
  ${path('water','M-1700 1230Q1760 -170 4100 966V1010H-1700Z')}
  ${group('translate(1340 489) scale(1.5 .56)', `<g stroke-linejoin="round" fill="var(--art-ridge-near)" stroke="var(--art-lit)" stroke-width="5">${chart}</g>`)}
  ${glints(2064, 469, 13, 11, 195)}
  ${path('slate-deep', 'M-1700 574L308 548L845 626L1817 685L1515 761L1110 766L792 903H-1700ZM4100 552L3021 514L2600 557L2339 653L2494 738L2981 804H4100Z')}
  ${path('slate','M-1700 422Q-220 458 504 552Q724 478 943 612Q1214 534 1367 655Q1514 586 1611 676Q1778 635 1865 719Q1452 757 1216 767L1010 922H-1700Z M4100 312Q3404 361 3182 469Q2966 322 2781 493Q2581 398 2466 535Q2348 502 2284 585L2738 625L3158 793H4100Z')}
  ${path('blush','M2701 523Q2780 425 2904 483Q3110 376 3299 508L4100 359V676L3286 578L2934 532Z M1130 636Q1324 560 1417 676Q1509 617 1604 681Q1496 653 1418 697Q1347 630 1130 636Z')}
  ${path('ridge', 'M-1700 598Q-100 408 372 627Q579 529 711 658Q1034 569 1172 777Q1280 686 1377 760Q1507 667 1623 747Q1726 700 1837 786L2049 891Q2130 749 2323 745Q2434 600 2612 657Q2771 492 3034 643Q3349 422 4100 453V1010H-1700Z')}
  ${path('lit-bright','M2113 859Q2183 737 2314 731Q2432 580 2610 638Q2796 485 2962 614Q2766 533 2616 672Q2438 633 2324 760Q2224 762 2113 859Z')}
  ${path('near','M-1700 541Q-60 342 369 749Q562 594 820 759Q998 668 1137 793Q1238 742 1312 821Q1488 729 1624 859Q1822 785 1955 900Q2015 852 2121 866Q2235 756 2379 815Q2482 659 2677 720Q2850 552 3071 687Q3464 402 4100 595V1010H-1700Z')}`, true);

  // The last scene starts in the page background and ends in the footer.
  const rng = random(768);
  const forest = repeat(106, i => {
    const x = 528 + i * 27;
    const y = Math.round(954 - Math.min(308, Math.abs(x - 2000) * .28));
    const scale = Math.round((.3 + Math.abs(x - 2000) / 700) * (3 + rng() * 10)) / 10;
    return pine(i % 3 ? 'a' : 'b', x, y, scale);
  });
  draw('later', `
  ${stars(17, 800, 3280, 470, 28)}
  <path d="M2550 724Q2393 307 2000 121" fill="none" stroke="var(--art-sun)" stroke-width="3"/>
  ${path('sun','M2000 93L2006 115L2029 121L2006 127L2000 149L1994 127L1971 121L1994 115Z')}
  ${circle(2000,121,6,'gold')}
  ${path('ridge','M-1700 210L960 431L1230 492L1400 464L1668 534L1809 526L2029 589L2250 497L2320 486L2454 400L2573 395L2699 312L4100 118V722H-1700Z')}
  ${path('lit','M2029 589L2250 497L2320 486L2454 400L2573 395L2699 312L2576 408L2457 415L2325 500L2250 506Z')}
  ${path('ridge-near','M-1700 312L1024 474L1396 547L1586 533L1719 577L1849 591L1940 628L2181 615L2431 553L2584 488L2671 500L2859 416L4100 250V710H-1700Z')}
  ${path('water','M-1700 639H4100V1000H-1700Z')}
  ${path('water-far','M912 639H3440L2834 683L2302 661L1832 685L1500 659Z')}
  ${glints(1994,655,12,20,129)}
  ${path('land','M-1700 320L1200 550L1460 625L1610 620L1878 727L1686 756L1500 859L-1700 821Z M2170 703L2334 647L2454 647L2661 529L3034 420L4100 250V910L2586 832Z')}
  ${wood('land',[['b',1618,675,1.3],['a',1675,673,.8],['b',1716,688,1.2],['a',1744,696,.5],['a',2291,681,.8],['b',2330,684,1.2],['a',2385,670,1.8],['b',2430,681,.9]])}
  ${path('ground','M-1700 380L900 610L2000 919L3100 610L4100 366V1010H-1700Z')}
  <g fill="var(--art-ground)">${forest}${pine('g',1334,749,1.5)}${pine('h',2538,790,2.1)}</g>`, true);
}

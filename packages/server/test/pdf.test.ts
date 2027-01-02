import { mkdtempDisposable, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateSync } from 'node:zlib';
import { expect, it, vi } from 'vitest';
import { processPdf } from '../src/pdf.ts';
import { decodeImage } from './image-fixtures.ts';
import { pdf, pdfWithCatalog, stream } from './pdf-fixture.ts';

// Rendering pages keeps a processor busy, which takes much longer next to other work.
vi.setConfig({ testTimeout: 30_000 });

async function convertPdf(data: Buffer, vision: boolean, mode?: string) {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'pilot-pdf-'));
  const path = join(dir.path, 'original');
  await writeFile(path, data);
  const pdf = await processPdf(path, vision);
  if (mode !== undefined) expect(pdf.mode).toBe(mode);
  return pdf.parts;
}

const textPage = 'BT /F1 10 Tf 10 40 Td (Hello Pilot) Tj ET';
const graphic = '1 0 0 rg 20 20 60 60 re f';

it('extracts selectable text and preserves page order for text-only models', async () => {
  const parts = await convertPdf(pdf(textPage, graphic), false, 'Text from 1 of 2 pages');
  expect(parts).toEqual([
    { type: 'text', text: 'Page 1\nHello Pilot' },
    { type: 'text', text: 'Page 2\n[No selectable text on this page.]' }
  ]);
});

it('keeps addresses whole, and amounts and raised numbers apart, in the order in which a page is read', async () => {
  const address = 'BT /F1 2 Tf 1 90 Td (https://har) Tj /F1 2.1 Tf (vest.invalid/sale) Tj ' +
    '0 -8 Td (Rate) Tj 22 0 Td (100) Tj /F1 2 Tf (.15) Tj /F1 2.1 Tf ( units) Tj ET';
  const columns = 'BT /F1 3 Tf 80 90 Td (20) Tj -40 0 Td (100.15) Tj -35 0 Td (Apples) Tj ' +
    '75 -5 Td (99) Tj -40 0 Td (7.80) Tj -35 0 Td (Pears) Tj ET';
  const raised = 'BT /F1 10 Tf 5 67 Td ($25.00) Tj /F1 7 Tf 4 Ts (1) Tj ' +
    '0 Ts /F1 10 Tf 0 -18 Td ($19.) Tj /F1 7 Tf 4 Ts (99) Tj ET';
  // The font draws A, B and C, which mean alef, bet and gimel.
  const hebrew = { font: '<< /Type /Font /Subtype /Type1 /BaseFont /Courier /ToUnicode SHARED >>', shared: stream(
    '/CIDInit /ProcSet findresource begin begincmap 1 begincodespacerange <00> <FF> endcodespacerange ' +
    '1 beginbfrange <41> <43> <05D0> endbfrange endcmap end'),
  stream: 'BT /F1 10 Tf 80 50 Td (A) Tj -6 0 Td (B) Tj -12 0 Td (C) Tj -6 0 Td (A) Tj -36 0 Td (12.5) Tj ET' };
  const parts = await convertPdf(pdfWithCatalog('', address, columns, raised, hebrew), false);
  expect(parts.map(part => part.type === 'text' && part.text)).toEqual(['Page 1\nhttps://harvest.invalid/sale\nRate 100.15 units',
    'Page 2\nApples 100.15 20\nPears 7.80 99', 'Page 3\n$25.00¹\n$19.99', 'Page 4\nאב גא 12.5']);
});

it('renders the actual page contents and accepts graphics-only PDFs for vision', async () => {
  const raster = 'q 10 0 0 10 10 10 cm BI /W 1 /H 1 /BPC 8 /CS /RGB /F /AHx ID 0000FF> EI Q';
  const parts = await convertPdf(pdf(graphic + '\n' + raster), true, 'Page images only');
  expect(parts).toHaveLength(2);
  const image = parts[1];
  if (image.type !== 'image') throw new Error('Expected a page image.');
  expect(image.mimeType).toBe('image/png');
  const decoded = await decodeImage(image.data);
  expect(decoded.width).toBe(1536);
  expect(decoded.pixel(768, 768)).toEqual([255, 0, 0, 255]);
  expect(decoded.pixel(230, 1306)).toEqual([0, 0, 255, 255]);
  expect(decoded.pixel(0, 0)).toEqual([255, 255, 255, 255]);
});

it('rejects scans on text-only models, unreadable inputs and PDFs outside the page limits', async () => {
  await expect(convertPdf(pdf(graphic), false)).rejects.toThrow(/no selectable text/);
  await expect(convertPdf(Buffer.from('%PDF-1.4\nnot a PDF'), true)).rejects.toThrow(/could not be read/);
  await expect(convertPdf(pdf(), true)).rejects.toThrow(/no pages/);
});

it('gives text-only models what was typed into a PDF', async () => {
  const field = (rest: string) => `<< /Subtype /Widget /Rect [5 5 95 25] /DA (/Helv 10 Tf 0 g) ${rest} >>`;
  const box = (name: string, state: string) =>
    field(`/FT /Btn /T (${name}) /V /${state} /AS /${state} /AP << /N << /Yes null /Off null >> >>`);
  const choice = (state: string) =>
    field(`/AS /${state === 'Red' ? state : 'Off'} /Parent SHARED /AP << /N << /${state} null /Off null >> >>`);
  const filled = pdfWithCatalog('', {
    stream: textPage, shared: '<< /FT /Btn /Ff 32768 /T (Colour) /V /Red >>',
    annotations: `/Annots [${field('/FT /Tx /T (f1) /TU (Full name) /V (Ada)')} ${field('/FT /Tx /T (Empty)')}
      ${field('/FT /Tx /T (Secret) /V (hunter2) /Ff 8192')} ${field('/FT /Tx /T (Hidden) /V (no) /F 2')} ${field('/FT /Tx /T (Internal) /V (no) /F 32')}
      ${field('/FT /Ch /T (Plan) /Ff 2097152 /Opt [[(1) (Dental)] [(2) (Medical)] [(3) (Vision)]] /V [(1) (3)]')} ${field('/FT /Ch /T (Blank) /V ()')}
      ${box('Paid', 'Yes')} ${box('Late', 'Off')} ${choice('Red')} ${choice('Blue')}
      << /Subtype /FreeText /Rect [5 5 95 25] /Contents (Paid 125) /DA (/Helv 10 Tf 0 g) >>]`
  });
  expect(await convertPdf(filled, false, 'Page text only')).toEqual([{ type: 'text', text: 'Page 1\nHello Pilot\n' +
    '[Filled form fields and typed annotations]\nFull name: Ada\nPlan: Dental, Vision\nPaid: Yes\nColour: Red\nAnnotation: Paid 125' }]);
  expect(await convertPdf(filled, true)).toMatchObject([{ text: 'Page 1\nHello Pilot' }, { type: 'image' }]);
});

it('rejects a scan above the decode budget instead of returning a blank page', async () => {
  const pixels = deflateSync(Buffer.alloc(5000 * 625)).toString('hex');
  const oversized = `q 100 0 0 100 0 0 cm BI /W 5000 /H 5000 /BPC 1 /CS /G /F [/AHx /Fl] ID ${pixels}> EI Q`;
  await expect(convertPdf(pdf(oversized), true)).rejects.toThrow(/24 megapixels/);
});

it('rejects a longer text across page boundaries', async () => {
  const page = `BT /F1 0.001 Tf 1 1 Td (${'a'.repeat(16_384)}) Tj ET`;
  // More text chunks are already queued when the worker reaches the limit.
  const table = 'BT /F1 1 Tf 1 90 Td 1 TL ' + '(Row   21   182   9   300   100   200   700) Tj T* '.repeat(50) + 'ET';
  await expect(convertPdf(pdf(page, page, table), false)).rejects.toThrow(/32,768/);
});

it('sends a JPEG for a detailed page whose lossless rendering exceeds 512 KiB', async () => {
  // A deterministic noise image exercises the photo/scan path without a binary fixture.
  const pixels = Buffer.alloc(384 * 384 * 3);
  let seed = 1;
  for (let i = 0; i < pixels.length; i++) {
    seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
    pixels[i] = seed >>> 24;
  }
  const raster = `q 100 0 0 100 0 0 cm BI /W 384 /H 384 /BPC 8 /CS /RGB /F /AHx ID ${pixels.toString('hex')}> EI Q`;
  const [, image] = await convertPdf(pdf(raster), true);
  if (image.type !== 'image') throw new Error('Expected a rendered page.');
  expect(image.mimeType).toBe('image/jpeg');
  expect(image.data.length).toBeLessThanOrEqual(3 * 1024 * 1024);
  expect([...Buffer.from(image.data, 'base64').subarray(0, 2)]).toEqual([0xff, 0xd8]);
  expect((await decodeImage(image.data)).width).toBe(1536);
});

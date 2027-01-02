import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import { crc32, deflateSync } from 'node:zlib';
import { compileImages, openImageJob, type ImageJob } from '@earendil-works/pi-images';
import { PDFiumModule } from '@hyzyla/pdfium';
import type { PdfPart, PdfResult } from './pdf.ts';

// Decoded pages live outside V8's heap. Sample RSS on a separate thread
// so the check still runs while a synchronous decoder occupies this thread.
new Worker(`
  setInterval(() => {
    if (process.memoryUsage.rss() > 1024 ** 3) process.kill(process.pid, 'SIGKILL');
  }, 25);
`, { eval: true }).unref();

const maxPages = 12;
const maxPageEdge = 1536;
const maxText = 32_768;
const tooMuchText = 'PDFs can contain up to 32,768 characters of extracted text. Try fewer pages.';
const maxImagePixels = 24_000_000;
const imageOmitted = 'A PDF image exceeds 24 megapixels or could not be decoded. Try a smaller or simpler PDF.';
const maxPngBytes = 512 * 1024;
// The full-page scan scores 0.50 after scaling, below text and flat graphics.
const minMatchingNeighbours = 0.55;
const maxEncodedPageBytes = 3 * 1024 * 1024;
const maxEncodedDocumentBytes = 6 * 1024 * 1024;

class PdfInputError extends Error {}

// The package types only the functions that its own wrapper calls. https://pdfium.googlesource.com/pdfium/+/main/public/
type Pdfium = Record<`_FPDF${string}` | `_FORM${string}`, (...args: number[]) => number> & {
  HEAPU8: Uint8Array; wasmExports: { malloc(size: number): number; free(pointer: number): void };
};
const pdfium = await PDFiumModule({}) as unknown as Pdfium;
const { malloc, free } = pdfium.wasmExports;
pdfium._FPDF_InitLibraryWithConfig(0);
// The heap moves when it grows, so every read needs a fresh view.
const memory = () => new DataView(pdfium.HEAPU8.buffer);
function scratch<T>(size: number, use: (pointer: number) => T) {
  const pointer = malloc(size);
  if (!pointer) throw new Error('Out of memory.');
  try { return use(pointer); } finally { free(pointer); }
}
/** Read a UTF-16 string from a PDFium function that first reports its size in bytes. */
function readText(call: (buffer: number, length: number) => number) {
  const size = call(0, 0);
  if (size <= 2) return '';
  return scratch(size, pointer => {
    call(pointer, size);
    return Buffer.from(pdfium.HEAPU8.subarray(pointer, pointer + size - 2)).toString('utf16le');
  });
}

function superscript(char: string) {
  return '⁰¹²³⁴⁵⁶⁷⁸⁹⁺⁻⁻'['0123456789+-−'.indexOf(char)];
}

/** A character, measured along and across its own baseline. */
type Glyph = { char: string; start: number; end: number; y: number; size: number; angle: number };
const rtl = '\\p{Script=Hebrew}\\p{Script=Arabic}\\p{Script=Syriac}\\p{Script=Thaana}';
const isRtl = new RegExp(`[${rtl}]`, 'u'), isMark = /\p{M}/u;
const mirrored = new Map([...'()[]{}<>«»'].map((char, i, all) => [char, all[i ^ 1]]));

/** Put the characters of a right-to-left run, which come from left to right, into reading order. */
function readRtl(run: string[]): string {
  const text = [...run].reverse().map(char => mirrored.get(char) ?? char).join('');
  // Numbers and words in other scripts still read from left to right.
  return text.replace(new RegExp(`[^${rtl}]+`, 'gu'), part => part.replace(/\p{L}/u.test(part)
    ? /[\p{L}\p{N}].*[\p{L}\p{N}]/su : /[\p{Sc}%#+−-]*\p{N}(?:\S*\p{N})?[\p{Sc}%#+−-]*/gu, word => [...word].reverse().map(char => mirrored.get(char) ?? char).join('')));
}

/** PDFium returns a right-to-left line in either direction, so read it from where its characters are. */
function rtlLine(line: Glyph[]) {
  const middle = (glyph: Glyph) => (glyph.start + glyph.end) / 2;
  const glyphs = line.filter(glyph => !isMark.test(glyph.char)).sort((a, b) => middle(a) - middle(b));
  if (!glyphs.length) return line.map(glyph => glyph.char).join('');
  const chars = glyphs.map(glyph => glyph.char);
  for (const mark of line) if (isMark.test(mark.char)) {
    const distance = glyphs.map(glyph => Math.max(glyph.start - middle(mark), middle(mark) - glyph.end, 0));
    chars[distance.indexOf(Math.min(...distance))] += mark.char;
  }
  for (let i = glyphs.length - 1; i > 0; i--) {
    if (glyphs[i].start - glyphs[i - 1].end > glyphs[i].size * 0.2 && chars[i] !== ' ' && chars[i - 1] !== ' ') chars.splice(i, 0, ' ');
  }
  const count = (pattern: RegExp) => chars.filter(char => pattern.test(char)).length;
  const right = count(isRtl);
  if (right >= count(/\p{L}/u) - right) return readRtl(chars).trim();
  return chars.join('\0').replace(new RegExp(`[${rtl}](?:[^\\p{Script=Latin}]*[${rtl}])?\\p{M}*`, 'gu'), run => readRtl(run.split('\0'))).replaceAll('\0', '').trim();
}

function pageText(page: number, remaining: number) {
  const textPage = pdfium._FPDFText_LoadPage(page);
  if (!textPage) throw new Error('Could not read the page text.');
  return scratch(64, pointer => {
    const floats = (count: number) => {
      const view = memory();
      return Array.from({ length: count }, (_, i) => view.getFloat32(pointer + 4 * i, true));
    };
    pdfium._FPDF_GetPageBoundingBox(page, pointer);
    const [pageLeft, pageTop, pageRight, pageBottom] = floats(4);
    let text = '', gap = '', raised = '', line: Glyph[] = [];
    let previous: Glyph | undefined;
    /** The last glyph on the baseline. */
    let base: Glyph | undefined;
    let lineStart = 0;
    // Preserve the typography of short raised numbers (10⁶, $25.00¹) without guessing their meaning.
    function endRaised() {
      text += /^(?:[+−-]?\d{1,3}|[+−-])$/.test(raised) ? raised.replace(/./g, superscript) : raised;
      raised = '';
    }
    function endLine() {
      endRaised();
      if (line.some(glyph => isRtl.test(glyph.char))) text = text.slice(0, lineStart) + rtlLine(line);
      line = [];
    }
    const count = pdfium._FPDFText_CountChars(textPage);
    for (let i = 0; i < count; i++) {
      const code = pdfium._FPDFText_GetUnicode(textPage, i);
      if (!code || code === 0xfffe || code === 0xffff) continue;
      // PDFium adds the spaces and line breaks that a page only shows as distance.
      if (pdfium._FPDFText_IsGenerated(textPage, i) === 1) {
        gap += String.fromCodePoint(code);
        continue;
      }
      pdfium._FPDFText_GetLooseCharBox(textPage, i, pointer);
      const [left, top, right, bottom] = floats(4);
      // Some of the spaces it adds are marked as the page's own, but have no width.
      if (code === 32 && (left === right || top === bottom)) {
        gap ||= ' ';
        continue;
      }
      // A crop hides text from people, but not from PDFium.
      const x = (left + right) / 2, y = (top + bottom) / 2;
      if (x < pageLeft || x > pageRight || y < pageBottom || y > pageTop) continue;
      pdfium._FPDFText_GetCharOrigin(textPage, i, pointer, pointer + 8);
      const view = memory(), originX = view.getFloat64(pointer, true), originY = view.getFloat64(pointer + 8, true);
      pdfium._FPDFText_GetMatrix(textPage, i, pointer);
      const [a, b] = floats(2);
      // Measure along the text's own baseline, which a rotated page or a negative font size turns.
      const size = pdfium._FPDFText_GetFontSize(textPage, i), angle = Math.atan2(b * size, a * size), cos = Math.cos(angle), sin = Math.sin(angle);
      const along = [left, right].flatMap(x => [top, bottom].map(y => x * cos + y * sin));
      // PDFium puts a control character where a hyphen ends the line.
      const hyphen = pdfium._FPDFText_IsHyphen(textPage, i) === 1;
      const glyph: Glyph = { char: hyphen ? '-' : String.fromCodePoint(code), start: Math.min(...along), end: Math.max(...along),
        y: originY * cos - originX * sin, size: Math.abs(size) * Math.hypot(a, b), angle };
      if (previous && glyph.angle === previous.angle) {
        const height = Math.max(previous.size, glyph.size), rise = Math.abs(glyph.y - previous.y), space = glyph.start - previous.end;
        // PDFium also breaks a line after a raised or lowered part, and around right-to-left words.
        // Arabic letters step up and down within a word.
        const sameLine = isRtl.test(previous.char + glyph.char) ? rise <= height * 0.5 && Math.abs(space) <= height * 2
          : rise <= height * 0.05 && space > -height || rise <= height * 0.75 && Math.abs(space) <= height;
        if (gap.includes('\n') && sameLine) gap = space > height * 0.15 ? ' ' : '';
        // Vertical writing also steps down, but stays in its column.
        else if (rise > height && Math.abs(glyph.start - previous.start) > height * 0.5) gap = '\n';
      }
      if (gap.includes('\n')) {
        endLine();
        text += '\n';
        gap = '';
        lineStart = text.length;
        base = undefined;
      }
      const rise = base && base.angle === angle ? glyph.y - base.y : 0;
      if (base && !gap && /[\d+−-]/.test(glyph.char) && (raised || /[\p{L}\d)]/u.test(base.char))
          && glyph.size <= base.size * 0.8 && rise >= base.size * 0.25 && rise <= base.size * 0.75) {
        raised += glyph.char;
      } else {
        endRaised();
        text += gap + glyph.char;
        base = glyph;
      }
      gap = hyphen ? '\n' : '';
      line.push(glyph);
      previous = glyph;
      if (text.length > remaining) throw new PdfInputError(tooMuchText);
    }
    endLine();
    return text.trim();
  });
}

// PDFium draws form values and typed annotations, but leaves them out of the page text.
function typedText(page: number, form: number) {
  const lines: string[] = [];
  const count = pdfium._FPDFPage_GetAnnotCount(page);
  for (let i = 0; i < count; i++) {
    const annotation = pdfium._FPDFPage_GetAnnot(page, i);
    if (!annotation) continue;
    const subtype = pdfium._FPDFAnnot_GetSubtype(annotation);
    let label = '', value = '';
    if (pdfium._FPDFAnnot_GetFlags(annotation) & 34 /* Hidden or NoView */) { /* Nobody sees it. */ }
    else if (subtype === 3 /* FreeText */) {
      value = scratch(9, key => {
        pdfium.HEAPU8.set(Buffer.from('Contents\0'), key);
        return readText((buffer, length) => pdfium._FPDFAnnot_GetStringValue(annotation, key, buffer, length));
      });
    } else if (subtype === 20 /* Widget */) {
      const read = (name: `_FPDFAnnot_GetFormField${string}`) => readText((buffer, length) => pdfium[name](form, annotation, buffer, length));
      const type = pdfium._FPDFAnnot_GetFormFieldType(form, annotation);
      const password = type === 6 && pdfium._FPDFAnnot_GetFormFieldFlags(form, annotation) & 1 << 13;
      if (type === 2 || type === 3 /* Checkbox or radio button */) {
        if (pdfium._FPDFAnnot_IsChecked(form, annotation)) value = read('_FPDFAnnot_GetFormFieldExportValue');
      } else if (type === 4 || type === 5 /* Combo box or list */) {
        // Lists store codes, but people see and choose the labels.
        const options = pdfium._FPDFAnnot_GetOptionCount(form, annotation), chosen: string[] = [];
        for (let option = 0; option < options; option++) if (pdfium._FPDFAnnot_IsOptionSelected(form, annotation, option)) {
          chosen.push(readText((buffer, length) => pdfium._FPDFAnnot_GetOptionLabel(form, annotation, option, buffer, length)));
        }
        value = chosen.filter(Boolean).join(', ') || read('_FPDFAnnot_GetFormFieldValue');
      } else if (type === 6 && !password) value = read('_FPDFAnnot_GetFormFieldValue');
      label = read('_FPDFAnnot_GetFormFieldAlternateName') || read('_FPDFAnnot_GetFormFieldName');
    }
    if (value) lines.push(`${label || 'Annotation'}: ${value}`);
    pdfium._FPDFPage_CloseAnnot(annotation);
  }
  return lines.length ? '\n[Filled form fields and typed annotations]\n' + lines.join('\n') : '';
}

/** PDFium leaves out an image that it can't decode without a word. */
function checkImages(count: number, get: (index: number) => number) {
  for (let i = 0; i < count; i++) {
    const object = get(i), type = pdfium._FPDFPageObj_GetType(object);
    if (type === 5 /* Form */) checkImages(pdfium._FPDFFormObj_CountObjects(object), index => pdfium._FPDFFormObj_GetObject(object, index));
    if (type !== 3 /* Image */) continue;
    const pixels = scratch(8, size => pdfium._FPDFImageObj_GetImagePixelSize(object, size, size + 4)
      ? memory().getUint32(size, true) * memory().getUint32(size + 4, true) : 0);
    const bitmap = pixels > maxImagePixels ? 0 : pdfium._FPDFImageObj_GetBitmap(object);
    if (!bitmap) throw new PdfInputError(imageOmitted);
    pdfium._FPDFBitmap_Destroy(bitmap);
  }
}

/** A page as a BMP file with 24-bit pixels, which PDFium can draw right into. */
type Bitmap = { width: number; height: number; stride: number; file: Buffer; pixels: Buffer };
const bmpHeader = 54;

function preferPng({ width, height, stride, pixels }: Bitmap) {
  if (width < 2) return true;
  const pairs = (width - 1) * Math.ceil(height / 8);
  let matches = 0, remaining = pairs;
  for (let y = 0; y < height; y += 8) {
    for (let at = y * stride + 3, end = at + 3 * (width - 1); at < end; at += 3) {
      if (pixels[at] === pixels[at - 3] && pixels[at + 1] === pixels[at - 2] && pixels[at + 2] === pixels[at - 1]) matches++;
    }
    // Stop once the remaining rows cannot change the decision.
    remaining -= width - 1;
    if (matches / pairs >= minMatchingNeighbours) return true;
    if ((matches + remaining) / pairs < minMatchingNeighbours) break;
  }
  return false;
}

function pngChunk(type: string, data: Buffer = Buffer.alloc(0)) {
  const chunk = Buffer.alloc(12 + data.length);
  chunk.writeUInt32BE(data.length);
  chunk.write(type, 4);
  data.copy(chunk, 8);
  chunk.writeUInt32BE(crc32(chunk.subarray(4, -4)), chunk.length - 4);
  return chunk;
}

// The image encoder always writes three channels. For a gray document we
// can store the same pixels as plain 8-bit PNG scanlines with no row filter.
function grayscalePng({ width, height, stride, pixels }: Bitmap) {
  const rows = Buffer.alloc((width + 1) * height);
  for (let y = 0, p = 0; y < height; y++) {
    p++; // Leave the filter byte at zero.
    for (let at = y * stride, end = at + 3 * width; at < end; at += 3) {
      const gray = pixels[at];
      if (gray !== pixels[at + 1] || gray !== pixels[at + 2]) return;
      rows[p++] = gray;
    }
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), pngChunk('IHDR', header), pngChunk('sRGB', Buffer.of(0)),
    pngChunk('IDAT', deflateSync(rows, { level: 4 })), pngChunk('IEND')]);
}

function encodePng(bitmap: Bitmap, color: () => Uint8Array) {
  const gray = grayscalePng(bitmap);
  // Some repeating patterns compress better with the image encoder's adaptive filters.
  if (gray && 4 * Math.ceil(gray.length / 3) <= maxEncodedDocumentBytes / maxPages) return gray;
  const png = Buffer.from(color());
  return gray && gray.length < png.length ? gray : png;
}

function draw(page: number, form: number): Bitmap {
  const size = [pdfium._FPDF_GetPageWidthF(page), pdfium._FPDF_GetPageHeightF(page)];
  if (!size.every(dimension => Number.isFinite(dimension) && dimension > 0)) {
    throw new PdfInputError('The PDF contains a page with invalid dimensions.');
  }
  const [width, height] = size.map(dimension => Math.max(1, Math.round(dimension * maxPageEdge / Math.max(...size))));
  const stride = Math.ceil(3 * width / 4) * 4;
  return scratch(stride * height, pointer => {
    const bitmap = pdfium._FPDFBitmap_CreateEx(width, height, 2 /* BGR */, pointer, stride);
    if (!bitmap) throw new Error('Could not create the page image.');
    pdfium._FPDFBitmap_FillRect(bitmap, 0, 0, width, height, 0xffffffff);
    pdfium._FPDF_RenderPageBitmap(bitmap, page, 0, 0, width, height, 0, 1 /* Annotations */);
    pdfium._FPDF_FFLDraw(form, bitmap, page, 0, 0, width, height, 0, 0);
    pdfium._FPDFBitmap_Destroy(bitmap);
    const file = Buffer.alloc(bmpHeader + stride * height);
    file.write('BM');
    file.writeUInt32LE(file.length, 2);
    file.writeUInt32LE(bmpHeader, 10);
    file.writeUInt32LE(40, 14);
    file.writeInt32LE(width, 18);
    file.writeInt32LE(-height, 22); // Rows run from top to bottom.
    file.writeUInt16LE(1, 26);
    file.writeUInt16LE(24, 28);
    file.set(pdfium.HEAPU8.subarray(pointer, pointer + stride * height), bmpHeader);
    return { width, height, stride, file, pixels: file.subarray(bmpHeader) };
  });
}

function renderPage(page: number, form: number, images: ImageJob): Extract<PdfPart, { type: 'image' }> {
  checkImages(pdfium._FPDFPage_CountObjects(page), index => pdfium._FPDFPage_GetObject(page, index));
  const bitmap = draw(page, form);
  function encode(type: 'png' | 'jpeg') {
    const encoded = images.fit(bitmap.file, maxPageEdge, maxPageEdge, 1) && (type === 'png' ? images.png() : images.jpeg(85));
    if (!encoded) throw new Error('Could not encode the page image.');
    return encoded;
  }
  const png = preferPng(bitmap) ? encodePng(bitmap, () => encode('png')) : undefined;
  const keepPng = png !== undefined && png.length <= maxPngBytes;
  const bytes = keepPng ? png : Buffer.from(encode('jpeg'));
  if (4 * Math.ceil(bytes.length / 3) > maxEncodedPageBytes) {
    throw new PdfInputError('A rendered PDF page exceeds 3 MiB of encoded image data. Try a smaller page.');
  }
  return { type: 'image', mimeType: keepPng ? 'image/png' : 'image/jpeg', data: bytes.toString('base64') };
}

function openForm(document: number) {
  // FPDF_FORMFILLINFO, version 2, without callbacks. PDFium keeps using it, so it is never freed.
  const info = malloc(256);
  pdfium.HEAPU8.fill(0, info, info + 256);
  memory().setUint32(info, 2, true);
  return pdfium._FPDFDOC_InitFormFillEnvironment(document, info);
}

async function convert(path: string, vision: boolean) {
  const file = readFileSync(path);
  const data = malloc(file.length);
  if (!data) throw new Error('Out of memory.');
  pdfium.HEAPU8.set(file, data);
  const document = pdfium._FPDF_LoadMemDocument(data, file.length, 0);
  if (!document) {
    throw pdfium._FPDF_GetLastError() === 4 ? new PdfInputError('This PDF requires a password. Upload an unlocked copy.') : new Error('PDFium could not open the file.');
  }
  const pages = pdfium._FPDF_GetPageCount(document);
  if (pages === 0) throw new PdfInputError('This PDF has no pages. Check the original and export it again.');
  if (pages > maxPages) throw new PdfInputError('PDFs can have up to 12 pages. Try fewer pages.');
  const form = openForm(document);
  const images = vision ? await openImageJob(await compileImages(readFileSync(
    fileURLToPath(import.meta.resolve('@earendil-works/pi-images/pi-images.wasm'))) as Uint8Array<ArrayBuffer>)) : undefined;
  let characters = 0, imageBytes = 0, textPages = 0;
  const parts: PdfPart[] = [];
  for (let number = 1; number <= pages; number++) {
    const page = pdfium._FPDF_LoadPage(document, number - 1);
    if (!page) throw new Error('PDFium could not open a page.');
    pdfium._FORM_OnAfterLoadPage(page, form);
    const text = pageText(page, maxText - characters);
    const typed = vision ? '' : typedText(page, form);
    characters += text.length + typed.length;
    if (characters > maxText) throw new PdfInputError(tooMuchText);
    if (text) textPages++;
    // PDF viewers can show a different page identifier, such as iv or A-7.
    const label = readText((buffer, length) => pdfium._FPDF_GetPageLabel(document, number - 1, buffer, length));
    const note = label && label.length <= 64 && label !== String(number) && !/[\p{Cc}\p{Bidi_Control}\u2028\u2029]/u.test(label)
      ? ` (label ${JSON.stringify(label)})` : '';
    parts.push({ type: 'text', text: `Page ${number}${note}\n${text || '[No selectable text on this page.]'}${typed}` });
    if (images) {
      const image = renderPage(page, form, images);
      imageBytes += image.data.length;
      if (imageBytes > maxEncodedDocumentBytes) {
        throw new PdfInputError('The rendered PDF pages exceed 6 MiB of encoded image data. Try fewer pages.');
      }
      parts.push(image);
    }
    pdfium._FORM_OnBeforeClosePage(page, form);
    pdfium._FPDF_ClosePage(page);
  }
  if (!vision && !textPages) {
    throw new PdfInputError('This PDF has no selectable text. Choose an image-capable model to read its pages.');
  }
  let mode = vision ? 'Page text and images' : 'Page text only';
  if (!textPages) mode = 'Page images only';
  else if (textPages < pages) mode = (vision ? 'Page images · ' : '') + `Text from ${textPages} of ${pages} pages`;
  return { parts, mode };
}

// The parent ends this single-document process after its answer, which frees everything that is still open.
let result: PdfResult;
try {
  result = await convert(process.argv[2], process.argv[3] === 'vision');
} catch (error) {
  result = { error: error instanceof PdfInputError ? error.message
    : 'This PDF could not be read. Check that it opens and try a smaller or simpler PDF.' };
}
process.send!(result, () => process.disconnect?.());

'use strict';
/**
 * Recognizing the text of a scanned PDF, for Clew's import. Clew draws each page as an image
 * (pdf.js, in the page) and sends it here; Tesseract (tesseract.js: WebAssembly, in this process,
 * nothing to install) reads its lines; then the original PDF gets an invisible text layer over
 * those lines (pdf-lib), so Clew reads, finds and highlights the text over the scan as in any PDF.
 *
 * The language models are downloaded on first use from tesseract-ocr's `tessdata_fast` and kept in
 * the user's data folder. Tesseract has no Malagasy model: Malagasy, written in Latin letters,
 * reads with the French one.
 *
 * No Electron here, so the module runs under plain Node too (tests, the smoke run).
 */
const path = require('node:path');
const fs = require('node:fs');

const LANG_URL = 'https://raw.githubusercontent.com/tesseract-ocr/tessdata_fast/main';
/** The models Clew offers; others are refused (a model name ends up in a download URL). */
const LANGUAGES = ['fra', 'eng', 'deu', 'spa', 'por', 'ita'];
const DEFAULT_LANGUAGES = ['fra', 'eng'];

/** The languages asked for, known ones only, in a stable order; the default when none is left. */
function cleanLanguages(langs) {
  const asked = new Set(Array.isArray(langs) ? langs.map(String) : []);
  const known = LANGUAGES.filter((l) => asked.has(l));
  return known.length > 0 ? known : [...DEFAULT_LANGUAGES];
}

/** A recognized page's lines, each with its words, in image pixels. */
function linesOf(page) {
  const out = [];
  for (const block of page?.blocks ?? []) {
    for (const para of block.paragraphs ?? []) {
      for (const line of para.lines ?? []) {
        const words = (line.words ?? [])
          .map((w) => ({ text: String(w.text ?? '').trim(), ...box(w.bbox) }))
          .filter((w) => w.text && w.x1 > w.x0 && w.y1 > w.y0);
        if (words.length === 0) continue;
        out.push({
          text: words.map((w) => w.text).join(' '),
          x0: Math.min(...words.map((w) => w.x0)),
          y0: Math.min(...words.map((w) => w.y0)),
          x1: Math.max(...words.map((w) => w.x1)),
          y1: Math.max(...words.map((w) => w.y1)),
        });
      }
    }
  }
  return out;
}

function box(b) {
  return { x0: Number(b?.x0) || 0, y0: Number(b?.y0) || 0, x1: Number(b?.x1) || 0, y1: Number(b?.y1) || 0 };
}

/**
 * One Tesseract worker, made on first use and kept for the next page; made again when the
 * languages change. `close()` ends it.
 */
function createOcr({ cacheDir, langPath = LANG_URL, createWorker } = {}) {
  let current = null; // { key, worker }
  const make = createWorker ?? require('tesseract.js').createWorker;
  async function workerFor(langs) {
    const key = langs.join('+');
    if (current?.key === key) return current.worker;
    if (current) await current.worker.terminate().catch(() => undefined);
    current = null;
    if (cacheDir) fs.mkdirSync(cacheDir, { recursive: true });
    const worker = await make(langs, 1, {
      langPath,
      gzip: false,
      ...(cacheDir ? { cachePath: cacheDir } : {}),
    });
    current = { key, worker };
    return worker;
  }
  return {
    /** The lines of one page image (PNG bytes), and the image's size they are measured in. */
    async recognize(png, langs) {
      const worker = await workerFor(cleanLanguages(langs));
      const { data } = await worker.recognize(Buffer.from(png), {}, { blocks: true });
      const size = pngSize(png);
      return { width: size.width, height: size.height, lines: linesOf(data) };
    },
    async close() {
      if (current) await current.worker.terminate().catch(() => undefined);
      current = null;
    },
  };
}

/** A PNG's width and height, from its IHDR chunk. */
function pngSize(bytes) {
  const b = Buffer.from(bytes);
  if (b.length < 24 || b.readUInt32BE(12) !== 0x49484452) throw new Error('not a PNG image');
  return { width: b.readUInt32BE(16), height: b.readUInt32BE(20) };
}

/** Text the standard Helvetica can write: letters it lacks lose their accents, or become "?". */
function writable(font, text) {
  let out = '';
  for (const ch of text.normalize('NFC')) {
    if (canEncode(font, ch)) out += ch;
    else {
      const bare = ch.normalize('NFD').replace(/\p{M}+/gu, '');
      // A mark alone is dropped; a letter without its accent, or "?".
      if (!bare) continue;
      out += [...bare].every((c) => canEncode(font, c)) ? bare : '?';
    }
  }
  return out;
}

function canEncode(font, ch) {
  try {
    font.encodeText(ch);
    return true;
  } catch {
    return false;
  }
}

/**
 * The PDF with an invisible text layer: on each page, every recognized line drawn in text
 * render mode 3 (neither filled nor stroked) over the place it was read from, stretched to the
 * line's width. `pages[i]` is page i's recognition (`null`: left as it is). The pages themselves
 * are not touched.
 */
async function addTextLayer(pdfBytes, pages) {
  const {
    PDFDocument,
    PDFNumber,
    PDFOperator,
    PDFOperatorNames,
    StandardFonts,
    TextRenderingMode,
    beginText,
    endText,
    popGraphicsState,
    pushGraphicsState,
    setFontAndSize,
    setTextMatrix,
    setTextRenderingMode,
    showText,
  } = require('pdf-lib');
  const doc = await PDFDocument.load(pdfBytes);
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const all = doc.getPages();
  for (let i = 0; i < all.length; i++) {
    const read = pages?.[i];
    if (!read || !Array.isArray(read.lines) || read.lines.length === 0) continue;
    if (!(read.width > 0 && read.height > 0)) continue;
    const page = all[i];
    const { x: left, y: bottom, width, height } = page.getCropBox();
    const sx = width / read.width;
    const sy = height / read.height;
    const fontKey = page.node.newFontDictionary('ClewOcr', font.ref);
    const ops = [pushGraphicsState(), beginText(), setTextRenderingMode(TextRenderingMode.Invisible)];
    for (const line of read.lines) {
      const text = writable(font, String(line.text ?? ''));
      if (!text.trim()) continue;
      const h = (line.y1 - line.y0) * sy;
      const w = (line.x1 - line.x0) * sx;
      if (!(h > 0 && w > 0)) continue;
      const size = Math.max(1, h * 0.9);
      const natural = font.widthOfTextAtSize(text, size);
      const stretch = natural > 0 ? (100 * w) / natural : 100;
      ops.push(
        setFontAndSize(fontKey, size),
        PDFOperator.of(PDFOperatorNames.SetTextHorizontalScaling, [PDFNumber.of(round(stretch))]),
        // The baseline a little above the line's bottom, where descenders end.
        setTextMatrix(1, 0, 0, 1, left + line.x0 * sx, bottom + height - line.y1 * sy + h * 0.2),
        showText(font.encodeText(text)),
      );
    }
    ops.push(endText(), popGraphicsState());
    page.pushOperators(...ops);
    // This runs in the app's main process: let it answer the windows between pages, so a
    // long scan does not freeze them (pdf-lib's load and save yield on their own).
    await new Promise((resolve) => setImmediate(resolve));
  }
  return doc.save();
}

const round = (n) => Math.round(n * 100) / 100;

/** Where the models are kept: the user's data folder, beside Clew's own. */
function cacheDirIn(userData) {
  return path.join(userData, 'ocr', 'tessdata');
}

module.exports = {
  LANGUAGES,
  DEFAULT_LANGUAGES,
  cleanLanguages,
  linesOf,
  pngSize,
  createOcr,
  addTextLayer,
  cacheDirIn,
};

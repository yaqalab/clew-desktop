'use strict';
// Recognizing a scanned PDF's text: the languages asked for, Tesseract's lines, and the
// invisible text layer added to the PDF. Tesseract itself is a stand-in here.
const test = require('node:test');
const assert = require('node:assert/strict');
const { PDFDocument, PDFArray, PDFRawStream, decodePDFRawStream } = require('pdf-lib');
const ocr = require('../src/ocr');

/** A PNG header (signature + IHDR) of the given size: all `pngSize` reads. */
function pngOf(width, height) {
  const b = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b, 0);
  b.writeUInt32BE(13, 8);
  b.write('IHDR', 12, 'latin1');
  b.writeUInt32BE(width, 16);
  b.writeUInt32BE(height, 20);
  return b;
}

const word = (text, x0, y0, x1, y1) => ({ text, bbox: { x0, y0, x1, y1 } });

test('languages: known ones only, in a stable order; French and English by default', () => {
  assert.deepEqual(ocr.cleanLanguages(['eng', 'fra']), ['fra', 'eng']);
  assert.deepEqual(ocr.cleanLanguages(['mlg', '../x']), ['fra', 'eng']);
  assert.deepEqual(ocr.cleanLanguages(undefined), ['fra', 'eng']);
  assert.deepEqual(ocr.cleanLanguages(['deu']), ['deu']);
});

test("a page's lines, joined from their words, empty words left out", () => {
  const lines = ocr.linesOf({
    blocks: [
      {
        paragraphs: [
          {
            lines: [
              { words: [word('Ny', 10, 20, 40, 40), word('fihavanana', 50, 18, 160, 42), word(' ', 170, 20, 170, 40)] },
              { words: [] },
            ],
          },
        ],
      },
    ],
  });
  assert.deepEqual(lines, [{ text: 'Ny fihavanana', x0: 10, y0: 18, x1: 160, y1: 42 }]);
  assert.deepEqual(ocr.linesOf(null), []);
});

test('a PNG is measured from its header', () => {
  assert.deepEqual(ocr.pngSize(pngOf(1700, 2200)), { width: 1700, height: 2200 });
  assert.throws(() => ocr.pngSize(Buffer.from('nope')));
});

test('recognize reads the page with the languages asked, one worker kept between pages', async () => {
  const made = [];
  const engine = ocr.createOcr({
    createWorker: async (langs, oem, options) => {
      made.push({ langs, options });
      return {
        recognize: async () => ({
          data: { blocks: [{ paragraphs: [{ lines: [{ words: [word('Programme', 5, 5, 95, 25)] }] }] }] },
        }),
        terminate: async () => undefined,
      };
    },
  });
  const page = await engine.recognize(pngOf(200, 300), ['fra']);
  await engine.recognize(pngOf(200, 300), ['fra']);
  await engine.recognize(pngOf(200, 300), ['eng', 'fra']);
  assert.deepEqual(page, { width: 200, height: 300, lines: [{ text: 'Programme', x0: 5, y0: 5, x1: 95, y1: 25 }] });
  assert.deepEqual(made.map((m) => m.langs), [['fra'], ['fra', 'eng']]);
  assert.equal(made[0].options.gzip, false);
  await engine.close();
});

/** The decoded content streams of a PDF's first page, joined. */
async function pageContent(bytes) {
  const doc = await PDFDocument.load(bytes);
  const page = doc.getPages()[0];
  const contents = page.node.Contents();
  const refs = contents instanceof PDFArray ? contents.asArray() : [contents];
  let out = '';
  for (const r of refs) {
    const stream = r instanceof PDFRawStream ? r : doc.context.lookup(r);
    const raw = decodePDFRawStream(stream).decode();
    out += Buffer.from(raw).toString('latin1');
  }
  return out;
}

test('the text layer: each line invisible, over its place, stretched to its width', async () => {
  const doc = await PDFDocument.create();
  doc.addPage([612, 792]);
  doc.addPage([612, 792]);
  const pdf = await doc.save();
  // An image of 1224 x 1584 px (two pixels a point).
  const out = await ocr.addTextLayer(pdf, [
    { width: 1224, height: 1584, lines: [{ text: 'Fihavanana sy firaisankina', x0: 200, y0: 100, x1: 800, y1: 140 }] },
    null,
  ]);
  const content = await pageContent(out);
  assert.match(content, /3 Tr/);
  assert.match(content, /\/ClewOcr-?\d* 18 Tf/);
  // x = 200/2, y = 792 - 140/2 + 20*0.2
  assert.match(content, /1 0 0 1 100 726 Tm/);
  assert.match(content, /\d+(\.\d+)? Tz/);
  assert.match(content, /<[0-9A-F]+> Tj/);
  const again = await PDFDocument.load(out);
  assert.equal(again.getPageCount(), 2);
});

test('letters Helvetica lacks lose their accents rather than the line', async () => {
  const doc = await PDFDocument.create();
  doc.addPage([100, 100]);
  const out = await ocr.addTextLayer(await doc.save(), [
    { width: 100, height: 100, lines: [{ text: 'Mpianàtra ŷ 中', x0: 0, y0: 0, x1: 90, y1: 10 }] },
  ]);
  const content = await pageContent(out);
  const hex = content.match(/<([0-9A-F]+)> Tj/)[1];
  const text = Buffer.from(hex, 'hex').toString('latin1');
  assert.equal(text, 'Mpianàtra y ?');
});

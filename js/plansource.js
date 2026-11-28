// Plan sources: PDF pages (scanned or CAD vector) rendered with pdf.js, or plain images.
// Plan coordinates are in "plan units": PDF points for PDF pages, pixels for images.

const MAX_CANVAS_AREA = 12_000_000; // stay well under Safari's ~16.7 MP canvas limit
const MAX_SIDE = 4096;
export const TILE_PX = 512;
const PDF_MAX_DENSITY = 6; // px per PDF point (~432 dpi) at deepest zoom

let pdfjsPromise = null;
export function loadPdfJs() {
  if (!pdfjsPromise) {
    pdfjsPromise = import('../vendor/pdfjs/pdf.min.mjs').then(lib => {
      lib.GlobalWorkerOptions.workerSrc = new URL('../vendor/pdfjs/pdf.worker.min.mjs', import.meta.url).href;
      return lib;
    });
  }
  return pdfjsPromise;
}

const docCache = new Map(); // fileId -> Promise<PDFDocumentProxy>

export async function openPdf(blobOrBuffer, cacheKey) {
  if (cacheKey && docCache.has(cacheKey)) return docCache.get(cacheKey);
  const p = (async () => {
    const lib = await loadPdfJs();
    const data = blobOrBuffer instanceof Blob ? new Uint8Array(await blobOrBuffer.arrayBuffer()) : blobOrBuffer;
    return lib.getDocument({
      data,
      standardFontDataUrl: new URL('../vendor/pdfjs/standard_fonts/', import.meta.url).href,
      isEvalSupported: false,
    }).promise;
  })();
  if (cacheKey) docCache.set(cacheKey, p);
  return p;
}

export function closePdf(cacheKey) {
  const p = docCache.get(cacheKey);
  if (p) { p.then(d => d.destroy()).catch(() => {}); docCache.delete(cacheKey); }
}

function fitScale(w, h, maxArea = MAX_CANVAS_AREA, maxSide = MAX_SIDE) {
  return Math.min(Math.sqrt(maxArea / (w * h)), maxSide / Math.max(w, h));
}

function newCanvas(w, h) {
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.round(w));
  c.height = Math.max(1, Math.round(h));
  return c;
}

export function releaseCanvas(c) {
  // Safari counts canvas memory until the backing store is shrunk.
  if (c) { c.width = 0; c.height = 0; }
}

function canvasToBlob(c, type = 'image/jpeg', q = 0.85) {
  return new Promise((res, rej) => c.toBlob(b => (b ? res(b) : rej(new Error('Canvas export failed'))), type, q));
}

// Render a whole PDF page to an image blob, capped in size.
export async function renderPdfPageImage(doc, pageIndex, { maxArea = MAX_CANVAS_AREA, maxSide = MAX_SIDE, type = 'image/jpeg', quality = 0.85 } = {}) {
  const page = await doc.getPage(pageIndex + 1);
  const vp1 = page.getViewport({ scale: 1 });
  const s = Math.min(fitScale(vp1.width, vp1.height, maxArea, maxSide), PDF_MAX_DENSITY);
  const vp = page.getViewport({ scale: s });
  const c = newCanvas(vp.width, vp.height);
  const ctx = c.getContext('2d');
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, c.width, c.height);
  await page.render({ canvasContext: ctx, viewport: vp, background: 'white' }).promise;
  const blob = await canvasToBlob(c, type, quality);
  const out = { blob, width: vp1.width, height: vp1.height, pxWidth: c.width, pxHeight: c.height };
  releaseCanvas(c);
  return out;
}

// Downscale an image file so it fits canvas limits; returns { blob, width, height }.
export async function normalizeImage(file) {
  const bmp = await createImageBitmap(file);
  const s = Math.min(1, fitScale(bmp.width, bmp.height, 16_000_000, 8192));
  if (s >= 1 && /jpe?g|png/i.test(file.type)) {
    const out = { blob: file, width: bmp.width, height: bmp.height };
    bmp.close && bmp.close();
    return out;
  }
  const c = newCanvas(bmp.width * s, bmp.height * s);
  c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height);
  bmp.close && bmp.close();
  const blob = await canvasToBlob(c, 'image/jpeg', 0.9);
  const out = { blob, width: c.width, height: c.height };
  releaseCanvas(c);
  return out;
}

/* ---------- Live sources used by the viewer ---------- */

// Base class: overview bitmap covering the whole sheet.
class BaseSource {
  constructor(width, height, overview) {
    this.width = width;   // plan units
    this.height = height;
    this.overview = overview; // ImageBitmap
    this.overviewDensity = overview.width / width; // px per plan unit
  }
  get hasTiles() { return false; }
  destroy() { this.overview && this.overview.close && this.overview.close(); }
}

export class ImageSource extends BaseSource {
  // For images, the overview IS the full-resolution bitmap.
}

export class PdfSource extends BaseSource {
  constructor(width, height, overview, doc, pageIndex) {
    super(width, height, overview);
    this.doc = doc;
    this.pageIndex = pageIndex;
    this.pagePromise = doc.getPage(pageIndex + 1);
    this.maxDensity = PDF_MAX_DENSITY;
  }
  get hasTiles() { return true; }

  // Render a tile covering plan rect (x, y, TILE_PX/density square) at given density.
  async renderTile(x, y, density, signal) {
    const page = await this.pagePromise;
    if (signal && signal.aborted) return null;
    const vp = page.getViewport({ scale: density });
    const c = newCanvas(TILE_PX, TILE_PX);
    const ctx = c.getContext('2d');
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, TILE_PX, TILE_PX);
    const task = page.render({
      canvasContext: ctx,
      viewport: vp,
      transform: [1, 0, 0, 1, -x * density, -y * density],
      background: 'white',
    });
    if (signal) signal.addEventListener('abort', () => task.cancel(), { once: true });
    try {
      await task.promise;
    } catch (e) {
      releaseCanvas(c);
      if (e && e.name === 'RenderingCancelledException') return null;
      throw e;
    }
    return c;
  }
}

export async function bitmapFromBlob(blob) {
  return createImageBitmap(blob);
}

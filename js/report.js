// Printable PDF report: letter portrait. Cover, key plan + grid sections per sheet,
// one page per photo pin (2 x 3 grid), one page per 360 and video pin.
import { PDFDocument, StandardFonts, rgb } from '../vendor/pdf-lib/pdf-lib.esm.min.js';
import { byIndex, getFileBlob } from './db.js';
import { openPdf, PdfSource, ImageSource, bitmapFromBlob, releaseCanvas } from './plansource.js';
import { PIN_STYLE, pinLabel, comparePins, cameraSymbolPath } from './viewer.js';
import { CAM_TYPES, CAM_ORDER, MODEL_FIELDS, camFieldsOf } from './cameras.js';

// Page geometry (PDF points, 72 per inch). Top-left based helpers convert to PDF's bottom-left.
const PW = 612, PH = 792, M = 36;
const CW = PW - 2 * M;               // 540 content width
const PLAN_TOP = M + 108;            // section pages: 1.5" header
const PLAN_H = 576, PLAN_W = 540;    // 7.5" x 8" plan area
const FOOT_Y = PH - 22;
const OVERLAP_PT = 36;               // 0.5" printed overlap between sections
const PRINT_DPI = 200;
const PHOTO_MAX = 1200;              // px, long side of report photos

export const REDUCTIONS = [
  { v: 1, label: '1:1 (full size)' }, { v: 2 / 3, label: '1:1.5' }, { v: 0.5, label: '1:2' },
  { v: 1 / 3, label: '1:3' }, { v: 0.25, label: '1:4' },
];

const unitsToPt = sheet => (sheet.kind === 'pdf' ? 1 : 72 / 150); // images assumed 150 dpi

function rowName(j) { let s = ''; j++; while (j > 0) { const m = (j - 1) % 26; s = String.fromCharCode(65 + m) + s; j = Math.floor((j - 1) / 26); } return s; }

// Grid of sections for one sheet at a reduction. Pins are assigned to their "home" section.
export function computeSections(sheet, pins, reduction) {
  const u = unitsToPt(sheet);
  const cw = PLAN_W / (reduction * u), ch = PLAN_H / (reduction * u), ov = OVERLAP_PT / (reduction * u);
  const sx = cw - ov, sy = ch - ov;
  const cols = Math.max(1, Math.ceil((sheet.width - ov) / sx));
  const rows = Math.max(1, Math.ceil((sheet.height - ov) / sy));
  if (cols === 1 && rows === 1) {
    // Whole sheet fits on one page: enlarge it to fill the plan area instead of shrinking it.
    const k = Math.max(sheet.width / PLAN_W, sheet.height / PLAN_H);
    const w = PLAN_W * k, hh = PLAN_H * k;
    const c = { i: 0, j: 0, label: 'A1', x: (sheet.width - w) / 2, y: (sheet.height - hh) / 2, w, h: hh, pins: [...pins] };
    return { cols: 1, rows: 1, cells: [c], printed: pins.length ? [c] : [], at: () => c, cw: w, ch: hh, ov: 0, fitted: true };
  }
  const ox = (sheet.width - (cols * sx + ov)) / 2, oy = (sheet.height - (rows * sy + ov)) / 2;
  const cells = [];
  for (let j = 0; j < rows; j++) for (let i = 0; i < cols; i++) {
    cells.push({ i, j, label: rowName(j) + (i + 1), x: ox + i * sx, y: oy + j * sy, w: cw, h: ch, pins: [] });
  }
  const at = (i, j) => cells[j * cols + i];
  const clamp = (v, n) => Math.max(0, Math.min(n - 1, v));
  for (const p of pins) {
    const c = at(clamp(Math.floor((p.x - ox - ov / 2) / sx), cols), clamp(Math.floor((p.y - oy - ov / 2) / sy), rows));
    c.pins.push(p);
  }
  const printed = cells.filter(c => c.pins.length);
  return { cols, rows, cells, printed, at, cw, ch, ov };
}

export function estimatePages(sheets, pinsBySheet, mediaByPin, reductions) {
  let pages = 1;
  for (const s of sheets) {
    const pins = pinsBySheet.get(s.id) || [];
    if (!pins.length) continue;
    pages += 1 + computeSections(s, pins, reductions.get(s.id)).printed.length;
  }
  for (const pins of pinsBySheet.values()) for (const p of pins) {
    const n = (mediaByPin.get(p.id) || []).length;
    pages += p.type === 'S' ? Math.max(1, 1 + Math.ceil(Math.max(0, n - 6) / 6)) : 1;
  }
  return pages;
}

/* ---------- image helpers ---------- */

function canvas(w, h) { const c = document.createElement('canvas'); c.width = Math.max(1, Math.round(w)); c.height = Math.max(1, Math.round(h)); return c; }
async function jpegBytes(c, q = 0.82) {
  const b = await new Promise((res, rej) => c.toBlob(x => (x ? res(x) : rej(new Error('JPEG encode failed'))), 'image/jpeg', q));
  return new Uint8Array(await b.arrayBuffer());
}

async function downscale(blob, maxSide, q = 0.8) {
  const bmp = await createImageBitmap(blob);
  const s = Math.min(1, maxSide / Math.max(bmp.width, bmp.height));
  const c = canvas(bmp.width * s, bmp.height * s);
  c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height);
  const out = { bytes: await jpegBytes(c, q), w: c.width, h: c.height };
  bmp.close && bmp.close(); releaseCanvas(c);
  return out;
}

function videoFrame(blob, maxSide) {
  return new Promise(resolve => {
    const url = URL.createObjectURL(blob);
    const v = document.createElement('video');
    v.muted = true; v.playsInline = true; v.setAttribute('playsinline', ''); v.preload = 'auto';
    let done = false;
    const finish = async ok => {
      if (done) return; done = true;
      let out = null;
      try {
        if (ok && v.videoWidth) {
          const s = Math.min(1, maxSide / Math.max(v.videoWidth, v.videoHeight));
          const c = canvas(v.videoWidth * s, v.videoHeight * s);
          c.getContext('2d').drawImage(v, 0, 0, c.width, c.height);
          out = { bytes: await jpegBytes(c, 0.82), w: c.width, h: c.height };
          releaseCanvas(c);
        }
      } catch (e) { /* ignore */ }
      URL.revokeObjectURL(url); v.removeAttribute('src'); v.load();
      resolve(out);
    };
    v.addEventListener('loadedmetadata', () => { try { v.currentTime = Math.min(1, (v.duration || 2) / 2); } catch (e) { finish(true); } });
    v.addEventListener('seeked', () => finish(true));
    v.addEventListener('error', () => finish(false));
    setTimeout(() => finish(!!v.videoWidth), 10000);
    v.src = url;
  });
}

async function loadSource(sheet) {
  if (sheet.kind === 'pdf') {
    const [doc, ov] = await Promise.all([
      openPdf(await getFileBlob(sheet.sourceFileId), sheet.sourceFileId),
      getFileBlob(sheet.overviewFileId).then(bitmapFromBlob),
    ]);
    return new PdfSource(sheet.width, sheet.height, ov, doc, sheet.pageIndex);
  }
  return new ImageSource(sheet.width, sheet.height, await bitmapFromBlob(await getFileBlob(sheet.sourceFileId)));
}

// Render a plan region (plan units) to JPEG bytes, faded toward white.
async function renderRegion(src, x, y, w, h, pxW, pxH, fade) {
  const c = canvas(pxW, pxH);
  const ctx = c.getContext('2d');
  ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, c.width, c.height);
  const d = c.width / w;
  if (src.hasTiles) {
    const page = await src.pagePromise;
    await page.render({ canvasContext: ctx, viewport: page.getViewport({ scale: d }), transform: [1, 0, 0, 1, -x * d, -y * d], background: 'white' }).promise;
  } else {
    const od = src.overviewDensity;
    const x0 = Math.max(0, x), y0 = Math.max(0, y), x1 = Math.min(src.width, x + w), y1 = Math.min(src.height, y + h);
    if (x1 > x0 && y1 > y0) ctx.drawImage(src.overview, x0 * od, y0 * od, (x1 - x0) * od, (y1 - y0) * od, (x0 - x) * d, (y0 - y) * d, (x1 - x0) * d, (y1 - y0) * d);
  }
  if (fade < 1) { ctx.fillStyle = `rgba(255,255,255,${1 - fade})`; ctx.fillRect(0, 0, c.width, c.height); }
  const bytes = await jpegBytes(c, 0.85);
  releaseCanvas(c);
  return bytes;
}

async function overviewJpeg(src, maxSide, fade) {
  const s = Math.min(1, maxSide / Math.max(src.overview.width, src.overview.height));
  const c = canvas(src.overview.width * s, src.overview.height * s);
  const ctx = c.getContext('2d');
  ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, c.width, c.height);
  ctx.drawImage(src.overview, 0, 0, c.width, c.height);
  if (fade < 1) { ctx.fillStyle = `rgba(255,255,255,${1 - fade})`; ctx.fillRect(0, 0, c.width, c.height); }
  const bytes = await jpegBytes(c, 0.85);
  releaseCanvas(c);
  return bytes;
}

/* ---------- report builder ---------- */

const hex = h => rgb(parseInt(h.slice(1, 3), 16) / 255, parseInt(h.slice(3, 5), 16) / 255, parseInt(h.slice(5, 7), 16) / 255);
const BLACK = rgb(0.12, 0.14, 0.16), GREY = rgb(0.4, 0.43, 0.46), LIGHT = rgb(0.82, 0.85, 0.88), ACCENT = hex('#1f6feb');

function fieldValue(v) {
  if (v === true) return 'Yes';
  if (v === false || v == null) return '';
  return String(v).trim();
}

function mediaId(pin, index) { return pin.type === 'S' ? `${pinLabel(pin)}-${index + 1}` : pinLabel(pin); }

// Rotate an SVG path made of M/L/A/Z commands by deg (clockwise, screen coordinates).
function rotatePath(d, deg) {
  const a = deg * Math.PI / 180, c = Math.cos(a), s = Math.sin(a);
  const t = d.trim().split(/\s+/);
  const out = [];
  const pt = (x, y) => { const X = +x, Y = +y; return `${(X * c - Y * s).toFixed(2)} ${(X * s + Y * c).toFixed(2)}`; };
  for (let i = 0; i < t.length;) {
    const cmd = t[i++];
    if (cmd === 'M' || cmd === 'L') { out.push(cmd, pt(t[i], t[i + 1])); i += 2; }
    else if (cmd === 'A') { out.push('A', t[i], t[i + 1], t[i + 2], t[i + 3], t[i + 4], pt(t[i + 5], t[i + 6])); i += 7; }
    else out.push(cmd);
  }
  return out.join(' ');
}

export async function buildReport(job, { reductions, appVersion, mode = 'photo' }, onProgress = () => {}) {
  const isCam = mode === 'camera';
  const sheets = (await byIndex('sheets', 'jobId', job.id)).sort((a, b) => a.order - b.order);
  const allPins = (await byIndex('pins', 'jobId', job.id)).filter(p => (p.type === 'C') === isCam);
  const noun = isCam ? 'camera' : 'pin';
  const allMedia = await byIndex('media', 'jobId', job.id);
  const mediaByPin = new Map();
  for (const m of allMedia) { if (!mediaByPin.has(m.pinId)) mediaByPin.set(m.pinId, []); mediaByPin.get(m.pinId).push(m); }
  for (const l of mediaByPin.values()) l.sort((a, b) => a.order - b.order);
  const sheetById = new Map(sheets.map(s => [s.id, s]));
  const fade = job.fade ?? 1;
  const order = { S: 0, R: 1, V: 2 };
  const pinsSorted = [...allPins].sort(comparePins);

  const doc = await PDFDocument.create();
  doc.setTitle(`${job.reportTitle || 'Site Photo Documentation'} — ${job.name}`);
  doc.setProducer(`Site Photo Pins ${appVersion}`);
  doc.setCreator('Site Photo Pins');
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const charset = new Set(font.getCharacterSet());
  const clean = s => Array.from(String(s ?? '')).map(ch => (charset.has(ch.codePointAt(0)) ? ch : (ch === '\n' ? '\n' : '?'))).join('');

  // drawing helpers using top-left coordinates
  const T = (page, text, x, y, size, f = font, color = BLACK) => page.drawText(clean(text), { x, y: PH - y - size * 0.8, size, font: f, color });
  const width = (text, size, f = font) => f.widthOfTextAtSize(clean(text), size);
  const fit = (text, size, maxW, f = font) => {
    let t = clean(text);
    if (f.widthOfTextAtSize(t, size) <= maxW) return t;
    while (t.length > 1 && f.widthOfTextAtSize(t + '…'.replace('…', '...'), size) > maxW) t = t.slice(0, -1);
    return t + '...';
  };
  const wrap = (text, size, maxW, f = font) => {
    const out = [];
    for (const para of clean(text).split('\n')) {
      let line = '';
      for (const word of para.split(/\s+/)) {
        const tryL = line ? line + ' ' + word : word;
        if (f.widthOfTextAtSize(tryL, size) <= maxW) line = tryL;
        else { if (line) out.push(line); line = word; while (f.widthOfTextAtSize(line, size) > maxW && line.length > 1) { let k = line.length; while (k > 1 && f.widthOfTextAtSize(line.slice(0, k), size) > maxW) k--; out.push(line.slice(0, k)); line = line.slice(k); } }
      }
      out.push(line);
    }
    return out;
  };
  const rect = (page, x, y, w, h, o) => page.drawRectangle({ x, y: PH - y - h, width: w, height: h, ...o });
  const line = (page, x1, y1, x2, y2, o) => page.drawLine({ start: { x: x1, y: PH - y1 }, end: { x: x2, y: PH - y2 }, ...o });

  function drawPin(page, pin, cx, cy, { r = 7, label = true, labelSize = 7 } = {}) {
    const st = PIN_STYLE[pin.type];
    const col = hex(st.color);
    if (pin.type === 'C') {
      const W = { color: col, borderColor: rgb(1, 1, 1), borderWidth: 1.2 };
      if (pin.camType === '360') {
        page.drawCircle({ x: cx, y: PH - cy, size: r * 1.1, ...W });
        page.drawCircle({ x: cx, y: PH - cy, size: r * 0.45, color: rgb(1, 1, 1) });
      } else page.drawSvgPath(rotatePath(cameraSymbolPath(pin.camType, r * 1.1), pin.dir || 0), { x: cx, y: PH - cy, ...W });
      if (!label) return;
      const text = pinLabel(pin), tw = width(text, labelSize, bold), d = pin.dir || 0;
      const left = pin.camType !== '360' && d > 20 && d < 160;
      const lx = left ? cx - r - 8 - tw - 4 : cx + r + 4;
      rect(page, lx, cy - labelSize * 0.75, tw + 4, labelSize * 1.5, { color: rgb(1, 1, 1), opacity: 0.92, borderColor: col, borderWidth: 0.6 });
      T(page, text, lx + 2, cy - labelSize * 0.45, labelSize, bold);
      return;
    }
    if (pin.dir != null && label) {
      const a1 = (pin.dir - 90 - 24) * Math.PI / 180, a2 = (pin.dir - 90 + 24) * Math.PI / 180, L = r + 13;
      page.drawSvgPath(`M 0 0 L ${L * Math.cos(a1)} ${L * Math.sin(a1)} A ${L} ${L} 0 0 1 ${L * Math.cos(a2)} ${L * Math.sin(a2)} Z`,
        { x: cx, y: PH - cy, color: col, opacity: 0.35, borderColor: col, borderWidth: 0.8 });
    }
    if (st.shape === 'circle') page.drawCircle({ x: cx, y: PH - cy, size: r, color: col, borderColor: rgb(1, 1, 1), borderWidth: 1.2 });
    else if (st.shape === 'diamond') page.drawSvgPath(`M 0 ${-r - 1.5} L ${r + 1.5} 0 L 0 ${r + 1.5} L ${-r - 1.5} 0 Z`, { x: cx, y: PH - cy, color: col, borderColor: rgb(1, 1, 1), borderWidth: 1.2 });
    else rect(page, cx - r, cy - r, 2 * r, 2 * r, { color: col, borderColor: rgb(1, 1, 1), borderWidth: 1.2 });
    if (!label) return;
    const text = pinLabel(pin);
    const tw = width(text, labelSize, bold);
    const left = pin.dir != null && pin.dir > 20 && pin.dir < 160;
    const lx = left ? cx - r - 6 - tw - 4 : cx + r + 3;
    rect(page, lx, cy - labelSize * 0.75, tw + 4, labelSize * 1.5, { color: rgb(1, 1, 1), opacity: 0.92, borderColor: col, borderWidth: 0.6 });
    T(page, text, lx + 2, cy - labelSize * 0.45, labelSize, bold);
  }

  const pages = []; // { page, kind }
  const newPage = kind => { const page = doc.addPage([PW, PH]); pages.push({ page, kind }); return page; };
  const title = isCam ? 'VSS Camera Layout' : (job.reportTitle || 'Site Photo Documentation');
  function header(page, heading, sub) {
    T(page, fit(`${title} · ${job.name}`, 8.5, CW - 10), M, M - 14, 8.5, font, GREY);
    if (heading) T(page, heading, M, M + 2, 16, bold);
    if (sub) T(page, sub, M, M + 22, 9.5, font, GREY);
  }

  // ---- cover (filled in at the end with the contents list)
  const cover = newPage('cover');

  // ---- plans
  const pinHome = new Map(); // pinId -> { sheet, section }
  const contents = [];
  const pinsBySheet = new Map();
  for (const p of allPins) { if (!pinsBySheet.has(p.sheetId)) pinsBySheet.set(p.sheetId, []); pinsBySheet.get(p.sheetId).push(p); }
  const activeSheets = sheets.filter(s => (pinsBySheet.get(s.id) || []).length);
  let sheetNo = 0;
  for (const sheet of activeSheets) {
    sheetNo++;
    const pins = pinsBySheet.get(sheet.id);
    const red = reductions.get(sheet.id) ?? job.reduction ?? 0.5;
    const grid = computeSections(sheet, pins, red);
    onProgress(`Plan ${sheet.name}: loading…`, null);
    const src = await loadSource(sheet);
    try {
      const ovImg = await doc.embedJpg(await overviewJpeg(src, 2000, fade));
      for (const c of grid.printed) for (const p of c.pins) pinHome.set(p.id, { sheet, section: c.label });

      // Key plan
      const kp = newPage('key');
      contents.push({ label: `Key plan — ${sheet.name}`, page: pages.length });
      header(kp, `Key plan — ${sheet.name}`, `${pins.length} ${noun}s in ${grid.printed.length} section(s). Sections at ${REDUCTIONS.find(r => Math.abs(r.v - red) < 1e-6)?.label || ''} of the original sheet.`);
      const kScale = Math.min(CW / sheet.width, 430 / sheet.height);
      const kw = sheet.width * kScale, kh = sheet.height * kScale, kx = M + (CW - kw) / 2, ky = M + 46;
      kp.drawImage(ovImg, { x: kx, y: PH - ky - kh, width: kw, height: kh });
      rect(kp, kx, ky, kw, kh, { borderColor: LIGHT, borderWidth: 0.8 });
      for (const c of grid.cells) {
        const x = kx + Math.max(0, c.x) * kScale, y = ky + Math.max(0, c.y) * kScale;
        const w = (Math.min(sheet.width, c.x + c.w) - Math.max(0, c.x)) * kScale, h = (Math.min(sheet.height, c.y + c.h) - Math.max(0, c.y)) * kScale;
        const on = c.pins.length > 0;
        rect(kp, x, y, w, h, { borderColor: on ? ACCENT : LIGHT, borderWidth: on ? 1.4 : 0.5, borderDashArray: on ? undefined : [3, 3] });
        if (on) {
          const lw = width(c.label, 11, bold) + 8;
          rect(kp, x + 2, y + 2, lw, 16, { color: ACCENT });
          T(kp, c.label, x + 6, y + 5, 11, bold, rgb(1, 1, 1));
        }
      }
      for (const p of pins) drawPin(kp, p, kx + p.x * kScale, ky + p.y * kScale, { r: 2.6, label: false });
      // section index
      let iy = ky + kh + 18;
      T(kp, 'Sections', M, iy, 11, bold); iy += 16;
      for (const c of grid.printed) {
        if (iy > PH - 60) break;
        const ids = c.pins.slice().sort(comparePins).map(pinLabel).join(', ');
        T(kp, c.label, M, iy, 9.5, bold);
        const lines = wrap(ids, 9, CW - 40);
        for (const l of lines) { T(kp, l, M + 40, iy, 9); iy += 12; }
        iy += 3;
      }

      // Sections
      let k = 0;
      for (const c of grid.printed) {
        k++;
        onProgress(`Plan ${sheet.name}: section ${c.label} (${k} of ${grid.printed.length})`, null);
        const pg = newPage('section');
        if (k === 1) contents.push({ label: `Plan sections — ${sheet.name}`, page: pages.length });
        header(pg, `${sheet.name} — Section ${c.label}`, `${c.pins.length} ${noun}(s) in this section · overlap with neighbors 0.5″ · not to scale`.replace('″', '"'));
        // inset key plan, top right
        const iw = 110, ih = Math.min(80, iw * sheet.height / sheet.width), isc = Math.min(iw / sheet.width, ih / sheet.height);
        const ix = PW - M - sheet.width * isc, iyy = M - 6;
        pg.drawImage(ovImg, { x: ix, y: PH - iyy - sheet.height * isc, width: sheet.width * isc, height: sheet.height * isc });
        rect(pg, ix, iyy, sheet.width * isc, sheet.height * isc, { borderColor: LIGHT, borderWidth: 0.6 });
        rect(pg, ix + Math.max(0, c.x) * isc, iyy + Math.max(0, c.y) * isc,
          (Math.min(sheet.width, c.x + c.w) - Math.max(0, c.x)) * isc, (Math.min(sheet.height, c.y + c.h) - Math.max(0, c.y)) * isc,
          { borderColor: rgb(0.85, 0.2, 0.1), borderWidth: 1.4, color: rgb(0.85, 0.2, 0.1), opacity: 0.15 });
        // plan
        const pxW = Math.round(PLAN_W / 72 * PRINT_DPI), pxH = Math.round(PLAN_H / 72 * PRINT_DPI);
        const img = await doc.embedJpg(await renderRegion(src, c.x, c.y, c.w, c.h, pxW, pxH, fade));
        pg.drawImage(img, { x: M, y: PH - PLAN_TOP - PLAN_H, width: PLAN_W, height: PLAN_H });
        rect(pg, M, PLAN_TOP, PLAN_W, PLAN_H, { borderColor: GREY, borderWidth: 0.8 });
        const s = PLAN_W / c.w;
        for (const p of pins) {
          if (p.x < c.x || p.y < c.y || p.x > c.x + c.w || p.y > c.y + c.h) continue;
          drawPin(pg, p, M + (p.x - c.x) * s, PLAN_TOP + (p.y - c.y) * s);
        }
        // match lines to printed neighbours
        const printedSet = new Set(grid.printed.map(x => x.label));
        const nb = (di, dj) => { const i = c.i + di, j = c.j + dj; if (i < 0 || j < 0 || i >= grid.cols || j >= grid.rows) return null; const n = grid.at(i, j); return printedSet.has(n.label) ? n.label : null; };
        const tag = (text, x, y) => { const w = width(text, 8, bold) + 8; rect(pg, x - w / 2, y - 6, w, 13, { color: rgb(1, 1, 1), opacity: 0.9, borderColor: ACCENT, borderWidth: 0.6 }); T(pg, text, x - w / 2 + 4, y - 3, 8, bold, ACCENT); };
        const L = nb(-1, 0), R = nb(1, 0), U = nb(0, -1), D = nb(0, 1);
        if (U) tag(`▲ continues on ${U}`.replace('▲', '^'), M + PLAN_W / 2, PLAN_TOP + 10);
        if (D) tag(`continues on ${D} v`, M + PLAN_W / 2, PLAN_TOP + PLAN_H - 10);
        if (L) tag(`< ${L}`, M + 24, PLAN_TOP + PLAN_H / 2);
        if (R) tag(`${R} >`, M + PLAN_W - 24, PLAN_TOP + PLAN_H / 2);
        // legend
        let lx = M;
        const legend = isCam
          ? CAM_ORDER.map(k => [{ type: 'C', camType: k, num: 0, dir: 0 }, CAM_TYPES[k].label])
          : ['S', 'R', 'V'].map(t => [{ type: t, num: 0, dir: null }, PIN_STYLE[t].label + ' pin']);
        for (const [pp, text] of legend) {
          drawPin(pg, pp, lx + 6, PLAN_TOP + PLAN_H + 14, { r: 4.5, label: false });
          T(pg, text, lx + 14, PLAN_TOP + PLAN_H + 10, 8, font, GREY);
          lx += isCam ? 95 : 70;
        }
      }
    } finally {
      src.destroy();
    }
  }

  if (!isCam) {
  // ---- pin pages
  const fieldsOf = pin => job.fields.map(f => ({ label: f.label, value: fieldValue(pin.fields[f.key]) })).filter(f => f.value);
  const srcCache = new Map();
  const getSrc = async sheet => { if (!srcCache.has(sheet.id)) srcCache.set(sheet.id, await loadSource(sheet)); return srcCache.get(sheet.id); };

  async function infoBlock(pg, pin, top) {
    // locator, right
    const sheet = sheetById.get(pin.sheetId);
    const LS = 118;
    if (sheet) {
      const src = await getSrc(sheet);
      const span = Math.min(sheet.width, sheet.height) * 0.28;
      const img = await doc.embedJpg(await renderRegion(src, pin.x - span / 2, pin.y - span / 2, span, span, 360, 360, fade));
      const lx = PW - M - LS;
      pg.drawImage(img, { x: lx, y: PH - top - LS, width: LS, height: LS });
      rect(pg, lx, top, LS, LS, { borderColor: LIGHT, borderWidth: 0.8 });
      drawPin(pg, pin, lx + LS / 2, top + LS / 2, { r: 5, label: false });
      const home = pinHome.get(pin.id);
      T(pg, fit(`${sheet.name}${home ? ' · Section ' + home.section : ''}`, 7.5, LS), lx, top + LS + 3, 7.5, font, GREY);
    }
    // fields + notes, left
    const colW = CW - LS - 16;
    let y = top;
    const fields = fieldsOf(pin);
    const half = Math.ceil(fields.length / 2);
    const cols = fields.length > 3 ? [fields.slice(0, half), fields.slice(half)] : [fields];
    const cw = colW / cols.length;
    let maxY = y;
    cols.forEach((list, ci) => {
      let yy = y;
      for (const f of list) {
        T(pg, f.label, M + ci * cw, yy, 7.5, font, GREY);
        T(pg, fit(f.value, 10, cw - 8, bold), M + ci * cw, yy + 9, 10, bold);
        yy += 24;
      }
      maxY = Math.max(maxY, yy);
    });
    y = maxY + (fields.length ? 2 : 0);
    if (pin.notes && pin.notes.trim()) {
      T(pg, 'Notes', M, y, 7.5, font, GREY); y += 10;
      for (const l of wrap(pin.notes.trim(), 9.5, colW)) { T(pg, l, M, y, 9.5); y += 12.5; }
    }
    return Math.max(y, top + LS + 14);
  }

  function pinHeader(pg, pin, cont) {
    const st = PIN_STYLE[pin.type];
    T(pg, fit(`${title} · ${job.name}`, 8.5, CW), M, M - 14, 8.5, font, GREY);
    T(pg, pinLabel(pin) + (cont ? ' (continued)' : ''), M, M + 2, 20, bold, hex(st.color));
    const sub = `${st.label} pin` + (pin.dir != null ? ` · facing ${pin.dir}° from plan top` : '');
    T(pg, sub, M + width(pinLabel(pin) + (cont ? ' (continued)' : ''), 20, bold) + 10, M + 8, 9.5, font, GREY);
    line(pg, M, M + 28, PW - M, M + 28, { thickness: 1.5, color: hex(st.color) });
    return M + 38;
  }

  function cell(pg, img, x, y, w, h, label, caption) {
    const capH = caption ? 22 : 12;
    const ih = h - capH, sc = Math.min(w / img.width, ih / img.height);
    const dw = img.width * sc, dh = img.height * sc;
    pg.drawImage(img, { x: x + (w - dw) / 2, y: PH - y - dh - (ih - dh) / 2, width: dw, height: dh });
    T(pg, label, x, y + ih + 2, 8, bold);
    if (caption) T(pg, fit(caption, 8, w), x, y + ih + 11, 8, font, GREY);
  }

  let firstPinPage = null;
  let n = 0;
  for (const pin of pinsSorted) {
    n++;
    onProgress(`Pin pages: ${pinLabel(pin)} (${n} of ${pinsSorted.length})`, n / pinsSorted.length);
    const media = mediaByPin.get(pin.id) || [];
    let pg = newPage('pin');
    if (!firstPinPage) firstPinPage = pages.length;
    let y = await infoBlock(pg, pin, pinHeader(pg, pin, false)) + 8;
    const bottom = PH - 40;

    if (pin.type === 'S') {
      if (!media.length) { T(pg, 'No photos attached.', M, y, 10, font, GREY); continue; }
      const gap = 12, colW = (CW - gap) / 2;
      let idx = 0;
      while (idx < media.length) {
        const avail = bottom - y;
        let rows = Math.min(3, Math.floor((avail + gap) / (150 + gap)));
        if (rows < 1) { pg = newPage('pin'); y = pinHeader(pg, pin, true); continue; }
        const rowH = Math.min(230, (avail - gap * (rows - 1)) / rows);
        for (let r = 0; r < rows && idx < media.length; r++) {
          for (let c = 0; c < 2 && idx < media.length; c++, idx++) {
            const m = media[idx];
            const blob = await getFileBlob(m.fileId);
            let img = null;
            try { const d = await downscale(blob, PHOTO_MAX, 0.8); img = await doc.embedJpg(d.bytes); } catch (e) { console.warn(e); }
            const x = M + c * (colW + gap), yy = y + r * (rowH + gap);
            if (img) cell(pg, img, x, yy, colW, rowH, mediaId(pin, idx), m.caption);
            else { rect(pg, x, yy, colW, rowH - 14, { borderColor: LIGHT, borderWidth: 0.8 }); T(pg, `${mediaId(pin, idx)} (image could not be read)`, x + 4, yy + 4, 8, font, GREY); }
          }
        }
        if (idx < media.length) { pg = newPage('pin'); y = pinHeader(pg, pin, true); }
      }
    } else {
      const m = media[0];
      if (!m) { T(pg, pin.type === 'R' ? 'No 360 image attached.' : 'No video attached.', M, y, 10, font, GREY); continue; }
      const blob = await getFileBlob(m.fileId);
      const d = pin.type === 'R' ? await downscale(blob, 2400, 0.82) : await videoFrame(blob, 1600);
      if (d) {
        const img = await doc.embedJpg(d.bytes);
        const maxH = bottom - y - 40;
        const sc = Math.min(CW / img.width, maxH / img.height);
        pg.drawImage(img, { x: M + (CW - img.width * sc) / 2, y: PH - y - img.height * sc, width: img.width * sc, height: img.height * sc });
        y += img.height * sc + 8;
      }
      T(pg, mediaId(pin, 0), M, y, 9, bold);
      if (m.caption) T(pg, fit(m.caption, 9, CW - 60), M + 50, y, 9, font, GREY);
      y += 14;
      const note = pin.type === 'R'
        ? 'Flattened 360 panorama. Open the interactive view in the app or the HTML report.'
        : `Video still${m.duration ? ` · length ${Math.floor(m.duration / 60)}:${String(Math.round(m.duration % 60)).padStart(2, '0')}` : ''}. Play the clip in the app or from the job export.`;
      T(pg, note, M, y, 8.5, font, GREY);
    }
  }
  for (const s of srcCache.values()) s.destroy();
  if (firstPinPage) contents.push({ label: 'Pin pages (photo, 360, video)', page: firstPinPage });
  } else {
    // ---- camera schedule
    const cams = [...allPins].sort(comparePins);
    const camFields = camFieldsOf(job);
    const cols = [
      { h: 'Camera ID', w: 64 }, { h: 'Type', w: 36 }, { h: 'Model / Detail (part no.)', w: 142 },
      { h: 'Location', w: 104 }, { h: 'Mounting accessory', w: 124 }, { h: 'Plan / section', w: 70 },
    ];
    const cellLines = (text, w, f = font) => wrap(String(text ?? ''), 8, w - 6, f);
    const loc = c => camFields.map(f => [f.label, c.fields[f.key]]).filter(([, v]) => v !== '' && v != null && v !== false)
      .map(([l, v]) => `${l}: ${v === true ? 'Yes' : v}`).join('\n');
    let pg = null, y = 0;
    const headRow = () => {
      let x = M;
      rect(pg, M, y, CW, 16, { color: rgb(0.93, 0.95, 0.97) });
      for (const c of cols) { T(pg, c.h, x + 3, y + 4, 8, bold); x += c.w; }
      y += 18;
    };
    const newSched = () => { pg = newPage('schedule'); header(pg, 'Camera schedule', `${cams.length} cameras`); y = M + 44; headRow(); };
    newSched();
    contents.push({ label: 'Camera schedule', page: pages.length });
    for (const c of cams) {
      const m = c.model || {};
      const home = pinHome.get(c.id);
      const cells = [
        cellLines(pinLabel(c), cols[0].w, bold),
        cellLines(CAM_TYPES[c.camType]?.short || '', cols[1].w),
        [...cellLines(m.model || 'No model', cols[2].w), ...cellLines(m.detail ? `Part no. ${m.detail}` : 'Part no. not set', cols[2].w)],
        cellLines(loc(c) || '—', cols[3].w),
        cellLines(c.mountAcc || '—', cols[4].w),
        cellLines([sheetById.get(c.sheetId)?.name || '', home ? `Section ${home.section}` : ''].filter(Boolean).join('\n'), cols[5].w),
      ];
      const noteLines = c.notes && c.notes.trim() ? wrap('Notes: ' + c.notes.trim(), 7.5, CW - 70) : [];
      const rh = Math.max(...cells.map(l => l.length)) * 10 + 6 + noteLines.length * 9.5;
      if (y + rh > PH - 44) { newSched(); }
      let x = M;
      cells.forEach((lines, i) => {
        lines.forEach((ln, k) => T(pg, ln, x + 3, y + 3 + k * 10, 8, i === 0 ? bold : font, i === 2 && k >= lines.length - 1 && !m.detail ? GREY : BLACK));
        x += cols[i].w;
      });
      noteLines.forEach((ln, k) => T(pg, ln, M + 67, y + rh - 6 - (noteLines.length - k) * 9.5 + 2, 7.5, font, GREY));
      drawPin(pg, c, M + cols[0].w - 10, y + 7, { r: 4, label: false });
      y += rh;
      line(pg, M, y, PW - M, y, { thickness: 0.5, color: LIGHT });
    }

    // ---- camera models used
    const byModel = new Map();
    for (const c of cams) {
      const key = (c.model && (c.model.model + '|' + (c.model.detail || ''))) || 'none';
      if (!byModel.has(key)) byModel.set(key, { model: c.model || {}, cams: [] });
      byModel.get(key).cams.push(c);
    }
    pg = newPage('models');
    contents.push({ label: 'Camera models', page: pages.length });
    header(pg, 'Camera models', `${byModel.size} model(s) used`);
    y = M + 44;
    for (const { model: m, cams: list } of byModel.values()) {
      const accCount = new Map();
      for (const c of list) if (c.mountAcc) accCount.set(c.mountAcc, (accCount.get(c.mountAcc) || 0) + 1);
      const specRows = MODEL_FIELDS.map(([k, l]) => [l, m[k] || '—']);
      const idLines = wrap(list.map(pinLabel).join(', '), 8.5, CW - 110);
      const need = 40 + specRows.length * 12 + idLines.length * 11 + (accCount.size ? 14 + accCount.size * 11 : 0) + 16;
      if (y + need > PH - 44) { pg = newPage('models'); header(pg, 'Camera models (continued)'); y = M + 44; }
      drawPin(pg, { type: 'C', camType: m.type || list[0].camType, dir: 0, num: 0 }, M + 7, y + 7, { r: 5, label: false });
      T(pg, fit(`${m.model || 'No model'}${m.manufacturer ? ' · ' + m.manufacturer : ''}`, 11, CW - 120, bold), M + 20, y, 11, bold);
      const qty = `Qty ${list.length}`;
      T(pg, qty, PW - M - width(qty, 11, bold), y, 11, bold);
      y += 18;
      for (const [l, v] of specRows) {
        T(pg, l, M + 20, y, 8.5, font, GREY);
        T(pg, fit(v, 8.5, CW - 140), M + 130, y, 8.5);
        y += 12;
      }
      if (accCount.size) {
        T(pg, 'Mounting accessories', M + 20, y + 2, 8.5, font, GREY);
        for (const [acc, n] of accCount) { T(pg, fit(`${n} × ${acc}`, 8.5, CW - 140), M + 130, y + 2, 8.5); y += 11; }
        y += 3;
      }
      T(pg, 'Camera IDs', M + 20, y + 2, 8.5, font, GREY);
      idLines.forEach((ln, k) => T(pg, ln, M + 130, y + 2 + k * 11, 8.5));
      y += idLines.length * 11 + 10;
      line(pg, M, y, PW - M, y, { thickness: 0.6, color: LIGHT }); y += 12;
    }
  }

  // ---- cover
  {
    const pg = cover;
    rect(pg, 0, 0, PW, 10, { color: ACCENT });
    T(pg, title, M, 120, 28, bold);
    T(pg, job.name, M, 158, 16, font, GREY);
    let y = 210;
    const rows = [['Site', job.site], ['Address', job.address], ['Project / job no.', job.projectNo], ['Prepared by', job.preparedBy], ['Survey date(s)', job.surveyDates], ['Report generated', new Date().toLocaleString()]]
      .filter(r => r[1]);
    for (const [k, v] of rows) {
      T(pg, k, M, y, 10, font, GREY);
      const lines = wrap(v, 12, CW - 140);
      for (const l of lines) { T(pg, l, M + 140, y - 1, 12, bold); y += 16; }
      y += 6;
    }
    y += 14;
    line(pg, M, y, PW - M, y, { thickness: 0.8, color: LIGHT }); y += 16;
    const cnt = t => allPins.filter(p => p.type === t).length;
    const photos = allMedia.filter(m => m.kind === 'photo' && allPins.some(p => p.id === m.pinId)).length;
    T(pg, 'Summary', M, y, 12, bold); y += 20;
    const summary = isCam
      ? CAM_ORDER.map(k => [{ type: 'C', camType: k, num: 0, dir: 0 }, `${allPins.filter(p => p.camType === k).length} ${CAM_TYPES[k].label.toLowerCase()}s`])
      : [['S', `${cnt('S')} photo pins · ${photos} photos`], ['R', `${cnt('R')} 360 pins`], ['V', `${cnt('V')} video pins`]].map(([t, x]) => [{ type: t, num: 0, dir: null }, x]);
    for (const [pp, text] of summary) {
      drawPin(pg, pp, M + 7, y + 5, { r: 5.5, label: false });
      T(pg, text, M + 20, y, 11); y += 20;
    }
    T(pg, `${activeSheets.length} plan sheet(s) with ${noun}s`, M + 20, y, 11); y += 30;
    T(pg, 'Contents', M, y, 12, bold); y += 20;
    for (const c of contents) {
      T(pg, c.label, M, y, 10.5);
      const pn = `page ${c.page}`;
      T(pg, pn, PW - M - width(pn, 10.5), y, 10.5, font, GREY);
      y += 16;
    }
    T(pg, isCam ? 'Camera IDs on the plan sections match the camera schedule. Symbols show camera type and aim; coverage is not drawn.'
      : 'Photo IDs (for example S-001-2) match the pin numbers on the plan sections and the file names in the job export.', M, PH - 80, 8.5, font, GREY);
  }

  // ---- footers
  const total = pages.length;
  pages.forEach(({ page }, i) => {
    const left = fit([job.name, job.projectNo].filter(Boolean).join(' · '), 8, CW - 80);
    T(page, left, M, FOOT_Y, 8, font, GREY);
    const r = `Page ${i + 1} of ${total}`;
    T(page, r, PW - M - width(r, 8), FOOT_Y, 8, font, GREY);
  });

  onProgress('Saving PDF…', 1);
  const bytes = await doc.save({ useObjectStreams: false });
  return { bytes, pages: total };
}

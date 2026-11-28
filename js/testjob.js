// Stress-test helper: builds a full-size synthetic job (CAD-like plan, many photo pins, 360s)
// using the same code paths as real capture, so the report and export can be tested at scale.
import { PDFDocument, StandardFonts, rgb } from '../vendor/pdf-lib/pdf-lib.esm.min.js';
import { put, putFile, uid } from './db.js';
import { openPdf, renderPdfPageImage, releaseCanvas } from './plansource.js';
import { addMedia } from './media.js';
import { cloneFields, STARTER_TEMPLATE } from './fields.js';

async function makePlanPdf() {
  const W = 42 * 72, H = 30 * 72;
  const doc = await PDFDocument.create();
  const page = doc.addPage([W, H]);
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const k = rgb(0, 0, 0);
  page.drawRectangle({ x: 36, y: 36, width: W - 72, height: H - 72, borderColor: k, borderWidth: 2 });
  page.drawText('SYNTHETIC TEST PLAN - NOT A REAL BUILDING', { x: W - 400, y: 60, size: 12, font });
  const x0 = 144, y0 = 144, cols = 10, rows = 7, cw = 3.3 * 72, rh = 3.6 * 72;
  for (let i = 0; i <= cols; i++) page.drawLine({ start: { x: x0 + i * cw, y: y0 }, end: { x: x0 + i * cw, y: y0 + rows * rh }, thickness: 6, color: k });
  for (let j = 0; j <= rows; j++) page.drawLine({ start: { x: x0, y: y0 + j * rh }, end: { x: x0 + cols * cw, y: y0 + j * rh }, thickness: 6, color: k });
  let n = 0;
  let seed = 7;
  const rnd = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647; };
  for (let i = 0; i < cols; i++) for (let j = 0; j < rows; j++) {
    n++;
    const cx = x0 + i * cw, cy = y0 + j * rh;
    page.drawText(`ROOM ${100 + n}`, { x: cx + cw / 2 - 20, y: cy + rh / 2, size: 7, font });
    for (let q = 0; q < 60; q++) {
      page.drawLine({ start: { x: cx + rnd() * cw, y: cy + rnd() * rh }, end: { x: cx + rnd() * cw, y: cy + rnd() * rh }, thickness: 0.3, color: k });
    }
  }
  return { bytes: await doc.save(), W, H, grid: { x0, y0, cols, rows, cw, rh } };
}

// Reusable random-noise tile so test JPEGs are realistically large.
let noiseTile = null;
function noise() {
  if (noiseTile) return noiseTile;
  const c = document.createElement('canvas'); c.width = 256; c.height = 256;
  const ctx = c.getContext('2d');
  const d = ctx.createImageData(256, 256);
  for (let i = 0; i < d.data.length; i += 4) { const v = Math.random() * 255; d.data[i] = v; d.data[i + 1] = v; d.data[i + 2] = v; d.data[i + 3] = 255; }
  ctx.putImageData(d, 0, 0);
  noiseTile = c;
  return c;
}

async function fakePhoto(w, h, label, hue) {
  const c = document.createElement('canvas'); c.width = w; c.height = h;
  const ctx = c.getContext('2d');
  ctx.fillStyle = ctx.createPattern(noise(), 'repeat'); ctx.fillRect(0, 0, w, h);
  ctx.fillStyle = `hsla(${hue},60%,55%,.72)`; ctx.fillRect(0, 0, w, h);
  ctx.fillStyle = '#000'; ctx.font = `bold ${Math.round(h / 10)}px sans-serif`;
  ctx.fillText(label, w * 0.06, h * 0.2);
  ctx.lineWidth = h / 60; ctx.strokeRect(w * 0.25, h * 0.3, w * 0.5, h * 0.45);
  const blob = await new Promise(r => c.toBlob(r, 'image/jpeg', 0.85));
  releaseCanvas(c);
  return new File([blob], `${label}.jpg`, { type: 'image/jpeg', lastModified: Date.now() });
}

// size: { pins, photosPerPin, panos }
export async function generateTestJob({ pins = 150, photosPerPin = 4, panos = 20 } = {}, onProgress = () => {}) {
  const job = {
    id: uid('j_'), name: `Stress test ${new Date().toLocaleString()}`, site: 'Synthetic', address: '', projectNo: 'TEST-001',
    preparedBy: 'Test generator', surveyDates: new Date().toLocaleDateString(), reportTitle: 'Site Photo Documentation',
    fields: cloneFields(STARTER_TEMPLATE.fields), templateId: STARTER_TEMPLATE.id, templateName: STARTER_TEMPLATE.name,
    sticky: {}, counters: { S: 0, R: 0, V: 0 }, fade: 1, reduction: 0.5, created: Date.now(), updated: Date.now(),
  };
  await put('jobs', job);

  onProgress('Creating plan…', 0);
  const plan = await makePlanPdf();
  const pdfBlob = new Blob([plan.bytes], { type: 'application/pdf' });
  const fid = await putFile(job.id, pdfBlob, { kind: 'plan' });
  const doc = await openPdf(pdfBlob);
  const ov = await renderPdfPageImage(doc, 0);
  doc.destroy();
  const ovId = await putFile(job.id, ov.blob, { kind: 'overview' });
  const sheet = { id: uid('s_'), jobId: job.id, name: 'T5101 Test Plan', order: 0, kind: 'pdf', sourceFileId: fid, pageIndex: 0,
    overviewFileId: ovId, width: ov.width, height: ov.height, created: Date.now() };
  await put('sheets', sheet);

  const g = plan.grid;
  const roomAt = (x, y) => { // PDF y is bottom-up; plan units are top-down
    const i = Math.floor((x - g.x0) / g.cw), j = Math.floor((plan.H - y - g.y0) / g.rh);
    return 100 + i * g.rows + j + 1;
  };
  const cats = STARTER_TEMPLATE.fields.find(f => f.key === 'category').options;
  const conds = ['Good', 'Fair', 'Poor'];
  const total = pins * photosPerPin + panos;
  let done = 0;
  const t0 = performance.now();
  const eta = () => {
    const per = (performance.now() - t0) / Math.max(1, done);
    const s = Math.round(per * (total - done) / 1000);
    return s > 90 ? `about ${Math.round(s / 60)} min left` : `about ${s} s left`;
  };

  const makePin = async (type, num, idx, count) => {
    // R2 low-discrepancy sequence: evenly scattered, repeatable positions
    const ux = (0.5 + (idx + count * 0.13) * 0.7548776662) % 1, uy = (0.5 + (idx + count * 0.13) * 0.5698402910) % 1;
    const x = g.x0 + 20 + ux * (g.cols * g.cw - 40);
    const yUp = g.y0 + 20 + uy * (g.rows * g.rh - 40);
    const pin = { id: uid('p_'), jobId: job.id, sheetId: sheet.id, type, code: 'TEST', num, x, y: plan.H - yUp,
      dir: (idx * 47) % 360, notes: idx % 3 === 0 ? 'Synthetic note for stress testing. Cable tray and conduit observations go here.' : '',
      fields: { floor: '1st', room: String(roomAt(x, yUp)), door: idx % 4 === 0 ? `D${idx}` : '', category: cats[idx % cats.length], condition: conds[idx % 3] },
      created: Date.now(), updated: Date.now() };
    await put('pins', pin);
    return pin;
  };

  for (let i = 0; i < pins; i++) {
    const pin = await makePin('S', i + 1, i, pins);
    for (let k = 0; k < photosPerPin; k++) {
      const f = await fakePhoto(4032, 3024, `S-TEST-${String(i + 1).padStart(3, '0')}-${k + 1}`, (i * 37 + k * 11) % 360);
      await addMedia(pin, f, 'photo', k);
      done++;
      onProgress(`Photo ${done} of ${total} · ${eta()}`, done / total);
    }
  }
  for (let i = 0; i < panos; i++) {
    const pin = await makePin('R', i + 1, i + 0.37, panos);
    const f = await fakePhoto(5760, 2880, `R-TEST-${String(i + 1).padStart(2, '0')} 360`, (i * 53) % 360);
    await addMedia(pin, f, 'pano', 0);
    done++;
    onProgress(`360 image ${i + 1} of ${panos} · ${eta()}`, done / total);
  }
  job.counters = { S: pins, R: panos, V: 0 };
  job.updated = Date.now();
  await put('jobs', job);
  return job;
}

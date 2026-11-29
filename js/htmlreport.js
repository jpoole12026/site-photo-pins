// Interactive HTML report: a folder that opens from disk (index.html) in Edge/Chrome/Safari.
// Plans with clickable pins, photos, a 360 viewer and video playback. No server needed.
// 360 images ship as small script files (base64) because browsers block WebGL from reading
// local image files; photos and videos load as normal files.
import { byIndex, getFileBlob } from './db.js';
import { crc32Blob, crc32Bytes, buildZip } from './zip.js';
import { openPdf, renderPdfPageImage, releaseCanvas } from './plansource.js';
import { pinLabel, comparePins, PIN_STYLE } from './viewer.js';

const PART_LIMIT = 500 * 1024 * 1024;
const PHOTO_MAX = 2000;
const PANO_MAX_W = 8192;

function safe(s) { return (s || '').replace(/[^\w\- ]+/g, '').trim().replace(/\s+/g, '_').slice(0, 60); }

function canvas(w, h) { const c = document.createElement('canvas'); c.width = Math.max(1, Math.round(w)); c.height = Math.max(1, Math.round(h)); return c; }
const toBlob = (c, q) => new Promise((res, rej) => c.toBlob(b => (b ? res(b) : rej(new Error('encode failed'))), 'image/jpeg', q));

async function downscaleBlob(blob, maxW, maxH, q = 0.82) {
  const bmp = await createImageBitmap(blob);
  const s = Math.min(1, maxW / bmp.width, maxH / bmp.height);
  if (s >= 1 && blob.type === 'image/jpeg') { const r = { blob, w: bmp.width, h: bmp.height }; bmp.close && bmp.close(); return r; }
  const c = canvas(bmp.width * s, bmp.height * s);
  c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height);
  const out = { blob: await toBlob(c, q), w: c.width, h: c.height };
  bmp.close && bmp.close(); releaseCanvas(c);
  return out;
}

function dataUrl(blob) {
  return new Promise((res, rej) => { const r = new FileReader(); r.onload = () => res(r.result); r.onerror = () => rej(r.error); r.readAsDataURL(blob); });
}

function extFor(m) {
  const fromName = m.name && /\.([a-z0-9]{2,5})$/i.exec(m.name);
  if (fromName) return fromName[1].toLowerCase();
  return m.mime === 'video/mp4' ? 'mp4' : 'mov';
}

function stamp(d = new Date()) {
  const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

export async function buildHtmlReport(job, appVersion, onProgress = () => {}) {
  const sheets = (await byIndex('sheets', 'jobId', job.id)).sort((a, b) => a.order - b.order);
  const pins = (await byIndex('pins', 'jobId', job.id)).filter(p => p.type !== 'C').sort(comparePins);
  const media = await byIndex('media', 'jobId', job.id);
  const mediaByPin = new Map();
  for (const m of media) { if (!mediaByPin.has(m.pinId)) mediaByPin.set(m.pinId, []); mediaByPin.get(m.pinId).push(m); }
  for (const l of mediaByPin.values()) l.sort((a, b) => a.order - b.order);

  const files = []; // { path, blob }
  const usedSheets = sheets.filter(s => pins.some(p => p.sheetId === s.id));

  // Plans: one high-resolution image per sheet
  const sheetData = [];
  for (const [i, s] of usedSheets.entries()) {
    onProgress(`Plan ${i + 1} of ${usedSheets.length}: ${s.name}`, null);
    let blob, imgW, imgH;
    if (s.kind === 'pdf') {
      const doc = await openPdf(await getFileBlob(s.sourceFileId), s.sourceFileId);
      const r = await renderPdfPageImage(doc, s.pageIndex, { maxArea: 15_500_000, maxSide: 8192, quality: 0.85 });
      blob = r.blob; imgW = r.pxWidth; imgH = r.pxHeight;
    } else {
      const r = await downscaleBlob(await getFileBlob(s.sourceFileId), 8192, 8192, 0.85);
      blob = r.blob; imgW = r.w; imgH = r.h;
    }
    const path = `plans/sheet${i + 1}.jpg`;
    files.push({ path, blob });
    sheetData.push({ id: s.id, name: s.name, img: path, w: s.width, h: s.height, imgW, imgH });
  }

  // Media
  const total = media.length;
  let done = 0;
  const pinData = [];
  for (const p of pins) {
    if (!usedSheets.some(s => s.id === p.sheetId)) continue;
    const label = pinLabel(p);
    const list = mediaByPin.get(p.id) || [];
    const items = [];
    for (const [k, m] of list.entries()) {
      done++;
      onProgress(`Media ${done} of ${total} (${label})`, done / Math.max(1, total));
      const id = p.type === 'S' ? `${label}-${k + 1}` : label;
      const blob = await getFileBlob(m.fileId);
      if (!blob) continue;
      try {
        if (m.kind === 'photo') {
          const r = await downscaleBlob(blob, PHOTO_MAX, PHOTO_MAX, 0.8);
          const path = `photos/${id}.jpg`;
          files.push({ path, blob: r.blob });
          items.push({ id, kind: 'photo', src: path, caption: m.caption || '', w: r.w, h: r.h });
        } else if (m.kind === 'pano') {
          const r = await downscaleBlob(blob, PANO_MAX_W, PANO_MAX_W / 2, 0.85);
          const url = await dataUrl(r.blob);
          const js = new Blob([`window.__pano(${JSON.stringify(id)},"`, url, '");\n'], { type: 'text/javascript' });
          const path = `pano/${id}.js`;
          files.push({ path, blob: js });
          // also a flat preview image for the panel
          const prev = await downscaleBlob(r.blob, 1200, 600, 0.8);
          files.push({ path: `pano/${id}_preview.jpg`, blob: prev.blob });
          items.push({ id, kind: 'pano', src: path, preview: `pano/${id}_preview.jpg`, caption: m.caption || '' });
        } else {
          const path = `video/${id}.${extFor(m)}`;
          files.push({ path, blob });
          items.push({ id, kind: 'video', src: path, caption: m.caption || '', duration: m.duration || null, mime: m.mime || '' });
        }
      } catch (e) {
        console.warn('media skipped', id, e);
      }
    }
    pinData.push({
      label, type: p.type, sheet: p.sheetId, x: p.x, y: p.y, dir: p.dir,
      fields: job.fields.map(f => ({ label: f.label, value: p.fields[f.key] === true ? 'Yes' : (p.fields[f.key] ?? '') }))
        .filter(f => f.value !== '' && f.value !== false && f.value != null).map(f => ({ label: f.label, value: String(f.value) })),
      notes: p.notes || '', media: items,
    });
  }

  const data = {
    title: job.reportTitle || 'Site Photo Documentation', job: job.name, site: job.site || '', address: job.address || '',
    projectNo: job.projectNo || '', preparedBy: job.preparedBy || '', surveyDates: job.surveyDates || '',
    generated: new Date().toLocaleString(), appVersion,
    fieldNames: job.fields.map(f => f.label),
    styles: Object.fromEntries(Object.entries(PIN_STYLE).map(([k, v]) => [k, { color: v.color, label: v.label }])),
    sheets: sheetData, pins: pinData,
  };
  files.push({ path: 'data.js', blob: new Blob(['window.REPORT = ', JSON.stringify(data), ';\n'], { type: 'text/javascript' }) });

  // Viewer page with the 360 library inlined
  onProgress('Writing viewer…', null);
  const [pjs, pcss] = await Promise.all([
    fetch(new URL('../vendor/pannellum/pannellum.js', import.meta.url)).then(r => r.text()),
    fetch(new URL('../vendor/pannellum/pannellum.css', import.meta.url)).then(r => r.text()),
  ]);
  files.push({ path: 'index.html', blob: new Blob([viewerHtml(data.title + ' · ' + data.job, pjs, pcss)], { type: 'text/html' }) });
  files.push({ path: 'README.txt', blob: new Blob([[
    `${data.title} — ${data.job}`, `Generated ${data.generated}`, '',
    'To view: unzip ALL parts into the SAME folder, then double-click index.html (Edge or Chrome).',
    'Do not open index.html from inside the ZIP or from a SharePoint/OneDrive web preview; it must be on your computer.',
    'Photos are reduced to 2000 px. Full-size originals are in the job export.',
  ].join('\r\n')], { type: 'text/plain' }) });

  // Checksums and parts. Small files first so part 1 always opens.
  const order = f => (f.path === 'index.html' || f.path === 'data.js' || f.path === 'README.txt' ? 0 : f.path.startsWith('plans/') ? 1 : 2);
  files.sort((a, b) => order(a) - order(b));
  const totalBytes = files.reduce((s, f) => s + f.blob.size, 0);
  let crcDone = 0;
  for (const [i, f] of files.entries()) {
    f.crc = await crc32Blob(f.blob, n => { crcDone += n; onProgress(`Packing ${i + 1} of ${files.length}…`, crcDone / totalBytes); });
  }
  const parts = [[]];
  let size = 0;
  for (const f of files) {
    if (size > 0 && size + f.blob.size > PART_LIMIT) { parts.push([]); size = 0; }
    parts[parts.length - 1].push(f); size += f.blob.size;
  }
  const folder = `${[safe(job.projectNo), safe(job.name)].filter(Boolean).join('_') || 'Site_Photo'}_HTML_Report_${stamp()}`;
  const out = parts.map((list, i) => new File([buildZip(list.map(f => ({ name: `${folder}/${f.path}`, blob: f.blob, crc: f.crc })))],
    parts.length > 1 ? `${folder}_part${i + 1}of${parts.length}.zip` : `${folder}.zip`, { type: 'application/zip' }));
  return { parts: out, summary: { files: files.length, bytes: totalBytes, folder } };
}

function viewerHtml(title, pannellumJs, pannellumCss) {
  const esc = s => s.replace(/</g, '&lt;');
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title>
<style>${pannellumCss}</style>
<style>${VIEWER_CSS}</style>
</head><body>
<div id="app"><div class="msg">Loading… If this message stays, make sure all ZIP parts were unzipped into the same folder and that data.js sits next to index.html.</div></div>
<script>${pannellumJs.replace(/<\/script/gi, '<\\/script')}</script>
<script src="data.js"></script>
<script>${VIEWER_JS}</script>
</body></html>`;
}

const VIEWER_CSS = `
*{box-sizing:border-box}html,body{margin:0;height:100%;font-family:-apple-system,"Segoe UI",system-ui,sans-serif;color:#1f2328}
#app{height:100%;display:flex;flex-direction:column}
.msg{padding:40px;text-align:center;color:#59636e}
header{display:flex;align-items:center;gap:14px;padding:10px 16px;border-bottom:1px solid #d1d9e0;flex-wrap:wrap}
header h1{font-size:18px;margin:0}header .meta{color:#59636e;font-size:13px}
.tabs{display:flex;gap:6px;padding:8px 16px;border-bottom:1px solid #d1d9e0;flex-wrap:wrap;align-items:center}
.tab{border:1px solid #d1d9e0;background:#f6f8fa;border-radius:8px;padding:6px 12px;cursor:pointer;font-size:14px}
.tab.on{background:#fff;border-color:#1f6feb;color:#1f6feb;font-weight:600}
.body{flex:1;display:flex;min-height:0}
.plan{flex:1;position:relative;overflow:hidden;background:#e9ecef;cursor:grab}
.plan.drag{cursor:grabbing}
.stage{position:absolute;left:0;top:0;transform-origin:0 0}
.stage img{display:block;user-select:none;-webkit-user-drag:none;background:#fff}
.pin{position:absolute;transform:translate(-50%,-50%) scale(var(--inv));cursor:pointer;white-space:nowrap}
.pin .dot{width:22px;height:22px;border:2px solid #fff;display:flex;align-items:center;justify-content:center;color:#fff;font:600 11px sans-serif;box-shadow:0 1px 3px rgba(0,0,0,.4)}
.pin.S .dot{border-radius:50%}.pin.R .dot{transform:rotate(45deg);border-radius:3px}.pin.R .dot span{transform:rotate(-45deg)}.pin.V .dot{border-radius:4px}
.pin .lbl{position:absolute;left:26px;top:50%;transform:translateY(-50%);background:rgba(255,255,255,.93);border:1px solid;padding:1px 5px;font:600 12px sans-serif;color:#111}
.pin.sel .dot{border-color:#ffd33d;border-width:3px}.pin.dim{opacity:.18}
.pin svg{position:absolute;left:-29px;top:-29px;pointer-events:none}
.side{width:min(460px,45vw);border-left:1px solid #d1d9e0;display:flex;flex-direction:column;min-height:0}
.side .head{padding:10px 14px;border-bottom:1px solid #d1d9e0;display:flex;gap:8px;align-items:center;flex-wrap:wrap}
.side .scroll{overflow:auto;padding:12px 14px;flex:1}
.btn{border:1px solid #d1d9e0;background:#fff;border-radius:8px;padding:6px 12px;cursor:pointer;font-size:14px}
.btn.on{border-color:#1f6feb;color:#1f6feb}
select,input{font:inherit;font-size:14px;padding:5px 8px;border:1px solid #d1d9e0;border-radius:6px}
.filters{display:grid;grid-template-columns:1fr 1fr;gap:6px;margin-bottom:10px}
.row{display:flex;gap:10px;align-items:center;padding:8px 4px;border-bottom:1px solid #eaeef2;cursor:pointer}
.row:hover{background:#f6f8fa}
.chip{color:#fff;font:700 12px sans-serif;padding:3px 7px;border-radius:6px;flex:none}
.small{font-size:12.5px;color:#59636e}
.pid{font-size:24px;font-weight:700}
.fields{display:grid;grid-template-columns:auto 1fr;gap:4px 12px;margin:10px 0;font-size:14px}
.fields dt{color:#59636e}.fields dd{margin:0;font-weight:600}
.notes{white-space:pre-wrap;background:#f6f8fa;border-radius:8px;padding:8px 10px;font-size:14px;margin:8px 0}
.grid{display:grid;grid-template-columns:1fr 1fr;gap:8px}
.grid figure{margin:0;cursor:zoom-in}.grid img{width:100%;aspect-ratio:4/3;object-fit:cover;border-radius:6px;background:#eee}
figcaption{font-size:12px;color:#59636e}figcaption b{color:#1f2328}
.pano{width:100%;height:320px;border-radius:8px;overflow:hidden;background:#111}
video{width:100%;border-radius:8px;background:#000}
.light{position:fixed;inset:0;background:rgba(0,0,0,.88);display:flex;flex-direction:column;align-items:center;justify-content:center;z-index:50}
.light img{max-width:94vw;max-height:84vh}.light .cap{color:#fff;margin-top:10px;font-size:14px}
.light .x{position:absolute;top:12px;right:18px;color:#fff;font-size:28px;cursor:pointer;background:none;border:0}
.light .nav{position:absolute;top:50%;color:#fff;font-size:42px;cursor:pointer;background:none;border:0;padding:20px}
.warn{background:#fff8c5;border:1px solid #d4a72c66;border-radius:8px;padding:8px 10px;font-size:13px;margin:8px 0}
`;

const VIEWER_JS = String.raw`
(function () {
  var R = window.REPORT;
  var app = document.getElementById('app');
  if (!R) return;
  function h(tag, attrs) {
    var el = document.createElement(tag), i;
    attrs = attrs || {};
    for (var k in attrs) {
      var v = attrs[k];
      if (v == null || v === false) continue;
      if (k.slice(0, 2) === 'on') el.addEventListener(k.slice(2), v);
      else if (k === 'class') el.className = v;
      else if (k === 'html') el.innerHTML = v;
      else el.setAttribute(k, v);
    }
    for (i = 2; i < arguments.length; i++) {
      var c = arguments[i];
      if (c == null || c === false) continue;
      if (Array.isArray(c)) { var flat = [].concat.apply([], c); flat.forEach(function (x) { if (x != null && x !== false) el.append(x instanceof Node ? x : document.createTextNode(String(x))); }); }
      else el.append(c instanceof Node ? c : document.createTextNode(String(c)));
    }
    return el;
  }
  var state = { sheet: R.sheets[0] && R.sheets[0].id, sel: null, filters: {}, q: '', view: 'list' };
  var z = 1, tx = 0, ty = 0, stage, planEl, pinEls = {};
  var sideScroll, sideHead;

  var meta = [R.site, R.projectNo, R.preparedBy, R.surveyDates].filter(Boolean).join(' · ');
  var tabs = h('div', { class: 'tabs' });
  planEl = h('div', { class: 'plan' });
  sideHead = h('div', { class: 'head' });
  sideScroll = h('div', { class: 'scroll' });
  app.replaceChildren(
    h('header', {}, h('h1', {}, R.title + ' — ' + R.job), h('span', { class: 'meta' }, meta), h('span', { class: 'meta', style: 'margin-left:auto' }, 'Generated ' + R.generated)),
    tabs,
    h('div', { class: 'body' }, planEl, h('aside', { class: 'side' }, sideHead, sideScroll)));

  function color(t) { return R.styles[t].color; }
  function sheetName(id) { var s = R.sheets.filter(function (x) { return x.id === id; })[0]; return s ? s.name : ''; }

  function renderTabs() {
    tabs.replaceChildren.apply(tabs, R.sheets.map(function (s) {
      var n = R.pins.filter(function (p) { return p.sheet === s.id; }).length;
      return h('button', { class: 'tab' + (s.id === state.sheet ? ' on' : ''), onclick: function () { state.sheet = s.id; renderPlan(); renderTabs(); } }, s.name + ' (' + n + ')');
    }).concat([h('span', { class: 'small', style: 'margin-left:8px' }, 'Scroll or pinch to zoom, drag to pan, click a pin.')]));
  }

  function matches(p) {
    for (var k in state.filters) {
      var v = state.filters[k];
      if (!v) continue;
      if (k === '__type') { if (p.type !== v) return false; continue; }
      var f = p.fields.filter(function (x) { return x.label === k; })[0];
      if (!f || f.value !== v) return false;
    }
    if (state.q) {
      var t = (p.label + ' ' + p.notes + ' ' + p.fields.map(function (f) { return f.value; }).join(' ')).toLowerCase();
      if (t.indexOf(state.q.toLowerCase()) < 0) return false;
    }
    return true;
  }

  function applyTransform() {
    stage.style.transform = 'translate(' + tx + 'px,' + ty + 'px) scale(' + z + ')';
    stage.style.setProperty('--inv', String(1 / z));
  }

  function renderPlan() {
    var s = R.sheets.filter(function (x) { return x.id === state.sheet; })[0];
    planEl.replaceChildren();
    if (!s) return;
    stage = h('div', { class: 'stage' });
    var img = h('img', { src: s.img, width: s.imgW, height: s.imgH, alt: s.name });
    stage.append(img);
    pinEls = {};
    var k = s.imgW / s.w;
    R.pins.filter(function (p) { return p.sheet === s.id; }).forEach(function (p) {
      var n = p.media.length;
      var el = h('div', { class: 'pin ' + p.type + (state.sel === p.label ? ' sel' : '') + (matches(p) ? '' : ' dim'), style: 'left:' + (p.x * k) + 'px;top:' + (p.y * k) + 'px', title: p.label,
        onclick: function (e) { e.stopPropagation(); select(p.label); } });
      if (p.dir != null) el.append(h('div', { html: '<svg width="80" height="80" viewBox="-40 -40 80 80"><path d="M0 0 L' + (34 * Math.cos((p.dir - 114) * Math.PI / 180)) + ' ' + (34 * Math.sin((p.dir - 114) * Math.PI / 180)) + ' A34 34 0 0 1 ' + (34 * Math.cos((p.dir - 66) * Math.PI / 180)) + ' ' + (34 * Math.sin((p.dir - 66) * Math.PI / 180)) + ' Z" fill="' + color(p.type) + '55" stroke="' + color(p.type) + '"/></svg>' }).firstChild);
      el.append(h('div', { class: 'dot', style: 'background:' + color(p.type) }, h('span', {}, p.type === 'S' ? String(n) : '')),
        h('div', { class: 'lbl', style: 'border-color:' + color(p.type) }, p.label));
      pinEls[p.label] = el;
      stage.append(el);
    });
    planEl.append(stage);
    var fit = function () {
      var r = planEl.getBoundingClientRect();
      z = Math.min((r.width - 20) / s.imgW, (r.height - 20) / s.imgH);
      tx = (r.width - s.imgW * z) / 2; ty = (r.height - s.imgH * z) / 2; applyTransform();
    };
    fit();
    planEl.ondblclick = fit;
  }

  // pan & zoom
  (function () {
    var drag = null, pts = {};
    planEl.addEventListener('wheel', function (e) {
      e.preventDefault();
      var r = planEl.getBoundingClientRect(), mx = e.clientX - r.left, my = e.clientY - r.top;
      var f = Math.exp(-e.deltaY * 0.0015), nz = Math.max(0.02, Math.min(8, z * f));
      tx = mx - (mx - tx) * nz / z; ty = my - (my - ty) * nz / z; z = nz; applyTransform();
    }, { passive: false });
    planEl.addEventListener('pointerdown', function (e) {
      if (e.target.closest('.pin')) return;
      pts[e.pointerId] = { x: e.clientX, y: e.clientY };
      planEl.setPointerCapture(e.pointerId);
      drag = { x: e.clientX, y: e.clientY, tx: tx, ty: ty }; planEl.classList.add('drag');
    });
    planEl.addEventListener('pointermove', function (e) {
      if (!pts[e.pointerId]) return;
      var prev = pts[e.pointerId]; pts[e.pointerId] = { x: e.clientX, y: e.clientY };
      var ids = Object.keys(pts);
      if (ids.length === 2) {
        var a = pts[ids[0]], b = pts[ids[1]], pa = ids[0] == e.pointerId ? prev : a, pb = ids[1] == e.pointerId ? prev : b;
        var d1 = Math.hypot(pa.x - pb.x, pa.y - pb.y), d2 = Math.hypot(a.x - b.x, a.y - b.y);
        var r = planEl.getBoundingClientRect(), mx = (a.x + b.x) / 2 - r.left, my = (a.y + b.y) / 2 - r.top;
        var nz = Math.max(0.02, Math.min(8, z * d2 / (d1 || d2)));
        tx = mx - (mx - tx) * nz / z; ty = my - (my - ty) * nz / z; z = nz; applyTransform(); return;
      }
      if (drag) { tx = drag.tx + e.clientX - drag.x; ty = drag.ty + e.clientY - drag.y; applyTransform(); }
    });
    function up(e) { delete pts[e.pointerId]; if (!Object.keys(pts).length) { drag = null; planEl.classList.remove('drag'); } }
    planEl.addEventListener('pointerup', up); planEl.addEventListener('pointercancel', up);
  })();

  function chip(p) { return h('span', { class: 'chip', style: 'background:' + color(p.type) }, p.label); }

  function renderList() {
    state.view = 'list';
    destroyPano();
    var fieldOpts = {};
    R.pins.forEach(function (p) { p.fields.forEach(function (f) { (fieldOpts[f.label] = fieldOpts[f.label] || {})[f.value] = 1; }); });
    var mkSel = function (key, label, values) {
      return h('select', { onchange: function (e) { state.filters[key] = e.target.value; renderPlan(); renderList(); } },
        h('option', { value: '' }, label + ': all'),
        values.map(function (v) { var o = h('option', { value: v }, v); if (state.filters[key] === v) o.selected = true; return o; }));
    };
    var filters = h('div', { class: 'filters' },
      mkSel('__type', 'Type', ['S', 'R', 'V']),
      R.fieldNames.filter(function (n) { return fieldOpts[n]; }).map(function (n) { return mkSel(n, n, Object.keys(fieldOpts[n]).sort()); }));
    var q = h('input', { type: 'search', placeholder: 'Search IDs, fields, notes', value: state.q, style: 'width:100%;margin-bottom:10px',
      oninput: function (e) { state.q = e.target.value; renderPlan(); drawRows(); } });
    var rows = h('div');
    function drawRows() {
      var list = R.pins.filter(matches);
      rows.replaceChildren.apply(rows, [h('div', { class: 'small', style: 'margin-bottom:6px' }, list.length + ' of ' + R.pins.length + ' pins')].concat(
        list.map(function (p) {
          return h('div', { class: 'row', onclick: function () { select(p.label); } }, chip(p),
            h('div', { style: 'flex:1;min-width:0' }, h('div', {}, p.fields.map(function (f) { return f.value; }).join(' · ') || ' '),
              p.notes ? h('div', { class: 'small', style: 'white-space:nowrap;overflow:hidden;text-overflow:ellipsis' }, p.notes) : null),
            h('span', { class: 'small' }, sheetName(p.sheet)), h('span', { class: 'small' }, p.media.length + ' file(s)'));
        })));
    }
    drawRows();
    sideHead.replaceChildren(h('strong', {}, 'Pins'), h('button', { class: 'btn', style: 'margin-left:auto', onclick: function () { state.filters = {}; state.q = ''; renderPlan(); renderList(); } }, 'Clear filters'));
    sideScroll.replaceChildren(q, filters, rows);
  }

  var panoViewer = null;
  function destroyPano() { if (panoViewer) { try { panoViewer.destroy(); } catch (e) {} panoViewer = null; } }
  var panoWaiters = {};
  window.__pano = function (id, url) { if (panoWaiters[id]) { panoWaiters[id](url); delete panoWaiters[id]; } };
  function loadPano(item, el) {
    el.replaceChildren(h('div', { class: 'small', style: 'color:#fff;padding:20px' }, 'Loading 360 view…'));
    panoWaiters[item.id] = function (url) {
      el.replaceChildren();
      destroyPano();
      panoViewer = pannellum.viewer(el, { type: 'equirectangular', panorama: url, autoLoad: true, hfov: 100, showFullscreenCtrl: true });
    };
    var s = document.createElement('script');
    s.src = item.src;
    s.onerror = function () { el.replaceChildren(h('div', { class: 'warn' }, 'Could not load ' + item.src + '. Make sure all ZIP parts were unzipped into the same folder.')); };
    document.body.append(s);
  }

  function select(label) {
    var p = R.pins.filter(function (x) { return x.label === label; })[0];
    if (!p) return;
    state.sel = label; state.view = 'pin';
    if (p.sheet !== state.sheet) { state.sheet = p.sheet; renderTabs(); renderPlan(); }
    Object.keys(pinEls).forEach(function (k) { pinEls[k].classList.toggle('sel', k === label); });
    destroyPano();
    var idx = R.pins.indexOf(p);
    sideHead.replaceChildren(
      h('button', { class: 'btn', onclick: function () { state.sel = null; renderPlan(); renderList(); } }, '‹ All pins'),
      h('button', { class: 'btn', disabled: idx <= 0 ? '' : null, onclick: function () { select(R.pins[idx - 1].label); } }, '‹ Prev'),
      h('button', { class: 'btn', disabled: idx >= R.pins.length - 1 ? '' : null, onclick: function () { select(R.pins[idx + 1].label); } }, 'Next ›'));
    var body = [h('div', { class: 'pid', style: 'color:' + color(p.type) }, p.label),
      h('div', { class: 'small' }, R.styles[p.type].label + ' pin · ' + sheetName(p.sheet) + (p.dir != null ? ' · facing ' + p.dir + '° from plan top' : ''))];
    if (p.fields.length) body.push(h('dl', { class: 'fields' }, p.fields.map(function (f) { return [h('dt', {}, f.label), h('dd', {}, f.value)]; })));
    if (p.notes) body.push(h('div', { class: 'notes' }, p.notes));
    if (!p.media.length) body.push(h('div', { class: 'small' }, 'No files attached.'));
    if (p.type === 'S' && p.media.length) {
      body.push(h('div', { class: 'grid' }, p.media.map(function (m, i) {
        return h('figure', { onclick: function () { lightbox(p, i); } }, h('img', { src: m.src, loading: 'lazy', alt: m.id }),
          h('figcaption', {}, h('b', {}, m.id), m.caption ? ' — ' + m.caption : ''));
      })));
    }
    p.media.filter(function (m) { return m.kind === 'pano'; }).forEach(function (m) {
      var el = h('div', { class: 'pano' });
      body.push(el, h('div', { class: 'small' }, m.id + (m.caption ? ' — ' + m.caption : '') + ' · drag to look around, scroll to zoom'));
      setTimeout(function () { loadPano(m, el); }, 0);
    });
    p.media.filter(function (m) { return m.kind === 'video'; }).forEach(function (m) {
      var v = h('video', { src: m.src, controls: '', preload: 'metadata', playsinline: '' });
      var warn = h('div', { class: 'warn', style: 'display:none' }, 'This browser cannot play this video format. Open the file directly: ' + m.src);
      v.addEventListener('error', function () { warn.style.display = ''; });
      body.push(v, h('div', { class: 'small' }, m.id + (m.caption ? ' — ' + m.caption : '')), warn);
    });
    sideScroll.replaceChildren.apply(sideScroll, body);
    sideScroll.scrollTop = 0;
  }

  function lightbox(p, i) {
    var photos = p.media.filter(function (m) { return m.kind === 'photo'; });
    var box = h('div', { class: 'light' });
    function show() {
      var m = photos[i];
      box.replaceChildren(h('img', { src: m.src, alt: m.id }), h('div', { class: 'cap' }, m.id + (m.caption ? ' — ' + m.caption : '') + '   (' + (i + 1) + ' of ' + photos.length + ')'),
        h('button', { class: 'x', onclick: close }, '✕'),
        i > 0 ? h('button', { class: 'nav', style: 'left:10px', onclick: function (e) { e.stopPropagation(); i--; show(); } }, '‹') : null,
        i < photos.length - 1 ? h('button', { class: 'nav', style: 'right:10px', onclick: function (e) { e.stopPropagation(); i++; show(); } }, '›') : null);
    }
    function key(e) { if (e.key === 'Escape') close(); if (e.key === 'ArrowLeft' && i > 0) { i--; show(); } if (e.key === 'ArrowRight' && i < photos.length - 1) { i++; show(); } }
    function close() { box.remove(); document.removeEventListener('keydown', key); }
    box.addEventListener('click', function (e) { if (e.target === box) close(); });
    document.addEventListener('keydown', key);
    show(); document.body.append(box);
  }

  renderTabs(); renderPlan(); renderList();
  window.addEventListener('resize', function () { renderPlan(); });
})();
`;

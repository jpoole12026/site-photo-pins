import { openDB, put, get, all, byIndex, uid, putFile, getFileBlob, deleteJob, deletePin, deleteMedia, deleteSheet, requestPersistence, storageEstimate } from './db.js';
import { h, modal, toast, progress, pickFiles, fmtDate } from './ui.js';
import { openPdf, closePdf, renderPdfPageImage, normalizeImage, PdfSource, ImageSource, bitmapFromBlob } from './plansource.js';
import { PlanViewer, PIN_STYLE, pinLabel, comparePins } from './viewer.js';
import { addMedia, isLikelyPano, fmtBytes, fmtDuration } from './media.js';
import { prepareExport, savePart, importParts, PART_LIMIT, renumberJob } from './exportjob.js';
import { buildReport, computeSections, estimatePages, REDUCTIONS } from './report.js';
import { buildHtmlReport } from './htmlreport.js';
import { generateTestJob } from './testjob.js';
import { CAM_TYPES, MODEL_FIELDS, camFieldsOf, manageModels, chooseModel, getModels, modelTitle, cameraRows, toCsv } from './cameras.js';
import { ensureTemplates, migrateFields, migrateRoomSticky, migrateIdLabels, cloneFields, editFields, manageTemplates, fieldInputs } from './fields.js';

export const APP_VERSION = '1.1.0';
const root = document.getElementById('app');

const S = {
  job: null, sheets: [], sheet: null, pins: [], media: [],
  viewer: null, source: null, mode: null, pin: null, urls: [],
};

/* ======================= Home ======================= */

async function showHome() {
  leaveJob();
  try { localStorage.removeItem('spp:lastJob'); } catch (e) { /* ignore */ }
  const jobs = (await all('jobs')).sort((a, b) => b.updated - a.updated);
  const allMedia = await all('media');
  const allPins = await all('pins');
  const est = await storageEstimate();
  let persisted = navigator.storage && navigator.storage.persisted ? await navigator.storage.persisted().catch(() => false) : false;
  if (!persisted) persisted = await requestPersistence();
  const standalone = window.matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;

  const list = jobs.length ? jobs.map(j => {
    const pins = allPins.filter(p => p.jobId === j.id);
    const media = allMedia.filter(m => m.jobId === j.id);
    const bytes = media.reduce((s, m) => s + (m.size || 0), 0);
    const count = t => pins.filter(p => p.type === t).length;
    return h('div', { class: 'job-card', onclick: () => openJob(j.id) },
      h('div', { class: 'grow' },
        h('div', { class: 'job-name' }, j.name),
        h('div', { class: 'muted' }, [j.site, j.projectNo].filter(Boolean).join(' · ') || '—'),
        h('div', { class: 'muted small' },
          `${count('S')} photo pins · ${count('R')} 360 · ${count('V')} video · ${count('C')} cameras · ${media.length} files · ${fmtBytes(bytes)}`),
        h('div', { class: 'muted small' }, 'Updated ' + fmtDate(j.updated)),
        h('div', { class: 'small ' + (j.exportedAt && j.exportedAt >= j.updated ? 'ok' : 'warn-text') },
          j.exportedAt ? (j.exportedAt >= j.updated ? 'Exported ' + fmtDate(j.exportedAt) : 'Changed since last export (' + fmtDate(j.exportedAt) + ')')
            : 'Not exported yet')),
      h('span', { class: 'chev' }, '›'));
  }) : [h('div', { class: 'empty' }, 'No jobs yet. Create one to import a floor plan.')];

  root.replaceChildren(
    h('header', { class: 'topbar' },
      h('h1', {}, 'Site Photo Pins'),
      h('div', { class: 'spacer' }),
      h('button', { class: 'btn', onclick: importFlow }, 'Import job'),
      h('button', { class: 'btn', onclick: () => manageModels() }, 'Camera models'),
      h('button', { class: 'btn', onclick: () => manageTemplates() }, 'Field templates'),
      h('button', { class: 'btn primary', onclick: newJob }, '+ New job')),
    h('main', { class: 'home' },
      h('div', { class: 'notice warn' },
        h('strong', {}, "Don't delete the Home Screen icon. "),
        'Removing it also deletes everything stored in it, including all your jobs and photos.'),
      h('div', { class: 'notice' },
        'Export each job to Files at the end of a site visit (Job → Export job). Until then, everything exists only on this iPad.'),
      ...list,
      h('div', { class: 'storage muted small' },
        est ? `Storage used: ${fmtBytes(est.usage)} of ${fmtBytes(est.quota)} available to this app. ` : '',
        persisted ? 'Storage is marked persistent.' : 'Storage not marked persistent by the browser.',
        ' ', standalone ? 'Running as Home Screen app.' : 'Running in a browser tab: install to Home Screen.',
        h('br'), 'Pin ID initials on this iPad: ', h('strong', {}, getDeviceCode() || 'not set'), ' ',
        h('button', { class: 'btn sm', onclick: () => { askDeviceCode(false); showHome(); } }, getDeviceCode() ? 'Change' : 'Set'),
        h('br'), `Version ${APP_VERSION} `,
        h('button', { class: 'btn sm', onclick: checkForUpdate }, 'Check for update'),
        h('br'), h('button', { class: 'btn sm', style: { marginTop: '8px' }, onclick: stressTestFlow }, 'Generate stress-test job…'))));
}

async function newJob() {
  const tpls = await ensureTemplates();
  const v = { name: '', site: '', address: '', projectNo: '', preparedBy: '', surveyDates: new Date().toLocaleDateString(), tpl: tpls[0].id };
  const inp = (k, label, ph) => h('label', { class: 'field' }, h('span', {}, label),
    h('input', { type: 'text', value: v[k], placeholder: ph || '', oninput: e => { v[k] = e.target.value; } }));
  const body = h('div', {},
    inp('name', 'Job name *', 'e.g. Building 100 condition assessment'),
    inp('site', 'Site name'), inp('address', 'Site address'), inp('projectNo', 'Project / job number'),
    inp('preparedBy', 'Prepared by'), inp('surveyDates', 'Survey date(s)'),
    h('label', { class: 'field' }, h('span', {}, 'Pin field template'),
      h('select', { onchange: e => { v.tpl = e.target.value; } }, ...tpls.map(t => h('option', { value: t.id }, t.name)))));
  modal('New job', body, [
    { label: 'Cancel', onClick: c => c() },
    { label: 'Create', primary: true, onClick: async close => {
      if (!v.name.trim()) { toast('Job name is required'); return; }
      const tpl = tpls.find(t => t.id === v.tpl) || tpls[0];
      const job = {
        id: uid('j_'), name: v.name.trim(), site: v.site.trim(), address: v.address.trim(), projectNo: v.projectNo.trim(),
        preparedBy: v.preparedBy.trim(), surveyDates: v.surveyDates.trim(), reportTitle: 'Site Photo Documentation',
        fields: cloneFields(tpl.fields), templateId: tpl.id, templateName: tpl.name, sticky: {}, counters: { S: 0, R: 0, V: 0 },
        fade: 1, reduction: 0.5, created: Date.now(), updated: Date.now(),
      };
      await put('jobs', job);
      requestPersistence();
      close();
      openJob(job.id);
    } },
  ]);
}

/* ======================= Job ======================= */

function leaveJob() {
  closePin();
  if (S.viewer) { S.viewer.destroy(); S.viewer = null; }
  if (S.source) { S.source.destroy(); S.source = null; }
  for (const s of S.sheets) if (s.kind === 'pdf') closePdf(s.sourceFileId);
  S.job = null; S.sheets = []; S.sheet = null; S.pins = []; S.media = []; S.mode = null;
}

async function touchJob() {
  S.job.updated = Date.now();
  await put('jobs', S.job);
}

async function openJob(jobId, sheetId) {
  leaveJob();
  const job = await get('jobs', jobId);
  if (!job) return showHome();
  S.job = job;
  try { localStorage.setItem('spp:lastJob', jobId); } catch (e) { /* ignore */ }
  S.sheets = (await byIndex('sheets', 'jobId', jobId)).sort((a, b) => a.order - b.order);
  S.pins = await byIndex('pins', 'jobId', jobId);
  S.media = await byIndex('media', 'jobId', jobId);

  const stage = h('div', { class: 'stage' });
  const panel = h('aside', { class: 'pin-panel', id: 'pin-panel' });
  const modeBar = h('div', { class: 'mode-bar', id: 'mode-bar' });
  root.replaceChildren(
    h('header', { class: 'topbar' },
      h('button', { class: 'btn', onclick: showHome }, '‹ Jobs'),
      h('h1', { class: 'job-title', onclick: editJobInfo }, job.name),
      h('div', { class: 'sheet-tabs', id: 'sheet-tabs' }),
      h('button', { class: 'btn', onclick: importPlan }, '+ Plan'),
      h('button', { class: 'btn', onclick: showPinList }, 'Pins'),
      h('button', { class: 'btn', onclick: reportFlow }, 'Report'),
      h('button', { class: 'btn', onclick: editJobInfo }, 'Job')),
    h('div', { class: 'job-body' }, stage, panel),
    modeBar,
    h('div', { class: 'toolbar', id: 'toolbar' },
      ...['S', 'R', 'V'].map(t => h('button', { class: 'tool tool-' + t, 'data-type': t, onclick: () => setMode(S.mode === t ? null : t) },
        h('span', { class: 'swatch', style: { background: PIN_STYLE[t].color } }), '+ ' + PIN_STYLE[t].label + ' pin')),
      h('button', { class: 'tool tool-C', 'data-type': 'C', onclick: startCamera },
        h('span', { class: 'swatch', style: { background: PIN_STYLE.C.color } }), '+ Camera'),
      h('div', { class: 'tool-sep' }),
      h('button', { class: 'tool', onclick: () => S.viewer && S.viewer.fit() }, 'Fit'),
      h('label', { class: 'fade' }, 'Plan',
        h('input', { type: 'range', min: 0.2, max: 1, step: 0.05, value: job.fade ?? 1, oninput: e => {
          S.job.fade = +e.target.value; S.viewer && S.viewer.setFade(S.job.fade);
        }, onchange: () => touchJob() }))));

  S.viewer = new PlanViewer(stage, {
    onTap: (pt, inside) => {
      if (S.mode && inside) createPin(S.mode, pt);
      else if (S.mode && !inside) toast('Tap inside the plan to place the pin');
      else closePin();
    },
    onPinTap: pin => openPin(pin),
    onPinMoved: async pin => { pin.updated = Date.now(); await put('pins', pin); touchJob(); },
  });
  S.viewer.setFade(job.fade ?? 1);
  renderTabs();
  updateMode();
  const target = S.sheets.find(s => s.id === sheetId) || S.sheets[0];
  if (target) await showSheet(target);
  else stage.append(h('div', { class: 'empty-stage' }, h('p', {}, 'No floor plan yet.'),
    h('button', { class: 'btn primary', onclick: importPlan }, 'Import a plan (PDF or image)')));
}

function renderTabs() {
  const el = document.getElementById('sheet-tabs');
  if (!el) return;
  el.replaceChildren(...S.sheets.map(s => h('button', {
    class: 'tab' + (S.sheet && s.id === S.sheet.id ? ' active' : ''),
    onclick: () => (S.sheet && s.id === S.sheet.id) ? sheetMenu(s) : showSheet(s),
  }, s.name, S.sheet && s.id === S.sheet.id ? ' ▾' : '')));
}

async function showSheet(sheet) {
  closePin();
  const stage = document.querySelector('.stage');
  stage.querySelector('.empty-stage')?.remove();
  const loading = h('div', { class: 'loading' }, 'Loading plan…');
  stage.append(loading);
  try {
    let src;
    if (sheet.kind === 'pdf') {
      const [doc, ov] = await Promise.all([
        openPdf(await getFileBlob(sheet.sourceFileId), sheet.sourceFileId),
        getFileBlob(sheet.overviewFileId).then(bitmapFromBlob),
      ]);
      src = new PdfSource(sheet.width, sheet.height, ov, doc, sheet.pageIndex);
    } else {
      const bmp = await bitmapFromBlob(await getFileBlob(sheet.sourceFileId));
      src = new ImageSource(sheet.width, sheet.height, bmp);
    }
    if (S.source) S.source.destroy();
    S.source = src;
    S.sheet = sheet;
    S.viewer.setSource(src);
    refreshPins();
    renderTabs();
  } catch (e) {
    console.error(e);
    toast('Could not load this plan: ' + e.message, 5000);
  } finally {
    loading.remove();
  }
}

function mediaCounts() {
  const c = {};
  for (const m of S.media) c[m.pinId] = (c[m.pinId] || 0) + 1;
  return c;
}

function refreshPins() {
  if (!S.viewer || !S.sheet) return;
  S.viewer.setPins(S.pins.filter(p => p.sheetId === S.sheet.id), mediaCounts());
  S.viewer.setSelected(S.pin ? S.pin.id : null);
}

function setMode(t) {
  if (t && !S.sheet) { toast('Import a plan first'); return; }
  S.mode = t;
  updateMode();
}

function updateMode() {
  document.querySelectorAll('.tool[data-type]').forEach(b => b.classList.toggle('active', b.dataset.type === S.mode));
  const bar = document.getElementById('mode-bar');
  if (!bar) return;
  if (S.mode) {
    const what = S.mode === 'C' && S.placeModel ? `${CAM_TYPES[S.placeModel.type].short} camera: ${S.placeModel.model}` : `${PIN_STYLE[S.mode].label} pin`;
    bar.replaceChildren(h('span', {}, `Tap the plan to place: ${what}`),
      h('button', { class: 'btn sm', onclick: () => setMode(null) }, 'Cancel'));
    bar.classList.add('show');
  } else bar.classList.remove('show');
}

function getDeviceCode() {
  try { return localStorage.getItem('spp:deviceCode') || ''; } catch (e) { return ''; }
}

function askDeviceCode(required) {
  const cur = getDeviceCode();
  const v = prompt((required ? 'Before placing pins, enter your initials (1–4 letters or numbers).\n\n' : '') +
    'Your initials go into every new pin ID on this iPad, for example S-JP-001, so pins from different people never share an ID.', cur);
  if (v == null) return cur || null;
  const code = v.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 4);
  if (!code) { toast('Initials must be letters or numbers'); return cur || null; }
  try { localStorage.setItem('spp:deviceCode', code); } catch (e) { /* ignore */ }
  put('settings', { key: 'deviceCode', value: code });
  return code;
}

async function createPin(type, pt) {
  const job = S.job;
  let code = getDeviceCode();
  if (!code) code = askDeviceCode(true);
  if (!code) { toast('Pin not placed: initials are needed'); setMode(null); return; }
  const num = Math.max(0, ...S.pins.filter(p => p.type === type && (p.code || '') === code).map(p => p.num)) + 1;
  const fields = {};
  const isCam = type === 'C';
  const defs = isCam ? camFieldsOf(job) : job.fields;
  const sticky = isCam ? (job.camSticky = job.camSticky || {}) : job.sticky;
  for (const f of defs) if (f.sticky && sticky[f.key] != null && sticky[f.key] !== '') fields[f.key] = sticky[f.key];
  const pin = { id: uid('p_'), jobId: job.id, sheetId: S.sheet.id, type, code, num,
    x: pt.x, y: pt.y, dir: null, fields, notes: '', created: Date.now(), updated: Date.now() };
  if (isCam) {
    const m = S.placeModel;
    pin.camType = m.type; pin.modelId = m.id; pin.model = JSON.parse(JSON.stringify(m)); pin.mountAcc = '';
    if (m.type !== '360') pin.dir = 0;
  }
  await put('pins', pin);
  await touchJob();
  S.pins.push(pin);
  setMode(null);
  refreshPins();
  openPin(pin);
}

async function startCamera() {
  if (S.mode === 'C') { setMode(null); return; }
  if (!S.sheet) { toast('Import a plan first'); return; }
  const m = await chooseModel(S.lastModelId);
  if (!m) return;
  S.placeModel = m; S.lastModelId = m.id;
  setMode('C');
}

/* ======================= Pin panel ======================= */

function revokeUrls() { for (const u of S.urls) URL.revokeObjectURL(u); S.urls = []; }

function closePin() {
  S.pin = null;
  revokeUrls();
  const p = document.getElementById('pin-panel');
  if (p) { p.classList.remove('open'); p.replaceChildren(); }
  if (S.viewer) S.viewer.setSelected(null);
}

async function openPin(pin) {
  if (S.sheet && pin.sheetId !== S.sheet.id) {
    const sh = S.sheets.find(s => s.id === pin.sheetId);
    if (sh) await showSheet(sh);
  }
  S.pin = pin;
  S.viewer.setSelected(pin.id);
  renderPin();
  document.getElementById('pin-panel').classList.add('open');
}

let notesTimer = null;
async function savePin(pin) {
  pin.updated = Date.now();
  await put('pins', pin);
  touchJob();
}

function pinMedia(pin) {
  return S.media.filter(m => m.pinId === pin.id).sort((a, b) => a.order - b.order);
}

async function renderPin() {
  const pin = S.pin;
  if (!pin) return;
  if (pin.type === 'C') return renderCamera(pin);
  revokeUrls();
  const panel = document.getElementById('pin-panel');
  const st = PIN_STYLE[pin.type];
  const media = pinMedia(pin);

  const fieldEls = fieldInputs(S.job.fields, pin.fields, async (f, val) => {
    pin.fields[f.key] = val;
    if (f.sticky) { S.job.sticky[f.key] = val; }
    await savePin(pin);
  }, async (f, opt) => {
    // Add a dropdown option to this job, and to the template the job came from.
    const jf = S.job.fields.find(x => x.key === f.key);
    if (jf && !(jf.options || []).includes(opt)) jf.options = [...(jf.options || []), opt];
    const tpl = (await all('templates')).find(t => t.id === S.job.templateId || t.name === S.job.templateName);
    const tf = tpl && tpl.fields.find(x => x.key === f.key);
    if (tf && !(tf.options || []).includes(opt)) { tf.options = [...(tf.options || []), opt]; await put('templates', tpl); }
    pin.fields[f.key] = opt;
    if (f.sticky) S.job.sticky[f.key] = opt;
    await savePin(pin);
    renderPin();
    toast(`Added "${opt}" to ${f.label}` + (tf ? ' (job and template)' : ''));
  });

  const notes = h('textarea', { rows: 4, placeholder: 'Notes (tap the keyboard mic to dictate)',
    oninput: e => { pin.notes = e.target.value; clearTimeout(notesTimer); notesTimer = setTimeout(() => savePin(pin), 500); } });
  notes.value = pin.notes || '';

  const thumbs = h('div', { class: 'thumbs' });
  for (const [i, m] of media.entries()) {
    const blob = m.thumbId ? await getFileBlob(m.thumbId) : null;
    const url = blob ? URL.createObjectURL(blob) : null;
    if (url) S.urls.push(url);
    const id = mediaLabel(pin, m, i);
    thumbs.append(h('button', { class: 'thumb', onclick: () => viewMedia(pin, m) },
      url ? h('img', { src: url, alt: id }) : h('div', { class: 'noimg' }, m.kind),
      h('span', { class: 'thumb-id' }, id + (m.kind === 'video' && m.duration ? ' · ' + fmtDuration(m.duration) : '')),
      m.caption ? h('span', { class: 'thumb-cap' }, m.caption) : null));
  }

  const actions = h('div', { class: 'media-actions' });
  if (pin.type === 'S') {
    actions.append(
      h('button', { class: 'btn primary big', onclick: () => capture(pin, 'photo', { accept: 'image/*', capture: 'environment' }) }, '📷 Take photo'),
      h('button', { class: 'btn', onclick: () => capture(pin, 'photo', { accept: 'image/*', multiple: true }) }, 'From library'));
  } else if (pin.type === 'R') {
    actions.append(h('button', { class: 'btn primary', onclick: () => capture(pin, 'pano', { accept: 'image/*' }) },
      media.length ? 'Replace 360 image' : 'Import 360 image'),
      h('p', { class: 'muted small' }, 'Transfer from the Theta to Photos with the RICOH THETA app first (JPEG, not RAW).'));
  } else {
    actions.append(
      h('button', { class: 'btn primary', onclick: () => capture(pin, 'video', { accept: 'video/*', capture: 'environment' }) }, media.length ? 'Re-record' : '🎥 Record video'),
      h('button', { class: 'btn', onclick: () => capture(pin, 'video', { accept: 'video/*' }) }, 'From library'));
  }

  panel.replaceChildren(
    h('div', { class: 'panel-head', style: { borderColor: st.color } },
      h('div', {}, h('div', { class: 'pin-id', style: { color: st.color } }, pinLabel(pin)),
        h('div', { class: 'muted small' }, st.label + ' pin · ' + (S.sheets.find(s => s.id === pin.sheetId)?.name || ''))),
      h('div', { class: 'spacer' }),
      h('button', { class: 'icon-btn', 'aria-label': 'Close', onclick: closePin }, '✕')),
    h('div', { class: 'panel-body' },
      h('section', {}, h('h3', {}, pin.type === 'S' ? `Photos (${media.length})` : pin.type === 'R' ? '360 image' : 'Video'),
        actions, media.length ? thumbs : h('p', { class: 'muted small' }, 'Nothing attached yet.')),
      h('section', {}, h('h3', {}, 'Direction'), directionDial(pin)),
      h('section', {}, h('h3', {}, 'Fields'), ...(fieldEls.length ? fieldEls : [h('p', { class: 'muted small' }, 'No fields. Add them under Job → Edit pin fields.')])),
      h('section', {}, h('h3', {}, 'Notes'), notes),
      h('p', { class: 'muted small' }, 'Tip: with this pin selected, drag it on the plan to move it.'),
      h('button', { class: 'btn danger', onclick: async () => {
        const n = pinMedia(pin).length;
        if (!confirm(`Delete ${pinLabel(pin)}${n ? ` and its ${n} attached file(s)` : ''}? This cannot be undone.`)) return;
        await deletePin(pin);
        S.pins = S.pins.filter(p => p.id !== pin.id);
        S.media = S.media.filter(m => m.pinId !== pin.id);
        await touchJob();
        closePin(); refreshPins();
      } }, 'Delete pin')));
}

async function renderCamera(pin) {
  revokeUrls();
  const panel = document.getElementById('pin-panel');
  const st = PIN_STYLE.C;
  const m = pin.model || {};
  const media = pinMedia(pin);
  const camFields = camFieldsOf(S.job);
  S.job.camSticky = S.job.camSticky || {};

  const fieldEls = fieldInputs(camFields, pin.fields, async (f, val) => {
    pin.fields[f.key] = val;
    if (f.sticky) S.job.camSticky[f.key] = val;
    await savePin(pin);
  }, async (f, opt) => {
    const jf = camFields.find(x => x.key === f.key);
    if (jf && !(jf.options || []).includes(opt)) jf.options = [...(jf.options || []), opt];
    pin.fields[f.key] = opt;
    if (f.sticky) S.job.camSticky[f.key] = opt;
    await savePin(pin); renderCamera(pin);
    toast(`Added "${opt}" to ${f.label}`);
  });

  // Mounting accessory: the model's list, plus anything typed in
  const accOpts = [...(m.mountAcc || [])];
  if (pin.mountAcc && !accOpts.includes(pin.mountAcc)) accOpts.push(pin.mountAcc);
  const acc = h('select', { onchange: async e => {
    if (e.target.value === '__add__') {
      const opt = (prompt('Mounting accessory (part number and name)') || '').trim();
      if (!opt) { e.target.value = pin.mountAcc || ''; return; }
      pin.model.mountAcc = [...(pin.model.mountAcc || []), opt];
      const models = await getModels();
      const lib = models.find(x => x.id === pin.modelId);
      if (lib && !(lib.mountAcc || []).includes(opt)) { lib.mountAcc = [...(lib.mountAcc || []), opt]; await put('settings', { key: 'cameraModels', models }); }
      pin.mountAcc = opt; await savePin(pin); renderCamera(pin);
      toast('Added to this camera and to the model library');
      return;
    }
    pin.mountAcc = e.target.value; await savePin(pin);
  } }, h('option', { value: '' }, '—'), ...accOpts.map(o => h('option', { value: o, selected: pin.mountAcc === o }, o)),
    h('option', { value: '__add__' }, '+ Add new accessory…'));

  const notes = h('textarea', { rows: 3, placeholder: 'Notes (tap the keyboard mic to dictate)',
    oninput: e => { pin.notes = e.target.value; clearTimeout(notesTimer); notesTimer = setTimeout(() => savePin(pin), 500); } });
  notes.value = pin.notes || '';

  const thumbs = h('div', { class: 'thumbs' });
  for (const [i, md] of media.entries()) {
    const blob = md.thumbId ? await getFileBlob(md.thumbId) : null;
    const url = blob ? URL.createObjectURL(blob) : null;
    if (url) S.urls.push(url);
    const id = mediaLabel(pin, md, i);
    thumbs.append(h('button', { class: 'thumb', onclick: () => viewMedia(pin, md) },
      url ? h('img', { src: url, alt: id }) : h('div', { class: 'noimg' }, md.kind), h('span', { class: 'thumb-id' }, id)));
  }

  const changeModel = async () => {
    const nm = await chooseModel(pin.modelId);
    if (!nm) return;
    pin.camType = nm.type; pin.modelId = nm.id; pin.model = JSON.parse(JSON.stringify(nm));
    if (!(nm.mountAcc || []).includes(pin.mountAcc)) pin.mountAcc = '';
    if (nm.type === '360') pin.dir = null; else if (pin.dir == null) pin.dir = 0;
    await savePin(pin); refreshPins(); renderCamera(pin);
  };
  const reapply = async () => {
    const lib = (await getModels()).find(x => x.id === pin.modelId);
    if (!lib) { toast('This model is no longer in the library'); return; }
    pin.model = JSON.parse(JSON.stringify(lib)); pin.camType = lib.type;
    await savePin(pin); refreshPins(); renderCamera(pin); toast('Updated from the model library');
  };

  panel.replaceChildren(
    h('div', { class: 'panel-head', style: { borderColor: st.color } },
      h('div', {}, h('div', { class: 'pin-id', style: { color: st.color } }, pinLabel(pin)),
        h('div', { class: 'muted small' }, (CAM_TYPES[pin.camType]?.label || 'Camera') + ' · ' + (S.sheets.find(x => x.id === pin.sheetId)?.name || ''))),
      h('div', { class: 'spacer' }),
      h('button', { class: 'icon-btn', 'aria-label': 'Close', onclick: closePin }, '✕')),
    h('div', { class: 'panel-body' },
      h('section', {}, h('h3', {}, 'Camera model'),
        h('div', {}, h('strong', {}, m.model || 'No model'), m.manufacturer ? h('span', { class: 'muted' }, ' · ' + m.manufacturer) : null),
        h('dl', { class: 'spec' }, ...MODEL_FIELDS.flatMap(([k, l]) => [h('dt', {}, l), h('dd', {}, m[k] || h('em', { class: 'muted' }, 'not set'))])),
        h('div', { class: 'media-actions' },
          h('button', { class: 'btn sm', onclick: changeModel }, 'Change model'),
          h('button', { class: 'btn sm', onclick: reapply }, 'Re-apply library details'))),
      h('section', {}, h('h3', {}, 'Mounting'),
        h('label', { class: 'field' }, h('span', {}, 'Mounting accessory'), acc)),
      pin.camType === '360' ? null : h('section', {}, h('h3', {}, 'Aim direction'), directionDial(pin)),
      h('section', {}, h('h3', {}, 'Location'), ...(fieldEls.length ? fieldEls : [h('p', { class: 'muted small' }, 'No fields. Add them under Job → Edit camera fields.')])),
      h('section', {}, h('h3', {}, 'Notes'), notes),
      h('section', {}, h('h3', {}, `Site photos (${media.length}, optional)`),
        h('div', { class: 'media-actions' },
          h('button', { class: 'btn', onclick: () => capture(pin, 'photo', { accept: 'image/*', capture: 'environment' }) }, '📷 Take photo'),
          h('button', { class: 'btn', onclick: () => capture(pin, 'photo', { accept: 'image/*', multiple: true }) }, 'From library')),
        media.length ? thumbs : null),
      h('p', { class: 'muted small' }, 'Tip: with this camera selected, drag it on the plan to move it.'),
      h('button', { class: 'btn danger', onclick: async () => {
        if (!confirm(`Delete camera ${pinLabel(pin)}? Camera IDs after it are renumbered.`)) return;
        await deletePin(pin);
        S.pins = S.pins.filter(p => p.id !== pin.id);
        S.media = S.media.filter(x => x.pinId !== pin.id);
        await renumberCameras(pin.code || '');
        await touchJob();
        closePin(); refreshPins();
      } }, 'Delete camera')));
}

// Camera IDs close up immediately after a deletion (C-JP-001, 002, 003…).
async function renumberCameras(code) {
  const list = S.pins.filter(p => p.type === 'C' && (p.code || '') === code).sort((a, b) => a.num - b.num);
  for (const [i, p] of list.entries()) if (p.num !== i + 1) { p.num = i + 1; await put('pins', p); }
}

function mediaLabel(pin, m, index) {
  return pin.type === 'S' || pin.type === 'C' ? `${pinLabel(pin)}-${index + 1}` : pinLabel(pin);
}

function directionDial(pin) {
  const size = 150, c = size / 2, R = 58;
  const NS = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('viewBox', `0 0 ${size} ${size}`);
  svg.setAttribute('class', 'dial');
  const mk = (tag, attrs) => { const e = document.createElementNS(NS, tag); for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v); return e; };
  svg.append(mk('circle', { cx: c, cy: c, r: R, fill: '#f6f8fa', stroke: '#c9d1d9', 'stroke-width': 2 }));
  for (const [t, x, y] of [['plan top', c, 12]]) { const tx = mk('text', { x, y, 'text-anchor': 'middle', 'font-size': 10, fill: '#57606a' }); tx.textContent = t; svg.append(tx); }
  const arrow = mk('g', {});
  arrow.append(mk('line', { x1: c, y1: c, x2: c, y2: c - R + 8, stroke: PIN_STYLE[pin.type].color, 'stroke-width': 5, 'stroke-linecap': 'round' }));
  arrow.append(mk('path', { d: `M ${c - 10} ${c - R + 18} L ${c} ${c - R + 2} L ${c + 10} ${c - R + 18} Z`, fill: PIN_STYLE[pin.type].color }));
  svg.append(arrow, mk('circle', { cx: c, cy: c, r: 6, fill: '#24292f' }));
  const label = h('span', { class: 'muted small' });
  const update = () => {
    arrow.style.display = pin.dir == null ? 'none' : '';
    arrow.setAttribute('transform', `rotate(${pin.dir || 0} ${c} ${c})`);
    label.textContent = pin.dir == null ? 'No direction set. Drag on the dial to set the camera direction.' : `${pin.dir}° from plan top`;
  };
  const setFrom = e => {
    const r = svg.getBoundingClientRect();
    const x = e.clientX - r.left - r.width / 2, y = e.clientY - r.top - r.height / 2;
    let deg = Math.round((Math.atan2(x, -y) * 180 / Math.PI) / 5) * 5;
    if (deg < 0) deg += 360;
    pin.dir = deg % 360;
    update(); S.viewer.invalidate();
  };
  let dragging = false;
  svg.addEventListener('pointerdown', e => { dragging = true; svg.setPointerCapture(e.pointerId); setFrom(e); });
  svg.addEventListener('pointermove', e => { if (dragging) setFrom(e); });
  const end = () => { if (dragging) { dragging = false; savePin(pin); } };
  svg.addEventListener('pointerup', end);
  svg.addEventListener('pointercancel', end);
  update();
  return h('div', { class: 'dial-wrap' }, svg, h('div', {}, label,
    h('button', { class: 'btn sm', onclick: () => { pin.dir = null; update(); S.viewer.invalidate(); savePin(pin); } }, 'Clear direction')));
}

async function capture(pin, kind, opts) {
  const files = await pickFiles(opts); // must stay first: iOS only opens the picker from a tap
  if (!files.length) return;
  const existing = pinMedia(pin);
  if (kind !== 'photo' && existing.length && !confirm('Replace the existing file on this pin?')) return;
  const prog = files.length > 1 ? progress('Adding files') : null;
  try {
    if (kind !== 'photo') {
      for (const m of existing) { await deleteMedia(m); S.media = S.media.filter(x => x.id !== m.id); }
    }
    let order = existing.length ? Math.max(...existing.map(m => m.order)) + 1 : 0;
    for (const [i, f] of files.entries()) {
      prog && prog.set(`Saving ${i + 1} of ${files.length}`, i / files.length);
      const m = await addMedia(pin, f, kind, kind === 'photo' ? order++ : 0);
      S.media.push(m);
      if (kind === 'pano' && !isLikelyPano(m)) toast('This image is not 2:1. It may not be a 360 panorama.', 4000);
    }
    await touchJob();
  } catch (e) {
    console.error(e);
    toast('Could not save file: ' + e.message, 5000);
  } finally {
    prog && prog.close();
  }
  refreshPins();
  if (S.pin && S.pin.id === pin.id) renderPin();
}

async function viewMedia(pin, m) {
  const blob = await getFileBlob(m.fileId);
  if (!blob) { toast('File missing'); return; }
  const url = URL.createObjectURL(blob);
  const list = pinMedia(pin);
  const idx = list.findIndex(x => x.id === m.id);
  const id = mediaLabel(pin, m, idx);
  let viewer = null;
  let content;
  if (m.kind === 'photo') content = h('div', { class: 'photo-view' }, h('img', { src: url, alt: id }));
  else if (m.kind === 'video') content = h('video', { src: url, controls: true, playsinline: true, class: 'video-view' });
  else content = h('div', { class: 'pano-view' }, h('div', { id: 'pano-' + m.id, style: { width: '100%', height: '100%' } }));

  const cap = h('input', { type: 'text', value: m.caption || '', placeholder: 'Caption (optional)',
    onchange: async e => { m.caption = e.target.value; await put('media', m); touchJob(); } });
  const meta = h('div', { class: 'muted small' },
    [m.name, m.width && m.height ? `${m.width}×${m.height}` : '', fmtBytes(m.size), m.duration ? fmtDuration(m.duration) : '',
      m.lastModified ? 'Taken ' + fmtDate(m.lastModified) : ''].filter(Boolean).join(' · '));

  const move = async dir => {
    const j = idx + dir;
    if (j < 0 || j >= list.length) return;
    const a = list[idx], b = list[j];
    [a.order, b.order] = [b.order, a.order];
    await put('media', a); await put('media', b); touchJob();
    close(); renderPin(); refreshPins();
  };

  const buttons = [];
  if (m.kind === 'photo' && list.length > 1) {
    buttons.push({ label: '← Earlier', onClick: () => move(-1) }, { label: 'Later →', onClick: () => move(1) });
  }
  buttons.push({ label: 'Delete', danger: true, onClick: async c => {
    if (!confirm(`Delete ${id}?`)) return;
    await deleteMedia(m);
    S.media = S.media.filter(x => x.id !== m.id);
    await touchJob();
    c(); renderPin(); refreshPins();
  } }, { label: 'Done', primary: true, onClick: c => c() });

  const close = modal(id, h('div', {}, content, h('label', { class: 'field' }, h('span', {}, 'Caption'), cap), meta), buttons, {
    full: true,
    onClose: () => { if (viewer && viewer.destroy) try { viewer.destroy(); } catch (e) { /* ignore */ } URL.revokeObjectURL(url); },
  });
  if (m.kind === 'pano') {
    if (window.pannellum) {
      viewer = window.pannellum.viewer('pano-' + m.id, { type: 'equirectangular', panorama: url, autoLoad: true, showFullscreenCtrl: false, hfov: 100 });
    } else document.getElementById('pano-' + m.id).append(h('img', { src: url, style: { width: '100%' } }));
  }
}

/* ======================= Plans ======================= */

async function importPlan() {
  const files = await pickFiles({ accept: 'application/pdf,image/*' });
  if (!files.length) return;
  const file = files[0];
  if (file.type === 'application/pdf' || /\.pdf$/i.test(file.name)) return importPdf(file);
  return importImage(file);
}

async function importImage(file) {
  const prog = progress('Importing plan');
  try {
    prog.set('Reading image…');
    const img = await normalizeImage(file);
    const fid = await putFile(S.job.id, img.blob, { kind: 'plan' });
    const sheet = { id: uid('s_'), jobId: S.job.id, name: (file.name || 'Plan').replace(/\.[^.]+$/, ''), order: S.sheets.length,
      kind: 'image', sourceFileId: fid, overviewFileId: null, pageIndex: 0, width: img.width, height: img.height, created: Date.now() };
    await put('sheets', sheet);
    await touchJob();
    S.sheets.push(sheet);
    prog.close();
    await showSheet(sheet);
  } catch (e) {
    prog.close();
    console.error(e);
    toast('Import failed: ' + e.message, 5000);
  }
}

async function importPdf(file) {
  const prog = progress('Reading PDF');
  let doc;
  try {
    doc = await openPdf(file);
  } catch (e) {
    prog.close(); toast('Could not open PDF: ' + e.message, 5000); return;
  }
  const n = doc.numPages;
  const pages = [];
  for (let i = 0; i < n; i++) {
    prog.set(`Preview ${i + 1} of ${n}`, i / n);
    let url = null, w = 0, hh = 0;
    try {
      const r = await renderPdfPageImage(doc, i, { maxArea: 90_000, maxSide: 360, quality: 0.7 });
      url = URL.createObjectURL(r.blob); w = r.width; hh = r.height;
    } catch (e) { console.warn(e); }
    pages.push({ i, url, w, h: hh, sel: n === 1, name: n === 1 ? file.name.replace(/\.pdf$/i, '') : `Page ${i + 1}` });
  }
  prog.close();

  const grid = h('div', { class: 'page-grid' }, ...pages.map(p => {
    const card = h('div', { class: 'page-card' + (p.sel ? ' sel' : '') });
    const cb = h('input', { type: 'checkbox', checked: p.sel, onchange: e => { p.sel = e.target.checked; card.classList.toggle('sel', p.sel); } });
    card.append(
      h('div', { class: 'page-thumb', onclick: () => { cb.checked = !cb.checked; cb.dispatchEvent(new Event('change')); } },
        p.url ? h('img', { src: p.url }) : 'No preview'),
      h('label', { class: 'chk' }, cb, `Page ${p.i + 1}`),
      h('input', { type: 'text', value: p.name, placeholder: 'Sheet name', oninput: e => { p.name = e.target.value; } }),
      h('div', { class: 'muted small' }, p.w ? `${(p.w / 72).toFixed(1)}″ × ${(p.h / 72).toFixed(1)}″` : ''));
    return card;
  }));

  const cleanup = () => { for (const p of pages) p.url && URL.revokeObjectURL(p.url); doc.destroy(); };
  modal(`Select plan sheets (${n} page${n > 1 ? 's' : ''})`, h('div', {},
    h('p', { class: 'muted' }, 'Choose the pages you will place pins on, and name them (for example by sheet number).'), grid), [
    { label: 'Cancel', onClick: c => { c(); cleanup(); } },
    { label: 'Import selected', primary: true, onClick: async close => {
      const chosen = pages.filter(p => p.sel);
      if (!chosen.length) { toast('Select at least one page'); return; }
      close();
      const pr = progress('Importing plan sheets');
      try {
        const fid = await putFile(S.job.id, file, { kind: 'plan' });
        let first = null;
        for (const [k, p] of chosen.entries()) {
          pr.set(`Rendering ${p.name} (${k + 1} of ${chosen.length})…`, k / chosen.length);
          const ov = await renderPdfPageImage(doc, p.i);
          const ovId = await putFile(S.job.id, ov.blob, { kind: 'overview' });
          const sheet = { id: uid('s_'), jobId: S.job.id, name: p.name.trim() || `Page ${p.i + 1}`, order: S.sheets.length,
            kind: 'pdf', sourceFileId: fid, pageIndex: p.i, overviewFileId: ovId, width: ov.width, height: ov.height, created: Date.now() };
          await put('sheets', sheet);
          S.sheets.push(sheet);
          first = first || sheet;
        }
        await touchJob();
        pr.close();
        cleanup();
        await showSheet(first);
      } catch (e) {
        pr.close(); cleanup();
        console.error(e);
        toast('Import failed: ' + e.message, 6000);
        renderTabs();
      }
    } },
  ], { wide: true });
}

function sheetMenu(sheet) {
  const pins = S.pins.filter(p => p.sheetId === sheet.id).length;
  const close = modal(sheet.name, h('div', {},
    h('p', { class: 'muted' }, `${sheet.kind === 'pdf' ? `PDF page ${sheet.pageIndex + 1}` : 'Image'} · ${pins} pin(s)`),
    h('div', { class: 'stack' },
      h('button', { class: 'btn', onclick: async () => {
        const name = prompt('Sheet name', sheet.name); if (!name) return;
        sheet.name = name.trim(); await put('sheets', sheet); touchJob(); renderTabs(); close();
      } }, 'Rename sheet'),
      h('button', { class: 'btn', disabled: sheet.order === 0, onclick: async () => {
        const i = S.sheets.indexOf(sheet); if (i <= 0) return;
        [S.sheets[i - 1], S.sheets[i]] = [S.sheets[i], S.sheets[i - 1]];
        for (const [k, s] of S.sheets.entries()) { s.order = k; await put('sheets', s); }
        renderTabs(); close();
      } }, 'Move left'),
      h('button', { class: 'btn danger', onclick: async () => {
        if (!confirm(`Delete sheet "${sheet.name}"${pins ? ` and its ${pins} pin(s) with all their photos` : ''}? This cannot be undone.`)) return;
        await deleteSheet(sheet);
        S.sheets = S.sheets.filter(s => s.id !== sheet.id);
        S.pins = S.pins.filter(p => p.sheetId !== sheet.id);
        S.media = await byIndex('media', 'jobId', S.job.id);
        await touchJob();
        close();
        openJob(S.job.id);
      } }, 'Delete sheet'))), []);
}

/* ======================= Job info & pin list ======================= */

function editJobInfo() {
  const j = S.job;
  const keys = [['name', 'Job name'], ['reportTitle', 'Report title'], ['site', 'Site name'], ['address', 'Site address'],
    ['projectNo', 'Project / job number'], ['preparedBy', 'Prepared by'], ['surveyDates', 'Survey date(s)']];
  const v = Object.fromEntries(keys.map(([k]) => [k, j[k] || '']));
  const body = h('div', {},
    ...keys.map(([k, label]) => h('label', { class: 'field' }, h('span', {}, label),
      h('input', { type: 'text', value: v[k], oninput: e => { v[k] = e.target.value; } }))),
    h('div', { class: 'stack' },
      h('button', { class: 'btn primary', onclick: () => { close(); exportFlow(); } }, 'Export job (save to Files)'),
      h('button', { class: 'btn', onclick: async () => {
        const nf = await editFields(`Pin fields — ${j.name}`, j.fields);
        if (!nf) return;
        j.fields = nf; await touchJob(); if (S.pin) renderPin(); toast('Pin fields updated');
      } }, `Edit pin fields (${j.fields.length})`),
      h('button', { class: 'btn', onclick: async () => {
        const nf = await editFields(`Camera fields — ${j.name}`, camFieldsOf(j));
        if (!nf) return;
        j.camFields = nf; await touchJob(); if (S.pin) renderPin(); toast('Camera fields updated');
      } }, `Edit camera fields (${camFieldsOf(j).length})`),
      h('button', { class: 'btn danger', onclick: async () => {
        const typed = prompt(`Delete the whole job "${j.name}" with all plans, pins and photos from this iPad?\n\nType DELETE to confirm.`);
        if (typed !== 'DELETE') return;
        await deleteJob(j.id); close(); showHome();
      } }, 'Delete job')));
  const close = modal('Job details', body, [
    { label: 'Cancel', onClick: c => c() },
    { label: 'Save', primary: true, onClick: async c => {
      if (!v.name.trim()) { toast('Job name is required'); return; }
      for (const [k] of keys) j[k] = v[k].trim();
      await touchJob();
      document.querySelector('.job-title').textContent = j.name;
      c();
    } },
  ]);
}

function showPinList() {
  const counts = mediaCounts();
  const sheetName = id => S.sheets.find(s => s.id === id)?.name || '?';
  const order = { S: 0, R: 1, V: 2 };
  const pins = [...S.pins].sort(comparePins);
  const summary = p => [p.type === 'C' ? (p.model?.model || 'No model') : null,
    ...(p.type === 'C' ? camFieldsOf(S.job) : S.job.fields).map(f => p.fields[f.key])]
    .filter(v => v != null && v !== '' && v !== false).map(v => (v === true ? '✓' : v)).join(' · ');
  const body = pins.length ? h('div', { class: 'pin-list' }, ...pins.map(p => h('button', { class: 'pin-row', onclick: async () => {
    close();
    if (!S.sheet || S.sheet.id !== p.sheetId) await showSheet(S.sheets.find(s => s.id === p.sheetId));
    S.viewer.centerOn(p.x, p.y, S.viewer.scale * 1);
    openPin(p);
  } },
    h('span', { class: 'pin-chip', style: { background: PIN_STYLE[p.type].color } }, pinLabel(p)),
    h('span', { class: 'grow' }, h('span', {}, summary(p) || h('em', { class: 'muted' }, 'no fields')),
      p.notes ? h('div', { class: 'muted small ellipsis' }, p.notes) : null),
    h('span', { class: 'muted small' }, sheetName(p.sheetId)),
    h('span', { class: 'muted small' }, `${counts[p.id] || 0} file(s)`)))) : h('p', { class: 'muted' }, 'No pins yet.');
  const close = modal(`Pins (${pins.length})`, body, [{ label: 'Done', primary: true, onClick: c => c() }], { wide: true });
}

/* ======================= Report ======================= */

async function reportFlow() {
  const job = S.job;
  if (!S.pins.length) { toast('Place some pins or cameras first'); return; }
  const { changed } = await renumberJob(job);
  if (changed) S.pins = await byIndex('pins', 'jobId', job.id);
  const pinsBySheet = new Map();
  const cams = S.pins.filter(p => p.type === 'C');
  for (const p of S.pins) { if (p.type === 'C') continue; if (!pinsBySheet.has(p.sheetId)) pinsBySheet.set(p.sheetId, []); pinsBySheet.get(p.sheetId).push(p); }
  const mediaByPin = new Map();
  for (const m of S.media) { if (!mediaByPin.has(m.pinId)) mediaByPin.set(m.pinId, []); mediaByPin.get(m.pinId).push(m); }
  const sheets = S.sheets.filter(s => (pinsBySheet.get(s.id) || []).length);
  const reductions = new Map(sheets.map(s => [s.id, s.reduction ?? job.reduction ?? 0.5]));
  const total = h('strong');
  const updateTotal = () => { total.textContent = `About ${estimatePages(sheets, pinsBySheet, mediaByPin, reductions)} pages`; };

  const rows = [];
  for (const sheet of sheets) {
    const cv = h('canvas', { class: 'grid-preview' });
    const info = h('div', { class: 'muted small' });
    let bmp = null;
    try {
      const blob = await getFileBlob(sheet.kind === 'pdf' ? sheet.overviewFileId : sheet.sourceFileId);
      bmp = await bitmapFromBlob(blob);
    } catch (e) { /* preview optional */ }
    const draw = () => {
      const red = reductions.get(sheet.id);
      const g = computeSections(sheet, pinsBySheet.get(sheet.id), red);
      info.textContent = `${g.cols} × ${g.rows} grid · ${g.printed.length} section page(s) with pins · ${pinsBySheet.get(sheet.id).length} pins`;
      const W = 260, sc = W / sheet.width, H = sheet.height * sc;
      cv.width = W * 2; cv.height = H * 2; cv.style.width = W + 'px'; cv.style.height = H + 'px';
      const ctx = cv.getContext('2d'); ctx.scale(2, 2);
      ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, W, H);
      if (bmp) { ctx.globalAlpha = 0.6; ctx.drawImage(bmp, 0, 0, W, H); ctx.globalAlpha = 1; }
      for (const c of g.cells) {
        const on = c.pins.length > 0;
        ctx.fillStyle = on ? 'rgba(31,111,235,.12)' : 'transparent';
        ctx.fillRect(c.x * sc, c.y * sc, c.w * sc, c.h * sc);
        ctx.strokeStyle = on ? '#1f6feb' : '#bbb'; ctx.lineWidth = on ? 1.5 : 0.7;
        ctx.setLineDash(on ? [] : [3, 3]);
        ctx.strokeRect(c.x * sc, c.y * sc, c.w * sc, c.h * sc);
        if (on) { ctx.fillStyle = '#1f6feb'; ctx.font = 'bold 10px sans-serif'; ctx.fillText(c.label, c.x * sc + 3, c.y * sc + 11); }
      }
      ctx.setLineDash([]);
      for (const p of pinsBySheet.get(sheet.id)) { ctx.fillStyle = PIN_STYLE[p.type].color; ctx.beginPath(); ctx.arc(p.x * sc, p.y * sc, 2.5, 0, 7); ctx.fill(); }
      updateTotal();
    };
    const sel = h('select', { onchange: async e => {
      const v = +e.target.value; reductions.set(sheet.id, v); sheet.reduction = v; await put('sheets', sheet); draw();
    } }, ...REDUCTIONS.map(r => h('option', { value: r.v, selected: Math.abs(r.v - reductions.get(sheet.id)) < 1e-6 }, r.label)));
    rows.push(h('div', { class: 'report-sheet' }, cv, h('div', { class: 'grow' },
      h('strong', {}, sheet.name), h('label', { class: 'field' }, h('span', {}, 'Section scale (of original sheet)'), sel), info)));
    draw();
  }
  updateTotal();
  const allRed = () => new Map(S.sheets.map(s => [s.id, reductions.get(s.id) ?? s.reduction ?? job.reduction ?? 0.5]));
  const fileBase = () => {
    const clean = t => (t || '').replace(/[^\w\- ]+/g, '').trim().replace(/\s+/g, '_');
    const d = new Date(), pad = x => String(x).padStart(2, '0');
    return { base: [clean(job.projectNo), clean(job.name)].filter(Boolean).join('_') || 'Site_Photo', date: `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}` };
  };
  const camSection = cams.length ? h('div', { class: 'cam-report' },
    h('h3', { class: 'sub' }, h('span', { class: 'cam-ico cam-fixed' }), 'VSS camera layout'),
    h('p', { class: 'muted' }, `${cams.length} camera(s) on ${new Set(cams.map(c => c.sheetId)).size} sheet(s). The camera report has the same cover, key plans and sections (camera symbols and IDs, no coverage), then a camera schedule and the models used. Section scale follows each sheet's setting above (1:2 if not set).`),
    h('div', { class: 'media-actions' },
      h('button', { class: 'btn primary', onclick: async () => {
        closeReport();
        const prog = progress('Building camera report');
        await keepAwake(true); const t0 = Date.now();
        try {
          const r = await buildReport(job, { reductions: allRed(), appVersion: APP_VERSION, mode: 'camera' }, (t, f) => prog.set(t, f));
          prog.close(); keepAwake(false);
          const { base, date } = fileBase();
          showReportReady(new File([r.bytes], `${base}_Camera_Layout_${date}.pdf`, { type: 'application/pdf' }), r.pages, Math.round((Date.now() - t0) / 1000));
        } catch (e) { prog.close(); keepAwake(false); console.error(e); toast('Camera report failed: ' + e.message, 7000); }
      } }, 'Camera report (PDF)'),
      h('button', { class: 'btn', onclick: async () => {
        const red = allRed();
        const home = new Map();
        for (const sh of S.sheets) {
          const list = cams.filter(c => c.sheetId === sh.id);
          if (list.length) for (const cell of computeSections(sh, list, red.get(sh.id)).printed) for (const c of cell.pins) home.set(c.id, cell.label);
        }
        const labelled = [...cams].sort(comparePins).map(c => ({ ...c, label: pinLabel(c) }));
        const csv = toCsv(cameraRows(job, labelled, id => S.sheets.find(x => x.id === id)?.name || '', c => home.get(c.id) || ''));
        const { base, date } = fileBase();
        showSaveFiles('Camera schedule ready', ['One row per camera with all model and location details. Opens in Excel.'],
          [new File([csv], `${base}_Camera_Schedule_${date}.csv`, { type: 'text/csv' })]);
      } }, 'Camera schedule (CSV)'))) : null;
  const photoButtons = rows.length ? [
    { label: 'HTML report (for PC)', onClick: async c => {
      c();
      const prog = progress('Building HTML report');
      await keepAwake(true); const t0 = Date.now();
      try {
        const r = await buildHtmlReport(job, APP_VERSION, (t, f) => prog.set(t, f));
        prog.close();
        keepAwake(false);
        showSaveFiles('HTML report ready', [
          `${r.summary.files} files, ${fmtBytes(r.summary.bytes)}, built in ${Math.round((Date.now() - t0) / 1000)} s. Save every part, then upload them to SharePoint.`,
          'Readers download all parts, unzip them into the same folder, and double-click index.html (Edge or Chrome).',
        ], r.parts);
      } catch (e) {
        prog.close(); console.error(e); toast('HTML report failed: ' + e.message, 7000);
      }
    } },
    { label: 'Generate PDF', primary: true, onClick: async c => {
      c();
      const prog = progress('Building report');
      await keepAwake(true); const t0 = Date.now();
      try {
        const r = await buildReport(job, { reductions, appVersion: APP_VERSION }, (t, f) => prog.set(t, f));
        prog.close(); keepAwake(false);
        r.seconds = Math.round((Date.now() - t0) / 1000);
        const d = new Date(); const pad = x => String(x).padStart(2, '0');
        const clean = t => (t || '').replace(/[^\w\- ]+/g, '').trim().replace(/\s+/g, '_');
        const base = [clean(job.projectNo), clean(job.name)].filter(Boolean).join('_') || 'Site_Photo';
        const name = `${base}_Report_${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}.pdf`;
        const file = new File([r.bytes], name, { type: 'application/pdf' });
        showReportReady(file, r.pages, r.seconds);
      } catch (e) {
        prog.close(); console.error(e); toast('Report failed: ' + e.message, 7000);
      }
      openJobRefresh();
    } }] : [];
  const closeReport = modal('Reports', h('div', {},
    rows.length ? h('h3', { class: 'sub' }, 'Photo report') : null,
    rows.length ? h('p', { class: 'muted' }, 'Letter size, portrait. Cover, a key plan and grid sections for each sheet, then one page per pin. Blank fields are left out. Larger scale = more pages but more readable plans.') : null,
    ...rows, rows.length ? h('p', {}, total) : null, camSection),
    [{ label: 'Cancel', onClick: c => c() }, ...photoButtons], { wide: true });
}

function showSaveFiles(title, lines, files) {
  const saved = new Set();
  const list = h('div', { class: 'stack' });
  const render = () => list.replaceChildren(...files.map((f, i) => h('div', { class: 'list-row' },
    h('div', { class: 'grow' }, h('strong', {}, files.length > 1 ? `Part ${i + 1} of ${files.length}` : 'File'),
      h('div', { class: 'muted small' }, `${f.name} · ${fmtBytes(f.size)}`)),
    saved.has(i) ? h('span', { class: 'ok' }, '✓ Saved') : null,
    h('button', { class: 'btn' + (saved.has(i) ? '' : ' primary'), onclick: async () => {
      try { const r = await savePart(f); if (r !== 'cancelled') { saved.add(i); render(); } }
      catch (e) { toast('Could not save: ' + e.message, 6000); }
    } }, saved.has(i) ? 'Save again' : 'Save / Share'))));
  render();
  modal(title, h('div', {}, ...lines.map(l => h('p', {}, l)), list), [{ label: 'Done', primary: true, onClick: c => c() }], { wide: true });
}

function showReportReady(file, pages, seconds) {
  let url = URL.createObjectURL(file);
  modal('Report ready', h('div', {},
    h('p', {}, `${file.name} · ${pages} pages · ${fmtBytes(file.size)}` + (seconds != null ? ` · built in ${seconds} s` : '')),
    h('p', { class: 'muted' }, 'Use Save / Share to email it or save it to Files. Preview / Print is for viewing and printing only: files shared from inside the preview lose their name.')), [
    { label: 'Preview / Print', onClick: () => { window.open(url, '_blank'); } },
    { label: 'Save / Share', primary: true, onClick: async () => {
      try { await savePart(file); } catch (e) { toast('Could not save: ' + e.message, 6000); }
    } },
    { label: 'Done', onClick: c => { c(); setTimeout(() => URL.revokeObjectURL(url), 60_000); } },
  ]);
}

function openJobRefresh() {
  if (S.job) openJob(S.job.id, S.sheet && S.sheet.id);
}

/* ======================= Export / import ======================= */

async function exportFlow() {
  const job = S.job;
  const bytes = S.media.reduce((t, m) => t + (m.size || 0), 0);
  const estParts = Math.max(1, Math.ceil(bytes / PART_LIMIT));
  modal('Export job', h('div', {},
    h('p', {}, `${S.pins.length} pins, ${S.media.length} files, about ${fmtBytes(bytes)}. This will make ${estParts > 1 ? `about ${estParts} ZIP parts` : 'one ZIP file'}.`),
    h('p', { class: 'muted' }, 'Gaps in pin numbers are closed first (for example S-004 becomes S-003 if S-003 was deleted).'),
    h('p', { class: 'muted' }, 'Keep the app open while the export is prepared.')), [
    { label: 'Cancel', onClick: c => c() },
    { label: 'Prepare export', primary: true, onClick: async c => {
      c();
      const prog = progress('Preparing export');
      let result;
      await keepAwake(true);
      try {
        result = await prepareExport(job, APP_VERSION, (t, f) => prog.set(t, f));
      } catch (e) {
        prog.close(); keepAwake(false); console.error(e); toast('Export failed: ' + e.message, 6000); return;
      }
      prog.close(); keepAwake(false);
      showExportParts(job, result);
    } },
  ]);
}

function showExportParts(job, { parts, summary }) {
  const saved = new Set();
  const list = h('div', { class: 'stack' });
  const render = () => list.replaceChildren(...parts.map((f, i) => h('div', { class: 'list-row' },
    h('div', { class: 'grow' }, h('strong', {}, parts.length > 1 ? `Part ${i + 1} of ${parts.length}` : 'Export file'),
      h('div', { class: 'muted small' }, `${f.name} · ${fmtBytes(f.size)}`)),
    saved.has(i) ? h('span', { class: 'ok' }, '✓ Saved') : null,
    h('button', { class: 'btn' + (saved.has(i) ? '' : ' primary'), onclick: async () => {
      try {
        const r = await savePart(f);
        if (r !== 'cancelled') { saved.add(i); render(); }
      } catch (e) { console.error(e); toast('Could not save: ' + e.message, 6000); }
    } }, saved.has(i) ? 'Save again' : 'Save'))));
  render();
  modal('Save export', h('div', {},
    h('p', {}, `${summary.files} files checked. Tap Save for each part, choose "Save to Files", and pick a folder (for example On My iPad or OneDrive).`),
    h('p', { class: 'muted small' }, 'Keep all parts in the same folder. Every part is needed to restore the job.'),
    list), [
    { label: 'Close', onClick: c => { c(); openJob(job.id, S.sheet && S.sheet.id); } },
    { label: "I've saved all parts", primary: true, onClick: async c => {
      if (saved.size < parts.length && !confirm(`Only ${saved.size} of ${parts.length} part(s) were saved here. Mark the job as exported anyway?`)) return;
      job.exportedAt = Date.now() + 1;
      await put('jobs', job);
      c(); toast('Job marked as exported');
      openJob(job.id, S.sheet && S.sheet.id);
    } },
  ], { wide: true });
}

async function importFlow() {
  const files = await pickFiles({ accept: '.zip,application/zip', multiple: true });
  if (!files.length) return;
  const prog = progress('Importing job');
  try {
    const r = await importParts(files, (t, f) => prog.set(t, f));
    prog.close();
    toast(`Imported "${r.name}" (${r.files} files verified)`, 4000);
    openJob(r.jobId);
  } catch (e) {
    prog.close(); console.error(e);
    modal('Import failed', h('p', {}, e.message), [{ label: 'OK', primary: true, onClick: c => c() }]);
  }
}

async function checkForUpdate() {
  if (!('serviceWorker' in navigator)) { toast('Updates not supported here'); return; }
  const reg = await navigator.serviceWorker.getRegistration();
  if (!reg) { location.reload(); return; }
  toast('Checking for update…');
  try { await reg.update(); } catch (e) { toast('Could not reach the update server (offline?)'); return; }
  const w = reg.installing || reg.waiting;
  if (!w) { toast(`You have the latest version (${APP_VERSION})`); return; }
  toast('Downloading update…', 8000);
  // controllerchange (registered at boot) reloads the app once the new version takes over.
}

/* ======================= Stress test ======================= */

let wakeLock = null;
async function keepAwake(on) {
  try {
    if (on && navigator.wakeLock && !wakeLock) wakeLock = await navigator.wakeLock.request('screen');
    if (!on && wakeLock) { await wakeLock.release(); wakeLock = null; }
  } catch (e) { /* not supported or denied */ }
}

function stressTestFlow() {
  const sizes = {
    full: { pins: 150, photosPerPin: 4, panos: 20, label: 'Full size: 150 photo pins × 4 photos (600), 20 360s (about 3 GB)' },
    small: { pins: 15, photosPerPin: 4, panos: 2, label: 'Small: 15 photo pins × 4 photos (60), 2 360s (about 300 MB)' },
  };
  let pick = 'small';
  const body = h('div', {},
    h('p', {}, 'Creates a synthetic job (42" × 30" CAD-style plan, placeholder photos at iPad camera size) to test report and export speed on this iPad. Videos are not included; add one or two real clips by hand if you want them in the test.'),
    ...Object.entries(sizes).map(([k, v]) => h('label', { class: 'chk', style: { display: 'flex', margin: '8px 0' } },
      h('input', { type: 'radio', name: 'stress', checked: k === pick, onchange: () => { pick = k; } }), v.label)),
    h('p', { class: 'muted small' }, 'Keep the app open and the iPad plugged in. The full size takes several minutes and uses real storage; delete the job afterwards.'));
  modal('Stress-test job', body, [
    { label: 'Cancel', onClick: c => c() },
    { label: 'Generate', primary: true, onClick: async c => {
      c();
      const prog = progress('Generating test job');
      await keepAwake(true);
      const t0 = Date.now();
      try {
        const job = await generateTestJob(sizes[pick], (t, f) => prog.set(t, f));
        prog.close();
        toast(`Test job created in ${Math.round((Date.now() - t0) / 1000)} s`, 5000);
        openJob(job.id);
      } catch (e) {
        prog.close(); console.error(e);
        modal('Generation stopped', h('p', {}, e.message + ' — the partial job is kept so you can delete it from the jobs screen.'), [{ label: 'OK', primary: true, onClick: x => { x(); showHome(); } }]);
      } finally { keepAwake(false); }
    } },
  ]);
}

/* ======================= Boot ======================= */

async function boot() {
  try {
    await openDB();
    await ensureTemplates();
    await migrateFields();
    await migrateRoomSticky();
    await migrateIdLabels();
    if (!getDeviceCode()) {
      const saved = await get('settings', 'deviceCode');
      if (saved && saved.value) try { localStorage.setItem('spp:deviceCode', saved.value); } catch (e) { /* ignore */ }
    }
  } catch (e) {
    root.replaceChildren(h('div', { class: 'empty' }, 'Storage is unavailable in this browser mode (private browsing?). ' + e.message));
    return;
  }
  if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost')) {
    const hadController = !!navigator.serviceWorker.controller;
    let reloading = false;
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (!hadController || reloading) return;
      // A new version just took over. Reload now unless the user is mid-task.
      const busy = document.querySelector('.modal-back') || document.querySelector('.pin-panel.open');
      if (busy) { toast('App updated. Close and reopen to finish updating.', 6000); return; }
      reloading = true;
      location.reload();
    });
    navigator.serviceWorker.register('./sw.js', { updateViaCache: 'none' })
      .then(reg => reg.update().catch(() => {}))
      .catch(e => console.warn('SW registration failed', e));
  }
  let last = null;
  try { last = localStorage.getItem('spp:lastJob'); } catch (e) { /* ignore */ }
  if (last && await get('jobs', last)) openJob(last);
  else showHome();
}

window.addEventListener('error', e => console.error(e.error || e.message));
boot();

// Exposed for automated testing only.
window.__spp = { S, openJob, showHome };

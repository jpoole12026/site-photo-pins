// VSS camera objects: model library, camera fields, schedule CSV.
import { get, put, uid } from './db.js';
import { h, modal, toast } from './ui.js';

export const CAM_TYPES = {
  fixed: { label: 'Fixed camera', short: 'Fixed' },
  '180': { label: '180° camera', short: '180°' },
  '360': { label: '360° camera', short: '360°' },
};

// Product details kept on each model (and copied into each camera), in display order.
// Display order (object keys like '180' would otherwise sort first)
export const CAM_ORDER = ['fixed', '180', '360'];

export const MODEL_FIELDS = [
  ['detail', 'Detail (part no.)'],
  ['resolution', 'Resolution'],
  ['hfov', 'Horizontal FOV'],
  ['vfov', 'Vertical FOV'],
  ['ir', 'Built-in IR'],
  ['lowLight', 'Low light (color)'],
  ['power', 'Power'],
  ['network', 'Network port'],
  ['rating', 'Rating'],
];

const INCLUDED = box => `Included bracket (${box} box)`;

// From the AXIS datasheets supplied for this project. Part numbers are not on the datasheets.
export const DEFAULT_MODELS = [
  { id: 'cm_axis_p3277_lve', type: 'fixed', manufacturer: 'Axis', model: 'AXIS P3277-LVE Dome Camera', detail: '',
    resolution: '5 MP (2592×1944)', hfov: '104°–34° (3.0–8.5 mm varifocal)', vfov: '76°–26°', ir: 'Yes, 850 nm, 40 m (130 ft)',
    lowLight: '0.1 lux at 50 IRE, F1.38', power: 'PoE IEEE 802.3af/at Type 1 Class 3, max 12.6 W', network: 'RJ45 10BASE-T/100BASE-TX',
    rating: 'IP66, IP67, NEMA 4X, IK10',
    mountAcc: [INCLUDED('single-gang, double-gang, 4" octagon'), 'AXIS TP3206-E Recessed Mount', 'AXIS TP3103-E Pendant Kit'] },
  { id: 'cm_axis_p3818_pve', type: '180', manufacturer: 'Axis', model: 'AXIS P3818-PVE Panoramic Camera', detail: '',
    resolution: '13.1 MP (5120×2560)', hfov: '180°', vfov: '90°', ir: 'No',
    lowLight: '0.16 lux, F2.0', power: 'PoE IEEE 802.3at Type 2 Class 4, max 18 W', network: 'Shielded RJ45 1000BASE-T',
    rating: 'IP66, IP67, NEMA 4X, IK10',
    mountAcc: [INCLUDED('single-gang, double-gang, 4" square, 4" octagon'), 'AXIS TQ3102 Pendant Kit', 'AXIS TQ3101-E Pendant Kit',
      'AXIS TQ3201-E Recessed Mount', 'AXIS T94V01C Dual Camera Mount'] },
  { id: 'cm_axis_m4318_plve', type: '360', manufacturer: 'Axis', model: 'AXIS M4318-PLVE Panoramic Camera', detail: '',
    resolution: '12 MP (2992×2992 overview)', hfov: '182° (360° overview)', vfov: '182°', ir: 'Yes, 850 nm, 15 m (49 ft)',
    lowLight: '0.19 lux at 50 IRE, F2.2', power: 'PoE IEEE 802.3af/at Type 1 Class 3, max 12.95 W', network: 'Shielded RJ45 10BASE-T/100BASE-TX',
    rating: 'IP66, NEMA 4X, IK10',
    mountAcc: [INCLUDED('single-gang, double-gang, 4" octagon'), 'AXIS T94T02D Pendant Kit', 'AXIS TM3204 Recessed Mount', 'AXIS TM3206 Recessed Mount'] },
];

export const DEFAULT_CAM_FIELDS = [
  { key: 'floor', label: 'Floor', type: 'select', options: ['Basement', '1st', '2nd', '3rd', 'Roof'], sticky: true },
  { key: 'room', label: 'Room ID', type: 'text', sticky: false },
  { key: 'door', label: 'Door ID', type: 'text', sticky: false },
];

export function camFieldsOf(job) {
  if (!job.camFields) job.camFields = JSON.parse(JSON.stringify(DEFAULT_CAM_FIELDS));
  return job.camFields;
}

export async function getModels() {
  let rec = await get('settings', 'cameraModels');
  if (!rec) { rec = { key: 'cameraModels', models: JSON.parse(JSON.stringify(DEFAULT_MODELS)) }; await put('settings', rec); }
  return rec.models;
}
async function saveModels(models) { await put('settings', { key: 'cameraModels', models }); }

export function modelTitle(m) { return m ? (m.detail ? `${m.model} (${m.detail})` : m.model) : 'No model'; }

/* ---------- model editor ---------- */

function editModel(m) {
  return new Promise(resolve => {
    const v = JSON.parse(JSON.stringify(m));
    const inp = (k, label) => h('label', { class: 'field' }, h('span', {}, label),
      h('input', { type: 'text', value: v[k] || '', oninput: e => { v[k] = e.target.value; } }));
    const acc = h('textarea', { rows: 5, oninput: e => { v.mountAcc = e.target.value.split('\n').map(s => s.trim()).filter(Boolean); } });
    acc.value = (v.mountAcc || []).join('\n');
    const body = h('div', {},
      h('label', { class: 'field' }, h('span', {}, 'Camera type (plan symbol)'),
        h('select', { onchange: e => { v.type = e.target.value; } },
          ...CAM_ORDER.map(k => h('option', { value: k, selected: v.type === k }, CAM_TYPES[k].label)))),
      inp('manufacturer', 'Manufacturer'), inp('model', 'Model *'),
      ...MODEL_FIELDS.map(([k, l]) => inp(k, l)),
      h('label', { class: 'field' }, h('span', {}, 'Mounting accessories (one per line)'), acc),
      h('p', { class: 'muted small' }, 'Changes apply to cameras placed from now on. Cameras already on a plan keep the details they were placed with until you re-apply the model on that camera.'));
    modal(m.model ? `Edit model` : 'New camera model', body, [
      { label: 'Cancel', onClick: c => { c(); resolve(null); } },
      { label: 'Save', primary: true, onClick: c => { if (!(v.model || '').trim()) { toast('Model is required'); return; } c(); resolve(v); } },
    ], { wide: true });
  });
}

export async function manageModels(onChange) {
  const body = h('div');
  const render = async () => {
    const models = await getModels();
    body.replaceChildren(
      h('p', { class: 'muted' }, 'Camera models are loaded from datasheets. Pick one when you place a camera; its details are copied into the camera.'),
      ...CAM_ORDER.flatMap(t => {
        const list = models.filter(m => m.type === t);
        return [h('h3', { class: 'sub' }, CAM_TYPES[t].label + 's'),
          ...(list.length ? list.map(m => h('div', { class: 'list-row' },
            h('div', { class: 'grow' }, h('strong', {}, m.model), h('div', { class: 'muted small' },
              [m.detail ? `Part no. ${m.detail}` : 'Part no. not set', m.resolution, m.hfov].filter(Boolean).join(' · '))),
            h('button', { class: 'btn sm', onclick: async () => {
              const nm = await editModel(m); if (!nm) return;
              const all = await getModels(); all[all.findIndex(x => x.id === m.id)] = nm; await saveModels(all); render(); onChange && onChange();
            } }, 'Edit'),
            h('button', { class: 'btn sm', onclick: async () => {
              const all = await getModels(); all.push({ ...JSON.parse(JSON.stringify(m)), id: uid('cm_'), model: m.model + ' (copy)' });
              await saveModels(all); render();
            } }, 'Duplicate'),
            h('button', { class: 'btn sm danger', onclick: async () => {
              if (!confirm(`Delete model "${m.model}"? Cameras already placed keep their details.`)) return;
              await saveModels((await getModels()).filter(x => x.id !== m.id)); render();
            } }, 'Delete'))) : [h('p', { class: 'muted small' }, 'None yet.')])];
      }),
      h('button', { class: 'btn', onclick: async () => {
        const nm = await editModel({ id: uid('cm_'), type: 'fixed', manufacturer: '', model: '', mountAcc: [] }); if (!nm) return;
        const all = await getModels(); all.push(nm); await saveModels(all); render();
      } }, '+ New model'));
  };
  await render();
  modal('Camera models', body, [{ label: 'Done', primary: true, onClick: c => c() }], { wide: true });
}

// Pick a model to place. Resolves with the model or null.
export async function chooseModel(lastId) {
  const models = await getModels();
  if (!models.length) { toast('Add a camera model first (Camera models on the jobs screen)'); return null; }
  return new Promise(resolve => {
    let done = false;
    const body = h('div', {}, ...CAM_ORDER.flatMap(t => {
      const list = models.filter(m => m.type === t);
      if (!list.length) return [];
      return [h('h3', { class: 'sub' }, h('span', { class: 'cam-ico cam-' + t }), CAM_TYPES[t].label + 's'),
        ...list.map(m => h('button', { class: 'pin-row' + (m.id === lastId ? ' last' : ''), onclick: () => { done = true; close(); resolve(m); } },
          h('span', { class: 'grow' }, h('strong', {}, m.model), h('div', { class: 'muted small' },
            [m.detail ? `Part no. ${m.detail}` : '', m.resolution, m.hfov].filter(Boolean).join(' · '))),
          m.id === lastId ? h('span', { class: 'muted small' }, 'last used') : null))];
    }));
    const close = modal('Place a camera', body, [{ label: 'Cancel', onClick: c => c() }], { onClose: () => { if (!done) resolve(null); } });
  });
}

/* ---------- schedule ---------- */

export function cameraRows(job, cams, sheetName, sectionOf) {
  const fields = camFieldsOf(job);
  const head = ['Camera ID', 'Type', 'Manufacturer', 'Model', ...MODEL_FIELDS.map(f => f[1]), ...fields.map(f => f.label),
    'Mounting accessory', 'Aim (° from plan top)', 'Sheet', 'Section', 'Notes'];
  const rows = cams.map(c => {
    const m = c.model || {};
    return [c.label, CAM_TYPES[c.camType]?.short || '', m.manufacturer || '', m.model || '', ...MODEL_FIELDS.map(f => m[f[0]] || ''),
      ...fields.map(f => { const v = c.fields[f.key]; return v === true ? 'Yes' : v === false || v == null ? '' : String(v); }),
      c.mountAcc || '', c.camType === '360' || c.dir == null ? '' : String(c.dir), sheetName(c.sheetId), sectionOf ? sectionOf(c) : '', c.notes || ''];
  });
  return { head, rows };
}

export function toCsv({ head, rows }) {
  const q = v => { const s = String(v ?? ''); return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
  return '﻿' + [head, ...rows].map(r => r.map(q).join(',')).join('\r\n') + '\r\n'; // BOM so Excel reads ° and × correctly
}

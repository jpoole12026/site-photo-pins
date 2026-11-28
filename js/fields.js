// Custom field templates and the field editor.
import { all, put, get, uid } from './db.js';
import { h, modal, toast } from './ui.js';

export const FIELD_TYPES = { text: 'Text', number: 'Number', select: 'Dropdown', checkbox: 'Checkbox', date: 'Date' };

export const STARTER_TEMPLATE = {
  id: 'tpl_general',
  name: 'General Site Assessment',
  fields: [
    { key: 'floor', label: 'Floor', type: 'select', options: ['Basement', '1st', '2nd', '3rd', 'Roof'], sticky: true },
    { key: 'room', label: 'Room ID', type: 'text', sticky: false },
    { key: 'door', label: 'Door ID', type: 'text', sticky: false },
    { key: 'category', label: 'Category', type: 'select', options: ['TR', 'ER', 'Pathway', 'Deficiency', 'General',
      'ePACS Headend', 'ePACS Node', 'ePACS Door', 'VSS Headend', 'VSS Node', 'VSS Camera'], sticky: false },
    { key: 'condition', label: 'Condition', type: 'select', options: ['Good', 'Fair', 'Poor'], sticky: false },
    { key: 'followup', label: 'Follow-up Required', type: 'checkbox', sticky: false },
  ],
};

export async function ensureTemplates() {
  const t = await all('templates');
  if (!t.length) await put('templates', STARTER_TEMPLATE);
  return all('templates');
}

// One-time update (v0.1.2): Floor, Room Number, Door Number first; ePACS/VSS categories.
function applyFieldUpdate(fields) {
  const lead = ['floor', 'room', 'door'];
  const byKey = k => fields.find(f => f.key === k) || STARTER_TEMPLATE.fields.find(f => f.key === k);
  const head = lead.map(k => byKey(k)).filter(Boolean).map(f => ({ ...f }));
  const rest = fields.filter(f => !lead.includes(f.key));
  const cat = rest.find(f => f.key === 'category');
  if (cat) {
    const add = STARTER_TEMPLATE.fields.find(f => f.key === 'category').options;
    cat.options = [...(cat.options || []), ...add.filter(o => !(cat.options || []).includes(o))];
  }
  return [...head, ...rest];
}

export async function migrateFields() {
  const flag = await get('settings', 'migr_fields_0_1_2');
  if (flag) return;
  for (const t of await all('templates')) {
    if (t.id === STARTER_TEMPLATE.id) { t.fields = applyFieldUpdate(t.fields); await put('templates', t); }
  }
  for (const j of await all('jobs')) {
    if (j.templateName === STARTER_TEMPLATE.name || j.templateId === STARTER_TEMPLATE.id) {
      j.fields = applyFieldUpdate(j.fields); await put('jobs', j);
    }
  }
  await put('settings', { key: 'migr_fields_0_1_2', at: Date.now() });
}

// One-time update (v0.3.3): rename Room Number -> Room ID, Door Number -> Door ID. Values are kept.
export async function migrateIdLabels() {
  if (await get('settings', 'migr_idlabels_0_3_3')) return;
  const ren = { 'Room Number': 'Room ID', 'Door Number': 'Door ID' };
  const fix = fields => fields.forEach(f => { if (ren[f.label]) f.label = ren[f.label]; });
  for (const t of await all('templates')) { fix(t.fields); await put('templates', t); }
  for (const j of await all('jobs')) { fix(j.fields); await put('jobs', j); }
  await put('settings', { key: 'migr_idlabels_0_3_3', at: Date.now() });
}

// One-time update (v0.1.3): Room Number no longer carries forward.
export async function migrateRoomSticky() {
  if (await get('settings', 'migr_room_0_1_3')) return;
  const unstick = fields => fields.forEach(f => { if (f.key === 'room') f.sticky = false; });
  for (const t of await all('templates')) { unstick(t.fields); await put('templates', t); }
  for (const j of await all('jobs')) {
    unstick(j.fields);
    if (j.sticky) delete j.sticky.room;
    await put('jobs', j);
  }
  await put('settings', { key: 'migr_room_0_1_3', at: Date.now() });
}

export function cloneFields(fields) {
  return JSON.parse(JSON.stringify(fields || []));
}

function keyFor(label, existing) {
  let base = (label || 'field').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '') || 'field';
  let k = base, i = 2;
  while (existing.has(k)) k = `${base}_${i++}`;
  return k;
}

// Edit a list of field definitions. Resolves with new list, or null if cancelled.
export function editFields(title, fields) {
  return new Promise(resolve => {
    let list = cloneFields(fields);
    const body = h('div', { class: 'field-editor' });
    const render = () => {
      body.replaceChildren();
      list.forEach((f, i) => {
        const optInput = h('input', { type: 'text', value: (f.options || []).join(', '), placeholder: 'Option 1, Option 2, …',
          oninput: e => { f.options = e.target.value.split(',').map(s => s.trim()).filter(Boolean); } });
        body.append(h('div', { class: 'fe-row' },
          h('div', { class: 'fe-main' },
            h('input', { type: 'text', value: f.label, placeholder: 'Field name', oninput: e => { f.label = e.target.value; } }),
            h('select', { onchange: e => { f.type = e.target.value; render(); } },
              ...Object.entries(FIELD_TYPES).map(([v, l]) => h('option', { value: v, selected: f.type === v }, l))),
            h('label', { class: 'chk', title: 'Carry the value forward to the next new pin' },
              h('input', { type: 'checkbox', checked: !!f.sticky, onchange: e => { f.sticky = e.target.checked; } }), 'Sticky'),
          ),
          f.type === 'select' ? h('div', { class: 'fe-opts' }, optInput) : null,
          h('div', { class: 'fe-actions' },
            h('button', { class: 'btn sm', disabled: i === 0, onclick: () => { [list[i - 1], list[i]] = [list[i], list[i - 1]]; render(); } }, '↑'),
            h('button', { class: 'btn sm', disabled: i === list.length - 1, onclick: () => { [list[i + 1], list[i]] = [list[i], list[i + 1]]; render(); } }, '↓'),
            h('button', { class: 'btn sm danger', onclick: () => { list.splice(i, 1); render(); } }, 'Remove')),
        ));
      });
      body.append(h('button', { class: 'btn', onclick: () => {
        list.push({ key: keyFor('field', new Set(list.map(x => x.key))), label: '', type: 'text', sticky: false, _new: true });
        render();
      } }, '+ Add field'));
    };
    render();
    modal(title, body, [
      { label: 'Cancel', onClick: close => { close(); resolve(null); } },
      { label: 'Save', primary: true, onClick: close => {
        const keys = new Set();
        for (const f of list) {
          f.label = (f.label || '').trim();
          if (!f.label) { toast('Every field needs a name'); return; }
          if (f._new) { f.key = keyFor(f.label, keys); delete f._new; }
          keys.add(f.key);
          if (f.type !== 'select') delete f.options;
        }
        close(); resolve(list);
      } },
    ], { wide: true });
  });
}

export async function manageTemplates() {
  const body = h('div');
  const render = async () => {
    const tpls = await all('templates');
    body.replaceChildren(
      h('p', { class: 'muted' }, 'Templates are copied into a job when you create it. Editing a template later does not change existing jobs.'),
      ...tpls.map(t => h('div', { class: 'list-row' },
        h('div', { class: 'grow' }, h('strong', {}, t.name), h('div', { class: 'muted' }, t.fields.map(f => f.label).join(' · ') || 'No fields')),
        h('button', { class: 'btn sm', onclick: async () => {
          const name = prompt('Template name', t.name); if (!name) return;
          t.name = name.trim(); await put('templates', t); render();
        } }, 'Rename'),
        h('button', { class: 'btn sm', onclick: async () => {
          const nf = await editFields(`Fields — ${t.name}`, t.fields); if (!nf) return;
          t.fields = nf; await put('templates', t); render();
        } }, 'Edit fields'),
        h('button', { class: 'btn sm danger', disabled: tpls.length <= 1, onclick: async () => {
          if (!confirm(`Delete template "${t.name}"?`)) return;
          const { del } = await import('./db.js'); await del('templates', t.id); render();
        } }, 'Delete'),
      )),
      h('button', { class: 'btn', onclick: async () => {
        const name = prompt('New template name'); if (!name) return;
        const src = await get('templates', STARTER_TEMPLATE.id);
        await put('templates', { id: uid('tpl_'), name: name.trim(), fields: cloneFields(src ? src.fields : STARTER_TEMPLATE.fields) });
        render();
      } }, '+ New template (copy of starter)'),
    );
  };
  await render();
  modal('Field templates', body, [{ label: 'Done', primary: true, onClick: c => c() }], { wide: true });
}

// Render inputs for a pin's field values. onChange(key, value) is called on edits.
export function fieldInputs(fields, values, onChange, onAddOption) {
  return fields.map(f => {
    const v = values[f.key];
    let input;
    if (f.type === 'select') {
      input = h('select', { onchange: async e => {
        if (e.target.value === '__add__') {
          const opt = (prompt(`New ${f.label} option`) || '').trim();
          if (!opt) { e.target.value = v ?? ''; return; }
          if (onAddOption) await onAddOption(f, opt);
          else { f.options = [...(f.options || []), opt]; onChange(f, opt); }
          return;
        }
        onChange(f, e.target.value);
      } },
        h('option', { value: '' }, '—'),
        ...(f.options || []).map(o => h('option', { value: o, selected: v === o }, o)),
        h('option', { value: '__add__' }, '+ Add new option…'));
      if (v && !(f.options || []).includes(v)) input.append(h('option', { value: v, selected: true }, v));
    } else if (f.type === 'checkbox') {
      input = h('input', { type: 'checkbox', checked: !!v, onchange: e => onChange(f, e.target.checked) });
    } else {
      input = h('input', { type: f.type === 'number' ? 'number' : f.type === 'date' ? 'date' : 'text',
        inputmode: f.type === 'number' ? 'decimal' : undefined, value: v ?? '',
        onchange: e => onChange(f, e.target.value) });
    }
    return h('label', { class: 'field ' + (f.type === 'checkbox' ? 'field-chk' : '') },
      h('span', {}, f.label, f.sticky ? h('em', { class: 'sticky-tag', title: 'Sticky: carries to next pin' }, '↻') : null), input);
  });
}

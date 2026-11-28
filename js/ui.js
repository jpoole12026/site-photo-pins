// Small DOM helpers: element builder, modals, toasts, file picking.

export function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
    else if (k === 'class') el.className = v;
    else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
    else if (k === 'value') el.value = v;
    else if (k === 'checked' || k === 'selected' || k === 'disabled' || k === 'multiple') el[k] = !!v;
    else if (k === 'html') el.innerHTML = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat()) {
    if (c == null || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}

export function modal(title, body, buttons = [], { wide = false, full = false, onClose } = {}) {
  const back = h('div', { class: 'modal-back' });
  const close = () => { back.remove(); onClose && onClose(); };
  const box = h('div', { class: 'modal' + (wide ? ' wide' : '') + (full ? ' full' : '') },
    h('div', { class: 'modal-head' }, h('h2', {}, title),
      h('button', { class: 'icon-btn', 'aria-label': 'Close', onclick: close }, '✕')),
    h('div', { class: 'modal-body' }, body),
    buttons.length ? h('div', { class: 'modal-foot' },
      ...buttons.map(b => h('button', { class: 'btn' + (b.primary ? ' primary' : '') + (b.danger ? ' danger' : ''),
        onclick: () => b.onClick(close) }, b.label))) : null);
  back.append(box);
  document.body.append(back);
  return close;
}

export function toast(msg, ms = 2600) {
  const t = h('div', { class: 'toast' }, msg);
  document.body.append(t);
  requestAnimationFrame(() => t.classList.add('show'));
  setTimeout(() => { t.classList.remove('show'); setTimeout(() => t.remove(), 300); }, ms);
}

export function progress(title) {
  const label = h('div', { class: 'muted' }, 'Working…');
  const bar = h('div', { class: 'bar' }, h('div', { class: 'bar-fill' }));
  const back = h('div', { class: 'modal-back' }, h('div', { class: 'modal' }, h('div', { class: 'modal-head' }, h('h2', {}, title)),
    h('div', { class: 'modal-body' }, label, bar)));
  document.body.append(back);
  return {
    set(text, frac) { label.textContent = text; if (frac != null) bar.firstChild.style.width = Math.round(frac * 100) + '%'; },
    close() { back.remove(); },
  };
}

// Must be called directly inside a user tap handler (iOS requirement).
export function pickFiles({ accept = '*/*', multiple = false, capture = null } = {}) {
  return new Promise(resolve => {
    const input = h('input', { type: 'file', accept, multiple, style: { position: 'fixed', left: '-1000px', top: '0', opacity: '0' } });
    if (capture) input.setAttribute('capture', capture);
    let settled = false;
    const done = files => { if (settled) return; settled = true; input.remove(); resolve(files); };
    input.addEventListener('change', () => done([...input.files]));
    input.addEventListener('cancel', () => done([]));
    document.body.append(input);
    input.click();
  });
}

export function fmtDate(ts) {
  if (!ts) return '';
  return new Date(ts).toLocaleString([], { year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}

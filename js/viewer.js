// Canvas plan viewer: pan/zoom, tiled sharp rendering for PDFs, constant-size pins.
import { TILE_PX, releaseCanvas } from './plansource.js';

const MAX_TILES = 64;
const PIN_R = 13;

export const PIN_STYLE = {
  S: { color: '#1f6feb', shape: 'circle', label: 'Photo' },
  R: { color: '#8250df', shape: 'diamond', label: '360' },
  V: { color: '#d4580b', shape: 'square', label: 'Video' },
  C: { color: '#0e7c66', shape: 'camera', label: 'Camera' },
};

// Camera symbol outline in local coordinates (aim = up, -y). Shared by the app and the PDF report.
export function cameraSymbolPath(camType, r) {
  if (camType === '360') return null; // drawn as circles
  if (camType === '180') return `M ${-r} 0 A ${r} ${r} 0 0 1 ${r} 0 Z`;
  // fixed: body plus lens pointing toward the aim direction
  const w = r * 0.8, hh = r * 0.55;
  return `M ${-w} ${hh} L ${w} ${hh} L ${w} ${-hh * 0.2} L ${r * 0.55} ${-hh * 0.2} L ${r * 0.9} ${-r * 1.15} L ${-r * 0.9} ${-r * 1.15} L ${-r * 0.55} ${-hh * 0.2} L ${-w} ${-hh * 0.2} Z`;
}

export function pinLabel(pin) {
  const n = String(pin.num).padStart(pin.type === 'S' || pin.type === 'C' ? 3 : 2, '0');
  return pin.code ? `${pin.type}-${pin.code}-${n}` : `${pin.type}-${n}`;
}

const TYPE_ORDER = { S: 0, R: 1, V: 2, C: 3 };
// Sort pins: type, then person code (pins without a code first), then number.
export function comparePins(a, b) {
  return TYPE_ORDER[a.type] - TYPE_ORDER[b.type] || (a.code || '').localeCompare(b.code || '') || a.num - b.num;
}

export class PlanViewer {
  constructor(container, { onTap, onPinTap, onPinMoved } = {}) {
    this.container = container;
    this.canvas = document.createElement('canvas');
    this.canvas.className = 'plan-canvas';
    container.appendChild(this.canvas);
    this.ctx = this.canvas.getContext('2d');
    this.onTap = onTap;
    this.onPinTap = onPinTap;
    this.onPinMoved = onPinMoved;

    this.source = null;
    this.pins = [];
    this.mediaCounts = {};
    this.selectedId = null;
    this.fade = 1;
    this.scale = 1; this.tx = 0; this.ty = 0;
    this.tiles = new Map(); // key -> { canvas, used }
    this.pending = new Map(); // key -> AbortController
    this.dirty = true;
    this.pointers = new Map();
    this.gesture = null;
    this.destroyed = false;

    this._bindEvents();
    this.ro = new ResizeObserver(() => this.resize());
    this.ro.observe(container);
    this.resize();
    this._loop = this._loop.bind(this);
    requestAnimationFrame(this._loop);
  }

  destroy() {
    this.destroyed = true;
    this.ro.disconnect();
    this.clearTiles();
    this.canvas.remove();
  }

  setSource(source) {
    this.clearTiles();
    this.source = source;
    this.fit();
  }

  setPins(pins, mediaCounts = {}) { this.pins = pins; this.mediaCounts = mediaCounts; this.invalidate(); }
  setSelected(id) { this.selectedId = id; this.invalidate(); }
  setFade(f) { this.fade = f; this.invalidate(); }
  invalidate() { this.dirty = true; }

  clearTiles() {
    for (const ac of this.pending.values()) ac.abort();
    this.pending.clear();
    for (const t of this.tiles.values()) releaseCanvas(t.canvas);
    this.tiles.clear();
  }

  resize() {
    const r = this.container.getBoundingClientRect();
    this.dpr = Math.min(window.devicePixelRatio || 1, 2);
    this.vw = r.width; this.vh = r.height;
    this.canvas.width = Math.max(1, Math.round(r.width * this.dpr));
    this.canvas.height = Math.max(1, Math.round(r.height * this.dpr));
    this.canvas.style.width = r.width + 'px';
    this.canvas.style.height = r.height + 'px';
    this.invalidate();
  }

  fit() {
    if (!this.source) return;
    const pad = 16;
    const s = Math.min((this.vw - pad * 2) / this.source.width, (this.vh - pad * 2) / this.source.height);
    this.scale = s > 0 ? s : 1;
    this.tx = (this.vw - this.source.width * this.scale) / 2;
    this.ty = (this.vh - this.source.height * this.scale) / 2;
    this.minScale = this.scale * 0.5;
    this.invalidate();
  }

  get maxScale() {
    if (!this.source) return 10;
    const maxD = this.source.hasTiles ? this.source.maxDensity : this.source.overviewDensity;
    return (maxD * 2) / this.dpr; // allow 2x past native pixels
  }

  toPlan(sx, sy) { return { x: (sx - this.tx) / this.scale, y: (sy - this.ty) / this.scale }; }
  toScreen(px, py) { return { x: px * this.scale + this.tx, y: py * this.scale + this.ty }; }

  zoomAt(sx, sy, factor) {
    const ns = Math.max(this.minScale || 0.01, Math.min(this.maxScale, this.scale * factor));
    const f = ns / this.scale;
    this.tx = sx - (sx - this.tx) * f;
    this.ty = sy - (sy - this.ty) * f;
    this.scale = ns;
    this.invalidate();
  }

  centerOn(px, py, minScale) {
    if (minScale && this.scale < minScale) this.scale = Math.min(minScale, this.maxScale);
    this.tx = this.vw / 2 - px * this.scale;
    this.ty = this.vh / 2 - py * this.scale;
    this.invalidate();
  }

  /* ---------- rendering ---------- */

  _loop() {
    if (this.destroyed) return;
    if (this.dirty) { this.dirty = false; this._draw(); }
    requestAnimationFrame(this._loop);
  }

  _draw() {
    const { ctx, dpr } = this;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.fillStyle = '#e9ecef';
    ctx.fillRect(0, 0, this.canvas.width, this.canvas.height);
    const src = this.source;
    if (!src) return;

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    // Sheet background
    const tl = this.toScreen(0, 0);
    const w = src.width * this.scale, h = src.height * this.scale;
    ctx.fillStyle = '#fff';
    ctx.shadowColor = 'rgba(0,0,0,.25)'; ctx.shadowBlur = 8;
    ctx.fillRect(tl.x, tl.y, w, h);
    ctx.shadowBlur = 0;

    ctx.globalAlpha = this.fade;
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(src.overview, tl.x, tl.y, w, h);
    if (src.hasTiles) this._drawTiles();
    ctx.globalAlpha = 1;

    this._drawPins();
  }

  _tileLevel() {
    const src = this.source;
    const need = this.scale * this.dpr; // px per plan unit needed
    if (need <= src.overviewDensity * 1.15) return null;
    const level = Math.ceil(Math.log2(need / src.overviewDensity));
    const density = Math.min(src.overviewDensity * Math.pow(2, level), src.maxDensity);
    if (density <= src.overviewDensity * 1.15) return null;
    return { level, density };
  }

  _drawTiles() {
    const lv = this._tileLevel();
    const want = new Set();
    if (lv) {
      const { level, density } = lv;
      const span = TILE_PX / density;
      const a = this.toPlan(0, 0), b = this.toPlan(this.vw, this.vh);
      const c0 = Math.max(0, Math.floor(a.x / span)), c1 = Math.min(Math.ceil(this.source.width / span) - 1, Math.floor(b.x / span));
      const r0 = Math.max(0, Math.floor(a.y / span)), r1 = Math.min(Math.ceil(this.source.height / span) - 1, Math.floor(b.y / span));
      const now = performance.now();
      // Draw from the center outward priority for loading
      const cx = (a.x + b.x) / 2, cy = (a.y + b.y) / 2;
      const order = [];
      for (let r = r0; r <= r1; r++) for (let c = c0; c <= c1; c++) {
        order.push({ c, r, d: Math.hypot((c + 0.5) * span - cx, (r + 0.5) * span - cy) });
      }
      order.sort((p, q) => p.d - q.d);
      for (const { c, r } of order) {
        const key = `${level}:${c}:${r}`;
        want.add(key);
        const t = this.tiles.get(key);
        const x = c * span, y = r * span;
        if (t) {
          t.used = now;
          const p = this.toScreen(x, y);
          this.ctx.drawImage(t.canvas, p.x, p.y, span * this.scale, span * this.scale);
        } else if (!this.pending.has(key) && this.pending.size < 2) {
          this._requestTile(key, x, y, density);
        }
      }
      if (order.length > 0 && order.some(o => !this.tiles.has(`${level}:${o.c}:${o.r}`))) {
        // keep loop going until all visible tiles land
        clearTimeout(this._retry);
        this._retry = setTimeout(() => this.invalidate(), 120);
      }
    }
    // cancel pending tiles no longer needed
    for (const [key, ac] of this.pending) if (!want.has(key)) { ac.abort(); this.pending.delete(key); }
    this._evict(want);
  }

  _requestTile(key, x, y, density) {
    const ac = new AbortController();
    this.pending.set(key, ac);
    this.source.renderTile(x, y, density, ac.signal).then(canvas => {
      if (this.pending.get(key) === ac) this.pending.delete(key);
      if (!canvas) return;
      if (ac.signal.aborted || this.destroyed) { releaseCanvas(canvas); return; }
      this.tiles.set(key, { canvas, used: performance.now() });
      this.invalidate();
    }).catch(err => {
      this.pending.delete(key);
      console.warn('tile render failed', err);
    });
  }

  _evict(want) {
    if (this.tiles.size <= MAX_TILES) return;
    const list = [...this.tiles.entries()].filter(([k]) => !want.has(k)).sort((a, b) => a[1].used - b[1].used);
    while (this.tiles.size > MAX_TILES && list.length) {
      const [k, t] = list.shift();
      releaseCanvas(t.canvas);
      this.tiles.delete(k);
    }
  }

  _drawPins() {
    const ctx = this.ctx;
    ctx.font = '600 12px -apple-system, system-ui, sans-serif';
    ctx.textBaseline = 'middle';
    const sorted = [...this.pins].sort((a, b) => (a.id === this.selectedId) - (b.id === this.selectedId));
    for (const pin of sorted) {
      const p = this.toScreen(pin.x, pin.y);
      if (p.x < -60 || p.y < -60 || p.x > this.vw + 60 || p.y > this.vh + 60) continue;
      const st = PIN_STYLE[pin.type];
      const sel = pin.id === this.selectedId;
      if (pin.type === 'C') { this._drawCamera(ctx, pin, p, sel); continue; }
      // direction wedge
      if (pin.dir != null) {
        const a = (pin.dir - 90) * Math.PI / 180;
        ctx.save();
        ctx.translate(p.x, p.y);
        ctx.rotate(a);
        ctx.beginPath();
        ctx.moveTo(0, 0);
        ctx.arc(0, 0, PIN_R + 22, -0.42, 0.42);
        ctx.closePath();
        ctx.fillStyle = st.color + '55';
        ctx.fill();
        ctx.strokeStyle = st.color;
        ctx.lineWidth = 1.5;
        ctx.stroke();
        ctx.restore();
      }
      ctx.beginPath();
      const r = PIN_R;
      if (st.shape === 'circle') ctx.arc(p.x, p.y, r, 0, Math.PI * 2);
      else if (st.shape === 'diamond') { ctx.moveTo(p.x, p.y - r - 2); ctx.lineTo(p.x + r + 2, p.y); ctx.lineTo(p.x, p.y + r + 2); ctx.lineTo(p.x - r - 2, p.y); ctx.closePath(); }
      else ctx.roundRect ? ctx.roundRect(p.x - r, p.y - r, r * 2, r * 2, 4) : ctx.rect(p.x - r, p.y - r, r * 2, r * 2);
      ctx.fillStyle = st.color;
      ctx.fill();
      ctx.lineWidth = sel ? 4 : 2;
      ctx.strokeStyle = sel ? '#ffd33d' : '#fff';
      ctx.stroke();
      // count inside
      const n = this.mediaCounts[pin.id] || 0;
      ctx.fillStyle = '#fff';
      ctx.textAlign = 'center';
      ctx.fillText(pin.type === 'S' ? String(n) : (n ? '✓' : '·'), p.x, p.y + 0.5);
      // label
      const label = pinLabel(pin);
      ctx.textAlign = 'left';
      const tw = ctx.measureText(label).width;
      // put the label on the side away from the direction wedge
      const left = pin.dir != null && pin.dir > 20 && pin.dir < 160;
      const lx = left ? p.x - r - 12 - tw : p.x + r + 4;
      ctx.fillStyle = 'rgba(255,255,255,.92)';
      ctx.fillRect(lx, p.y - 9, tw + 8, 18);
      ctx.strokeStyle = st.color; ctx.lineWidth = 1;
      ctx.strokeRect(lx, p.y - 9, tw + 8, 18);
      ctx.fillStyle = '#111';
      ctx.fillText(label, lx + 4, p.y + 0.5);
    }
  }

  _drawCamera(ctx, pin, p, sel) {
    const st = PIN_STYLE.C, r = PIN_R + 1;
    ctx.save();
    ctx.translate(p.x, p.y);
    ctx.fillStyle = st.color;
    ctx.strokeStyle = sel ? '#ffd33d' : '#fff';
    ctx.lineWidth = sel ? 4 : 2;
    if (pin.camType === '360') {
      ctx.beginPath(); ctx.arc(0, 0, r, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
      ctx.beginPath(); ctx.arc(0, 0, r * 0.45, 0, Math.PI * 2); ctx.fillStyle = '#fff'; ctx.fill();
    } else {
      ctx.rotate((pin.dir || 0) * Math.PI / 180);
      const path = new Path2D(cameraSymbolPath(pin.camType, r));
      ctx.fill(path); ctx.stroke(path);
    }
    ctx.restore();
    const label = pinLabel(pin);
    ctx.font = '600 12px -apple-system, system-ui, sans-serif';
    ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
    const tw = ctx.measureText(label).width;
    const d = pin.dir || 0;
    const left = pin.camType !== '360' && d > 20 && d < 160;
    const lx = left ? p.x - r - 12 - tw : p.x + r + 5;
    ctx.fillStyle = 'rgba(255,255,255,.92)'; ctx.fillRect(lx, p.y - 9, tw + 8, 18);
    ctx.strokeStyle = st.color; ctx.lineWidth = 1; ctx.strokeRect(lx, p.y - 9, tw + 8, 18);
    ctx.fillStyle = '#111'; ctx.fillText(label, lx + 4, p.y + 0.5);
  }

  hitPin(sx, sy) {
    let best = null, bd = 24;
    for (const pin of this.pins) {
      const p = this.toScreen(pin.x, pin.y);
      const d = Math.hypot(p.x - sx, p.y - sy);
      if (d < bd) { bd = d; best = pin; }
    }
    return best;
  }

  /* ---------- input ---------- */

  _bindEvents() {
    const el = this.canvas;
    el.addEventListener('pointerdown', e => this._down(e));
    el.addEventListener('pointermove', e => this._move(e));
    el.addEventListener('pointerup', e => this._up(e));
    el.addEventListener('pointercancel', e => this._up(e, true));
    el.addEventListener('wheel', e => {
      e.preventDefault();
      const r = el.getBoundingClientRect();
      this.zoomAt(e.clientX - r.left, e.clientY - r.top, Math.exp(-e.deltaY * 0.0015));
    }, { passive: false });
    // Block Safari's own pinch gesture on the canvas
    for (const t of ['gesturestart', 'gesturechange']) el.addEventListener(t, e => e.preventDefault());
  }

  _pt(e) { const r = this.canvas.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top }; }

  _down(e) {
    this.canvas.setPointerCapture(e.pointerId);
    const p = this._pt(e);
    this.pointers.set(e.pointerId, p);
    if (this.pointers.size === 1) {
      const hit = this.hitPin(p.x, p.y);
      this.gesture = { type: 'pending', start: p, last: p, t: performance.now(), hit,
        dragPin: hit && hit.id === this.selectedId ? hit : null };
    } else if (this.pointers.size === 2) {
      const [a, b] = [...this.pointers.values()];
      this.gesture = { type: 'pinch', dist: Math.hypot(a.x - b.x, a.y - b.y), mid: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 } };
    }
  }

  _move(e) {
    if (!this.pointers.has(e.pointerId)) return;
    const p = this._pt(e);
    this.pointers.set(e.pointerId, p);
    const g = this.gesture;
    if (!g) return;
    if (g.type === 'pinch' && this.pointers.size >= 2) {
      const [a, b] = [...this.pointers.values()];
      const dist = Math.hypot(a.x - b.x, a.y - b.y);
      const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
      this.tx += mid.x - g.mid.x; this.ty += mid.y - g.mid.y;
      if (g.dist > 0) this.zoomAt(mid.x, mid.y, dist / g.dist);
      g.dist = dist; g.mid = mid;
      this.invalidate();
      return;
    }
    if (g.type === 'pending' && Math.hypot(p.x - g.start.x, p.y - g.start.y) > 6) {
      g.type = g.dragPin ? 'dragpin' : 'pan';
    }
    if (g.type === 'pan') {
      this.tx += p.x - g.last.x; this.ty += p.y - g.last.y;
      this.invalidate();
    } else if (g.type === 'dragpin') {
      const q = this.toPlan(p.x, p.y);
      g.dragPin.x = Math.max(0, Math.min(this.source.width, q.x));
      g.dragPin.y = Math.max(0, Math.min(this.source.height, q.y));
      this.invalidate();
    }
    g.last = p;
  }

  _up(e, cancelled) {
    const g = this.gesture;
    this.pointers.delete(e.pointerId);
    if (!g) return;
    if (g.type === 'pinch') {
      if (this.pointers.size === 0) this.gesture = null;
      else { const p = [...this.pointers.values()][0]; this.gesture = { type: 'pan', start: p, last: p }; }
      return;
    }
    if (this.pointers.size === 0) {
      if (!cancelled && g.type === 'pending') {
        if (g.hit) this.onPinTap && this.onPinTap(g.hit);
        else if (this.source) {
          const q = this.toPlan(g.start.x, g.start.y);
          const inside = q.x >= 0 && q.y >= 0 && q.x <= this.source.width && q.y <= this.source.height;
          this.onTap && this.onTap(q, inside);
        }
      } else if (g.type === 'dragpin') {
        this.onPinMoved && this.onPinMoved(g.dragPin);
      }
      this.gesture = null;
    }
  }
}

// Job export (ZIP parts saved to Files) and import (restore as a job on this or another iPad).
import { all, put, get, byIndex, uid, deleteJob } from './db.js';
import { crc32Blob, crc32Bytes, buildZip, readZip } from './zip.js';
import { pinLabel, comparePins } from './viewer.js';

export const PART_LIMIT = (() => {
  try { const v = +localStorage.getItem('spp:partLimit'); if (v > 0) return v; } catch (e) { /* ignore */ }
  return 500 * 1024 * 1024;
})();
const FORMAT = 'site-photo-pins-export';

// Close gaps in pin numbers (S-001, S-002, S-004 -> S-001, S-002, S-003). Order is kept.
export async function renumberJob(job) {
  const pins = await byIndex('pins', 'jobId', job.id);
  let changed = 0;
  // Each type + person code is its own sequence (S-JP-001…, S-KM-001…).
  const groups = new Map();
  for (const p of pins) {
    const k = p.type + '|' + (p.code || '');
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(p);
  }
  for (const list of groups.values()) {
    list.sort((a, b) => a.num - b.num || a.created - b.created);
    for (const [i, p] of list.entries()) {
      if (p.num !== i + 1) { p.num = i + 1; await put('pins', p); changed++; }
    }
  }
  await put('jobs', job);
  return { changed, pins };
}

function safe(s) {
  return (s || 'job').replace(/[^\w\- ]+/g, '').trim().replace(/\s+/g, '_').slice(0, 60) || 'job';
}

function extFor(mime, name, fallback) {
  const fromName = name && /\.([a-z0-9]{2,5})$/i.exec(name);
  if (fromName) return fromName[1].toLowerCase();
  const map = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/heic': 'heic', 'video/quicktime': 'mov', 'video/mp4': 'mp4', 'application/pdf': 'pdf' };
  return map[mime] || fallback;
}

function stamp(d = new Date()) {
  const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}`;
}

// Build export parts. onProgress(text, fraction). Returns { parts: File[], summary }.
export async function prepareExport(job, appVersion, onProgress = () => {}) {
  onProgress('Numbering pins…', 0);
  await renumberJob(job);
  const sheets = (await byIndex('sheets', 'jobId', job.id)).sort((a, b) => a.order - b.order);
  const pins = await byIndex('pins', 'jobId', job.id);
  const media = await byIndex('media', 'jobId', job.id);
  const fileRecs = await byIndex('files', 'jobId', job.id);
  const fileById = new Map(fileRecs.map(f => [f.id, f]));
  const pinById = new Map(pins.map(p => [p.id, p]));

  // Decide a readable path for every stored file.
  const entries = []; // { id, path, blob, kind, group }
  const used = new Set();
  const add = (id, path, kind, group) => {
    const f = fileById.get(id);
    if (!f || entries.some(e => e.id === id)) return;
    let pth = path, n = 2;
    while (used.has(pth)) pth = path.replace(/(\.[^.]+)?$/, `_${n++}$1`);
    used.add(pth);
    entries.push({ id, path: pth, blob: f.blob, kind, group });
  };
  for (const s of sheets) {
    add(s.sourceFileId, `plans/${safe(s.name)}.${s.kind === 'pdf' ? 'pdf' : 'jpg'}`, 'plan', 0);
    if (s.overviewFileId) add(s.overviewFileId, `plans/overview_${safe(s.name)}.jpg`, 'overview', 0);
  }
  const sortedMedia = [...media].sort((a, b) =>
    comparePins(pinById.get(a.pinId), pinById.get(b.pinId)) || a.order - b.order);
  const indexInPin = new Map();
  for (const m of sortedMedia) {
    const pin = pinById.get(m.pinId);
    const k = (indexInPin.get(pin.id) || 0) + 1;
    indexInPin.set(pin.id, k);
    const label = pin.type === 'S' || pin.type === 'C' ? `${pinLabel(pin)}-${k}` : pinLabel(pin);
    m._label = label;
    if (m.thumbId) add(m.thumbId, `thumbs/${label}.jpg`, 'thumb', 0);
    add(m.fileId, `media/${label}.${extFor(m.mime, m.name, m.kind === 'video' ? 'mov' : 'jpg')}`, m.kind, 1);
  }

  // Checksums (streamed).
  const total = entries.reduce((s, e) => s + e.blob.size, 0);
  let done = 0;
  for (const [i, e] of entries.entries()) {
    e.crc = await crc32Blob(e.blob, n => {
      done += n;
      onProgress(`Checking files (${i + 1} of ${entries.length})…`, total ? done / total : 1);
    });
  }

  // Split into parts: small files first, then media, each part up to PART_LIMIT.
  const parts = [[]];
  let size = 0;
  for (const e of entries) {
    if (size > 0 && size + e.blob.size > PART_LIMIT) { parts.push([]); size = 0; }
    parts[parts.length - 1].push(e);
    e.part = parts.length;
    size += e.blob.size;
  }

  const strip = o => { const c = { ...o }; delete c.blob; delete c._label; return c; };
  const manifest = {
    format: FORMAT, formatVersion: 1, appVersion, exportedAt: new Date().toISOString(), parts: parts.length,
    job: strip(job), sheets: sheets.map(strip), pins: pins.map(strip),
    media: sortedMedia.map(m => ({ ...strip(m), label: m._label })),
    files: entries.map(e => ({ id: e.id, path: e.path, kind: e.kind, part: e.part, size: e.blob.size, crc: e.crc })),
  };
  const manifestBytes = new TextEncoder().encode(JSON.stringify(manifest, null, 1));
  const counts = t => pins.filter(p => p.type === t).length;
  const readme = new TextEncoder().encode([
    `Site Photo Pins export — ${job.name}`,
    `Exported ${new Date().toLocaleString()} (app ${appVersion})`,
    `Part files: ${parts.length}. Keep all parts together; import them all at once to restore.`,
    `Pins: ${counts('S')} photo, ${counts('R')} 360, ${counts('V')} video. Files: ${entries.length}.`,
    '',
    'Folders: plans/ (floor plans), media/ (original photos, 360 images, videos named by pin ID), thumbs/ (previews).',
    'manifest.json lists every file with its part number and CRC32 checksum.',
  ].join('\r\n'));

  const base = `${[job.projectNo ? safe(job.projectNo) : '', safe(job.name)].filter(Boolean).join('_')}_${stamp()}`;
  const files = parts.map((list, i) => {
    const zipEntries = [
      { name: 'manifest.json', blob: new Blob([manifestBytes]), crc: crc32Bytes(manifestBytes) },
      ...(i === 0 ? [{ name: 'README.txt', blob: new Blob([readme]), crc: crc32Bytes(readme) }] : []),
      ...list.map(e => ({ name: e.path, blob: e.blob, crc: e.crc })),
    ];
    const name = parts.length > 1 ? `${base}_part${i + 1}of${parts.length}.zip` : `${base}.zip`;
    return new File([buildZip(zipEntries)], name, { type: 'application/zip' });
  });
  onProgress('Ready', 1);
  return { parts: files, summary: { files: entries.length, bytes: total, pins: pins.length, sheets: sheets.length } };
}

// Save one part: the iPad share sheet ("Save to Files"), or a download elsewhere.
// Must be called directly from a tap.
export async function savePart(file) {
  if (navigator.canShare && navigator.canShare({ files: [file] })) {
    try {
      // Share the file alone: extra title/text items can make some apps (e.g. Outlook) ignore the file name.
      await navigator.share({ files: [file] });
      return 'shared';
    } catch (e) {
      if (e && e.name === 'AbortError') return 'cancelled';
      throw e;
    }
  }
  const url = URL.createObjectURL(file);
  const a = document.createElement('a');
  a.href = url; a.download = file.name;
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
  return 'downloaded';
}

const CHUNK = 8 * 1024 * 1024;
async function materialize(blob, type) {
  const chunks = [];
  for (let o = 0; o < blob.size; o += CHUNK) chunks.push(await blob.slice(o, Math.min(blob.size, o + CHUNK)).arrayBuffer());
  return new Blob(chunks, { type });
}

async function verifyStored(id, size, path) {
  const rec = await get('files', id);
  if (!rec || !rec.blob || rec.blob.size !== size) throw new Error(`Could not store ${path}`);
  try {
    await rec.blob.slice(0, 16).arrayBuffer();
    if (size > 16) await rec.blob.slice(size - 16, size).arrayBuffer();
  } catch (e) { throw new Error(`Stored copy of ${path} is unreadable`); }
}

// Import one or more export parts as a job. Returns { jobId, problems }.
export async function importParts(zipFiles, onProgress = () => {}) {
  onProgress('Reading parts…', 0);
  const contents = new Map(); // path -> entry
  let manifest = null;
  for (const f of zipFiles) {
    const entries = await readZip(f);
    for (const e of entries) {
      if (e.name === 'manifest.json') {
        const m = JSON.parse(await e.blob.text());
        if (m.format !== FORMAT) throw new Error(`${f.name} is not a Site Photo Pins export`);
        if (manifest && manifest.exportedAt !== m.exportedAt) throw new Error('These parts come from different exports');
        manifest = m;
      } else contents.set(e.name, e);
    }
  }
  if (!manifest) throw new Error('No manifest found in the selected files');

  const missing = manifest.files.filter(f => !contents.has(f.path));
  if (missing.length) {
    const partsMissing = [...new Set(missing.map(f => f.part))].sort((a, b) => a - b);
    throw new Error(`Missing part(s) ${partsMissing.join(', ')} of ${manifest.parts}. Select all parts together.`);
  }

  // Verify checksums before writing anything.
  const total = manifest.files.reduce((s, f) => s + f.size, 0);
  let done = 0;
  const problems = [];
  for (const [i, f] of manifest.files.entries()) {
    const e = contents.get(f.path);
    const crc = await crc32Blob(e.blob, n => { done += n; onProgress(`Verifying ${i + 1} of ${manifest.files.length}…`, total ? done / total : 1); });
    if (crc !== f.crc || e.size !== f.size) problems.push(f.path);
  }
  if (problems.length) throw new Error(`${problems.length} file(s) failed verification (damaged copy): ${problems.slice(0, 5).join(', ')}`);

  // Everything gets fresh IDs so an import never overwrites an existing job.
  const jobs = await all('jobs');
  const newJobId = uid('j_');
  const idMap = new Map();
  const mapId = old => { if (!old) return old; if (!idMap.has(old)) idMap.set(old, uid('x_')); return idMap.get(old); };
  for (const f of manifest.files) idMap.set(f.id, uid('f_'));

  try {
  let k = 0;
  for (const f of manifest.files) {
    onProgress(`Saving ${++k} of ${manifest.files.length}…`, k / manifest.files.length);
    const e = contents.get(f.path);
    const type = manifest.media.find(m => m.fileId === f.id)?.mime ||
      (f.path.endsWith('.pdf') ? 'application/pdf' : f.kind === 'video' ? 'video/quicktime' : 'image/jpeg');
    // Copy the bytes out of the picked ZIP. On iPad, storing a slice of a picked file can save
    // only a reference to a temporary copy that iPadOS deletes later, leaving unreadable data.
    const blob = await materialize(e.blob, type);
    const id = idMap.get(f.id);
    await put('files', { id, jobId: newJobId, blob, type, size: blob.size, kind: f.kind });
    await verifyStored(id, f.size, f.path);
  }
  for (const s of manifest.sheets) {
    await put('sheets', { ...s, id: mapId(s.id), jobId: newJobId, sourceFileId: idMap.get(s.sourceFileId) || null,
      overviewFileId: idMap.get(s.overviewFileId) || null });
  }
  for (const p of manifest.pins) await put('pins', { ...p, id: mapId(p.id), jobId: newJobId, sheetId: mapId(p.sheetId) });
  for (const m of manifest.media) {
    const rec = { ...m, id: mapId(m.id), jobId: newJobId, pinId: mapId(m.pinId), fileId: idMap.get(m.fileId), thumbId: idMap.get(m.thumbId) || null };
    delete rec.label;
    await put('media', rec);
  }
  const name = jobs.some(j => j.name === manifest.job.name) ? `${manifest.job.name} (imported)` : manifest.job.name;
  await put('jobs', { ...manifest.job, id: newJobId, name, importedAt: Date.now(), exportedAt: null, updated: Date.now() });
  } catch (e) {
    await deleteJob(newJobId).catch(() => {}); // remove anything half-written
    throw e;
  }
  onProgress('Done', 1);
  return { jobId: newJobId, name, files: manifest.files.length };
}

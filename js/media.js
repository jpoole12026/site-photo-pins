// Media intake: originals are stored untouched; small thumbnails are made for the UI.
import { put, putFile, uid } from './db.js';
import { releaseCanvas } from './plansource.js';

const THUMB = 360;

function toBlob(c, q = 0.8) {
  return new Promise((res, rej) => c.toBlob(b => (b ? res(b) : rej(new Error('thumbnail failed'))), 'image/jpeg', q));
}

async function thumbFromDrawable(src, w, h) {
  const s = Math.min(1, THUMB / Math.max(w, h));
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.round(w * s));
  c.height = Math.max(1, Math.round(h * s));
  c.getContext('2d').drawImage(src, 0, 0, c.width, c.height);
  const b = await toBlob(c);
  releaseCanvas(c);
  return b;
}

async function imageInfo(file) {
  const bmp = await createImageBitmap(file); // applies EXIF orientation
  const info = { width: bmp.width, height: bmp.height, thumb: await thumbFromDrawable(bmp, bmp.width, bmp.height) };
  bmp.close && bmp.close();
  return info;
}

function videoInfo(file) {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(file);
    const v = document.createElement('video');
    v.muted = true; v.playsInline = true; v.preload = 'auto';
    v.setAttribute('playsinline', '');
    let done = false;
    const finish = async (ok) => {
      if (done) return; done = true;
      let thumb = null;
      try { if (ok && v.videoWidth) thumb = await thumbFromDrawable(v, v.videoWidth, v.videoHeight); } catch (e) { /* ignore */ }
      const info = { width: v.videoWidth || null, height: v.videoHeight || null, duration: isFinite(v.duration) ? v.duration : null, thumb };
      URL.revokeObjectURL(url);
      v.removeAttribute('src'); v.load();
      resolve(info);
    };
    v.addEventListener('loadedmetadata', () => { try { v.currentTime = Math.min(0.5, (v.duration || 1) / 2); } catch (e) { finish(true); } });
    v.addEventListener('seeked', () => finish(true));
    v.addEventListener('error', () => finish(false));
    setTimeout(() => finish(!!v.videoWidth), 8000);
    v.src = url;
  });
}

// kind: 'photo' | 'pano' | 'video'
export async function addMedia(pin, file, kind, order) {
  const info = kind === 'video' ? await videoInfo(file) : await imageInfo(file);
  const fileId = await putFile(pin.jobId, file, { kind });
  const thumbId = info.thumb ? await putFile(pin.jobId, info.thumb, { kind: 'thumb' }) : null;
  const m = {
    id: uid('m_'),
    jobId: pin.jobId,
    pinId: pin.id,
    kind,
    fileId,
    thumbId,
    name: file.name || null,
    mime: file.type || null,
    size: file.size,
    width: info.width,
    height: info.height,
    duration: info.duration || null,
    caption: '',
    order,
    created: Date.now(),
    lastModified: file.lastModified || null,
  };
  await put('media', m);
  return m;
}

export function isLikelyPano(m) {
  return m.width && m.height && Math.abs(m.width / m.height - 2) < 0.08;
}

export function fmtBytes(n) {
  if (n == null) return '';
  if (n < 1024) return n + ' B';
  if (n < 1048576) return (n / 1024).toFixed(0) + ' KB';
  if (n < 1073741824) return (n / 1048576).toFixed(1) + ' MB';
  return (n / 1073741824).toFixed(2) + ' GB';
}

export function fmtDuration(s) {
  if (!s) return '';
  const m = Math.floor(s / 60), r = Math.round(s % 60);
  return `${m}:${String(r).padStart(2, '0')}`;
}

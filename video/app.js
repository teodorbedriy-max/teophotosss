import {
  Input, ALL_FORMATS, BlobSource, CanvasSink, Output, Mp4OutputFormat, BufferTarget, StreamTarget,
  Conversion, Quality, canEncodeVideo, canEncodeAudio, CanvasSource, AudioBufferSource, AudioBufferSink,
} from './mediabunny.min.mjs';
import { Renderer } from './gl.js';
import { gaussSmooth } from './stab.js';

const $ = (id) => document.getElementById(id);
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const fmt = (t) => { t = Math.max(0, t); const m = Math.floor(t / 60), s = t - m * 60; return `${m}:${s.toFixed(2).padStart(5, '0')}`; };

const COLOR = [
  ['exposure', 'Експозиція', -100, 100], ['contrast', 'Контраст', -100, 100],
  ['highlights', 'Світлі', -100, 100], ['shadows', 'Тіні', -100, 100], ['blacks', 'Чорні', -100, 100],
  ['temperature', 'Температура', -100, 100], ['tint', 'Відтінок', -100, 100],
  ['vibrance', 'Соковитість', -100, 100], ['saturation', 'Насиченість', -100, 100],
  ['sharpness', 'Різкість', 0, 100], ['fade', 'Вицвітання', 0, 100],
  ['halation', 'Halation', 0, 100], ['halRadius', '· радіус', 0, 100], ['halThreshold', '· поріг', 0, 100],
];
const defColor = () => Object.fromEntries(COLOR.map(k => [k[0], 0]));
const ASPECTS = [['orig', 'Оригінал', null], ['9:16', '9:16', 9 / 16], ['4:5', '4:5', 4 / 5], ['1:1', '1:1', 1], ['16:9', '16:9', 16 / 9]];
const STAB = [['off', 'Вимк'], ['smooth', 'Плавна'], ['tripod', 'Штатив'], ['track', 'По точці']];
const TRACKMODES = [['lock', 'Тримати на місці'], ['smooth', 'Плавно'], ['center', 'Точка в центрі']];

const LS = {
  get(k, d) { try { const v = localStorage.getItem('tvl-' + k); return v ? JSON.parse(v) : d; } catch { return d; } },
  set(k, v) { try { localStorage.setItem('tvl-' + k, JSON.stringify(v)); } catch {} },
};

const S = { clips: [], sel: null, t: 0, playTok: 0, playing: false, before: false, mode: null, dir: null, busy: false };
let nextId = 1;
const view = $('view'), overlay = $('overlay');
let R;
try { R = new Renderer(view); } catch (e) { alert(e.message); }

/* ---------------- clips ---------------- */

async function addFiles(list) {
  const files = [...list].filter(f => /^video\//.test(f.type) || /\.(mov|mp4|m4v)$/i.test(f.name));
  for (const f of files) {
    const base = S.clips[0];
    const c = {
      id: nextId++, file: f, name: f.name, st: 'Відкриваю…', stCls: 'busy',
      color: $('colorAll').checked && base ? { ...base.color } : LS.get('color', defColor()),
      crop: { aspect: base ? base.crop.aspect : 'orig', scale: 1, cx: 0, cy: 0 },
      stab: base ? { ...base.stab } : { mode: 'off', strength: 50, maxZoom: 1.2, trackMode: 'lock' },
      pick: null, an: null, xf: null,
    };
    S.clips.push(c); renderList();
    try { await openClip(c); c.st = ''; c.stCls = ''; }
    catch (e) { console.error(e); c.st = 'Помилка: ' + e.message; c.stCls = 'err'; }
    renderList();
    if (!S.sel && !c.stCls) select(c);
  }
  $('exportAll').disabled = !S.clips.some(c => c.track);
}

async function openClip(c) {
  c.input = new Input({ source: new BlobSource(c.file), formats: ALL_FORMATS });
  c.track = await c.input.getPrimaryVideoTrack();
  if (!c.track) throw new Error('немає відео');
  if (!(await c.track.canDecode())) throw new Error(`браузер не декодує ${c.track.codec || 'цей кодек'} (для Sony: 8-біт 4:2:0 / XAVC S; або спробуй Chrome)`);
  c.w = c.track.displayWidth; c.h = c.track.displayHeight;
  c.start = await c.track.getFirstTimestamp();
  c.end = await c.track.computeDuration();
  const st = await c.track.computePacketStats(120);
  c.fps = isFinite(st.averagePacketRate) ? st.averagePacketRate : 30;
  c.srcBitrate = isFinite(st.averageBitrate) ? st.averageBitrate : 0;
  c.trim = { in: c.start, out: c.end };
  setPreviewSize(c);
  c.pv = new CanvasSink(viewTrack(c), { width: c.pw, height: c.ph, fit: 'fill', poolSize: 3 });
  queueProxy(c);
  const th = new CanvasSink(c.track, { width: 108, height: 108, fit: 'cover' });
  const wc = await th.getCanvas(c.start + (c.end - c.start) * 0.15);
  c.thumb = wc ? wc.canvas.toDataURL('image/jpeg', 0.7) : '';
}

let dragClip = null;
function updateMontageBtn() {
  const n = S.clips.filter(c => c.track && !c.skip).length;
  $('montageBtn').disabled = n < 2 || S.busy;
  $('montageBtn').textContent = n >= 2 ? `Склеїти в одне (${n})` : 'Склеїти в одне';
}
function renderList() {
  updateMontageBtn();
  const box = $('clips');
  if (!S.clips.length) { box.innerHTML = '<div class="drop-hint">Перетягни сюди відео<br>(можна багато одразу)</div>'; return; }
  box.innerHTML = '';
  for (const c of S.clips) {
    const d = document.createElement('div');
    d.className = 'clip' + (S.sel === c ? ' sel' : '') + (c.skip ? ' skip' : '');
    d.draggable = true;
    d.ondragstart = (e) => { dragClip = c; e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/x-clip', String(c.id)); };
    d.ondragover = (e) => { if (dragClip) { e.preventDefault(); d.classList.add('dropto'); } };
    d.ondragleave = () => d.classList.remove('dropto');
    d.ondrop = (e) => {
      if (!dragClip) return; e.preventDefault(); e.stopPropagation();
      const from = S.clips.indexOf(dragClip); S.clips.splice(from, 1);
      S.clips.splice(S.clips.indexOf(c) + (from <= S.clips.indexOf(c) ? 1 : 0), 0, dragClip);
      dragClip = null; renderList();
    };
    d.ondragend = () => { dragClip = null; };
    const dur = c.trim ? c.trim.out - c.trim.in : 0;
    d.innerHTML = `${c.thumb ? `<img src="${c.thumb}">` : '<div class="ph"></div>'}
      <div class="meta"><div class="name"></div>
      <div class="sub">${c.w ? `${c.w}×${c.h} · ${Math.round(c.fps)} fps · ${fmt(dur)}` : ''}</div>
      <div class="st ${c.stCls || ''}">${c.st || ''}</div></div><button class="x" title="Прибрати">✕</button>
      <label class="inc" title="Брати в спільне відео"><input type="checkbox" ${c.skip ? '' : 'checked'}></label>`;
    d.querySelector('.inc input').onchange = (e) => { c.skip = !e.target.checked; d.classList.toggle('skip', c.skip); updateMontageBtn(); };
    d.querySelector('.name').textContent = c.name;
    d.onclick = (e) => { if (e.target.closest('.inc')) return; if (e.target.classList.contains('x')) return removeClip(c); if (c.track) select(c); };
    box.appendChild(d);
  }
  if (S.clips.length > 1) box.insertAdjacentHTML('beforeend', '<div id="listHint">Галочка — брати фрагмент у спільне відео. Перетягуй відео, щоб змінити порядок.</div>');
}

function setStatus(c, txt, cls = 'busy') {
  c.st = txt; c.stCls = cls;
  const i = S.clips.indexOf(c), el = $('clips').children[i];
  if (el) { const s = el.querySelector('.st'); s.textContent = txt; s.className = 'st ' + cls; }
}

function removeClip(c) {
  if (S.busy) return toast('Зачекай, поки закінчиться експорт');
  S.clips.splice(S.clips.indexOf(c), 1);
  if (S.sel === c) { S.sel = null; stop(); const n = S.clips.find(x => x.track); n ? select(n) : showEmpty(); }
  renderList();
  $('exportAll').disabled = !S.clips.some(c => c.track);
}

function showEmpty() {
  $('empty').classList.remove('hidden'); $('stageInner').classList.add('hidden');
  $('exportOne').disabled = true;
}

async function select(c) {
  stop();
  // free memory of the previous clip's analysis frames (motion & track path are kept)
  if (S.sel && S.sel !== c) freeAnalysis(S.sel);
  S.sel = c; S.mode = null;
  queueProxy(c, true);
  $('empty').classList.add('hidden'); $('stageInner').classList.remove('hidden');
  $('exportOne').disabled = false;
  renderList(); syncPanel(); buildThumbs(c);
  S.t = c.trim.in;
  await seek(S.t);
}

/* ---------------- geometry ---------------- */

function cropRect(c, full, aspOverride) {
  const A = c.w / c.h;
  if (full) return { cc: [0, 0], cs: [A, 1] };
  const asp = aspOverride || ((ASPECTS.find(a => a[0] === c.crop.aspect) || ASPECTS[0])[2] ?? A);
  let cw, ch;
  if (asp > A) { cw = A; ch = A / asp; } else { ch = 1; cw = asp; }
  cw *= c.crop.scale; ch *= c.crop.scale;
  c.crop.cx = clamp(c.crop.cx, -(A - cw) / 2, (A - cw) / 2);
  c.crop.cy = clamp(c.crop.cy, -(1 - ch) / 2, (1 - ch) / 2);
  return { cc: [c.crop.cx, c.crop.cy], cs: [cw, ch] };
}

function outSize(c) {
  const r = cropRect(c);
  return [Math.round(r.cs[0] * c.h / 2) * 2, Math.round(r.cs[1] * c.h / 2) * 2];
}

function idxAt(times, t) {
  let lo = 0, hi = times.length - 1;
  if (t <= times[0]) return 0;
  while (lo < hi) { const m = (lo + hi + 1) >> 1; if (times[m] <= t + 1e-4) lo = m; else hi = m - 1; }
  return lo;
}

function geoAt(c, t, opts = {}) {
  const g = { ...cropRect(c, opts.full, opts.aspect), zoom: 1, a: 0, ox: 0, oy: 0 };
  if (opts.full || opts.raw || !c.xf || c.stab.mode === 'off') return g;
  const x = c.xf, k = clamp(idxAt(c.an.times, t) - x.i0, 0, x.a.length - 1);
  g.zoom = x.zoom; g.a = x.a[k]; g.ox = x.ox[k]; g.oy = x.oy[k];
  return g;
}

/* ---------------- stabilization ---------------- */

// Heavy maths runs in a worker; the main thread only decodes small grey frames and hands them over.
const worker = new Worker(new URL('./worker.js', import.meta.url), { type: 'module' });
let rid = 0; const pending = new Map();
worker.onmessage = (e) => {
  const p = pending.get(e.data.rid); if (!p) return; pending.delete(e.data.rid);
  e.data.error ? p.rej(new Error(e.data.error)) : p.res(e.data);
};
const wcall = (msg, transfer = []) => new Promise((res, rej) => { const id = ++rid; pending.set(id, { res, rej }); worker.postMessage({ ...msg, rid: id, ack: msg.op === 'frame' ? id : undefined }, transfer); });

async function analyze(c, { motion, keep }, prog) {
  const nEst = Math.ceil((c.end - c.start) * c.fps) + 10;
  const r = Math.min(c.w, c.h) / Math.max(c.w, c.h);
  // small analysis frames: <= 400 px on the long side, and <= ~120 MB if frames must be kept for tracking
  let long = keep ? Math.floor(Math.sqrt(120e6 / (nEst * r))) : 400;
  long = clamp(long, 160, 400);
  let aw = c.w >= c.h ? long : Math.round(long * r), ah = c.w >= c.h ? Math.round(long * r) : long;
  aw &= ~1; ah &= ~1;
  const sink = new CanvasSink(viewTrack(c), { width: aw, height: ah, fit: 'fill', poolSize: 1 });
  worker.postMessage({ op: 'begin', id: c.id, w: aw, h: ah, motion, keep });
  const times = [];
  let n = 0;
  for await (const wc of sink.canvases()) {
    const ctx = wc.canvas.getContext('2d', { willReadFrequently: true });
    const d = ctx.getImageData(0, 0, aw, ah).data;
    const g = new Uint8Array(aw * ah);
    for (let i = 0, j = 0; i < g.length; i++, j += 4) g[i] = (d[j] * 77 + d[j + 1] * 150 + d[j + 2] * 29) >> 8;
    times.push(wc.timestamp);
    n++;
    if (n % 6 === 0) { await wcall({ op: 'frame', id: c.id, buf: g.buffer }, [g.buffer]); prog && prog(Math.min(0.99, n / nEst)); await sleep(0); }
    else worker.postMessage({ op: 'frame', id: c.id, buf: g.buffer }, [g.buffer]);
  }
  const res = await wcall({ op: 'end', id: c.id });
  const old = c.an;
  c.an = { times, aw, ah, motion: res.motion || old?.motion || null, path: old && old.aw === aw ? old.path : null, kept: keep };
  return c.an;
}

function freeAnalysis(c) {
  if (c?.an?.kept) { worker.postMessage({ op: 'free', id: c.id }); c.an.kept = false; }
}

async function ensureStab(c, prog = () => {}) {
  const m = c.stab.mode;
  if (m === 'off') { c.xf = null; return; }
  if (m === 'track' && !c.pick) { c.xf = null; return; }
  const needMotion = (m === 'smooth' || m === 'tripod') && !c.an?.motion;
  const needPath = m === 'track' && !c.an?.path;
  if (needMotion || (needPath && !c.an?.kept)) await analyze(c, { motion: needMotion, keep: needPath }, prog);
  if (needPath) {
    const an = c.an, i0 = idxAt(an.times, c.pick.t);
    const res = await wcall({ op: 'track', id: c.id, i0, x: c.pick.x * an.ah + an.aw / 2, y: c.pick.y * an.ah + an.ah / 2 });
    an.path = res.path;
  }
  computeXf(c);
}

function computeXf(c) {
  const an = c.an, m = c.stab.mode;
  if (!an || m === 'off' || (m === 'track' && !an.path) || ((m === 'smooth' || m === 'tripod') && !an.motion)) { c.xf = null; return; }
  const i0 = idxAt(an.times, c.trim.in), i1 = Math.max(i0, idxAt(an.times, c.trim.out - 1e-3));
  const n = i1 - i0 + 1;
  const sigma = 2 + c.stab.strength * 0.6;
  const A = new Float64Array(n), X = new Float64Array(n), Y = new Float64Array(n);
  let offs; // (z) => {a, ox, oy}
  if (m === 'smooth' || m === 'tripod') {
    let a = 0, x = 0, y = 0;
    for (let k = 1; k < n; k++) {
      const mo = an.motion[i0 + k], cs = Math.cos(mo.a), sn = Math.sin(mo.a);
      const nx = cs * x - sn * y + mo.x, ny = sn * x + cs * y + mo.y;
      a += mo.a; x = nx; y = ny; A[k] = a; X[k] = x; Y[k] = y;
    }
    const As = m === 'tripod' ? new Float64Array(n) : gaussSmooth(A, sigma);
    const Xs = m === 'tripod' ? new Float64Array(n) : gaussSmooth(X, sigma);
    const Ys = m === 'tripod' ? new Float64Array(n) : gaussSmooth(Y, sigma);
    const ra = new Float64Array(n), ox = new Float64Array(n), oy = new Float64Array(n);
    for (let k = 0; k < n; k++) {
      const da = A[k] - As[k], cs = Math.cos(da), sn = Math.sin(da);
      ra[k] = da; ox[k] = X[k] - (cs * Xs[k] - sn * Ys[k]); oy[k] = Y[k] - (sn * Xs[k] + cs * Ys[k]);
    }
    offs = () => ({ a: ra, ox, oy });
  } else {
    const P = an.path, ref = P[idxAt(an.times, c.pick.t)];
    for (let k = 0; k < n; k++) { const p = P[i0 + k]; X[k] = (p[0] - an.aw / 2) / an.ah; Y[k] = (p[1] - an.ah / 2) / an.ah; }
    const rx = (ref[0] - an.aw / 2) / an.ah, ry = (ref[1] - an.ah / 2) / an.ah;
    const tm = c.stab.trackMode;
    if (tm === 'lock') {
      const ox = X.map(v => v - rx), oy = Y.map(v => v - ry);
      offs = () => ({ a: A, ox, oy });
    } else if (tm === 'smooth') {
      const Xs = gaussSmooth(X, sigma), Ys = gaussSmooth(Y, sigma);
      const ox = X.map((v, k) => v - Xs[k]), oy = Y.map((v, k) => v - Ys[k]);
      offs = () => ({ a: A, ox, oy });
    } else {
      const cr = cropRect(c);
      offs = (z) => ({ a: A, ox: X.map(v => v - cr.cc[0] / z), oy: Y.map(v => v - cr.cc[1] / z) });
    }
  }
  // auto zoom: smallest zoom (<= max) that keeps the frame edges out of view
  const r = cropRect(c), Af = c.w / c.h, eps = 1e-4;
  const fits = (z) => {
    const o = offs(z);
    for (let k = 0; k < n; k++) {
      const cs = Math.cos(o.a[k]), sn = Math.sin(o.a[k]);
      for (const sx of [-1, 1]) for (const sy of [-1, 1]) {
        const qx = (r.cc[0] + sx * r.cs[0] / 2) / z, qy = (r.cc[1] + sy * r.cs[1] / 2) / z;
        const px = cs * qx - sn * qy + o.ox[k], py = sn * qx + cs * qy + o.oy[k];
        if (Math.abs(px) > Af / 2 + eps || Math.abs(py) > 0.5 + eps) return false;
      }
    }
    return true;
  };
  const zMax = c.stab.maxZoom;
  let zoom;
  if (fits(1)) zoom = 1;
  else if (!fits(zMax)) zoom = zMax;
  else { let lo = 1, hi = zMax; for (let i = 0; i < 18; i++) { const mid = (lo + hi) / 2; if (fits(mid)) hi = mid; else lo = mid; } zoom = hi; }
  const o = offs(zoom);
  c.xf = { i0, a: o.a, ox: o.ox, oy: o.oy, zoom, edges: !fits(zoom) };
}

/* ---------------- preview ---------------- */

let drawTok = 0, lastFrame = null;
async function seek(t) {
  const c = S.sel; if (!c) return;
  const tok = ++drawTok;
  let wc;
  try { wc = await c.pv.getCanvas(Math.max(t, c.start)); }
  catch (e) { console.warn('preview decoder reset', e); resetPreview(c); try { wc = await c.pv.getCanvas(Math.max(t, c.start)); } catch { return; } }
  if (tok !== drawTok || !wc) return;
  draw(wc.canvas, wc.timestamp);
}

function resetPreview(c) {
  setPreviewSize(c);
  c.pv = new CanvasSink(viewTrack(c), { width: c.pw, height: c.ph, fit: 'fill', poolSize: 3 });
}

/* ---------------- preview proxies ----------------
   Decoding 4K60 HEVC for every preview frame is what makes the page lag. Each clip gets a small
   H.264 copy (proxy) in memory; preview, scrubbing and stabilization analysis read the proxy,
   export always reads the original file. */

const pvq = () => $('pvqSel').value; // '360' | '540' | '720' | 'orig'
function setPreviewSize(c) {
  const q = pvq();
  const short = q === 'orig' ? Math.min(1080, Math.min(c.w, c.h)) : Math.min(+q, Math.min(c.w, c.h));
  const k = short / Math.min(c.w, c.h);
  c.pw = Math.round(c.w * k / 2) * 2; c.ph = Math.round(c.h * k / 2) * 2;
}
function viewTrack(c) { return pvq() !== 'orig' && c.proxy && c.proxy.q === pvq() ? c.proxy.track : c.track; }

const proxyQueue = [];
let proxyBusy = false;
function queueProxy(c, front) {
  if (pvq() === 'orig' || (c.proxy && c.proxy.q === pvq())) return;
  const i = proxyQueue.indexOf(c); if (i >= 0) proxyQueue.splice(i, 1);
  front ? proxyQueue.unshift(c) : proxyQueue.push(c);
  pumpProxies();
}
async function pumpProxies() {
  if (proxyBusy) return;
  proxyBusy = true;
  while (proxyQueue.length) {
    while (S.busy) await sleep(1000); // don't compete with an export
    const c = proxyQueue.shift();
    if (!S.clips.includes(c) || pvq() === 'orig' || (c.proxy && c.proxy.q === pvq())) continue;
    try { await makeProxy(c, pvq()); } catch (e) { console.warn('proxy failed', c.name, e); setStatus(c, '', ''); }
  }
  proxyBusy = false;
}
async function makeProxy(c, q) {
  const short = Math.min(+q, Math.min(c.w, c.h));
  const k = short / Math.min(c.w, c.h);
  const W = Math.round(c.w * k / 2) * 2, H = Math.round(c.h * k / 2) * 2;
  const target = new BufferTarget();
  const output = new Output({ format: new Mp4OutputFormat({ fastStart: 'in-memory' }), target });
  const conv = await Conversion.init({
    input: new Input({ source: new BlobSource(c.file), formats: ALL_FORMATS }), output,
    video: { width: W, height: H, fit: 'fill', allowTransformationMetadata: false, codec: 'avc', forceTranscode: true,
      quality: new Quality({ bitrate: Math.round(W * H * Math.min(c.fps, 60) * 0.12) }), keyFrameInterval: 0.5 },
    audio: { discard: true },
  });
  conv.onProgress = (p) => setStatus(c, `Готую швидкий перегляд ${Math.round(p * 100)}%`);
  await conv.execute();
  const input = new Input({ source: new BlobSource(new Blob([target.buffer], { type: 'video/mp4' })), formats: ALL_FORMATS });
  const track = await input.getPrimaryVideoTrack();
  c.proxy = { q, input, track };
  setStatus(c, '', '');
  if (S.sel === c && !S.playing) { resetPreview(c); seek(S.t); }
}

function draw(src, ts) {
  const c = S.sel; if (!c || !R) return;
  lastFrame = { src, ts };
  const full = S.mode === 'pick' || S.mode === 'crop';
  const g = geoAt(c, ts, { full, raw: S.before });
  // canvas size: output aspect, max 1280 on the long side
  const k = Math.min(c.pw / (g.cs[0] * c.ph), 1);
  let W = Math.round(g.cs[0] * c.ph * k), H = Math.round(g.cs[1] * c.ph * k);
  if (view.width !== W || view.height !== H) { view.width = W; view.height = H; }
  R.render(src, src.width, src.height, g, S.before ? null : c.color);
  drawOverlay(c, ts);
  updateTime();
}

function redraw() { if (lastFrame && S.sel) draw(lastFrame.src, lastFrame.ts); }

function drawOverlay(c, ts) {
  const W = view.clientWidth, H = view.clientHeight, dpr = devicePixelRatio || 1;
  overlay.width = W * dpr; overlay.height = H * dpr;
  const o = overlay.getContext('2d'); o.setTransform(dpr, 0, 0, dpr, 0, 0); o.clearRect(0, 0, W, H);
  const A = c.w / c.h, toPx = (x, y) => [(x / A + 0.5) * W, (y + 0.5) * H];
  if (S.mode === 'crop') {
    const r = cropRect(c);
    const [x0, y0] = toPx(r.cc[0] - r.cs[0] / 2, r.cc[1] - r.cs[1] / 2), [x1, y1] = toPx(r.cc[0] + r.cs[0] / 2, r.cc[1] + r.cs[1] / 2);
    o.fillStyle = 'rgba(0,0,0,.55)';
    o.fillRect(0, 0, W, y0); o.fillRect(0, y1, W, H - y1); o.fillRect(0, y0, x0, y1 - y0); o.fillRect(x1, y0, W - x1, y1 - y0);
    o.strokeStyle = '#ff4f1a'; o.lineWidth = 2; o.strokeRect(x0, y0, x1 - x0, y1 - y0);
    o.strokeStyle = 'rgba(255,255,255,.35)'; o.lineWidth = 1;
    for (let i = 1; i < 3; i++) {
      o.beginPath(); o.moveTo(x0 + (x1 - x0) * i / 3, y0); o.lineTo(x0 + (x1 - x0) * i / 3, y1); o.stroke();
      o.beginPath(); o.moveTo(x0, y0 + (y1 - y0) * i / 3); o.lineTo(x1, y0 + (y1 - y0) * i / 3); o.stroke();
    }
  }
  if (S.mode === 'pick' && c.an?.path) {
    const an = c.an, P = an.path;
    o.strokeStyle = 'rgba(255,79,26,.8)'; o.lineWidth = 1.5; o.beginPath();
    P.forEach((p, i) => { const q = [p[0] / an.aw * W, p[1] / an.ah * H]; i ? o.lineTo(...q) : o.moveTo(...q); });
    o.stroke();
    const p = P[idxAt(an.times, ts)];
    if (p) { o.strokeStyle = '#fff'; o.lineWidth = 2; o.beginPath(); o.arc(p[0] / an.aw * W, p[1] / an.ah * H, 10, 0, 7); o.stroke(); }
  }
  $('stage').className = S.mode || '';
  $('badge').style.display = S.mode || S.before ? 'block' : 'none';
  $('badge').textContent = S.mode === 'pick' ? 'Клікни на точку, яку тримати нерухомою' : S.mode === 'crop' ? 'Тягни, щоб посунути кадр' : 'Оригінал';
}

async function play() {
  const c = S.sel; if (!c) return;
  if (S.playing) return stop();
  S.playing = true; $('playBtn').textContent = '❚❚';
  const tok = ++S.playTok;
  let t0 = S.t >= c.trim.out - 0.05 || S.t < c.trim.in ? c.trim.in : S.t;
  const wall0 = performance.now();
  try {
    for await (const wc of c.pv.canvases(t0, c.trim.out)) {
      if (tok !== S.playTok) break;
      const wait = wall0 + (wc.timestamp - t0) * 1000 - performance.now();
      if (wait > 0) await sleep(wait);
      else if (wait < -120) continue;
      if (tok !== S.playTok) break;
      S.t = wc.timestamp; drawTok++; draw(wc.canvas, wc.timestamp);
    }
  } catch (e) { console.warn('playback decoder reset', e); resetPreview(c); }
  if (tok === S.playTok) stop();
}
function stop() { S.playTok++; S.playing = false; $('playBtn').textContent = '▶︎'; }

/* ---------------- timeline ---------------- */

const tl = $('tl');
function tlX(t) { const c = S.sel; return (t - c.start) / (c.end - c.start) * 100; }
function tlT(ev) { const c = S.sel, r = tl.getBoundingClientRect(); return c.start + clamp((ev.clientX - r.left) / r.width, 0, 1) * (c.end - c.start); }
function updateTime() {
  const c = S.sel; if (!c) return;
  $('tlHead').style.left = tlX(S.t) + '%';
  $('tlRange').style.left = tlX(c.trim.in) + '%';
  $('tlRange').style.width = (tlX(c.trim.out) - tlX(c.trim.in)) + '%';
  $('timeLbl').textContent = fmt(S.t - c.start) + ' / ' + fmt(c.end - c.start);
  $('trimLbl').textContent = `Довжина: ${fmt(c.trim.out - c.trim.in)}`;
}
async function buildThumbs(c) {
  const box = $('tlThumbs'); box.innerHTML = '';
  if (c.tlThumbs) { box.innerHTML = c.tlThumbs; return; }
  const n = 10, ts = Array.from({ length: n }, (_, i) => c.start + (c.end - c.start) * (i + 0.5) / n);
  const sink = new CanvasSink(c.track, { width: 96, height: Math.round(96 * c.h / c.w), fit: 'fill' });
  let html = '';
  for await (const wc of sink.canvasesAtTimestamps(ts)) if (wc) html += `<img src="${wc.canvas.toDataURL('image/jpeg', 0.6)}">`;
  c.tlThumbs = html; if (S.sel === c) box.innerHTML = html;
}
let drag = null;
tl.addEventListener('pointerdown', (e) => {
  const c = S.sel; if (!c) return;
  tl.setPointerCapture(e.pointerId);
  drag = e.target.id === 'hIn' ? 'in' : e.target.id === 'hOut' ? 'out' : 'head';
  stop(); onDrag(e);
});
tl.addEventListener('pointermove', (e) => drag && onDrag(e));
tl.addEventListener('pointerup', () => { if (drag === 'in' || drag === 'out') trimChanged(); drag = null; });
function onDrag(e) {
  const c = S.sel, t = tlT(e), minLen = 0.2;
  if (drag === 'in') c.trim.in = clamp(t, c.start, c.trim.out - minLen);
  else if (drag === 'out') c.trim.out = clamp(t, c.trim.in + minLen, c.end);
  S.t = drag === 'in' ? c.trim.in : drag === 'out' ? Math.max(c.trim.in, c.trim.out - 0.03) : t;
  updateTime(); seek(S.t);
}
function trimChanged() { const c = S.sel; computeXf(c); renderList(); redraw(); syncStabInfo(); }

/* ---------------- panel ---------------- */

function seg(boxId, items, get, set) {
  const box = $(boxId); box.innerHTML = '';
  for (const [v, label] of items) {
    const b = document.createElement('button'); b.textContent = label; b.dataset.v = v;
    b.onclick = () => { set(v); syncPanel(); };
    box.appendChild(b);
  }
  box._sync = () => { for (const b of box.children) b.classList.toggle('on', b.dataset.v === get()); };
}

function buildPanel() {
  const box = $('colorSliders');
  for (const [k, label, min, max] of COLOR) {
    const d = document.createElement('div'); d.className = 'sl';
    d.innerHTML = `<label>${label}</label><input type="range" min="${min}" max="${max}" value="0" data-k="${k}"><output>0</output>`;
    const inp = d.querySelector('input'), out = d.querySelector('output');
    inp.oninput = () => { out.textContent = inp.value; setColor(k, +inp.value); };
    inp.ondblclick = () => { inp.value = 0; inp.oninput(); };
    box.appendChild(d);
  }
  seg('aspectSeg', ASPECTS, () => S.sel?.crop.aspect, (v) => { const c = S.sel; if (!c) return; c.crop.aspect = v; c.crop.scale = 1; c.crop.cx = c.crop.cy = 0; geoChanged(); });
  seg('stabSeg', STAB, () => S.sel?.stab.mode, (v) => { const c = S.sel; if (!c) return; c.stab.mode = v; if (v !== 'track' && S.mode === 'pick') S.mode = null; stabChanged(true); });
  seg('trackModeSeg', TRACKMODES, () => S.sel?.stab.trackMode, (v) => { const c = S.sel; if (!c) return; c.stab.trackMode = v; stabChanged(); });
  renderPresets();
}

function setColor(k, v) {
  const c = S.sel; if (!c) return;
  const targets = $('colorAll').checked ? S.clips : [c];
  for (const x of targets) x.color[k] = v;
  LS.set('color', c.color);
  redraw();
}

function syncPanel() {
  const c = S.sel;
  for (const inp of $('colorSliders').querySelectorAll('input')) {
    const v = c ? c.color[inp.dataset.k] : 0; inp.value = v; inp.nextElementSibling.textContent = v;
  }
  for (const id of ['aspectSeg', 'stabSeg', 'trackModeSeg']) $(id)._sync();
  if (!c) return;
  $('cropScale').value = Math.round(c.crop.scale * 100); $('cropScaleO').textContent = $('cropScale').value + '%';
  const [W, H] = outSize(c); $('cropInfo').textContent = `Вихід: ${W}×${H}`;
  $('cropEdit').classList.toggle('on', S.mode === 'crop');
  $('stabOpts').classList.toggle('hidden', c.stab.mode === 'off');
  $('trackOpts').classList.toggle('hidden', c.stab.mode !== 'track');
  $('strRow').classList.toggle('hidden', c.stab.mode === 'tripod' || (c.stab.mode === 'track' && c.stab.trackMode !== 'smooth'));
  $('stabStr').value = c.stab.strength; $('stabStrO').textContent = c.stab.strength;
  $('stabZoom').value = Math.round(c.stab.maxZoom * 100); $('stabZoomO').textContent = $('stabZoom').value + '%';
  $('pickBtn').classList.toggle('on', S.mode === 'pick');
  $('trackInfo').textContent = c.pick ? `точка на ${fmt(c.pick.t - c.start)}` : 'ще не вибрано';
  syncStabInfo();
}

function syncStabInfo() {
  const c = S.sel; if (!c) return;
  let t = '';
  if (c.stab.mode !== 'off') {
    if (c.analyzing) t = 'Аналізую рух у кадрі…';
    else if (c.xf) t = `Готово · зум ${Math.round(c.xf.zoom * 100)}%` + (c.xf.edges ? ' · рух дуже сильний, краї можуть бути видні — збільш макс. зум' : '');
    else if (c.stab.mode === 'track' && !c.pick) t = 'Натисни «Вибрати точку» і клікни на об’єкт у кадрі.';
    else t = 'Натисни «Аналізувати» (або це станеться автоматично при експорті).';
  }
  $('stabInfo').textContent = t;
}

function geoChanged() { const c = S.sel; computeXf(c); syncPanel(); redraw(); }

let stabRun = 0;
async function stabChanged(auto) {
  const c = S.sel; if (!c) return;
  computeXf(c); syncPanel(); redraw();
  if (auto && c.stab.mode !== 'off' && !c.xf && !(c.stab.mode === 'track' && !c.pick)) runAnalysis(c);
}

async function runAnalysis(c) {
  const run = ++stabRun;
  $('anProg').style.display = 'block'; $('analyzeBtn').disabled = true;
  const bar = $('anProg').firstElementChild;
  c.analyzing = true; syncStabInfo();
  try {
    await ensureStab(c, p => { bar.style.width = (p * 100).toFixed(1) + '%'; setStatus(c, `Аналіз ${Math.round(p * 100)}%`); });
    setStatus(c, '', '');
  } catch (e) { console.error(e); toast('Помилка аналізу: ' + e.message); setStatus(c, 'Помилка аналізу', 'err'); }
  c.analyzing = false;
  if (run === stabRun) { $('anProg').style.display = 'none'; $('analyzeBtn').disabled = false; }
  if (S.sel === c) { syncPanel(); redraw(); }
}

function renderPresets() {
  const sel = $('presetSel'), p = LS.get('presets', {});
  sel.innerHTML = '<option value="">Пресети…</option>' + Object.keys(p).map(n => `<option></option>`).join('');
  Object.keys(p).forEach((n, i) => { sel.options[i + 1].value = n; sel.options[i + 1].textContent = n; });
}

/* ---------------- export ---------------- */

function bitrateFor(c, W, H, codec) {
  const max = $('qualSel').value === 'max';
  const bpp = codec === 'hevc' ? (max ? 0.22 : 0.1) : (max ? 0.32 : 0.15);
  let br = W * H * c.fps * bpp;
  if (max && c.srcBitrate) br = Math.max(br, c.srcBitrate * 1.3 * (W * H) / (c.w * c.h));
  return Math.round(clamp(br, 8e6, 160e6));
}

async function getDir() {
  if (!window.showDirectoryPicker) return null;
  if (S.dir) return S.dir;
  try { S.dir = await window.showDirectoryPicker({ id: 'tvl-out', mode: 'readwrite', startIn: 'videos' }); }
  catch (e) { if (e.name === 'AbortError') throw e; return null; }
  return S.dir;
}

async function exportClip(c, dir) {
  const bar = $('exProg').firstElementChild;
  const show = (p, txt) => { setStatus(c, txt); if (S.sel === c) { $('exProg').style.display = 'block'; bar.style.width = (p * 100).toFixed(1) + '%'; } };
  if (c.stab.mode !== 'off') {
    if (c.stab.mode === 'track' && !c.pick) toast(`${c.name}: точку не вибрано — експортую без стабілізації`);
    else await ensureStab(c, p => show(p * 0.3, `Аналіз ${Math.round(p * 100)}%`));
  }
  const [W, H] = outSize(c);
  let codec = $('codecSel').value;
  let bitrate = bitrateFor(c, W, H, codec);
  if (!(await canEncodeVideo(codec, { width: W, height: H, bitrate }))) {
    if (codec !== 'avc') { codec = 'avc'; bitrate = bitrateFor(c, W, H, codec); toast('HEVC тут недоступний — експортую в H.264'); }
  }
  const base = c.name.replace(/\.[^.]+$/, '');
  const name = `${base}_edit.mp4`;
  let target, writable = null;
  if (dir) {
    const fh = await dir.getFileHandle(name, { create: true });
    writable = await fh.createWritable();
    target = new StreamTarget(writable, { chunked: true });
  } else target = new BufferTarget();
  const output = new Output({ format: new Mp4OutputFormat({ fastStart: dir ? false : 'in-memory' }), target });
  const oc = new OffscreenCanvas(W, H);
  const r = new Renderer(oc);
  const input = new Input({ source: new BlobSource(c.file), formats: ALL_FORMATS });
  const color = { ...c.color };
  let tOffset = null;
  const conv = await Conversion.init({
    input, output,
    trim: { start: c.trim.in, end: c.trim.out },
    video: {
      allowTransformationMetadata: false, forceTranscode: true, codec, quality: new Quality({ bitrate }),
      keyFrameInterval: 1, processedWidth: W, processedHeight: H,
      process: (sample) => {
        // sample timestamps may be relative to the trim start; map back to source time
        if (tOffset === null) tOffset = sample.timestamp < c.trim.in - 0.02 ? c.trim.in : 0;
        const src = sample.toCanvasImageSource();
        const sw = src.displayWidth || src.width, sh = src.displayHeight || src.height;
        r.render(src, sw, sh, geoAt(c, sample.timestamp + tOffset), color);
        return oc;
      },
    },
    audio: $('keepAudio').checked ? {} : { discard: true },
  });
  if (!conv.isValid) throw new Error('не вдається конвертувати: ' + conv.discardedTracks.map(d => d.reason).join(', '));
  conv.onProgress = (p) => show(0.3 + 0.7 * p, `Експорт ${Math.round(p * 100)}%`);
  c.conv = conv;
  try { await conv.execute(); }
  catch (e) { try { await writable?.abort(); } catch {} throw e; }
  finally { c.conv = null; }
  if (!dir) {
    const url = URL.createObjectURL(new Blob([target.buffer], { type: 'video/mp4' }));
    const a = document.createElement('a'); a.href = url; a.download = name; document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  }
  return { name, W, H, bitrate, codec };
}

async function runExport(list) {
  if (S.busy) return;
  stop();
  let dir = null;
  try { dir = await getDir(); } catch { return; }
  S.busy = true; $('exportOne').disabled = $('exportAll').disabled = true;
  let ok = 0;
  for (const c of list) {
    try {
      const r = await exportClip(c, dir);
      ok++; setStatus(c, `✓ ${r.name} · ${r.W}×${r.H} · ${Math.round(r.bitrate / 1e6)} Мбіт/с`, 'ok');
    } catch (e) { console.error(e); setStatus(c, 'Помилка: ' + e.message, 'err'); }
  }
  S.busy = false; $('exportOne').disabled = !S.sel; $('exportAll').disabled = false;
  $('exProg').style.display = 'none';
  $('exInfo').textContent = dir ? `Збережено в папку «${dir.name}»: ${ok} з ${list.length}` : `Завантажено: ${ok} з ${list.length} (папка Завантаження)`;
  toast(`Готово: ${ok} з ${list.length}`);
}

/* ---------------- montage: join trimmed clips into one video ---------------- */

const AUDIO_RATE = 48000;

async function clipAudio(c, dur) {
  // One stereo 48 kHz AudioBuffer covering exactly the trimmed range (silence where there is no audio).
  const len = Math.max(1, Math.round(dur * AUDIO_RATE));
  const out = new AudioBuffer({ length: len, numberOfChannels: 2, sampleRate: AUDIO_RATE });
  if (!$('keepAudio').checked) return out;
  const at = await c.input.getPrimaryAudioTrack();
  if (!at || !(await at.canDecode())) return out;
  const parts = [];
  for await (const wb of new AudioBufferSink(at).buffers(c.trim.in, c.trim.out)) parts.push(wb);
  if (!parts.length) return out;
  const sr = parts[0].buffer.sampleRate;
  // assemble at source rate, then resample if needed
  const srcLen = Math.max(1, Math.round(dur * sr));
  const ch = [new Float32Array(srcLen), new Float32Array(srcLen)];
  for (const { buffer: b, timestamp } of parts) {
    const off = Math.round((timestamp - c.trim.in) * sr);
    for (let k = 0; k < 2; k++) {
      const src = b.getChannelData(Math.min(k, b.numberOfChannels - 1));
      for (let i = 0; i < src.length; i++) { const j = off + i; if (j >= 0 && j < srcLen) ch[k][j] = src[i]; }
    }
  }
  if (sr === AUDIO_RATE) { out.copyToChannel(ch[0], 0); out.copyToChannel(ch[1], 1); return out; }
  const tmp = new AudioBuffer({ length: srcLen, numberOfChannels: 2, sampleRate: sr });
  tmp.copyToChannel(ch[0], 0); tmp.copyToChannel(ch[1], 1);
  const oac = new OfflineAudioContext(2, len, AUDIO_RATE);
  const node = oac.createBufferSource(); node.buffer = tmp; node.connect(oac.destination); node.start();
  return await oac.startRendering();
}

async function runMontage() {
  const list = S.clips.filter(c => c.track && !c.skip);
  if (list.length < 2 || S.busy) return;
  stop();
  let dir = null;
  try { dir = await getDir(); } catch { return; }
  S.busy = true; $('exportOne').disabled = $('exportAll').disabled = true; updateMontageBtn();
  const bar = $('exProg').firstElementChild; $('exProg').style.display = 'block';
  const total = list.reduce((a, c) => a + (c.trim.out - c.trim.in), 0);
  let writable = null;
  try {
    // stabilization analysis first, so the encoding pass is uninterrupted
    for (const c of list) if (c.stab.mode !== 'off' && !(c.stab.mode === 'track' && !c.pick)) {
      await ensureStab(c, p => setStatus(c, `Аналіз ${Math.round(p * 100)}%`)); setStatus(c, '', '');
    }
    const first = list[0];
    const [W, H] = outSize(first);
    const fps = Math.max(...list.map(c => c.fps));
    let codec = $('codecSel').value;
    const fake = { ...first, fps };
    let bitrate = bitrateFor(fake, W, H, codec);
    if (!(await canEncodeVideo(codec, { width: W, height: H, bitrate })) && codec !== 'avc') { codec = 'avc'; bitrate = bitrateFor(fake, W, H, codec); }
    const d = new Date(), pad = (n) => String(n).padStart(2, '0');
    const name = `montage_${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}.mp4`;
    let target;
    if (dir) { writable = await (await dir.getFileHandle(name, { create: true })).createWritable(); target = new StreamTarget(writable, { chunked: true }); }
    else target = new BufferTarget();
    const output = new Output({ format: new Mp4OutputFormat({ fastStart: dir ? false : 'in-memory' }), target });
    const oc = new OffscreenCanvas(W, H), r = new Renderer(oc);
    const vsrc = new CanvasSource(oc, { codec, quality: new Quality({ bitrate }), keyFrameInterval: 1 });
    output.addVideoTrack(vsrc, { frameRate: Math.round(fps) });
    const acodec = (await canEncodeAudio('aac', { numberOfChannels: 2, sampleRate: AUDIO_RATE, bitrate: 256000 })) ? 'aac' : 'opus';
    const asrc = new AudioBufferSource({ codec: acodec, quality: new Quality({ bitrate: acodec === 'aac' ? 256000 : 192000 }) });
    output.addAudioTrack(asrc);
    await output.start();
    let offset = 0, done = 0;
    for (const c of list) {
      const dur = c.trim.out - c.trim.in;
      setStatus(c, 'Склеюю…');
      await asrc.add(await clipAudio(c, dur));
      const sink = new CanvasSink(c.track, { poolSize: 2 });
      const color = { ...c.color };
      let lastT = -1;
      for await (const wc of sink.canvases(c.trim.in, c.trim.out)) {
        const t0 = Math.max(wc.timestamp, c.trim.in) - c.trim.in;
        const t1 = Math.min(wc.timestamp + wc.duration, c.trim.out) - c.trim.in;
        if (t1 <= t0 + 1e-6 || t0 <= lastT) continue;
        lastT = t0;
        r.render(wc.canvas, wc.canvas.width, wc.canvas.height, geoAt(c, wc.timestamp, { aspect: W / H }), color);
        await vsrc.add(offset + t0, t1 - t0);
        const p = (done + t1) / total; bar.style.width = (p * 100).toFixed(1) + '%';
      }
      offset += dur; done += dur;
      setStatus(c, '✓ у спільному відео', 'ok');
    }
    await output.finalize();
    if (!dir) {
      const url = URL.createObjectURL(new Blob([target.buffer], { type: 'video/mp4' }));
      const a = document.createElement('a'); a.href = url; a.download = name; document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 60000);
    }
    $('exInfo').textContent = `Спільне відео: ${name} · ${list.length} фрагментів · ${fmt(total)} · ${W}×${H}` + (dir ? ` · папка «${dir.name}»` : '');
    toast('Спільне відео готове');
  } catch (e) {
    console.error(e); try { await writable?.abort(); } catch {}
    toast('Помилка склейки: ' + e.message); $('exInfo').textContent = 'Помилка склейки: ' + e.message;
  }
  S.busy = false; $('exportOne').disabled = !S.sel; $('exportAll').disabled = false; $('exProg').style.display = 'none'; updateMontageBtn();
}

/* ---------------- events ---------------- */

function toast(msg) { const t = $('toast'); t.textContent = msg; t.style.display = 'block'; clearTimeout(t._h); t._h = setTimeout(() => t.style.display = 'none', 4000); }

$('addBtn').onclick = () => $('fileIn').click();
$('fileIn').onchange = (e) => { addFiles(e.target.files); e.target.value = ''; };
let dragDepth = 0;
addEventListener('dragenter', (e) => { if (e.dataTransfer?.types.includes('Files')) { dragDepth++; $('dropCover').style.display = 'flex'; } });
addEventListener('dragleave', () => { if (--dragDepth <= 0) { dragDepth = 0; $('dropCover').style.display = 'none'; } });
addEventListener('dragover', (e) => e.preventDefault());
addEventListener('drop', (e) => { e.preventDefault(); dragDepth = 0; $('dropCover').style.display = 'none'; addFiles(e.dataTransfer.files); });

$('playBtn').onclick = play;
const step = (d) => { const c = S.sel; if (!c) return; stop(); S.t = clamp(S.t + d / c.fps, c.start, c.end); seek(S.t); };
$('prevF').onclick = () => step(-1); $('nextF').onclick = () => step(1);
$('setIn').onclick = () => { const c = S.sel; if (!c) return; c.trim.in = Math.min(S.t, c.trim.out - 0.2); updateTime(); trimChanged(); };
$('setOut').onclick = () => { const c = S.sel; if (!c) return; c.trim.out = Math.max(S.t + 1 / c.fps, c.trim.in + 0.2); c.trim.out = Math.min(c.trim.out, c.end); updateTime(); trimChanged(); };
$('resetTrim').onclick = () => { const c = S.sel; if (!c) return; c.trim = { in: c.start, out: c.end }; updateTime(); trimChanged(); };
$('beforeBtn').onpointerdown = () => { S.before = true; redraw(); };
$('beforeBtn').onpointerup = $('beforeBtn').onpointerleave = () => { if (S.before) { S.before = false; redraw(); } };

$('colorReset').onclick = () => { for (const [k] of COLOR) setColor(k, 0); syncPanel(); };
$('colorAll').onchange = () => { if ($('colorAll').checked && S.sel) for (const x of S.clips) x.color = { ...S.sel.color }; };
$('presetSave').onclick = () => {
  if (!S.sel) return; const n = prompt('Назва пресету:'); if (!n) return;
  const p = LS.get('presets', {}); p[n] = { ...S.sel.color }; LS.set('presets', p); renderPresets(); toast('Пресет збережено');
};
$('presetSel').onchange = () => {
  const p = LS.get('presets', {})[$('presetSel').value]; $('presetSel').value = '';
  if (!p || !S.sel) return; for (const [k] of COLOR) setColor(k, p[k] || 0); syncPanel();
};

$('cropScale').oninput = () => { const c = S.sel; if (!c) return; c.crop.scale = $('cropScale').value / 100; geoChanged(); };
$('cropEdit').onclick = () => { S.mode = S.mode === 'crop' ? null : 'crop'; syncPanel(); redraw(); };
$('cropAll').onclick = () => { const c = S.sel; if (!c) return; for (const x of S.clips) if (x !== c) { x.crop = { ...c.crop }; computeXf(x); } toast('Формат застосовано до всіх відео'); };

$('stabStr').oninput = () => { const c = S.sel; if (!c) return; c.stab.strength = +$('stabStr').value; $('stabStrO').textContent = c.stab.strength; computeXf(c); redraw(); syncStabInfo(); };
$('stabZoom').oninput = () => { const c = S.sel; if (!c) return; c.stab.maxZoom = $('stabZoom').value / 100; $('stabZoomO').textContent = $('stabZoom').value + '%'; computeXf(c); redraw(); syncStabInfo(); };
$('analyzeBtn').onclick = () => { const c = S.sel; if (!c) return; if (c.stab.mode === 'track' && !c.pick) return toast('Спочатку вибери точку'); runAnalysis(c); };
$('stabAll').onclick = () => {
  const c = S.sel; if (!c) return;
  for (const x of S.clips) if (x !== c) { x.stab = { ...c.stab }; computeXf(x); }
  toast(c.stab.mode === 'track' ? 'Режим застосовано. Для «По точці» точку треба вибрати в кожному відео.' : 'Режим застосовано до всіх відео (аналіз — під час експорту)');
};
$('pickBtn').onclick = () => { stop(); S.mode = S.mode === 'pick' ? null : 'pick'; syncPanel(); redraw(); };

let cropDrag = null;
overlay.addEventListener('pointerdown', async (e) => {
  const c = S.sel; if (!c || !S.mode) return;
  const r = overlay.getBoundingClientRect(), A = c.w / c.h;
  const fx = ((e.clientX - r.left) / r.width - 0.5) * A, fy = (e.clientY - r.top) / r.height - 0.5;
  if (S.mode === 'crop') { overlay.setPointerCapture(e.pointerId); cropDrag = { x: e.clientX, y: e.clientY, cx: c.crop.cx, cy: c.crop.cy, w: r.width, h: r.height }; return; }
  if (S.mode === 'pick') {
    c.pick = { t: lastFrame ? lastFrame.ts : S.t, x: fx, y: fy };
    if (c.an) c.an.path = null;
    c.xf = null; syncPanel(); redraw();
    await runAnalysis(c);
    if (S.sel === c) { S.mode = null; syncPanel(); redraw(); }
  }
});
overlay.addEventListener('pointermove', (e) => {
  if (!cropDrag) return; const c = S.sel, A = c.w / c.h;
  c.crop.cx = cropDrag.cx + (e.clientX - cropDrag.x) / cropDrag.w * A;
  c.crop.cy = cropDrag.cy + (e.clientY - cropDrag.y) / cropDrag.h;
  cropRect(c); redraw();
});
overlay.addEventListener('pointerup', () => { if (cropDrag) { cropDrag = null; computeXf(S.sel); syncPanel(); } });

$('exportOne').onclick = () => S.sel && runExport([S.sel]);
$('exportAll').onclick = () => runExport(S.clips.filter(c => c.track && !c.skip));
$('montageBtn').onclick = runMontage;

addEventListener('keydown', (e) => {
  if (e.target.tagName === 'INPUT' && e.target.type !== 'range' || e.target.tagName === 'SELECT') return;
  if (e.code === 'Space') { e.preventDefault(); play(); }
  else if (e.key === 'ArrowLeft') { e.preventDefault(); step(-1); }
  else if (e.key === 'ArrowRight') { e.preventDefault(); step(1); }
  else if (e.key === 'i' || e.key === 'I' || e.key === 'ш' || e.key === 'Ш') $('setIn').click();
  else if (e.key === 'o' || e.key === 'O' || e.key === 'щ' || e.key === 'Щ') $('setOut').click();
  else if (e.key === '\\' || e.key === 'ґ') { if (!S.before) { S.before = true; redraw(); } }
  else if (e.key === 'Escape') { S.mode = null; syncPanel(); redraw(); }
});
addEventListener('keyup', (e) => { if (e.key === '\\' || e.key === 'ґ') { S.before = false; redraw(); } });
addEventListener('resize', () => redraw());
addEventListener('beforeunload', (e) => { if (S.busy) { e.preventDefault(); e.returnValue = ''; } });

$('pvqSel').value = LS.get('pvq', '540');
$('pvqSel').onchange = () => {
  LS.set('pvq', $('pvqSel').value); stop();
  for (const c of S.clips) if (c.track) queueProxy(c);
  if (S.sel) { queueProxy(S.sel, true); resetPreview(S.sel); seek(S.t); }
};
for (const k of ['codecSel', 'qualSel']) { $(k).value = LS.get(k, $(k).value); $(k).onchange = () => LS.set(k, $(k).value); }
$('keepAudio').checked = LS.get('audio', true); $('keepAudio').onchange = () => LS.set('audio', $('keepAudio').checked);

if (!window.VideoEncoder || !window.VideoDecoder) {
  $('empty').innerHTML = '<b>Цей браузер не підтримує обробку відео.</b><br>Відкрий у Google Chrome або свіжому Safari.';
}
if (/^((?!chrome|android|crios|fxios).)*safari/i.test(navigator.userAgent)) {
  $('hdrInfo').innerHTML = '⚠️ У Safari працює повільніше. Краще відкрий у <b>Google Chrome</b>.';
}
buildPanel(); syncPanel();
window.__tvl = { S, addFiles, runMontage, exportClip, ensureStab, computeXf }; // for debugging / tests

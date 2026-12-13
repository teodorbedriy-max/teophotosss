// RAW Studio: RAW -> JPEG in the browser.
// Fast path: copy the full-size JPEG the camera embeds in the RAW (Sony A7 IV / ZV-E10 II and newer
// embed one at full resolution) and add the key EXIF. Fallback: full LibRaw decode (WASM).
const RAW_EXT = /\.(arw|cr2|cr3|nef|dng|raf|orf|rw2|srw|pef)$/i;
const $ = id => document.getElementById(id);
const hasDirPicker = 'showDirectoryPicker' in window;
if (!hasDirPicker) $('nochrome').style.display = 'block';

let outDir = null;            // FileSystemDirectoryHandle
const jobs = [];              // every RAW dropped: {file, el, name, state: ''|'done'|'err'}
let queue = [];               // jobs of the current run
let running = false, stopFlag = false;
let total = 0, done = 0, failed = 0, skipped = 0, t0 = 0;
const seen = new Set();

// ---------- UI ----------
async function pickFolder() {
  if (!hasDirPicker) { alert('Цей браузер не вміє зберігати в папку. Відкрий сторінку в Google Chrome.'); return false; }
  try {
    outDir = await window.showDirectoryPicker({ id: 'rawstudio-out', mode: 'readwrite', startIn: 'pictures' });
    $('folder').textContent = '✓ ' + outDir.name; $('folder').classList.add('ok');
    refresh();
    return true;
  } catch (e) { return false; }
}
$('pick').onclick = pickFolder;
$('go').onclick = async () => {
  if (running) return;
  if (!outDir && hasDirPicker && !window.__capture) { if (!(await pickFolder())) return; }
  start();
};
const drop = $('drop');
drop.onclick = () => $('files').click();
$('files').onchange = e => { addFiles([...e.target.files]); e.target.value = ''; };
drop.ondragover = e => { e.preventDefault(); drop.classList.add('over'); };
drop.ondragleave = () => drop.classList.remove('over');
drop.ondrop = async e => {
  e.preventDefault(); drop.classList.remove('over');
  const items = [...e.dataTransfer.items].map(i => i.webkitGetAsEntry && i.webkitGetAsEntry()).filter(Boolean);
  const files = [];
  log('Читаю файли…');
  if (items.length) { for (const it of items) await walk(it, files); }
  else files.push(...e.dataTransfer.files);
  log('');
  addFiles(files);
};
document.addEventListener('dragover', e => e.preventDefault());
document.addEventListener('drop', e => e.preventDefault());
$('stop').onclick = () => { stopFlag = true; };
$('clear').onclick = () => {
  if (running) return;
  jobs.length = 0; seen.clear(); $('grid').textContent = ''; total = done = failed = skipped = 0;
  $('bar').style.display = 'none'; log(''); refresh();
};

async function walk(entry, out) {
  if (entry.isFile) { out.push(await new Promise((res, rej) => entry.file(res, rej))); return; }
  if (entry.isDirectory) {
    const r = entry.createReader();
    for (;;) {
      const batch = await new Promise((res, rej) => r.readEntries(res, rej));
      if (!batch.length) break;
      for (const b of batch) await walk(b, out);
    }
  }
}

// ---------- "only these files" list ----------
function parseOnly() {
  const tokens = $('only').value.split(/[\s,;]+/).map(t => t.trim()).filter(Boolean);
  const names = new Set(), nums = new Set();
  for (let t of tokens) {
    t = t.replace(/^.*[\/]/, '').replace(/\.[a-z0-9]{2,4}$/i, '').toUpperCase();
    if (!t) continue;
    if (/^\d+$/.test(t)) nums.add(String(+t));
    else { names.add(t); const m = t.match(/(\d{3,})$/); if (m) nums.add(String(+m[1])); }   // DSC04123 also matches _DSC4123
  }
  return { names, nums, count: tokens.length };
}
function matchOnly(only, file) {
  const base = file.name.replace(/\.[^.]+$/, '').toUpperCase();
  if (only.names.has(base)) return true;
  const m = base.match(/(\d+)$/);
  return !!(m && only.nums.has(String(+m[1])));
}
let refreshTimer = 0;
$('only').oninput = () => { clearTimeout(refreshTimer); refreshTimer = setTimeout(refresh, 150); };

function addFiles(files) {
  const raws = files.filter(f => RAW_EXT.test(f.name) && !f.name.startsWith('._'))
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
  if (!raws.length) { log('Тут немає RAW-файлів (ARW, CR3, NEF…).'); return; }
  const frag = document.createDocumentFragment();
  for (const f of raws) {
    const key = f.name + ':' + f.size;
    if (seen.has(key)) continue; seen.add(key);
    const el = document.createElement('div'); el.className = 't';
    el.innerHTML = '<img alt=""><span class="n"></span><span class="s"></span>';
    el.querySelector('.n').textContent = f.name;
    frag.append(el);
    jobs.push({ file: f, el, name: f.name.replace(/\.[^.]+$/, '') + '.jpg', state: '' });
  }
  $('grid').append(frag);
  refresh();
}

// Which dropped RAWs are selected by the list (all of them when the list is empty).
function selected() {
  const only = parseOnly();
  return { only, list: only.count ? jobs.filter(j => matchOnly(only, j.file)) : jobs.slice() };
}

function refresh() {
  const { only, list } = selected();
  const sel = new Set(list);
  for (const j of jobs) j.el.style.display = sel.has(j) ? '' : 'none';
  const todo = list.filter(j => j.state !== 'done').length;
  let info = '';
  if (only.count) {
    info = `У списку ${only.count} назв. ` + (jobs.length ? `Серед ${jobs.length} кинутих RAW знайдено: ${list.length}.` : 'Тепер кинь RAW.');
    if (jobs.length && list.length < only.count) {
      const have = new Set();
      for (const j of list) { const b = j.file.name.replace(/\.[^.]+$/, '').toUpperCase(); have.add(b); const m = b.match(/(\d+)$/); if (m) have.add(String(+m[1])); }
      const miss = $('only').value.split(/[\s,;]+/).map(t => t.trim()).filter(Boolean).filter(t => {
        const u = t.replace(/^.*[\/]/, '').replace(/\.[a-z0-9]{2,4}$/i, '').toUpperCase(); const m = u.match(/(\d+)$/);
        return !have.has(u) && !(m && have.has(String(+m[1])));
      });
      if (miss.length) info += ` Не знайдено: ${miss.slice(0, 25).join(', ')}${miss.length > 25 ? ' …' : ''}`;
    }
  }
  $('onlyInfo').textContent = info;
  $('picked').textContent = jobs.length ? `Кинуто RAW: ${jobs.length}` + (only.count ? ` · вибрано за списком: ${list.length}` : '') : '';
  const go = $('go');
  go.disabled = running || !todo;
  go.textContent = running ? 'Конвертую…' : todo ? `▶ Почати: ${todo} фото → JPEG у папку` : (jobs.length ? 'Усе вибране вже готово ✓' : '▶ Почати');
}

function start() {
  const { list } = selected();
  queue = list.filter(j => j.state !== 'done');
  if (!queue.length) return;
  total = queue.length; done = failed = skipped = 0;
  for (const j of queue) { j.state = ''; j.el.classList.remove('err', 'done'); }
  $('bar').style.display = 'block';
  run();
}

function log(msg) { $('log').textContent = msg; }
function updateStats() {
  $('cnt').textContent = `${done + skipped} / ${total}`;
  $('fill').style.width = total ? ((done + skipped + failed) / total * 100) + '%' : '0';
  const el = (performance.now() - t0) / 1000;
  if (running && done > 2) {
    const rate = done / el, left = total - done - skipped - failed;
    $('speed').textContent = `${rate.toFixed(1)} фото/с · залишилось ~${fmt(left / rate)}` + (failed ? ` · помилок: ${failed}` : '');
  } else if (!running && done + skipped + failed === total && total) {
    $('speed').textContent = `Готово за ${fmt(el)}` + (skipped ? ` · пропущено (вже були): ${skipped}` : '') + (failed ? ` · помилок: ${failed}` : '') + (outDir ? ` · папка «${outDir.name}»` : '');
  }
}
const fmt = s => s < 60 ? Math.round(s) + ' с' : Math.floor(s / 60) + ' хв ' + Math.round(s % 60) + ' с';

// ---------- runner ----------
async function run() {
  running = true; stopFlag = false; t0 = performance.now(); log(''); refresh();
  $('fill').classList.remove('done'); $('stop').hidden = false;
  const workers = Math.max(2, Math.min(6, (navigator.hardwareConcurrency || 4)));
  const next = () => queue.shift();
  await Promise.all(Array.from({ length: workers }, async () => {
    let job;
    while (!stopFlag && (job = next())) {
      job.el.classList.add('work');
      try {
        const r = await convert(job);
        if (r === 'skip') skipped++; else done++;
        job.state = 'done'; job.el.classList.add('done');
      } catch (e) {
        failed++; job.state = 'err'; job.el.classList.add('err'); job.el.title = String(e && e.message || e);
        console.error(job.file.name, e);
        log(`Не вдалося: ${job.file.name} (${e && e.message || e})`);
      }
      job.el.classList.remove('work');
      updateStats();
    }
  }));
  running = false;
  if (!queue.length) $('fill').classList.add('done');
  $('stop').hidden = true;
  updateStats(); refresh();
  if (stopFlag && queue.length) log(`Зупинено. Залишилось ${queue.length} фото: натисни «Почати», щоб продовжити.`);
}

async function exists(name) {
  try { const h = await outDir.getFileHandle(name); const f = await h.getFile(); return f.size > 0; } catch { return false; }
}

async function save(name, blob) {
  if (window.__capture) return window.__capture(name, blob);   // automated tests
  if (outDir) {
    // createWritable writes to a temporary file and swaps it in on close(), so a half-written JPEG never appears.
    const h = await outDir.getFileHandle(name, { create: true });
    const w = await h.createWritable(); await w.write(blob); await w.close();
  } else {
    const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name; a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 10000);
  }
}

// ---------- conversion ----------
async function convert(job) {
  const { file } = job;
  if (outDir && await exists(job.name)) { await showThumbOnly(job); return 'skip'; }
  const maxSide = +$('size').value, q = +$('q').value;
  const info = await parseTiffRaw(file).catch(() => null);
  let jpeg = null, orientation = 1;
  if (info) {
    orientation = info.orientation || 1;
    if (info.thumb) setThumb(job.el, file.slice(info.thumb.off, info.thumb.off + info.thumb.len), orientation);
    const big = info.full;
    if (big) {
      const head = new Uint8Array(await file.slice(big.off, big.off + Math.min(big.len, 65536)).arrayBuffer());
      const dim = jpegSize(head);
      if (dim && Math.max(dim.w, dim.h) >= 2500) {
        let blob = file.slice(big.off, big.off + big.len);
        if (maxSide && Math.max(dim.w, dim.h) > maxSide) blob = await resizeJpeg(blob, dim, maxSide, q);
        jpeg = await withExif(blob, info, orientation);
      }
    }
  }
  if (!jpeg) {
    // Full decode with LibRaw (older cameras whose embedded preview is small, or non-TIFF RAW like CR3).
    const { rgba, w, h } = await librawDecode(file);
    let cw = w, ch = h;
    if (maxSide && Math.max(w, h) > maxSide) { const s = maxSide / Math.max(w, h); cw = Math.round(w * s); ch = Math.round(h * s); }
    const bmp = await createImageBitmap(new ImageData(rgba, w, h), cw !== w ? { resizeWidth: cw, resizeHeight: ch, resizeQuality: 'high' } : {});
    const c = new OffscreenCanvas(cw, ch); c.getContext('2d').drawImage(bmp, 0, 0); bmp.close();
    const out = await c.convertToBlob({ type: 'image/jpeg', quality: q });
    jpeg = info ? await withExif(out, info, 1) : out;
    if (!job.el.querySelector('img').src) {
      const tc = new OffscreenCanvas(240, Math.round(240 * ch / cw));
      const tb = await createImageBitmap(out, { resizeWidth: tc.width, resizeHeight: tc.height });
      tc.getContext('2d').drawImage(tb, 0, 0); tb.close();
      job.el.querySelector('img').src = URL.createObjectURL(await tc.convertToBlob({ type: 'image/jpeg', quality: .7 }));
    }
  }
  await save(job.name, jpeg);
}

async function showThumbOnly(job) {
  const info = await parseTiffRaw(job.file).catch(() => null);
  if (info && info.thumb) setThumb(job.el, job.file.slice(info.thumb.off, info.thumb.off + info.thumb.len), info.orientation);
}

function setThumb(el, blob, orientation) {
  const img = el.querySelector('img');
  img.src = URL.createObjectURL(blob.slice(0, blob.size, 'image/jpeg'));
  const rot = { 3: 180, 6: 90, 8: 270 }[orientation];
  if (rot) img.style.transform = `rotate(${rot}deg)` + (rot !== 180 ? ' scale(1.5)' : '');
}

async function resizeJpeg(blob, dim, maxSide, q) {
  const s = maxSide / Math.max(dim.w, dim.h);
  const w = Math.round(dim.w * s), h = Math.round(dim.h * s);
  const bmp = await createImageBitmap(blob.slice(0, blob.size, 'image/jpeg'), { resizeWidth: w, resizeHeight: h, resizeQuality: 'high', imageOrientation: 'none' });
  const c = new OffscreenCanvas(w, h); c.getContext('2d').drawImage(bmp, 0, 0); bmp.close();
  return c.convertToBlob({ type: 'image/jpeg', quality: q });
}

function jpegSize(b) {
  if (b[0] !== 0xFF || b[1] !== 0xD8) return null;
  let i = 2;
  while (i + 9 < b.length) {
    if (b[i] !== 0xFF) return null;
    const m = b[i + 1], len = (b[i + 2] << 8) | b[i + 3];
    if (m >= 0xC0 && m <= 0xC3) return { h: (b[i + 5] << 8) | b[i + 6], w: (b[i + 7] << 8) | b[i + 8] };
    i += 2 + len;
  }
  return null;
}

// ---------- TIFF / ARW parsing ----------
const TYPE_SIZE = { 1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 6: 1, 7: 1, 8: 2, 9: 4, 10: 8, 11: 4, 12: 8, 13: 4 };
const IFD0_KEEP = [0x010F, 0x0110, 0x0132];
const EXIF_KEEP = [0x829A, 0x829D, 0x8822, 0x8827, 0x9003, 0x9004, 0x9201, 0x9202, 0x9204, 0x9207, 0x9209, 0x920A, 0xA402, 0xA403, 0xA405, 0xA432, 0xA434];

async function parseTiffRaw(file) {
  const HEAD = Math.min(file.size, 1 << 20);
  const head = new DataView(await file.slice(0, HEAD).arrayBuffer());
  const bo = head.getUint16(0);
  if (bo !== 0x4949 && bo !== 0x4D4D) return null;
  const le = bo === 0x4949;
  if (head.getUint16(2, le) !== 42) return null;
  const extra = new Map();
  async function view(off, len) {
    if (off + len <= HEAD) return { dv: head, base: 0 };
    const k = off >> 16;
    if (!extra.has(k)) extra.set(k, new DataView(await file.slice(k << 16, Math.min(file.size, (k << 16) + (1 << 17))).arrayBuffer()));
    return { dv: extra.get(k), base: k << 16 };
  }
  async function bytes(off, len) {
    if (off + len <= HEAD) return new Uint8Array(head.buffer, off, len);
    return new Uint8Array(await file.slice(off, off + len).arrayBuffer());
  }
  async function readIfd(off) {
    const { dv, base } = await view(off, 2);
    const n = dv.getUint16(off - base, le);
    if (n > 500) throw new Error('bad ifd');
    const { dv: dv2, base: b2 } = await view(off, 2 + 12 * n + 4);
    const tags = new Map();
    for (let k = 0; k < n; k++) {
      const e = off + 2 + 12 * k - b2;
      const tag = dv2.getUint16(e, le), type = dv2.getUint16(e + 2, le), count = dv2.getUint32(e + 4, le);
      const size = (TYPE_SIZE[type] || 1) * count;
      const valOff = size <= 4 ? off + 2 + 12 * k + 8 : dv2.getUint32(e + 8, le);
      let v = null;
      if (count === 1 && type === 3) v = dv2.getUint16(e + 8, le);
      else if (count === 1 && (type === 4 || type === 13)) v = dv2.getUint32(e + 8, le);
      tags.set(tag, { type, count, size, valOff, v });
    }
    const next = dv2.getUint32(off + 2 + 12 * n - b2, le);
    return { tags, next };
  }
  async function longs(t) {
    if (t.count === 1) return [t.v];
    const b = await bytes(t.valOff, t.size), dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
    return Array.from({ length: t.count }, (_, i) => t.type === 3 ? dv.getUint16(i * 2, le) : dv.getUint32(i * 4, le));
  }
  const jpegs = [], visited = new Set();
  let ifd0 = null;
  async function walkIfd(off, depth) {
    if (!off || off >= file.size || visited.has(off) || visited.size > 40) return;
    visited.add(off);
    const ifd = await readIfd(off);
    if (!ifd0) ifd0 = ifd;
    const t = ifd.tags;
    if (t.has(0x0201) && t.has(0x0202)) {
      const o = t.get(0x0201).v, l = t.get(0x0202).v;
      if (o && l && o + l <= file.size) jpegs.push({ off: o, len: l });
    }
    if (t.has(0x014A) && depth < 3) for (const s of await longs(t.get(0x014A))) await walkIfd(s, depth + 1);
    if (depth === 0) await walkIfd(ifd.next, 0);
  }
  await walkIfd(head.getUint32(4, le), 0);
  if (!ifd0) return null;
  // verify SOI
  const ok = [];
  for (const j of jpegs) { const b = await bytes(j.off, 2); if (b[0] === 0xFF && b[1] === 0xD8) ok.push(j); }
  ok.sort((a, b) => a.len - b.len);
  // EXIF entries to copy
  const collect = async (ifd, keep) => {
    const out = [];
    for (const tag of keep) {
      const t = ifd.tags.get(tag); if (!t || t.size > 4096) continue;
      out.push({ tag, type: t.type, count: t.count, data: (await bytes(t.valOff, t.size)).slice() });
    }
    return out;
  };
  const ifd0Entries = await collect(ifd0, IFD0_KEEP);
  let exifEntries = [];
  if (ifd0.tags.has(0x8769)) {
    try { exifEntries = await collect(await readIfd(ifd0.tags.get(0x8769).v), EXIF_KEEP); } catch { }
  }
  return {
    le, orientation: ifd0.tags.get(0x0112)?.v || 1,
    thumb: ok[0] || null, full: ok.length ? ok[ok.length - 1] : null,
    ifd0Entries, exifEntries,
  };
}

// Build an APP1 EXIF block (same byte order as the RAW so values copy as-is) and put it after SOI.
async function withExif(blob, info, orientation) {
  const le = info.le;
  const ifd0 = [...info.ifd0Entries, { tag: 0x0112, type: 3, count: 1, data: u16(orientation, le) },
    { tag: 0x0131, type: 2, count: 11, data: new TextEncoder().encode('RAW Studio\0') }];
  const hasExif = info.exifEntries.length > 0;
  if (hasExif) ifd0.push({ tag: 0x8769, type: 4, count: 1, data: new Uint8Array(4) });
  ifd0.sort((a, b) => a.tag - b.tag);
  const exif = [...info.exifEntries].sort((a, b) => a.tag - b.tag);
  const ifdLen = n => 2 + 12 * n + 4;
  const dataLen = list => list.reduce((s, e) => s + (e.data.length > 4 ? (e.data.length + 1) & ~1 : 0), 0);
  const ifd0Off = 8, ifd0DataOff = ifd0Off + ifdLen(ifd0.length);
  const exifOff = ifd0DataOff + dataLen(ifd0), exifDataOff = exifOff + ifdLen(exif.length);
  const tiffLen = hasExif ? exifDataOff + dataLen(exif) : exifOff;
  const t = new Uint8Array(tiffLen), dv = new DataView(t.buffer);
  t[0] = t[1] = le ? 0x49 : 0x4D; dv.setUint16(2, 42, le); dv.setUint32(4, ifd0Off, le);
  const writeIfd = (list, off, dataOff) => {
    dv.setUint16(off, list.length, le);
    list.forEach((e, i) => {
      const p = off + 2 + 12 * i;
      dv.setUint16(p, e.tag, le); dv.setUint16(p + 2, e.type, le); dv.setUint32(p + 4, e.count, le);
      if (e.tag === 0x8769) dv.setUint32(p + 8, exifOff, le);
      else if (e.data.length <= 4) t.set(e.data, p + 8);
      else { dv.setUint32(p + 8, dataOff, le); t.set(e.data, dataOff); dataOff += (e.data.length + 1) & ~1; }
    });
    dv.setUint32(off + 2 + 12 * list.length, 0, le);
  };
  writeIfd(ifd0, ifd0Off, ifd0DataOff);
  if (hasExif) writeIfd(exif, exifOff, exifDataOff);
  const app1Len = 2 + 6 + t.length;
  if (app1Len > 65535) return blob;
  const hdr = new Uint8Array(4 + 6); hdr[0] = 0xFF; hdr[1] = 0xE1; hdr[2] = app1Len >> 8; hdr[3] = app1Len & 255;
  hdr.set([0x45, 0x78, 0x69, 0x66, 0, 0], 4);
  // Drop the source SOI (+ a JFIF APP0 if a canvas encoder added one) and put SOI + EXIF in front.
  const first = new Uint8Array(await blob.slice(0, 64).arrayBuffer());
  let cut = 2;
  if (first[2] === 0xFF && first[3] === 0xE0) cut = 4 + ((first[4] << 8) | first[5]);
  return new Blob([new Uint8Array([0xFF, 0xD8]), hdr, t, blob.slice(cut)], { type: 'image/jpeg' });
}
function u16(v, le) { const b = new Uint8Array(4); new DataView(b.buffer).setUint16(0, v, le); return b; }

// ---------- LibRaw fallback ----------
let LibRawCls = null; const pool = []; const waiters = [];
const POOL = 2; let made = 0;
async function getRaw() {
  if (!LibRawCls) LibRawCls = (await import('./lib/index.js')).default;
  if (pool.length) return pool.pop();
  if (made < POOL) { made++; return new LibRawCls(); }
  return new Promise(res => waiters.push(res));
}
function putRaw(r) { const w = waiters.shift(); if (w) w(r); else pool.push(r); }
async function librawDecode(file) {
  const raw = await getRaw();
  try {
    await raw.open(new Uint8Array(await file.arrayBuffer()), { useCameraWb: true, outputBps: 8, userQual: 3 });
    const img = await raw.imageData();
    if (!img || !img.data) throw new Error('не вдалося розкодувати RAW');
    const { width: w, height: h } = img, src = img.data, n = w * h;
    const rgba = new Uint8ClampedArray(n * 4);
    for (let i = 0, j = 0; i < n; i++, j += 3) { rgba[i * 4] = src[j]; rgba[i * 4 + 1] = src[j + 1]; rgba[i * 4 + 2] = src[j + 2]; rgba[i * 4 + 3] = 255; }
    return { rgba, w, h };
  } finally { putRaw(raw); }
}

window.__setOut = d => { outDir = d; };   // automated tests

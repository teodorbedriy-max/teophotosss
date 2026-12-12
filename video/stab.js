// Motion analysis for stabilization and single-point tracking.
// All analysis runs on small grayscale copies of the frames (Uint8Array, w*h).
// Coordinates returned to the app are in "frame units": origin at the frame centre,
// y pointing down, the frame height equals 1 and the width equals the aspect ratio.

function half(src, w, h) {
  const hw = w >> 1, hh = h >> 1, out = new Uint8Array(hw * hh);
  for (let y = 0; y < hh; y++) {
    const r0 = 2 * y * w, r1 = r0 + w;
    for (let x = 0; x < hw; x++) {
      const i = 2 * x;
      out[y * hw + x] = (src[r0 + i] + src[r0 + i + 1] + src[r1 + i] + src[r1 + i + 1]) >> 2;
    }
  }
  return out;
}

function sad(a, b, w, ax, ay, bx, by, bs, best) {
  let s = 0;
  for (let y = 0; y < bs; y++) {
    let ia = (ay + y) * w + ax, ib = (by + y) * w + bx;
    for (let x = 0; x < bs; x++) {
      const d = a[ia++] - b[ib++];
      s += d < 0 ? -d : d;
    }
    if (s >= best) return s; // early exit
  }
  return s;
}

function variance(a, w, x0, y0, bs) {
  let s = 0, s2 = 0;
  for (let y = 0; y < bs; y++) for (let x = 0; x < bs; x++) {
    const v = a[(y0 + y) * w + x0 + x]; s += v; s2 += v * v;
  }
  const n = bs * bs, m = s / n;
  return s2 / n - m * m;
}

// Block search: find where block (bx,by) of `prev` appears in `cur`, around predicted offset (px,py).
function searchBlock(prev, cur, w, h, bx, by, bs, px, py, r) {
  let best = Infinity, bdx = 0, bdy = 0;
  const cx = Math.round(px), cy = Math.round(py);
  for (let dy = cy - r; dy <= cy + r; dy++) {
    const ty = by + dy; if (ty < 0 || ty + bs > h) continue;
    for (let dx = cx - r; dx <= cx + r; dx++) {
      const tx = bx + dx; if (tx < 0 || tx + bs > w) continue;
      const s = sad(prev, cur, w, bx, by, tx, ty, bs, best);
      if (s < best) { best = s; bdx = dx; bdy = dy; }
    }
  }
  return { dx: bdx, dy: bdy, cost: best };
}

function subpix(prev, cur, w, h, bx, by, bs, dx, dy) {
  const f = (ox, oy) => {
    const tx = bx + dx + ox, ty = by + dy + oy;
    if (tx < 0 || ty < 0 || tx + bs > w || ty + bs > h) return null;
    return sad(prev, cur, w, bx, by, tx, ty, bs, Infinity);
  };
  const c = f(0, 0), l = f(-1, 0), r = f(1, 0), u = f(0, -1), d = f(0, 1);
  let sx = 0, sy = 0;
  if (l != null && r != null) { const den = l - 2 * c + r; if (den > 0) sx = Math.max(-0.5, Math.min(0.5, 0.5 * (l - r) / den)); }
  if (u != null && d != null) { const den = u - 2 * c + d; if (den > 0) sy = Math.max(-0.5, Math.min(0.5, 0.5 * (u - d) / den)); }
  return [dx + sx, dy + sy];
}

// Robust rigid fit (rotation + translation) p' = R(a) p + t, with median-based outlier rejection.
function fitRigid(pts) {
  const med = (arr) => { const a = arr.slice().sort((x, y) => x - y); return a[a.length >> 1]; };
  const mdx = med(pts.map(p => p.x2 - p.x)), mdy = med(pts.map(p => p.y2 - p.y));
  // initial inliers: vectors close to the median vector (allows for some rotation)
  let use = pts.filter(p => Math.hypot(p.x2 - p.x - mdx, p.y2 - p.y - mdy) < 3);
  let res = { a: 0, tx: mdx, ty: mdy, n: use.length };
  for (let iter = 0; iter < 3 && use.length >= 4; iter++) {
    let mx = 0, my = 0, mx2 = 0, my2 = 0;
    for (const p of use) { mx += p.x; my += p.y; mx2 += p.x2; my2 += p.y2; }
    const n = use.length; mx /= n; my /= n; mx2 /= n; my2 /= n;
    let sxx = 0, sxy = 0;
    for (const p of use) {
      const ax = p.x - mx, ay = p.y - my, bx = p.x2 - mx2, by = p.y2 - my2;
      sxx += ax * bx + ay * by; sxy += ax * by - ay * bx;
    }
    const a = Math.atan2(sxy, sxx), c = Math.cos(a), s = Math.sin(a);
    const tx = mx2 - (c * mx - s * my), ty = my2 - (s * mx + c * my);
    res = { a, tx, ty, n };
    const next = pts.filter(p => Math.hypot(c * p.x - s * p.y + tx - p.x2, s * p.x + c * p.y + ty - p.y2) < 1.2);
    if (next.length < 4) break;
    use = next;
  }
  if (res.n < 6) res.a = 0; // too few points to trust a rotation
  return res;
}

// Histogram equalisation so dark (night/bar) footage still has usable texture.
function equalize(src) {
  const hist = new Uint32Array(256);
  for (let i = 0; i < src.length; i++) hist[src[i]]++;
  const lut = new Uint8Array(256); let acc = 0;
  for (let v = 0; v < 256; v++) { acc += hist[v]; lut[v] = Math.round(255 * acc / src.length); }
  const out = new Uint8Array(src.length);
  for (let i = 0; i < src.length; i++) out[i] = lut[src[i]];
  return out;
}

// Global inter-frame motion between consecutive gray frames.
// Returns [{a, x, y}] per frame (index 0 = no motion), x/y in frame units, a in radians.
export async function estimateMotion(frames, w, h, onProgress) {
  const out = [{ a: 0, x: 0, y: 0 }];
  const hw = w >> 1, hh = h >> 1;
  let prev = equalize(frames[0]);
  let prevH = half(prev, w, h);
  let pred = [0, 0];
  const gx = 12, gy = Math.max(6, Math.round(12 * h / w));
  const bs = Math.max(12, Math.round(w / 32)) & ~1; // full-res block size
  const hbs = bs >> 1;
  const R = Math.max(8, Math.round(hw / 20)); // coarse radius (half res)
  for (let i = 1; i < frames.length; i++) {
    const cur = equalize(frames[i]);
    const curH = half(cur, w, h);
    const pts = [];
    for (let j = 0; j < gy; j++) for (let k = 0; k < gx; k++) {
      const bx = Math.round((w - bs) * (0.06 + 0.88 * k / (gx - 1)));
      const by = Math.round((h - bs) * (0.06 + 0.88 * j / (gy - 1)));
      if (variance(prev, w, bx, by, bs) < 60) continue; // flat block, unreliable
      const hb = searchBlock(prevH, curH, hw, hh, bx >> 1, by >> 1, hbs, pred[0] / 2, pred[1] / 2, R);
      const fb = searchBlock(prev, cur, w, h, bx, by, bs, hb.dx * 2, hb.dy * 2, 2);
      if (fb.cost / (bs * bs) > 30) continue; // poor match (occlusion, motion blur)
      const [dx, dy] = subpix(prev, cur, w, h, bx, by, bs, fb.dx, fb.dy);
      const cx = bx + bs / 2, cy = by + bs / 2;
      pts.push({ x: cx, y: cy, x2: cx + dx, y2: cy + dy });
    }
    // fit in pixel space centred on the frame
    for (const p of pts) { p.x -= w / 2; p.y -= h / 2; p.x2 -= w / 2; p.y2 -= h / 2; }
    let m = pts.length >= 4 ? fitRigid(pts) : null;
    if (!m || m.n < 4) m = { a: 0, tx: 0, ty: 0 }; // not enough texture: assume no motion
    pred = [m.tx, m.ty];
    out.push({ a: m.a, x: m.tx / h, y: m.ty / h });
    prev = cur; prevH = curH;
    if (i % 20 === 0) { onProgress && onProgress(i / frames.length); await new Promise(r => setTimeout(r)); }
  }
  return out;
}

// Zero-mean normalised cross-correlation tracking of one point.
// frames: gray frames; i0: frame index where the point was picked; (px,py) pixel coords in analysis res.
// Returns array of [x,y] pixel coords per frame.
export async function trackPoint(frames, w, h, i0, px, py, onProgress) {
  const T = Math.max(8, Math.round(w / 40)); // template half size
  const S = Math.max(12, Math.round(w / 18)); // search radius
  const n = frames.length;
  const path = new Array(n);
  path[i0] = [px, py];
  const tsz = 2 * T + 1;

  const getPatch = (f, cx, cy) => {
    const p = new Float32Array(tsz * tsz);
    const x0 = Math.round(cx) - T, y0 = Math.round(cy) - T;
    for (let y = 0; y < tsz; y++) {
      const yy = Math.min(h - 1, Math.max(0, y0 + y));
      for (let x = 0; x < tsz; x++) {
        const xx = Math.min(w - 1, Math.max(0, x0 + x));
        p[y * tsz + x] = f[yy * w + xx];
      }
    }
    return p;
  };
  const normalize = (p) => {
    let m = 0; for (const v of p) m += v; m /= p.length;
    let s = 0; const q = new Float32Array(p.length);
    for (let i = 0; i < p.length; i++) { q[i] = p[i] - m; s += q[i] * q[i]; }
    s = Math.sqrt(s) || 1; for (let i = 0; i < q.length; i++) q[i] /= s;
    return q;
  };
  const ncc = (f, tn, cx, cy) => {
    // correlation of normalised template with patch at integer centre (cx,cy)
    const x0 = cx - T, y0 = cy - T;
    if (x0 < 0 || y0 < 0 || x0 + tsz > w || y0 + tsz > h) return -1;
    let sm = 0, s2 = 0, st = 0;
    for (let y = 0; y < tsz; y++) {
      let ii = (y0 + y) * w + x0, it = y * tsz;
      for (let x = 0; x < tsz; x++) { const v = f[ii++]; sm += v; s2 += v * v; st += v * tn[it++]; }
    }
    const nn = tsz * tsz, varr = s2 - sm * sm / nn;
    if (varr <= 1e-6) return -1;
    return st / Math.sqrt(varr); // template has zero mean, so mean term vanishes
  };

  const run = async (dir) => {
    const orig = getPatch(frames[i0], px, py);
    let tmpl = orig.slice();
    let pos = [px, py], vel = [0, 0];
    let step = 0;
    for (let i = i0 + dir; i >= 0 && i < n; i += dir) {
      const f = frames[i];
      const tn = normalize(tmpl);
      const on = normalize(orig);
      const cx = Math.round(pos[0] + vel[0]), cy = Math.round(pos[1] + vel[1]);
      let best = -2, bx = cx, by = cy;
      // coarse (step 2) then fine
      for (let dy = -S; dy <= S; dy += 2) for (let dx = -S; dx <= S; dx += 2) {
        const v = ncc(f, tn, cx + dx, cy + dy);
        if (v > best) { best = v; bx = cx + dx; by = cy + dy; }
      }
      const fx = bx, fy = by;
      const sc = {};
      for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) {
        const v = 0.7 * ncc(f, tn, fx + dx, fy + dy) + 0.3 * ncc(f, on, fx + dx, fy + dy);
        sc[dx + ',' + dy] = v;
      }
      best = -2;
      for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) {
        const v = sc[dx + ',' + dy]; if (v > best) { best = v; bx = fx + dx; by = fy + dy; }
      }
      // sub-pixel via parabola
      const g = (dx, dy) => { const k = (bx - fx + dx) + ',' + (by - fy + dy); return k in sc ? sc[k] : null; };
      let sx = 0, sy = 0;
      const l = g(-1, 0), r = g(1, 0), u = g(0, -1), d = g(0, 1);
      if (l != null && r != null) { const den = l - 2 * best + r; if (den < 0) sx = Math.max(-0.5, Math.min(0.5, 0.5 * (l - r) / den)); }
      if (u != null && d != null) { const den = u - 2 * best + d; if (den < 0) sy = Math.max(-0.5, Math.min(0.5, 0.5 * (u - d) / den)); }
      let np;
      if (best > 0.45) {
        np = [bx + sx, by + sy];
        vel = [0.6 * (np[0] - pos[0]) + 0.4 * vel[0], 0.6 * (np[1] - pos[1]) + 0.4 * vel[1]];
        const fresh = getPatch(f, np[0], np[1]);
        const k = best > 0.8 ? 0.2 : 0.05;
        for (let j = 0; j < tmpl.length; j++) tmpl[j] = (1 - k) * tmpl[j] + k * fresh[j];
      } else {
        // lost: hold position, damp velocity
        np = [pos[0] + vel[0] * 0.5, pos[1] + vel[1] * 0.5];
        vel = [vel[0] * 0.5, vel[1] * 0.5];
      }
      pos = np;
      path[i] = np;
      if (++step % 15 === 0) { onProgress && onProgress(step / n); await new Promise(r => setTimeout(r)); }
    }
  };
  await run(1);
  await run(-1);
  return path;
}

export function gaussSmooth(arr, sigma) {
  const n = arr.length; if (n === 0) return [];
  const r = Math.ceil(sigma * 3);
  const k = []; let ks = 0;
  for (let i = -r; i <= r; i++) { const v = Math.exp(-(i * i) / (2 * sigma * sigma)); k.push(v); ks += v; }
  const out = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    let s = 0;
    for (let j = -r; j <= r; j++) {
      let idx = i + j;
      // reflect at the edges so the ends stay put instead of drifting
      if (idx < 0) idx = -idx; if (idx >= n) idx = 2 * (n - 1) - idx;
      idx = Math.max(0, Math.min(n - 1, idx));
      s += arr[idx] * k[j + r];
    }
    out[i] = s / ks;
  }
  return out;
}

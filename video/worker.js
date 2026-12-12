// Runs motion estimation and point tracking off the main thread so the page stays responsive.
import { motionEstimator, trackPoint } from './stab.js';

const clips = new Map(); // id -> {w, h, push, motion, frames}

onmessage = async (e) => {
  const m = e.data;
  try {
    if (m.op === 'begin') {
      clips.set(m.id, { w: m.w, h: m.h, push: m.motion ? motionEstimator(m.w, m.h) : null, motion: [], frames: m.keep ? [] : null });
    } else if (m.op === 'frame') {
      const c = clips.get(m.id); if (!c) return;
      const f = new Uint8Array(m.buf);
      if (c.push) c.motion.push(c.push(f));
      if (c.frames) c.frames.push(f);
      if (m.ack) postMessage({ rid: m.ack, ok: true });
    } else if (m.op === 'end') {
      const c = clips.get(m.id);
      c.push = null;
      postMessage({ rid: m.rid, motion: c.motion.length ? c.motion : null });
    } else if (m.op === 'track') {
      const c = clips.get(m.id);
      if (!c || !c.frames || !c.frames.length) return postMessage({ rid: m.rid, error: 'no-frames' });
      const path = await trackPoint(c.frames, c.w, c.h, m.i0, m.x, m.y);
      postMessage({ rid: m.rid, path });
    } else if (m.op === 'free') {
      clips.delete(m.id);
    }
  } catch (err) {
    postMessage({ rid: m.rid || m.ack, error: String(err && err.message || err) });
  }
};

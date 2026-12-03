import { analyze } from './lib/analyze.js';

self.onmessage = (e) => {
  const { left, right, mode, sampleRate } = e.data;
  try {
    const r = analyze(left, right, {
      mode, sampleRate,
      onProgress: (p) => self.postMessage({ progress: p }),
    });
    self.postMessage({ done: true, notes: r.notes, tuning: r.tuning });
  } catch (err) {
    self.postMessage({ error: String(err && err.message || err) });
  }
};

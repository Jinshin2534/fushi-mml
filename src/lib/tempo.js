// 音の出だしの時刻から、テンポと「1拍目の位置」を推定する

/** 位相の一致度（0..1）と平均位相（-π..π） */
function phaseFit(onsets, weights, period) {
  let c = 0, s = 0, w = 0;
  onsets.forEach((t, i) => {
    const a = (2 * Math.PI * t) / period;
    c += Math.cos(a) * weights[i]; s += Math.sin(a) * weights[i]; w += weights[i];
  });
  return { R: Math.hypot(c, s) / (w || 1), phi: Math.atan2(s, c) };
}

/**
 * @param notes {start,end}[]
 * @returns {{bpm:number, offset:number, confidence:number}}
 */
export function estimateTempo(notes, { min = 60, max = 200, center = 110 } = {}) {
  const on = notes.map((n) => n.start);
  if (on.length < 3) return { bpm: 120, offset: on[0] ?? 0, confidence: 0 };
  // 長い音の出だしほど拍の上にあることが多い
  const w = notes.map((n) => Math.min(1, 0.3 + (n.end - n.start)));
  let best = null;
  for (let bpm = min; bpm <= max; bpm += 0.5) {
    const beat = 60 / bpm;
    const e = phaseFit(on, w, beat / 2); // 8分の目盛りに乗るか
    const q = phaseFit(on, w, beat); // 4分の目盛りにも乗ると加点
    const prior = Math.exp(-0.5 * (Math.log2(bpm / center) / 0.5) ** 2);
    const score = (e.R * 0.7 + q.R * 0.3) * prior;
    if (!best || score > best.score) best = { bpm, score, phi: e.phi, R: e.R };
  }
  const beat = 60 / best.bpm;
  // 細かい位相は8分の目盛りから取り、最初の音を1拍目にする
  return { bpm: best.bpm, offset: alignOffset(on[0], (best.phi / (2 * Math.PI)) * (beat / 2), beat / 2), confidence: best.R };
}

/** 拍の位相 phase（秒, 周期 beat）を保ったまま、最初の音にいちばん近い拍を 1拍目にする */
export function alignOffset(firstOnset, phase, beat) {
  const k = Math.round((firstOnset - phase) / beat);
  return phase + k * beat;
}

/** 分かっている1拍目（メトロノーム）を、歌の出だしに合わせて少しだけ（±半拍未満）直す */
export function refineOffset(notes, bpm, offset, div = 2) {
  if (notes.length < 3) return offset;
  const period = 60 / bpm / div;
  const { phi } = phaseFit(notes.map((n) => n.start - offset), notes.map(() => 1), period);
  return offset + (phi / (2 * Math.PI)) * period;
}

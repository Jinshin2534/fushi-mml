// 音（16kHz）→ 秒の音符。ワーカーとテストで共通
//   solo: 1つの音だけ（歌・ハミング・口笛・楽器）→ YIN
//   song: 伴奏入りの曲 → 中央定位＋ハーモニックサム（fushimaru 流用）
import { extractPitchTrack, toNotes } from './melody.js';
import { yin, hzToMidi, medianSmooth } from './pitch.js';

/** 全体の音程のずれ（半音の小数, -0.5..0.5）を円の平均で出す */
export function tuningOffset(midi) {
  let c = 0, s = 0;
  for (const m of midi) {
    if (Number.isNaN(m)) continue;
    const a = 2 * Math.PI * (m - Math.round(m));
    c += Math.cos(a); s += Math.sin(a);
  }
  return c || s ? Math.atan2(s, c) / (2 * Math.PI) : 0;
}

/** 単音用: YIN でフレームごとの音高（無声は NaN） */
export function soloTrack(x, { sampleRate = 16000, hop = 0.01, win = 1024, fmin = 65, fmax = 2100, onProgress } = {}) {
  const hopS = Math.round(hop * sampleRate);
  const n = Math.max(0, Math.floor((x.length - win) / hopS) + 1);
  const rmsArr = new Float32Array(n);
  const raw = new Array(n);
  for (let f = 0; f < n; f++) {
    if (onProgress && f % 500 === 0) onProgress(f / n);
    const buf = x.subarray(f * hopS, f * hopS + win);
    let e = 0;
    for (let i = 0; i < buf.length; i++) e += buf[i] * buf[i];
    rmsArr[f] = Math.sqrt(e / buf.length);
    const r = yin(buf, sampleRate, { fmin, fmax, threshold: 0.2 });
    raw[f] = r && r.clarity > 0.75 ? hzToMidi(r.hz) : null;
  }
  // 音量のしきい値: 大きい音の 6%（-24dB）
  const sorted = Array.from(rmsArr).sort((a, b) => a - b);
  const loud = sorted[Math.floor(sorted.length * 0.95)] || 0;
  const gate = Math.max(loud * 0.06, 1e-4);
  for (let f = 0; f < n; f++) if (rmsArr[f] < gate) raw[f] = null;
  const sm = medianSmooth(raw, 5);
  const midi = Float32Array.from(sm, (v) => (v == null ? NaN : v));
  return { hop, t0: win / 2 / sampleRate, midi, energy: Float32Array.from(rmsArr, (r) => r * r) };
}

export function analyze(left, right, { mode = 'solo', sampleRate = 16000, onProgress } = {}) {
  const track = mode === 'song'
    ? extractPitchTrack(left, right ?? left, { sampleRate, onProgress })
    : soloTrack(left, { sampleRate, onProgress });
  const tuning = tuningOffset(track.midi);
  if (Math.abs(tuning) > 0.08) for (let i = 0; i < track.midi.length; i++) track.midi[i] -= tuning;
  const notes = toNotes(track, { minDur: 0.07, tol: 0.6 });
  return { notes, tuning, track };
}

// 授業の mml_lib.h の mml_to_wav を、そのまま JS に移したもの。
// 同じ MML から同じサンプル列（16bit）を作る（@6 ノイズだけは乱数なので一致しない）。
export const SR = 48000;
const PI = 3.14159265358979323846;

function sin5(x) {
  while (x > PI) x -= PI * 2.0;
  while (x < -PI) x += PI * 2.0;
  if (x > PI * 0.5) x = PI - x;
  if (x < -PI * 0.5) x = -PI - x;
  const x2 = x * x;
  return x * (1.0 - x2 / 6.0 + (x2 * x2) / 120.0);
}
function a4RatioPow(n) {
  const r = 1.05946309436;
  let v = 1.0;
  if (n > 0) { while (n--) v *= r; } else { while (n++) v /= r; }
  return v;
}
const NOTE = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };

/**
 * MML を読んで音符の並びにする（mml_lib と同じ読み方）。
 * 戻り値の各音符: { at, ns, playNs, freq, wave, volume, midi, pos }（at/ns はサンプル数）
 */
export function parseMML(MML, sr = SR) {
  let octave = 4, defLen = 4, bpm = 120.0, volume = 8, baseA4 = 440.0, waveform = 1, gate8 = 7;
  const s = MML;
  let p = 0;
  const readNumber = () => {
    let v = 0, any = false;
    while (p < s.length && s[p] >= '0' && s[p] <= '9') { v = v * 10 + (s.charCodeAt(p) - 48); p++; any = true; }
    return any ? v : -1;
  };
  const out = [];
  let n = 0;
  while (p < s.length) {
    const ch = s[p];
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '&') { p++; continue; }
    const c = ch >= 'a' && ch <= 'z' ? ch.toUpperCase() : ch;
    if (c === 'T') { p++; const v = readNumber(); if (v > 0) bpm = v; continue; }
    if (c === 'O') { p++; const v = readNumber(); if (v >= 0) octave = Math.trunc(v); continue; }
    if (c === 'L') { p++; const v = readNumber(); if (v > 0) defLen = Math.trunc(v); continue; }
    if (c === 'V') { p++; const v = readNumber(); if (v >= 0 && v <= 15) volume = v; else if (v >= 0) volume = 15; continue; }
    if (c === 'P') { p++; const v = readNumber(); if (v > 0) baseA4 = v; continue; }
    if (c === 'Q') { p++; const v = readNumber(); if (v > 0) gate8 = Math.trunc(v); continue; }
    if (c === '@') { p++; const v = readNumber(); if (v >= 0) waveform = Math.trunc(v); if (waveform < 0) waveform = 0; if (waveform > 6) waveform = 6; continue; }
    if (c === '>') { octave++; p++; continue; }
    if (c === '<') { octave--; p++; continue; }

    const pos = p;
    let isRest = false, idx = -1;
    if (c === 'R') { isRest = true; p++; }
    else if (c in NOTE) {
      idx = NOTE[c];
      p++;
      if (s[p] === '#' || s[p] === '+') { idx += 1; p++; }
      else if (s[p] === '-') { idx -= 1; p++; }
    }
    // mml_lib と同じく、C- は idx が -1 になって音符として読まれない
    if (isRest || idx >= 0) {
      let len = defLen; const x = readNumber(); if (x >= 0 && x > 0) len = Math.trunc(x);
      let dur = len > 0 ? (60.0 / bpm) * (4.0 / len) : 0.0;
      let extra = dur * 0.5;
      while (s[p] === '.') { dur += extra; p++; extra *= 0.5; }
      if (!isRest) {
        for (;;) {
          while (s[p] === ' ' || s[p] === '\t' || s[p] === '\n') p++;
          if (s[p] !== '^') break;
          p++;
          let len2 = defLen; const x2 = readNumber(); if (x2 >= 0 && x2 > 0) len2 = Math.trunc(x2);
          let dur2 = len2 > 0 ? (60.0 / bpm) * (4.0 / len2) : 0.0;
          let extra2 = dur2 * 0.5;
          while (s[p] === '.') { dur2 += extra2; p++; extra2 *= 0.5; }
          dur += dur2;
        }
      }
      if (dur <= 0.0) continue;
      const ns = Math.trunc(dur * sr);
      const pc = ((idx % 12) + 12) % 12; // mml_lib と同じく、C- や B+ でオクターブは変わらない
      const freq = isRest ? 0.0 : baseA4 * a4RatioPow((octave - 4) * 12 + pc - 9);
      const gate = gate8 >= 1 && gate8 <= 8 ? gate8 / 8.0 : 1.0;
      let playNs = Math.trunc(ns * gate);
      if (playNs > ns) playNs = ns;
      out.push({ at: n, ns, playNs, freq, wave: waveform, volume, midi: isRest ? null : (octave + 1) * 12 + pc, pos, end: p });
      n += ns;
      continue;
    }
    p++;
  }
  return { notes: out, total: n, sr };
}

/** MML → Int16Array（mml_lib と同じ波形） */
export function renderMML(MML, sr = SR) {
  const { notes, total } = parseMML(MML, sr);
  const pcm = new Int16Array(total);
  for (const nt of notes) {
    const { freq: f, ns, playNs, wave } = nt;
    let phase = 0.0;
    const inc = f > 0 ? f / sr : 0.0;
    let duty = 0.5; if (wave === 2) duty = 0.25; else if (wave === 3) duty = 0.125;
    const Amax = nt.volume / 16.0;
    for (let j = 0; j < ns; j++) {
      let v = 0.0;
      if (f > 0 && j < playNs) {
        if (phase >= 1.0) phase -= 1.0;
        if (phase < 0.0) phase += 1.0;
        if (wave === 0) v = sin5(PI * 2.0 * phase);
        else if (wave === 1 || wave === 2 || wave === 3) v = phase < duty ? 1.0 : -1.0;
        else if (wave === 4) v = phase < 0.5 ? phase * 4.0 - 1.0 : -4.0 * phase + 3.0;
        else if (wave === 5) v = phase * 2.0 - 1.0;
        else if (wave === 6) v = Math.random() * 2.0 - 1.0;
        phase += inc;
      }
      let iv = Math.trunc(v * Amax * 32767.0);
      if (iv > 32767) iv = 32767;
      if (iv < -32768) iv = -32768;
      pcm[nt.at + j] = iv;
    }
  }
  return pcm;
}

/** 16bit モノラル WAV のバイト列 */
export function wavBytes(pcm, sr = SR) {
  const buf = new ArrayBuffer(44 + pcm.length * 2);
  const v = new DataView(buf);
  const str = (o, t) => { for (let i = 0; i < t.length; i++) v.setUint8(o + i, t.charCodeAt(i)); };
  str(0, 'RIFF'); v.setUint32(4, 36 + pcm.length * 2, true); str(8, 'WAVE');
  str(12, 'fmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, sr, true); v.setUint32(28, sr * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  str(36, 'data'); v.setUint32(40, pcm.length * 2, true);
  new Int16Array(buf, 44).set(pcm);
  return new Uint8Array(buf);
}

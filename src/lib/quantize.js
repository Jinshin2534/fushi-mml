// 秒の音符 {start,end,midi} → 拍の目盛り（unit）にそろえた音符 {u0,u1,midi}
// unit = 1拍 / div（div=4 なら16分音符）

/** 単音にする（重なったら高い音を残す＝いちばん上の旋律） */
export function skyline(notes) {
  const s = [...notes].sort((a, b) => a.start - b.start || b.midi - a.midi);
  const out = [];
  for (const n of s) {
    const p = out[out.length - 1];
    if (p && n.start < p.end - 1e-6) {
      if (n.midi > p.midi) {
        if (n.start - p.start < 0.03) out.pop();
        else p.end = n.start;
        out.push({ ...n });
      } else if (n.end > p.end + 0.05 && n.start >= p.start) {
        // 低い音が上の音より長く残る → 残りを足す
        out.push({ ...n, start: p.end });
      }
      continue;
    }
    out.push({ ...n });
  }
  return out.filter((n) => n.end - n.start > 1e-4);
}

/**
 * @param notes {start,end,midi}[]（秒）
 * @param o { bpm, offset(秒: 1小節目の頭), div, beatsPerBar, fillGaps(この unit 以下の休みは前の音を伸ばす) }
 */
export function quantize(notes, { bpm, offset = 0, div = 4, beatsPerBar = 4, fillGaps = 1 } = {}) {
  const unit = 60 / bpm / div;
  const bar = div * beatsPerBar;
  // 1小節目より前の音があれば、小節単位で頭を前にずらす（弱起）
  let off = offset;
  const first = Math.min(...notes.map((n) => n.start));
  while (notes.length && first < off - unit / 2) off -= bar * unit;

  let ev = notes
    .map((n) => ({ u0: Math.round((n.start - off) / unit), u1: Math.round((n.end - off) / unit), midi: n.midi, dur: n.end - n.start }))
    .filter((e) => e.dur >= unit * 0.4 || e.u1 > e.u0);
  ev.forEach((e) => { if (e.u0 < 0) e.u0 = 0; if (e.u1 <= e.u0) e.u1 = e.u0 + 1; });
  ev.sort((a, b) => a.u0 - b.u0 || b.dur - a.dur);
  const out = [];
  for (const e of ev) {
    const p = out[out.length - 1];
    if (p && e.u0 === p.u0) continue; // 同じ位置に2つ → 長いほうを残す（上で長い順に並べた）
    if (p && e.u0 < p.u1) p.u1 = e.u0;
    out.push({ u0: e.u0, u1: e.u1, midi: e.midi });
  }
  // 短い休みを詰める（スタッカートやQで短くなった分。次の音まで、または次の拍まで伸ばす）
  for (let i = 0; i < out.length; i++) {
    const next = out[i + 1]?.u0 ?? Infinity;
    const gap = next - out[i].u1;
    if (gap > 0 && gap <= fillGaps) { out[i].u1 = next; continue; }
    const toBeat = (div - (out[i].u1 % div)) % div;
    if (fillGaps && toBeat > 0 && toBeat <= fillGaps && out[i].u1 + toBeat <= next && out[i].u1 - out[i].u0 >= div) out[i].u1 += toBeat;
  }
  // 頭の空っぽの小節は落とす
  let skip = 0;
  if (out.length) {
    skip = Math.floor(out[0].u0 / bar) * bar;
    if (skip > 0) for (const e of out) { e.u0 -= skip; e.u1 -= skip; }
  }
  Object.defineProperty(out, 'origin', { value: off + skip * unit }); // unit 0 が元の音の何秒目か
  return out;
}

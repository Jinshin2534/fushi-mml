// 標準 MIDI ファイル（.mid）を読む。テンポは最初の1つで固定して秒にする（拍の目盛りがずれないように）
export function parseMidi(bytes) {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  const str = (o, n) => String.fromCharCode(...u8.subarray(o, o + n));
  if (str(0, 4) !== 'MThd') throw new Error('MIDI ファイルではありません');
  const hlen = dv.getUint32(4);
  const ntrk = dv.getUint16(10);
  const ppq = dv.getUint16(12);
  if (ppq & 0x8000) throw new Error('SMPTE 形式の MIDI には対応していません');
  let pos = 8 + hlen;
  let tempo = null;
  let timeSig = null;
  const tracks = [];
  for (let t = 0; t < ntrk && pos + 8 <= u8.length; t++) {
    if (str(pos, 4) !== 'MTrk') break;
    const len = dv.getUint32(pos + 4);
    let p = pos + 8;
    const end = p + len;
    pos = end;
    let tick = 0, running = 0, name = '';
    const on = new Map();
    const notes = [];
    const vlq = () => { let v = 0, b; do { b = u8[p++]; v = (v << 7) | (b & 0x7f); } while (b & 0x80 && p < end); return v; };
    while (p < end) {
      tick += vlq();
      let st = u8[p];
      if (st & 0x80) p++; else st = running;
      if (st === 0xff) {
        const type = u8[p++];
        const l = vlq();
        if (type === 0x51 && tempo == null) tempo = (u8[p] << 16) | (u8[p + 1] << 8) | u8[p + 2];
        if (type === 0x58 && timeSig == null) timeSig = [u8[p], 2 ** u8[p + 1]];
        if (type === 0x03 && !name) name = new TextDecoder().decode(u8.subarray(p, p + l));
        p += l;
        continue;
      }
      if (st === 0xf0 || st === 0xf7) { p += vlq(); continue; }
      running = st;
      const type = st & 0xf0, ch = st & 0x0f;
      const a = u8[p++];
      const b = type === 0xc0 || type === 0xd0 ? 0 : u8[p++];
      const key = ch * 128 + a;
      if (type === 0x90 && b > 0) {
        if (on.has(key)) notes.push({ t0: on.get(key), t1: tick, midi: a, ch });
        on.set(key, tick);
      } else if (type === 0x80 || (type === 0x90 && b === 0)) {
        if (on.has(key)) { notes.push({ t0: on.get(key), t1: tick, midi: a, ch }); on.delete(key); }
      }
    }
    tracks.push({ name, notes });
  }
  const bpm = tempo ? 60e6 / tempo : 120;
  const sec = (tk) => (tk / ppq) * (60 / bpm);
  return {
    bpm,
    ppq,
    beatsPerBar: timeSig && timeSig[1] === 4 ? timeSig[0] : 4,
    tracks: tracks
      .map((tr, i) => ({
        index: i,
        name: tr.name || `トラック${i + 1}`,
        drums: tr.notes.length > 0 && tr.notes.every((n) => n.ch === 9),
        notes: tr.notes.filter((n) => n.t1 > n.t0).sort((x, y) => x.t0 - y.t0)
          .map((n) => ({ start: sec(n.t0), end: sec(n.t1), midi: n.midi })),
      }))
      .filter((tr) => tr.notes.length > 0),
  };
}

/** メロディっぽいトラック: ドラム以外で、音が多めで高めのもの */
export function guessMelodyTrack(tracks) {
  let best = null, bs = -Infinity;
  for (const tr of tracks) {
    if (tr.drums) continue;
    const mean = tr.notes.reduce((a, n) => a + n.midi, 0) / tr.notes.length;
    const s = mean + Math.min(20, tr.notes.length / 10);
    if (s > bs) { bs = s; best = tr; }
  }
  return best ?? tracks[0] ?? null;
}

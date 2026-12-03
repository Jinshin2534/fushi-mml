import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, writeFileSync, readFileSync, copyFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseMML, renderMML, wavBytes } from '../src/lib/mmlsynth.js';
import { lengthParts, toMML, cCode } from '../src/lib/mml.js';
import { quantize, skyline } from '../src/lib/quantize.js';
import { estimateTempo, refineOffset } from '../src/lib/tempo.js';
import { parseMidi, guessMelodyTrack } from '../src/lib/midi.js';

describe('MML の長さ', () => {
  it('1つで書ける長さ（16分=1）', () => {
    expect(lengthParts(4)).toEqual(['4']);
    expect(lengthParts(6)).toEqual(['4.']);
    expect(lengthParts(16)).toEqual(['1']);
    expect(lengthParts(1)).toEqual(['16']);
    expect(lengthParts(3)).toEqual(['8.']);
  });
  it('書けない長さはタイでつなぐ', () => {
    expect(lengthParts(5)).toEqual(['4', '16']);
    expect(lengthParts(20)).toEqual(['1', '4']);
    expect(lengthParts(10)).toEqual(['2', '8']);
  });
  it('8分の目盛り（div=2）', () => {
    expect(lengthParts(1, 2)).toEqual(['8']);
    expect(lengthParts(3, 2)).toEqual(['4.']);
  });
});

describe('mml_lib と同じ読み方', () => {
  it('教材のジングル', () => {
    const { notes } = parseMML('T150 @1 Q6 V8 O5 L8 C E G >C4 <G4 E8 F A >C4 <B G E4.');
    const pitched = notes.filter((n) => n.midi != null);
    expect(pitched.map((n) => n.midi)).toEqual([72, 76, 79, 84, 79, 76, 77, 81, 84, 83, 79, 76]);
    // 8分 = 0.2秒 = 9600 サンプル（T150）
    expect(notes[0].ns).toBe(9600);
    expect(notes[3].ns).toBe(19200);
    expect(notes.at(-1).ns).toBe(28800); // 4. = 0.6秒
    expect(notes[0].playNs).toBe(7200); // Q6
  });
  it('タイ・シャープ・フラット・休み', () => {
    const { notes } = parseMML('T120 L4 O4 C4^16 F+ B- R8 c#');
    expect(notes.map((n) => n.midi)).toEqual([60, 66, 70, null, 61]);
    expect(notes[0].ns).toBe(Math.trunc((0.5 + 0.125) * 48000));
  });
  it('A4 は 440Hz', () => {
    expect(parseMML('O4 A').notes[0].freq).toBeCloseTo(440, 6);
  });
});

describe('MML を作る', () => {
  const ev = [
    { u0: 0, u1: 2, midi: 72 }, { u0: 2, u1: 4, midi: 76 }, { u0: 4, u1: 6, midi: 79 },
    { u0: 6, u1: 10, midi: 84 }, { u0: 10, u1: 14, midi: 79 }, { u0: 14, u1: 16, midi: 76 },
    { u0: 18, u1: 22, midi: 70 }, { u0: 22, u1: 26, midi: 61 },
  ];
  it('L は一番多い長さ、オクターブは > <、小節ごと', () => {
    const r = toMML(ev, { bpm: 150, tone: 1, q: 6 });
    expect(r.header).toBe('T150 @1 Q6 V8 O5 L8');
    expect(r.bars[0].mml).toBe('C E G >C4 <G4 E');
    expect(r.bars[0].comment).toBe('1小節目 ドミソドソミ');
    expect(r.bars[1].mml).toBe('R <A+4 C+4 R4.');
  });
  it('作った MML を読み直すと、元の音と長さに戻る（ぐるっと一周）', () => {
    const r = toMML(ev, { bpm: 120 });
    const { notes } = parseMML(r.mml);
    const unitNs = (60 / 120 / 4) * 48000;
    const back = [];
    for (const n of notes) {
      const u0 = Math.round(n.at / unitNs), u1 = Math.round((n.at + n.ns) / unitNs);
      if (n.midi == null) continue;
      const p = back.at(-1);
      if (p && p.u1 === u0 && p.midi === n.midi && false) p.u1 = u1; else back.push({ u0, u1, midi: n.midi });
    }
    expect(back).toEqual(ev);
  });
  it('♭表記と移調', () => {
    const r = toMML([{ u0: 0, u1: 4, midi: 70 }], { flat: true, transpose: 2 });
    expect(r.bars[0].mml).toBe('C R2.'); // 70+2=72 → O5 C
    const r2 = toMML([{ u0: 0, u1: 4, midi: 70 }], { flat: true });
    expect(r2.bars[0].mml).toBe('B- R2.');
  });
  it('3オクターブ以上とぶときは O で書く', () => {
    const r = toMML([{ u0: 0, u1: 4, midi: 48 }, { u0: 4, u1: 8, midi: 84 }]);
    expect(r.bars[0].mml).toBe('C O6C R2');
  });
});

describe('拍にそろえる', () => {
  it('少しずれた音を16分の目盛りに', () => {
    const q = quantize([
      { start: 0.02, end: 0.48, midi: 60 }, { start: 0.51, end: 0.74, midi: 62 }, { start: 0.76, end: 1.0, midi: 64 },
    ], { bpm: 120, offset: 0 });
    expect(q).toEqual([{ u0: 0, u1: 4, midi: 60 }, { u0: 4, u1: 6, midi: 62 }, { u0: 6, u1: 8, midi: 64 }]);
  });
  it('頭の空っぽの小節は落とし、弱起は前の小節に入れる', () => {
    const a = quantize([{ start: 4.0, end: 4.5, midi: 60 }], { bpm: 120, offset: 0 });
    expect(a[0].u0).toBe(0);
    const b = quantize([{ start: 0.75, end: 1.0, midi: 67 }, { start: 1.0, end: 1.5, midi: 72 }], { bpm: 120, offset: 1.0 });
    expect(b).toEqual([{ u0: 14, u1: 16, midi: 67 }, { u0: 16, u1: 20, midi: 72 }]);
  });
  it('重なった和音は高い音だけ残す', () => {
    const s = skyline([{ start: 0, end: 1, midi: 60 }, { start: 0, end: 1, midi: 64 }, { start: 0, end: 1, midi: 67 }]);
    expect(s).toEqual([{ start: 0, end: 1, midi: 67 }]);
  });
});

describe('テンポ推定', () => {
  it('100 BPM の8分・4分まじりの旋律', () => {
    const beat = 0.6;
    const pat = [0, 1, 2, 2.5, 3, 4, 5, 6, 6.5, 7, 8, 9, 10, 10.5, 11, 12, 14];
    const notes = pat.map((b, i) => ({ start: 0.37 + b * beat, end: 0.37 + (pat[i + 1] ?? b + 1) * beat - 0.05, midi: 60 }));
    const t = estimateTempo(notes);
    expect(Math.abs(t.bpm - 100)).toBeLessThanOrEqual(1);
    expect(Math.abs(t.offset - 0.37)).toBeLessThan(0.03);
  });
  it('メトロノームの1拍目を、歌の出だしに合わせて少し直す', () => {
    const notes = [0, 0.5, 1, 1.5, 2].map((t) => ({ start: t + 0.06 }));
    expect(refineOffset(notes, 120, 0)).toBeCloseTo(0.06, 2);
  });
});

describe('MIDI', () => {
  // 最小の SMF: テンポ 100、4分音符で C D E
  function smf() {
    const ev = [0x00, 0xff, 0x51, 0x03, 0x09, 0x27, 0xc0];
    for (const n of [60, 62, 64]) ev.push(0x00, 0x90, n, 100, 0x83, 0x60, 0x80, n, 0);
    ev.push(0x00, 0xff, 0x2f, 0x00);
    const head = [0x4d, 0x54, 0x68, 0x64, 0, 0, 0, 6, 0, 0, 0, 1, 0x01, 0xe0];
    const len = ev.length;
    return Uint8Array.from([...head, 0x4d, 0x54, 0x72, 0x6b, (len >> 24) & 255, (len >> 16) & 255, (len >> 8) & 255, len & 255, ...ev]);
  }
  it('音とテンポを読む', () => {
    const m = parseMidi(smf());
    expect(Math.round(m.bpm)).toBe(100);
    const tr = guessMelodyTrack(m.tracks);
    expect(tr.notes.map((n) => n.midi)).toEqual([60, 62, 64]);
    expect(tr.notes[1].start).toBeCloseTo(0.6, 6);
    const q = quantize(tr.notes, { bpm: m.bpm, offset: 0 });
    expect(toMML(q, { bpm: m.bpm }).bars[0].mml).toBe('C D E R');
  });
});

// 授業の mml_lib.h が手元にあれば（リポジトリ直下に置く・git には入れない／または MML_LIB で場所を指定）、
// C で作った WAV と JS の音が1サンプルずつ同じか確かめる
const LIB = process.env.MML_LIB ?? new URL('../mml_lib.h', import.meta.url).pathname;
const hasGcc = (() => { try { execFileSync('gcc', ['--version'], { stdio: 'ignore' }); return true; } catch { return false; } })();
describe.runIf(hasGcc && existsSync(LIB))('本物の mml_lib.h と比べる', () => {
  const ev = [
    { u0: 0, u1: 3, midi: 67 }, { u0: 3, u1: 4, midi: 69 }, { u0: 4, u1: 9, midi: 71 }, { u0: 10, u1: 12, midi: 74 },
    { u0: 12, u1: 16, midi: 62 }, { u0: 16, u1: 30, midi: 78 }, { u0: 32, u1: 33, midi: 49 },
  ];
  for (const tone of [0, 1, 2, 3, 4, 5]) {
    it(`@${tone}: 生成した C がコンパイルでき、WAV が JS と同じ`, () => {
      const r = toMML(ev, { bpm: 133, tone, q: 6, volume: 10 });
      const dir = mkdtempSync(join(tmpdir(), 'fmml-'));
      copyFileSync(LIB, join(dir, 'mml_lib.h'));
      const src = cCode(r, { kind: 'single', fileName: 'song.c' }).replace('system("afplay song.wav");', '');
      writeFileSync(join(dir, 'song.c'), src);
      execFileSync('gcc', ['-w', 'song.c', '-o', 'song'], { cwd: dir });
      execFileSync('./song', { cwd: dir });
      const c = readFileSync(join(dir, 'song.wav'));
      const js = wavBytes(renderMML(r.mml));
      expect(c.length).toBe(js.length);
      expect(Buffer.compare(c, Buffer.from(js))).toBe(0);
    });
  }
  it('kadai.c の ① に貼る形もコンパイルできる', () => {
    const r = toMML(ev, { bpm: 120 });
    const dir = mkdtempSync(join(tmpdir(), 'fmml-'));
    copyFileSync(LIB, join(dir, 'mml_lib.h'));
    const body = cCode(r, { kind: 'kadai' }).replace('system("afplay theme.wav &");', '');
    writeFileSync(join(dir, 'k.c'), `#include "mml_lib.h"\nint main(void)\n{\n${body}  return 0;\n}\n`);
    execFileSync('gcc', ['-w', 'k.c', '-o', 'k'], { cwd: dir });
    execFileSync('./k', { cwd: dir });
    expect(existsSync(join(dir, 'theme.wav'))).toBe(true);
  });
});

describe('音の終わり', () => {
  it('Q で短くなった長い音は、次の拍まで伸ばす（C2 が C4.^16 にならない）', () => {
    const q = quantize([{ start: 0, end: 0.875, midi: 60 }], { bpm: 120, offset: 0 });
    expect(q[0].u1).toBe(8);
  });
  it('短い音のあとの休みは残す（スタッカート）', () => {
    const q = quantize([{ start: 0, end: 0.125, midi: 60 }, { start: 1, end: 1.5, midi: 62 }], { bpm: 120, offset: 0 });
    expect(q[0].u1).toBe(1);
  });
});

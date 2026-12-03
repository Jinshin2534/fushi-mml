// 拍にそろえた音符 → 授業の mml_lib で鳴る MML と C のコード
const SHARP = ['C', 'C+', 'D', 'D+', 'E', 'F', 'F+', 'G', 'G+', 'A', 'A+', 'B'];
const FLAT = ['C', 'D-', 'D', 'E-', 'E', 'F', 'G-', 'G', 'A-', 'A', 'B-', 'B'];
const DOREMI = ['ド', 'ド#', 'レ', 'レ#', 'ミ', 'ファ', 'ファ#', 'ソ', 'ソ#', 'ラ', 'ラ#', 'シ'];
const DOREMI_F = ['ド', 'レ♭', 'レ', 'ミ♭', 'ミ', 'ファ', 'ソ♭', 'ソ', 'ラ♭', 'ラ', 'シ♭', 'シ'];

export const TONES = ['正弦波', '矩形波 50%', '矩形波 25%', '矩形波 12.5%', '三角波', 'のこぎり波', 'ノイズ'];

/** unit 数（whole = 4*div）を MML の長さに。1つで書けないときは ^ でつなぐ部品の配列 */
export function lengthParts(u, div = 4) {
  // 書ける長さ（unit 数 → 文字）。付点まで
  const whole = 4 * div;
  const table = [];
  for (const L of [1, 2, 4, 8, 16, 32]) {
    const base = whole / L;
    if (!Number.isInteger(base) || base < 1) continue;
    table.push([base, String(L)]);
    if (Number.isInteger(base * 1.5)) table.push([base * 1.5, L + '.']);
  }
  table.sort((a, b) => b[0] - a[0]);
  const exact = table.find(([v]) => v === u);
  if (exact) return [exact[1]];
  const parts = [];
  let rest = u;
  while (rest > 0) {
    const t = table.find(([v]) => v <= rest);
    if (!t) break;
    parts.push(t[1]);
    rest -= t[0];
  }
  return parts;
}

export function octaveOf(midi) { return Math.floor(midi / 12) - 1; }

/**
 * @param events {u0,u1,midi}[]
 * @param o { bpm, div, beatsPerBar, tone, q, volume, flat, transpose }
 * @returns {{ header:string, bars: {mml:string, comment:string}[], mml:string }}
 */
export function toMML(events, o = {}) {
  const { bpm = 120, div = 4, beatsPerBar = 4, tone = 1, q = 7, volume = 8, flat = false, transpose = 0 } = o;
  const names = flat ? FLAT : SHARP;
  const doremi = flat ? DOREMI_F : DOREMI;
  const ev = events.map((e) => ({ ...e, midi: e.midi + transpose }));
  const bar = div * beatsPerBar;

  // いちばん多い長さを L にする（数字を省ける）
  const cnt = new Map();
  for (const e of ev) {
    const p = lengthParts(e.u1 - e.u0, div);
    if (p.length === 1 && !p[0].includes('.')) cnt.set(p[0], (cnt.get(p[0]) || 0) + 1);
  }
  let defLen = '4';
  let bc = -1;
  for (const [k, c] of cnt) if (c > bc) { bc = c; defLen = k; }

  const startOct = ev.length ? octaveOf(ev[0].midi) : 4;
  const header = `T${Math.round(bpm)} @${tone} Q${q} V${volume} O${startOct} L${defLen}`;
  let oct = startOct;
  const len = (u) => {
    const parts = lengthParts(u, div);
    if (parts.length === 1 && parts[0] === defLen) return '';
    return parts.join('^');
  };
  const restTokens = (u) => lengthParts(u, div).map((l) => 'R' + (l === defLen ? '' : l));

  const bars = [];
  let cur = null;
  const barOf = (u) => Math.floor(u / bar);
  const open = (b) => {
    while (bars.length <= b) bars.push({ tokens: [], names: [] });
    cur = bars[b];
  };
  let t = 0;
  for (const e of ev) {
    // 休み（小節をまたぐときは小節ごとに分ける）
    while (t < e.u0) {
      const b = barOf(t);
      const end = Math.min(e.u0, (b + 1) * bar);
      open(b);
      cur.tokens.push(...restTokens(end - t));
      t = end;
    }
    open(barOf(e.u0));
    const o2 = octaveOf(e.midi);
    let pre = '';
    const d = o2 - oct;
    if (d !== 0) pre = Math.abs(d) <= 2 ? (d > 0 ? '>'.repeat(d) : '<'.repeat(-d)) : `O${o2}`;
    oct = o2;
    const pc = ((e.midi % 12) + 12) % 12;
    cur.tokens.push(pre + names[pc] + len(e.u1 - e.u0));
    cur.names.push(doremi[pc]);
    t = e.u1;
  }
  // 最後の小節を休みで埋める（くり返し流しても拍がずれない）
  if (t % bar !== 0) {
    open(barOf(t));
    cur.tokens.push(...restTokens(bar - (t % bar)));
  }
  const out = bars.map((b, i) => ({ mml: b.tokens.join(' ') || 'R1', comment: `${i + 1}小節目 ${b.names.join('') || '（休み）'}` }));
  return { header, bars: out, mml: [header, ...out.map((b) => b.mml)].join(' ') };
}

/** C の文字列リテラルの並び（1小節1行、コメント付き） */
export function cLines(res, { indent = '    ', perLine = 1 } = {}) {
  const rows = [{ s: res.header, c: '最初の設定' }];
  for (let i = 0; i < res.bars.length; i += perLine) {
    const chunk = res.bars.slice(i, i + perLine);
    rows.push({
      s: chunk.map((b) => b.mml).join('  '),
      c: perLine === 1 ? chunk[0].comment : `${i + 1}〜${i + chunk.length}小節目`,
    });
  }
  const w = Math.min(60, Math.max(...rows.map((r) => r.s.length)) + 3);
  return rows.map((r) => `${indent}${`"${r.s} "`.padEnd(w)}  // ${r.c}`);
}

/**
 * @param kind 'kadai'（kadai.c の ① を置きかえる部分）| 'single'（それだけで鳴る .c）
 */
export function cCode(res, { kind = 'kadai', varName = 'theme', fileName = 'song', perLine = 1 } = {}) {
  const lines = cLines(res, { perLine });
  if (kind === 'kadai') {
    return [
      '  // ① テーマ曲を作って、裏で流す（& を付けると、鳴らしながら次に進む）',
      `  char ${varName}[] =`,
      ...lines,
      '    ;',
      `  mml_to_wav(${varName}, "${varName}.wav");`,
      `  system("afplay ${varName}.wav &");`,
      '',
    ].join('\n');
  }
  const base = fileName.replace(/\.c$/i, '').replace(/[^A-Za-z0-9_\-]/g, '') || 'song';
  return [
    '// ==================================================',
    '// 【やること】',
    `//   MML の曲（${res.bars.length}小節）を WAV にして鳴らす`,
    '//',
    '// 【動かし方】',
    `//   mml_lib.h と同じフォルダで gcc ${base}.c -o ${base} && ./${base}`,
    '//     （止めるときは control＋C）',
    '// ==================================================',
    '#include "mml_lib.h"',
    '',
    'int main(void)',
    '{',
    `  char ${varName}[] =`,
    ...lines.map((l) => l.replace(/^ {4}/, '    ')),
    '    ;',
    `  mml_to_wav(${varName}, "${base}.wav");`,
    `  system("afplay ${base}.wav");`,
    '  return 0;',
    '}',
    '',
  ].join('\n');
}

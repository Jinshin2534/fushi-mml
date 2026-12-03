import { describe, it, expect } from 'vitest';
import { renderMML } from '../src/lib/mmlsynth.js';
import { analyze } from '../src/lib/analyze.js';
import { estimateTempo } from '../src/lib/tempo.js';
import { quantize } from '../src/lib/quantize.js';
import { toMML } from '../src/lib/mml.js';

/** 48kHz Int16 → 16kHz Float32（3つ平均）＋前に無音 */
function to16k(pcm, lead = 0.3) {
  const pad = Math.round(lead * 16000);
  const out = new Float32Array(pad + Math.floor(pcm.length / 3) + 8000);
  for (let i = 0; i * 3 + 2 < pcm.length; i++) out[pad + i] = (pcm[i * 3] + pcm[i * 3 + 1] + pcm[i * 3 + 2]) / 3 / 32768;
  return out;
}

describe('音 → MML（通し）', () => {
  it('教材のジングルを鳴らして耳コピすると、同じ音・同じ長さに戻る', () => {
    const src = 'T150 @4 Q7 V8 O5 L8 C E G >C4 <G4 E8 F A >C4 <B G E4. R8';
    const audio = to16k(renderMML(src));
    const { notes } = analyze(audio, null, { mode: 'solo' });
    const t = estimateTempo(notes);
    expect(Math.abs(t.bpm - 150)).toBeLessThanOrEqual(2);
    const ev = quantize(notes, { bpm: 150, offset: t.offset });
    const r = toMML(ev, { bpm: 150, tone: 4, q: 7 });
    expect(r.header).toBe('T150 @4 Q7 V8 O5 L8');
    // 元のジングルは2つ目が18拍(16分)ぶんあり小節をはみ出す → そのまま3小節目へ
    expect(r.bars.map((b) => b.mml)).toEqual(['C E G >C4 <G4 E', 'F A >C4 <B G E4.', 'R2. R']);
  });
  it('音程が全体に 30セント高くても、正しい音にそろう', () => {
    const src = 'T120 @0 Q7 O4 L4 C D E F G A B >C';
    const audio = to16k(renderMML(src.replace('T120', 'P445.1 T120')));
    const { notes, tuning } = analyze(audio, null, { mode: 'solo' });
    expect(tuning).toBeGreaterThan(0.15);
    expect(notes.map((n) => n.midi)).toEqual([60, 62, 64, 65, 67, 69, 71, 72]);
  });
});

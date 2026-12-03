import { quantize, skyline } from './lib/quantize.js';
import { estimateTempo, refineOffset } from './lib/tempo.js';
import { toMML, cCode, TONES } from './lib/mml.js';
import { parseMML, renderMML, wavBytes, SR } from './lib/mmlsynth.js';
import { parseMidi, guessMelodyTrack } from './lib/midi.js';

const $ = (id) => document.getElementById(id);
const DEMO = 'T150 @4 Q7 V8 O5 L8 C E G >C4 <G4 E8 F A >C4 <B G E4. R8';

const st = {
  src: null, // { kind, notes(秒), audio(AudioBuffer|null), audioStart(秒), midiNotes?, name, tuning }
  bpm: 120, offset: 0, div: 4, beatsPerBar: 4,
  tone: 1, q: 7, volume: 8, flat: false, fillGaps: true, transpose: 0,
  kind: 'kadai', edited: null,
};
let view = null; // { ev, res, text, origin }

// ---------- 共通 ----------
let ctx = null;
const ac = () => (ctx ||= new AudioContext());

function showErr(msg) {
  $('err').hidden = !msg;
  $('err').textContent = msg || '';
}
function progress(p, label) {
  const el = $('progress');
  el.hidden = p == null;
  if (p == null) return;
  el.querySelector('i').style.width = `${Math.round(p * 100)}%`;
  el.querySelector('span').textContent = label || '';
}

/** AudioBuffer の一部 → 16kHz（左, 右） */
async function to16k(buffer, a = 0, b = buffer.duration) {
  a = Math.max(0, Math.min(a, buffer.duration));
  b = Math.max(a + 0.1, Math.min(b, buffer.duration));
  const len = Math.max(1, Math.round((b - a) * 16000));
  const chans = buffer.numberOfChannels > 1 ? 2 : 1;
  const off = new OfflineAudioContext(chans, len, 16000);
  const s = off.createBufferSource();
  s.buffer = buffer;
  s.connect(off.destination);
  s.start(0, a, b - a);
  const r = await off.startRendering();
  return [r.getChannelData(0), chans > 1 ? r.getChannelData(1) : null];
}

function runWorker(left, right, mode) {
  return new Promise((resolve, reject) => {
    const w = new Worker(new URL('./worker.js', import.meta.url), { type: 'module' });
    w.onmessage = (e) => {
      if (e.data.progress != null) progress(e.data.progress, '音を聞きとっています…');
      if (e.data.done) { w.terminate(); resolve(e.data); }
      if (e.data.error) { w.terminate(); reject(new Error(e.data.error)); }
    };
    w.onerror = (e) => { w.terminate(); reject(new Error(e.message)); };
    progress(0, '音を聞きとっています…');
    w.postMessage({ left, right, mode, sampleRate: 16000 });
  });
}

async function analyzeBuffer(buffer, a, b, mode) {
  const [l, r] = await to16k(buffer, a, b);
  const res = await runWorker(l, mode === 'song' ? r : null, mode);
  progress(null);
  return res;
}

// ---------- タブ ----------
document.querySelectorAll('.tabs button').forEach((b) => b.addEventListener('click', () => {
  document.querySelectorAll('.tabs button').forEach((x) => x.classList.toggle('on', x === b));
  for (const t of ['rec', 'audio', 'midi']) $(`pane-${t}`).hidden = t !== b.dataset.tab;
}));

// ---------- 音の元を決める ----------
function setSource(src, { bpm, offset, beatsPerBar } = {}) {
  st.src = src;
  st.edited = null;
  st.transpose = 0;
  if (beatsPerBar) st.beatsPerBar = beatsPerBar;
  if (bpm) { st.bpm = Math.round(bpm); st.offset = offset ?? 0; }
  else autoTempo();
  // 音域が mml_lib の O1〜O7 に入るように、オクターブ単位で寄せる
  const ms = src.notes.map((n) => n.midi);
  if (ms.length) {
    const mid = (Math.min(...ms) + Math.max(...ms)) / 2;
    while (mid + st.transpose > 88) st.transpose -= 12;
    while (mid + st.transpose < 48) st.transpose += 12;
  }
  $('result').hidden = false;
  syncInputs();
  refresh();
  $('result').scrollIntoView({ behavior: 'smooth', block: 'start' });
}
function autoTempo() {
  if (!st.src) return;
  if (st.src.metro) {
    st.bpm = st.src.metro.bpm;
    st.offset = refineOffset(st.src.notes, st.bpm, st.src.metro.offset, 2);
    return;
  }
  if (st.src.midiBpm) { st.bpm = Math.round(st.src.midiBpm); st.offset = 0; return; }
  const t = estimateTempo(st.src.notes);
  st.bpm = Math.round(t.bpm);
  // 丸めたテンポで、最初の音に1拍目を合わせ直す
  st.offset = t.offset;
}

// ---------- 録音 ----------
let rec = null;
$('recBtn').addEventListener('click', () => (rec ? stopRec() : startRec()));

async function startRec() {
  showErr('');
  const c = ac();
  await c.resume();
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false } });
  } catch {
    showErr('マイクが使えませんでした。ブラウザのマイクの許可を確かめてください。');
    return;
  }
  if (!c.__recLoaded) { await c.audioWorklet.addModule('/rec-worklet.js'); c.__recLoaded = true; }
  const input = c.createMediaStreamSource(stream);
  const node = new AudioWorkletNode(c, 'rec');
  const mute = c.createGain();
  mute.gain.value = 0;
  input.connect(node);
  node.connect(mute).connect(c.destination);

  const bpm = Math.max(40, Math.min(240, +$('recBpm').value || 100));
  const meter = +$('recMeter').value;
  const beat = 60 / bpm;
  const metro = $('metro').checked;
  const t0 = c.currentTime + 0.2;
  rec = { stream, input, node, chunks: [], firstFrame: null, bpm, meter, metro, t0, downbeat: metro ? t0 + meter * beat : null, nextBeat: 0, peak: 0 };
  node.port.onmessage = (e) => {
    if (!rec) return;
    if (rec.firstFrame == null) rec.firstFrame = e.data.frame;
    rec.chunks.push(e.data.data);
    let m = 0;
    for (const v of e.data.data) m = Math.max(m, Math.abs(v));
    rec.peak = Math.max(m, rec.peak * 0.92);
  };
  $('recBtn').textContent = '■ 止める';
  $('recBtn').classList.add('on');
  const dots = $('beatDots');
  dots.hidden = !metro;
  dots.innerHTML = Array.from({ length: meter }, () => '<i></i>').join('');

  rec.timer = setInterval(() => {
    const now = c.currentTime;
    // メトロノーム: 少し先までクリックを予約
    if (metro) {
      while (rec.t0 + rec.nextBeat * beat < now + 0.3) {
        const at = rec.t0 + rec.nextBeat * beat;
        click(at, rec.nextBeat % meter === 0);
        const k = rec.nextBeat;
        setTimeout(() => {
          [...dots.children].forEach((d, i) => d.classList.toggle('on', i === k % meter));
          dots.classList.toggle('count', k < meter);
        }, Math.max(0, (at - now) * 1000));
        rec.nextBeat++;
      }
    }
    $('level').style.width = `${Math.min(100, rec.peak * 140)}%`;
    const el = now - (rec.downbeat ?? rec.t0);
    if (rec.downbeat && el < 0) $('recStatus').textContent = `${Math.ceil(-el / beat)} … 数えたら歌い始め`;
    else $('recStatus').textContent = `録音中 ${el.toFixed(1)} 秒`;
    if (el > 90) stopRec();
  }, 50);
}

function click(at, accent) {
  const c = ac();
  const o = c.createOscillator();
  const g = c.createGain();
  o.frequency.value = accent ? 1760 : 1320;
  g.gain.setValueAtTime(0.0001, at);
  g.gain.exponentialRampToValueAtTime(0.5, at + 0.002);
  g.gain.exponentialRampToValueAtTime(0.0001, at + 0.03);
  o.connect(g).connect(c.destination);
  o.start(at);
  o.stop(at + 0.04);
}

async function stopRec() {
  const r = rec;
  if (!r) return;
  rec = null;
  clearInterval(r.timer);
  r.node.port.postMessage('stop');
  r.stream.getTracks().forEach((t) => t.stop());
  r.input.disconnect();
  r.node.disconnect();
  $('recBtn').textContent = '● 録音';
  $('recBtn').classList.remove('on');
  $('beatDots').hidden = true;
  $('level').style.width = '0';
  const c = ac();
  const len = r.chunks.reduce((a, x) => a + x.length, 0);
  if (len < c.sampleRate * 0.5) { $('recStatus').textContent = '短すぎました。もう一度どうぞ'; return; }
  const buf = c.createBuffer(1, len, c.sampleRate);
  const data = buf.getChannelData(0);
  let o = 0;
  for (const ch of r.chunks) { data.set(ch, o); o += ch.length; }
  const startTime = r.firstFrame / c.sampleRate;
  $('recStatus').textContent = `${(len / c.sampleRate).toFixed(1)} 秒録音しました`;
  try {
    const res = await analyzeBuffer(buf, 0, buf.duration, 'solo');
    let notes = res.notes;
    let metro = null;
    if (r.metro) {
      // 聞こえたクリック（出力の遅れ）に合わせて歌うので、その分あとにずらす
      const lat = (c.outputLatency || c.baseLatency || 0) + 0.02;
      const off = r.downbeat - startTime + lat;
      const beat = 60 / r.bpm;
      notes = notes.filter((n) => n.start > off - beat); // 数えている間の音は捨てる（直前の1拍は弱起として残す）
      metro = { bpm: r.bpm, offset: off };
    }
    if (!notes.length) { showErr('音符が見つかりませんでした。もう少し大きな声・音で試してください。'); return; }
    setSource({ kind: 'rec', notes, audio: buf, audioStart: 0, tuning: res.tuning, metro, name: '録音' },
      metro ? { bpm: r.bpm, offset: refineOffset(notes, r.bpm, metro.offset, 2), beatsPerBar: r.meter } : { beatsPerBar: r.meter });
  } catch (e) {
    progress(null);
    showErr('うまく聞きとれませんでした: ' + e.message);
  }
}

// ---------- 音声ファイル ----------
let audioBuf = null;
let audioName = '';
let mode = 'song';
$('audioFile').addEventListener('change', async (e) => {
  const f = e.target.files[0];
  e.target.value = '';
  if (!f) return;
  showErr('');
  audioName = f.name;
  $('audioEl').src = URL.createObjectURL(f);
  try {
    progress(0.05, '読み込み中…');
    audioBuf = await ac().decodeAudioData(await f.arrayBuffer());
    progress(null);
  } catch {
    progress(null);
    showErr('この音声ファイルは読み込めませんでした。');
    return;
  }
  $('audioBox').hidden = false;
  $('rangeA').value = 0;
  $('rangeB').value = Math.min(30, Math.floor(audioBuf.duration * 2) / 2);
  $('rangeB').max = audioBuf.duration;
});
$('modeSeg').addEventListener('click', (e) => {
  if (!e.target.dataset.v) return;
  mode = e.target.dataset.v;
  [...$('modeSeg').children].forEach((b) => b.classList.toggle('on', b.dataset.v === mode));
});
$('rangeFromPlayer').addEventListener('click', () => {
  const a = Math.floor($('audioEl').currentTime * 2) / 2;
  const len = (+$('rangeB').value - +$('rangeA').value) || 20;
  $('rangeA').value = a;
  $('rangeB').value = Math.min(audioBuf?.duration ?? a + len, a + len);
});
$('analyzeAudio').addEventListener('click', async () => {
  if (!audioBuf) return;
  showErr('');
  const a = +$('rangeA').value || 0;
  const b = +$('rangeB').value || audioBuf.duration;
  try {
    const res = await analyzeBuffer(audioBuf, a, b, mode);
    if (!res.notes.length) { showErr('音符が見つかりませんでした。範囲や「伴奏入り／1つの音」を変えてみてください。'); return; }
    setSource({ kind: 'audio', notes: res.notes, audio: audioBuf, audioStart: a, tuning: res.tuning, name: audioName });
  } catch (e) {
    progress(null);
    showErr('うまく聞きとれませんでした: ' + e.message);
  }
});

// ---------- MIDI ----------
let midi = null;
$('midiFile').addEventListener('change', async (e) => {
  const f = e.target.files[0];
  e.target.value = '';
  if (!f) return;
  showErr('');
  try {
    midi = parseMidi(new Uint8Array(await f.arrayBuffer()));
  } catch (err) {
    showErr('MIDI を読めませんでした: ' + err.message);
    return;
  }
  if (!midi.tracks.length) { showErr('音符の入ったトラックがありませんでした。'); return; }
  const best = guessMelodyTrack(midi.tracks);
  $('midiTrack').innerHTML = midi.tracks.map((t) => `<option value="${t.index}" ${t === best ? 'selected' : ''}>${escapeHtml(t.name)}（${t.notes.length}音${t.drums ? '・ドラム' : ''}）</option>`).join('');
  $('midiBox').hidden = false;
  useMidiTrack();
});
$('midiTrack').addEventListener('change', useMidiTrack);
function useMidiTrack() {
  const tr = midi.tracks.find((t) => t.index === +$('midiTrack').value);
  if (!tr) return;
  setSource({ kind: 'midi', notes: skyline(tr.notes), midiNotes: tr.notes, midiBpm: midi.bpm, audio: null, audioStart: 0, name: tr.name },
    { bpm: midi.bpm, offset: 0, beatsPerBar: midi.beatsPerBar });
}
function escapeHtml(s) {
  return s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
}

// ---------- 見本 ----------
$('demo').addEventListener('click', async () => {
  showErr('');
  const pcm = renderMML(DEMO);
  const c = ac();
  const lead = Math.round(0.3 * SR);
  const buf = c.createBuffer(1, pcm.length + lead + SR / 2, SR);
  const d = buf.getChannelData(0);
  for (let i = 0; i < pcm.length; i++) d[lead + i] = pcm[i] / 32768;
  const res = await analyzeBuffer(buf, 0, buf.duration, 'solo');
  setSource({ kind: 'audio', notes: res.notes, audio: buf, audioStart: 0, tuning: res.tuning, name: '見本' });
  st.tone = 4;
  syncInputs();
  refresh();
});

// ---------- 変換して表示 ----------
function currentText() {
  return st.edited ?? (view ? view.text : '');
}

function refresh() {
  if (!st.src) return;
  const ev = quantize(st.src.notes, { bpm: st.bpm, offset: st.offset, div: st.div, beatsPerBar: st.beatsPerBar, fillGaps: st.fillGaps ? 1 : 0 });
  const res = toMML(ev, { bpm: st.bpm, div: st.div, beatsPerBar: st.beatsPerBar, tone: st.tone, q: st.q, volume: st.volume, flat: st.flat, transpose: st.transpose });
  const text = [res.header, ...res.bars.map((b) => b.mml)].join('\n');
  view = { ev, res, text, origin: ev.origin ?? st.offset };
  if (st.edited == null) $('mmlEdit').value = text;
  $('editState').textContent = st.edited != null ? '手で直した MML を使っています（設定を変えても上書きしません）' : '';
  renderCode();
  drawRoll();
  const parsed = parseMML(currentText().replace(/\n/g, ' '));
  const secs = parsed.total / SR;
  const tun = st.src.tuning && Math.abs(st.src.tuning) > 0.08 ? `・音程を ${st.src.tuning > 0 ? '−' : '+'}${Math.round(Math.abs(st.src.tuning) * 100)}セント補正` : '';
  $('summary').textContent = `${res.bars.length}小節・${parsed.notes.filter((n) => n.midi != null).length}音・${secs.toFixed(1)}秒${tun}`;
  $('playOrig').hidden = $('playBoth').hidden = !st.src.audio && !st.src.midiNotes;
  $('offInfo').textContent = st.src.kind === 'midi' ? '' : `${view.origin.toFixed(2)}秒目が1小節目の頭`;
  $('trInfo').textContent = st.transpose ? `${st.transpose > 0 ? '+' : ''}${st.transpose}半音` : '';
}

function resFromText(text) {
  const lines = text.split('\n').map((l) => l.trim()).filter(Boolean);
  return {
    header: lines[0] || '',
    bars: lines.slice(1).map((mml, i) => ({ mml, comment: `${i + 1}小節目` })),
  };
}

function renderCode() {
  const res = st.edited != null ? resFromText(st.edited) : view.res;
  let code;
  if (st.kind === 'mml') code = [res.header, ...res.bars.map((b) => b.mml)].join(' ');
  else code = cCode(res, { kind: st.kind, fileName: 'song.c' });
  $('code').textContent = code;
  $('saveC').textContent = st.kind === 'mml' ? '.txt を保存' : '.c を保存';
}

// ピアノロール
const ROLL_H = 260;
function drawRoll() {
  const cv = $('roll');
  const wrap = cv.parentElement;
  const text = currentText().replace(/\n/g, ' ');
  const parsed = parseMML(text);
  const unitNs = (60 / st.bpm / st.div) * SR;
  const notes = parsed.notes.filter((n) => n.midi != null).map((n) => ({ u0: n.at / unitNs, u1: (n.at + n.ns) / unitNs, midi: n.midi }));
  const bar = st.div * st.beatsPerBar;
  const total = Math.max(bar, Math.ceil(parsed.total / unitNs / bar) * bar);
  const unitSec = 60 / st.bpm / st.div;
  const raw = st.src.notes.map((n) => ({ u0: (n.start - view.origin) / unitSec, u1: (n.end - view.origin) / unitSec, midi: n.midi + st.transpose }))
    .filter((n) => n.u1 > 0 && n.u0 < total);
  const all = [...notes, ...raw].map((n) => n.midi);
  const lo = (all.length ? Math.min(...all) : 60) - 2;
  const hi = (all.length ? Math.max(...all) : 72) + 2;
  const pxu = Math.max(6, (wrap.clientWidth - 2) / total);
  const W = Math.ceil(total * pxu);
  const H = ROLL_H;
  const rowH = (H - 18) / (hi - lo + 1);
  const dpr = devicePixelRatio || 1;
  cv.width = W * dpr; cv.height = H * dpr;
  cv.style.width = `${W}px`; cv.style.height = `${H}px`;
  const g = cv.getContext('2d');
  g.scale(dpr, dpr);
  g.fillStyle = '#141414';
  g.fillRect(0, 0, W, H);
  const y = (m) => 18 + (hi - m) * rowH;
  // 黒鍵の行
  for (let m = lo; m <= hi; m++) {
    if ([1, 3, 6, 8, 10].includes(((m % 12) + 12) % 12)) { g.fillStyle = '#101010'; g.fillRect(0, y(m), W, rowH); }
    if (m % 12 === 0) { g.fillStyle = '#5a5a5a'; g.font = '10px ui-monospace, monospace'; g.fillText(`O${Math.floor(m / 12) - 1}`, 2, y(m) + rowH - 1); }
  }
  // 拍・小節の線
  for (let u = 0; u <= total; u += st.div) {
    const isBar = u % bar === 0;
    g.fillStyle = isBar ? '#3a3a3a' : '#222';
    g.fillRect(Math.round(u * pxu), isBar ? 0 : 18, 1, H);
    if (isBar && u < total) { g.fillStyle = '#777'; g.font = '11px ui-monospace, monospace'; g.fillText(String(u / bar + 1), u * pxu + 4, 12); }
  }
  // 聞きとった音（うすく）
  g.fillStyle = 'rgba(135, 215, 255, .22)';
  for (const n of raw) g.fillRect(n.u0 * pxu, y(n.midi) + rowH * 0.15, (n.u1 - n.u0) * pxu, rowH * 0.7);
  // MML の音
  for (const n of notes) {
    g.fillStyle = '#ffd75f';
    g.fillRect(n.u0 * pxu + 1, y(n.midi) + 1, Math.max(2, (n.u1 - n.u0) * pxu - 2), Math.max(2, rowH - 2));
  }
  view.roll = { pxu, total, unitSec };
}

// ---------- 再生 ----------
let playing = [];
let headRaf = 0;
function stopAll() {
  for (const n of playing) { try { n.stop(); } catch { /* 済 */ } }
  playing = [];
  cancelAnimationFrame(headRaf);
  $('playhead')?.remove();
}
function mmlBuffer() {
  const pcm = renderMML(currentText().replace(/\n/g, ' '));
  const c = ac();
  const buf = c.createBuffer(1, Math.max(1, pcm.length), SR);
  const d = buf.getChannelData(0);
  for (let i = 0; i < pcm.length; i++) d[i] = pcm[i] / 32768;
  return buf;
}
function playMMLAt(at) {
  const c = ac();
  const s = c.createBufferSource();
  s.buffer = mmlBuffer();
  const g = c.createGain();
  g.gain.value = 0.55;
  s.connect(g).connect(c.destination);
  s.start(at);
  playing.push(s);
  return s.buffer.duration;
}
function playOrigAt(at, dur) {
  const c = ac();
  const src = st.src;
  const from = src.audioStart + view.origin; // unit 0 の位置
  if (src.audio) {
    const s = c.createBufferSource();
    s.buffer = src.audio;
    s.connect(c.destination);
    const delay = Math.max(0, -from);
    s.start(at + delay, Math.max(0, from), dur);
    playing.push(s);
  } else if (src.midiNotes) {
    // MIDI は和音のまま三角波で
    const g = c.createGain();
    g.gain.value = 0.12;
    g.connect(c.destination);
    for (const n of src.midiNotes) {
      const t = n.start - from;
      if (t + (n.end - n.start) < 0 || t > dur) continue;
      const o = c.createOscillator();
      o.type = 'triangle';
      o.frequency.value = 440 * 2 ** ((n.midi + st.transpose - 69) / 12);
      const e = c.createGain();
      const t0 = at + Math.max(0, t);
      const t1 = at + Math.min(dur, n.end - from);
      e.gain.setValueAtTime(0, t0);
      e.gain.linearRampToValueAtTime(1, t0 + 0.01);
      e.gain.setValueAtTime(1, Math.max(t0 + 0.01, t1 - 0.03));
      e.gain.linearRampToValueAtTime(0, t1);
      o.connect(e).connect(g);
      o.start(t0);
      o.stop(t1 + 0.02);
      playing.push(o);
    }
  }
}
async function play(which) {
  stopAll();
  const c = ac();
  await c.resume();
  const at = c.currentTime + 0.08;
  const durMML = mmlBuffer().duration;
  if (which !== 'orig') playMMLAt(at);
  if (which !== 'mml') playOrigAt(at, durMML);
  runHead(at, durMML);
}
function runHead(at, dur) {
  const wrap = $('roll').parentElement;
  const head = document.createElement('div');
  head.id = 'playhead';
  wrap.append(head);
  const tick = () => {
    const t = ac().currentTime - at;
    if (t > dur) { head.remove(); return; }
    const x = Math.max(0, t / view.roll.unitSec) * view.roll.pxu;
    head.style.transform = `translateX(${x}px)`;
    if (x > wrap.scrollLeft + wrap.clientWidth - 40 || x < wrap.scrollLeft) wrap.scrollLeft = x - 40;
    headRaf = requestAnimationFrame(tick);
  };
  tick();
}
$('playMML').addEventListener('click', () => play('mml'));
$('playOrig').addEventListener('click', () => play('orig'));
$('playBoth').addEventListener('click', () => play('both'));
$('stop').addEventListener('click', stopAll);

// ---------- 設定 ----------
$('tone').innerHTML = TONES.map((t, i) => `<option value="${i}">@${i} ${t}</option>`).join('');
const num = (id, key, lo, hi) => $(id).addEventListener('change', () => {
  st[key] = Math.max(lo, Math.min(hi, Math.round(+$(id).value || st[key])));
  syncInputs();
  refresh();
});
num('tone', 'tone', 0, 6);
num('q', 'q', 1, 8);
num('vol', 'volume', 0, 15);
$('bpm').addEventListener('change', () => {
  const nb = Math.max(30, Math.min(300, Math.round(+$('bpm').value || st.bpm)));
  st.bpm = nb;
  syncInputs();
  refresh();
});
$('bpmHalf').addEventListener('click', () => { st.bpm = Math.max(30, Math.round(st.bpm / 2)); syncInputs(); refresh(); });
$('bpmDouble').addEventListener('click', () => { st.bpm = Math.min(300, st.bpm * 2); syncInputs(); refresh(); });
$('bpmAuto').addEventListener('click', () => { autoTempo(); syncInputs(); refresh(); });
const nudge = (d) => { st.offset += (d * 60) / st.bpm / st.div; refresh(); };
$('offL').addEventListener('click', () => nudge(-1));
$('offR').addEventListener('click', () => nudge(1));
const tr = (d) => { st.transpose += d; refresh(); };
$('trDown').addEventListener('click', () => tr(-1));
$('trUp').addEventListener('click', () => tr(1));
$('ocDown').addEventListener('click', () => tr(-12));
$('ocUp').addEventListener('click', () => tr(12));
$('flat').addEventListener('change', (e) => { st.flat = e.target.checked; refresh(); });
$('fillGaps').addEventListener('change', (e) => { st.fillGaps = e.target.checked; refresh(); });
document.querySelectorAll('.seg.mini').forEach((seg) => seg.addEventListener('click', (e) => {
  if (!e.target.dataset.v) return;
  st[seg.dataset.key] = +e.target.dataset.v;
  syncInputs();
  refresh();
}));
$('kindSeg').addEventListener('click', (e) => {
  if (!e.target.dataset.v) return;
  st.kind = e.target.dataset.v;
  syncInputs();
  renderCode();
});
$('mmlEdit').addEventListener('input', () => {
  st.edited = $('mmlEdit').value;
  refresh();
});
$('regen').addEventListener('click', () => { st.edited = null; refresh(); });

function syncInputs() {
  $('bpm').value = st.bpm;
  $('tone').value = st.tone;
  $('q').value = st.q;
  $('vol').value = st.volume;
  $('flat').checked = st.flat;
  $('fillGaps').checked = st.fillGaps;
  document.querySelectorAll('.seg.mini').forEach((seg) => [...seg.children].forEach((b) => b.classList.toggle('on', +b.dataset.v === st[seg.dataset.key])));
  [...$('kindSeg').children].forEach((b) => b.classList.toggle('on', b.dataset.v === st.kind));
}

// ---------- 出力 ----------
$('copy').addEventListener('click', async () => {
  try { await navigator.clipboard.writeText($('code').textContent); } catch { /* 古いブラウザ */ }
  const b = $('copy');
  b.textContent = 'コピーしました';
  setTimeout(() => (b.textContent = 'コピー'), 1200);
});
function download(name, data, type) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([data], { type }));
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}
$('saveC').addEventListener('click', () => {
  if (st.kind === 'mml') download('song.txt', $('code').textContent, 'text/plain');
  else download(st.kind === 'kadai' ? 'theme_part.c' : 'song.c', $('code').textContent, 'text/x-c');
});
$('saveWav').addEventListener('click', () => {
  download('song.wav', wavBytes(renderMML(currentText().replace(/\n/g, ' '))), 'audio/wav');
});

window.addEventListener('resize', () => { if (view) drawRoll(); });
syncInputs();

// ヘッドレス検証用
window.__app = { st, get view() { return view; }, setSource, refresh, currentText };

'use strict';
/* Multitraccia stile DAW: tracce, clip, mixer, riproduzione, ciclo, bounce.
   Usa funzioni globali di app.js (audioCtx, EFFECTS, toast, loadChannels, encodeWav…). */

const MT = {
  sr: 0,
  tracks: [],
  pps: 60,            // pixel per secondo
  scroll: 0,          // secondi al bordo sinistro
  playhead: 0,        // secondi
  cycle: [0, 0],
  cycleOn: false,
  player: null,
  selClip: null,      // id clip selezionata
  nextId: 1,
  undo: [],
  redo: [],
  bpm: 120,
  snapDiv: 4,
  dirty: true,
};
const ROW = 84, RULER = 26;
const TRACK_COLORS = ['#ff2e88', '#2ef2ff', '#ffd23f', '#7cff6b', '#b18cff', '#ff8a3d', '#3dffc5', '#ff5c5c'];
const mtSr = () => MT.sr || (MT.sr = audioCtx().sampleRate);
const uid = () => MT.nextId++;
const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);

/* ------------------------------------------------------------- MODELLO */
function resampleCh(ch, from, to) {
  if (from === to) return ch;
  const ratio = from / to, n = Math.max(1, Math.round(ch[0].length / ratio));
  return ch.map(c => {
    const o = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      const x = i * ratio, j = x | 0, f = x - j, a = c[j] ?? 0, b = c[j + 1] ?? a;
      o[i] = a + (b - a) * f;
    }
    return o;
  });
}
/* I dati audio sono immutabili: ogni modifica crea un nuovo oggetto data */
function makeData(ch, sr) {
  ch = resampleCh(ch, sr, mtSr());
  return { ch, dur: ch[0].length / mtSr(), peaks: null, abuf: null };
}
function addTrack(name, extra = {}) {
  const t = {
    id: uid(), name: name || `Traccia ${MT.tracks.length + 1}`,
    color: TRACK_COLORS[MT.tracks.length % TRACK_COLORS.length],
    vol: 1, pan: 0, mute: false, solo: false, clips: [], ...extra,
  };
  MT.tracks.push(t);
  return t;
}
function addClip(track, data, start, name) {
  const c = { id: uid(), name: name || 'clip', data, start: Math.max(0, start), off: 0, dur: data.dur };
  track.clips.push(c);
  return c;
}
function findClip(id) {
  for (const track of MT.tracks) {
    const i = track.clips.findIndex(c => c.id === id);
    if (i >= 0) return { track, clip: track.clips[i], index: i };
  }
  return null;
}
const trackById = id => MT.tracks.find(t => t.id === id);
function projectEnd() {
  let e = 0;
  for (const t of MT.tracks) for (const c of t.clips) e = Math.max(e, c.start + c.dur);
  return e;
}
/* Canali della porzione visibile della clip */
function sliceClip(c) {
  const sr = mtSr(), a = Math.round(c.off * sr), b = Math.min(c.data.ch[0].length, a + Math.round(c.dur * sr));
  return c.data.ch.map(x => x.slice(a, b));
}
/* Somma grezza delle clip di una traccia (senza volume/pan), stereo, dall'inizio del progetto */
function renderTrackRaw(track, end = projectEnd()) {
  const sr = mtSr(), n = Math.max(1, Math.ceil(end * sr));
  const L = new Float32Array(n), R = new Float32Array(n);
  for (const c of track.clips) {
    const s0 = Math.round(c.start * sr), o0 = Math.round(c.off * sr), m = Math.round(c.dur * sr);
    const cl = c.data.ch[0], cr = c.data.ch[1] || cl;
    for (let i = 0; i < m; i++) {
      const d = s0 + i, k = o0 + i;
      if (d >= n || k >= cl.length) break;
      L[d] += cl[k]; R[d] += cr[k];
    }
  }
  return [L, R];
}

/* --------------------------------------------------------------- UNDO */
const snapshot = () => MT.tracks.map(t => ({ ...t, clips: t.clips.map(c => ({ ...c })) }));
function mtPush() {
  MT.undo.push(snapshot());
  if (MT.undo.length > 60) MT.undo.shift();
  MT.redo = [];
  updateMtTransport();
}
function mtRestore(from, to) {
  if (!from.length) return;
  to.push(snapshot());
  MT.tracks = from.pop().map(t => ({ ...t, clips: t.clips.map(c => ({ ...c })) }));
  if (MT.selClip && !findClip(MT.selClip)) MT.selClip = null;
  mtChanged(true);
}
const mtUndo = () => mtRestore(MT.undo, MT.redo);
const mtRedo = () => mtRestore(MT.redo, MT.undo);

/* -------------------------------------------------------- RIPRODUZIONE */
const audible = (t, anySolo) => !t.mute && (!anySolo || t.solo);
function clipBuffer(data) {
  if (!data.abuf) {
    const b = audioCtx().createBuffer(data.ch.length, Math.max(1, data.ch[0].length), mtSr());
    data.ch.forEach((c, i) => b.getChannelData(i).set(c));
    data.abuf = b;
  }
  return data.abuf;
}
/* Costruisce il grafo (tracce → gain → pan → dest). Usato sia dal vivo sia offline. */
function buildGraph(ctx, dest, from, when, until = Infinity) {
  const anySolo = MT.tracks.some(t => t.solo);
  const nodes = { tracks: new Map(), srcs: [] };
  for (const t of MT.tracks) {
    const g = ctx.createGain();
    g.gain.value = audible(t, anySolo) ? t.vol : 0;
    const p = ctx.createStereoPanner();
    p.pan.value = t.pan;
    g.connect(p).connect(dest);
    nodes.tracks.set(t.id, { g, p });
    for (const c of t.clips) {
      const end = Math.min(c.start + c.dur, until);
      if (end <= from || c.start >= until) continue;
      const startAt = Math.max(c.start, from);
      const src = ctx.createBufferSource();
      src.buffer = clipBuffer(c.data);
      src.connect(g);
      src.start(when + (startAt - from), c.off + (startAt - c.start), end - startAt);
      nodes.srcs.push(src);
    }
  }
  return nodes;
}
const cycleValid = () => MT.cycle[1] - MT.cycle[0] > 0.05;
function killPlayer(p) {
  if (!p) return;
  for (const s of p.nodes.srcs) { try { s.stop(); } catch (e) {} }
  try { p.master.disconnect(); } catch (e) {}
}
function mtPlay(from = MT.playhead, when = null, prev = null) {
  if (!MT.tracks.some(t => t.clips.length)) { toast('Aggiungi prima un file audio', true); return; }
  const ctx = audioCtx();
  ctx.resume();
  if (!prev) { stopOthers('mt'); killPlayer(MT.player); if (MT.player) killPlayer(MT.player.prev); }
  if (MT.cycleOn && cycleValid() && !prev && (from < MT.cycle[0] || from >= MT.cycle[1])) from = MT.cycle[0];
  const t0 = when ?? ctx.currentTime + 0.03;
  const master = ctx.createGain();
  master.connect(ctx.destination);
  const until = MT.cycleOn && cycleValid() ? MT.cycle[1] : Infinity;
  const nodes = buildGraph(ctx, master, from, t0, until);
  MT.player = { t0, from, master, nodes, prev, until, next: false };
  updateMtTransport();
}
function mtPos() {
  const p = MT.player;
  if (!p) return MT.playhead;
  const now = actx.currentTime;
  if (now < p.t0 && p.prev) return p.prev.from + Math.max(0, now - p.prev.t0);
  return p.from + Math.max(0, now - p.t0);
}
function mtStop() {
  if (!MT.player) return;
  MT.playhead = Math.max(0, mtPos());
  killPlayer(MT.player.prev);
  killPlayer(MT.player);
  MT.player = null;
  MT.dirty = true;
  updateMtTransport();
}
function mtRestart() { if (MT.player) mtPlay(mtPos()); }
function mtLiveMix() {
  const p = MT.player;
  if (!p) return;
  const anySolo = MT.tracks.some(t => t.solo), now = actx.currentTime;
  for (const pl of [p, p.prev]) {
    if (!pl) continue;
    for (const t of MT.tracks) {
      const n = pl.nodes.tracks.get(t.id);
      if (!n) continue;
      n.g.gain.setTargetAtTime(audible(t, anySolo) ? t.vol : 0, now, 0.015);
      n.p.pan.setTargetAtTime(t.pan, now, 0.015);
    }
  }
}
function mtTick() {
  const p = MT.player;
  if (!p) return;
  const now = actx.currentTime, pos = mtPos();
  if (p.prev && now > p.t0 + 0.2) p.prev = null;
  if (p.until < Infinity) {
    if (!p.next && pos >= p.until - 0.15) { // ciclo: programma la ripartenza esatta
      p.next = true;
      mtPlay(MT.cycle[0], p.t0 + (p.until - p.from), p);
    }
  } else if (pos > projectEnd() + 0.25) {
    mtStop();
    MT.playhead = 0;
  }
  // scorrimento automatico
  const vis = mtW / MT.pps;
  if (pos > MT.scroll + vis * 0.95 || pos < MT.scroll) setMtScroll(pos - vis * 0.1);
  MT.dirty = true;
}

/* ------------------------------------------------------------ MIXDOWN */
async function renderMix() {
  const end = projectEnd();
  if (end <= 0) throw new Error('Il progetto è vuoto');
  const sr = mtSr(), oc = new OfflineAudioContext(2, Math.ceil(end * sr), sr);
  buildGraph(oc, oc.destination, 0, 0);
  const buf = await oc.startRendering();
  return [buf.getChannelData(0).slice(), buf.getChannelData(1).slice()];
}
function downloadBlob(blob, name) {
  const url = URL.createObjectURL(blob), a = document.createElement('a');
  a.href = url; a.download = name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}
const safeName = s => (s || 'audio').replace(/[\\/:*?"<>|]/g, '_');
function downloadWav(ch, sr, name, fmt = 's16') {
  let peak = 0;
  for (const c of ch) for (let i = 0; i < c.length; i++) peak = Math.max(peak, Math.abs(c[i]));
  if (peak > 1) ch = ch.map(c => c.map(v => v / peak)); // evita clipping
  const blob = encodeWav(ch, sr, fmt);
  downloadBlob(blob, safeName(name) + '.wav');
  toast(`⬇ ${safeName(name)}.wav (${(blob.size / 1048576).toFixed(1)} MB)`);
}

/* ------------------------------------------------------- IMPORTAZIONE */
async function mtImportFiles(files, { track = null, time = MT.playhead } = {}) {
  files = [...files];
  if (!files.length) return;
  const wasEmpty = projectEnd() === 0;
  mtPush();
  showBusy('Importo…');
  await sleep(30);
  try {
    for (let i = 0; i < files.length; i++) {
      setBusyProgress(`Importo ${i + 1}/${files.length}…`, i / files.length);
      const f = files[i];
      const { ch, sr } = await decodeFile(await f.arrayBuffer(), false);
      const name = f.name.replace(/\.[^.]+$/, '');
      const t = track && files.length === 1 ? track : addTrack(name);
      addClip(t, makeData(ch, sr), time, name);
    }
  } catch (e) {
    console.error(e);
    toast('Errore di importazione: ' + e.message, true);
  } finally { hideBusy(); }
  mtChanged(true);
  if (wasEmpty) mtFit();
}
function mtAddChannels(ch, sr, name, time = MT.playhead, trackName = name) {
  const t = addTrack(trackName);
  const c = addClip(t, makeData(ch, sr), time, name);
  return { track: t, clip: c };
}
/* Toglie il silenzio iniziale e finale (per allineare i risultati alla posizione reale) */
function trimSilence(ch, thr = 1e-4) {
  const n = ch[0].length;
  let a = 0, b = n;
  const loud = i => ch.some(c => Math.abs(c[i]) > thr);
  while (a < n && !loud(a)) a++;
  while (b > a && !loud(b - 1)) b--;
  if (b - a < 16) return { ch, offset: 0 };
  return { ch: ch.map(c => c.slice(a, b)), offset: a };
}

/* ------------------------------------------------------ OPERAZIONI CLIP */
const selected = () => (MT.selClip ? findClip(MT.selClip) : null);
function snapT(t, force = false) {
  if (!MT.snapDiv && !force) return t;
  const g = (60 / MT.bpm) * (MT.snapDiv === 1 ? 4 : 4 / MT.snapDiv);
  return Math.round(t / g) * g;
}
function clipOp(fn, label) {
  const s = selected();
  if (!s) { toast('Seleziona prima una clip', true); return; }
  mtPush();
  const ok = fn(s);
  if (ok === false) { MT.undo.pop(); return; }
  mtChanged(true);
  if (label) toast('✓ ' + label);
}
function splitAt(s, t) {
  const { track, clip } = s;
  if (t <= clip.start + 0.005 || t >= clip.start + clip.dur - 0.005) { toast('Il playhead deve stare dentro la clip', true); return false; }
  const d = t - clip.start;
  const right = { ...clip, id: uid(), start: t, off: clip.off + d, dur: clip.dur - d };
  clip.dur = d;
  track.clips.push(right);
  MT.selClip = right.id;
}
async function applyToClip(steps, label) {
  const s = selected();
  if (!s) { toast('Seleziona prima una clip', true); return; }
  await busy(async () => {
    let region = sliceClip(s.clip);
    for (const { eff, params } of steps) {
      region = await eff.fn(region, params, mtSr());
      if (!region[0].length) throw new Error('il risultato è vuoto');
    }
    mtPush();
    const data = makeData(region.map(cleanup), mtSr());
    s.clip.data = data; s.clip.off = 0; s.clip.dur = data.dur;
    mtChanged(true);
    toast('✓ ' + label);
  });
}
function randomMoshSteps() {
  const pool = EFFECTS.filter(e => e.g === 'mosh'), steps = [];
  for (let i = 0, k = rint(2, 4); i < k; i++) {
    const eff = pool[rnd() * pool.length | 0], params = randomParams(eff);
    if (eff.id === 'corrupt') params.rate = Math.min(params.rate, 200);
    if (eff.id === 'spectral') params.size = '1024';
    steps.push({ eff, params });
  }
  return steps;
}
function editClipInEditor(id) {
  const s = findClip(id);
  if (!s) return;
  mtStop();
  showTab('editor');
  loadChannels(sliceClip(s.clip), mtSr(), s.clip.name, { trackId: s.track.id, clipId: s.clip.id });
  toast('Clip aperta nell\'editor: applica gli effetti e premi "Salva nella clip"');
}
function editorToMt() {
  if (!S.ch) { toast('Nell\'editor non c\'è audio', true); return; }
  const [a, b] = range();
  mtPush();
  const { clip } = mtAddChannels(S.ch.map(c => c.slice(a, b)), S.sr, S.name + (hasSel() ? ' (sel.)' : ''));
  MT.selClip = clip.id;
  mtChanged(true);
  showTab('mt');
  toast('Aggiunta una traccia dall\'editor');
}
function updateLinkBar() {
  const bar = $('#linkBar'), s = S.link && findClip(S.link.clipId);
  bar.hidden = !s;
  if (s) $('#linkName').textContent = `«${s.clip.name}» (traccia «${s.track.name}»)`;
}

/* ---------------------------------------------------------- TIMELINE UI */
const mcv = $('#mtCanvas'), mg = mcv.getContext('2d');
let mtW = 800, mtH = 200, mdpr = 1;
const tx = t => (t - MT.scroll) * MT.pps;
const xt = x => x / MT.pps + MT.scroll;

function mtResize() {
  mdpr = window.devicePixelRatio || 1;
  mtW = Math.max(100, mcv.clientWidth);
  mtH = RULER + (MT.tracks.length + 1) * ROW;
  mcv.style.height = mtH + 'px';
  mcv.width = Math.round(mtW * mdpr);
  mcv.height = Math.round(mtH * mdpr);
  setMtScroll(MT.scroll);
  MT.dirty = true;
}
const timelineLen = () => Math.max(projectEnd() + 20, 60);
function setMtScroll(t) {
  const vis = mtW / MT.pps, max = Math.max(0, timelineLen() - vis);
  MT.scroll = clamp(t, 0, max);
  const sc = $('#mtScroll');
  sc.disabled = max <= 0;
  sc.value = max > 0 ? Math.round((MT.scroll / max) * 1000) : 0;
  MT.dirty = true;
}
function mtZoom(f, center) {
  center ??= MT.scroll + mtW / MT.pps / 2;
  const x = tx(center);
  MT.pps = clamp(MT.pps * f, 2, 3000);
  setMtScroll(center - x / MT.pps);
}
function mtFit() {
  const end = projectEnd();
  if (end > 0) { MT.pps = clamp((mtW * 0.92) / end, 2, 3000); setMtScroll(0); }
}

function peaksOf(data) {
  if (!data.peaks) {
    const blk = 256, n = Math.ceil(data.ch[0].length / blk), mn = new Float32Array(n), mx = new Float32Array(n);
    for (const c of data.ch) {
      for (let b = 0; b < n; b++) {
        let lo = mn[b], hi = mx[b];
        for (let i = b * blk, e = Math.min(c.length, i + blk); i < e; i++) { const v = c[i]; if (v < lo) lo = v; if (v > hi) hi = v; }
        mn[b] = lo; mx[b] = hi;
      }
    }
    data.peaks = { mn, mx, n, bps: mtSr() / blk };
  }
  return data.peaks;
}
function roundRect(g, x, y, w, h, r) {
  g.beginPath();
  g.moveTo(x + r, y); g.lineTo(x + w - r, y); g.quadraticCurveTo(x + w, y, x + w, y + r);
  g.lineTo(x + w, y + h - r); g.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
  g.lineTo(x + r, y + h); g.quadraticCurveTo(x, y + h, x, y + h - r);
  g.lineTo(x, y + r); g.quadraticCurveTo(x, y, x + r, y);
  g.closePath();
}
function mtDraw() {
  const g = mg;
  g.setTransform(mdpr, 0, 0, mdpr, 0, 0);
  g.clearRect(0, 0, mtW, mtH);
  const anySolo = MT.tracks.some(t => t.solo);
  // corsie
  MT.tracks.forEach((t, i) => { g.fillStyle = i % 2 ? '#111119' : '#0d0d14'; g.fillRect(0, RULER + i * ROW, mtW, ROW); });
  const ny = RULER + MT.tracks.length * ROW;
  g.fillStyle = '#09090d'; g.fillRect(0, ny, mtW, ROW);
  g.fillStyle = '#4a4a62'; g.font = '13px system-ui, sans-serif';
  g.fillText(MT.tracks.length ? 'Trascina qui un file per creare una nuova traccia' : 'Trascina qui uno o più file audio, oppure usa «Importa file…»', 14, ny + ROW / 2 + 4);
  // griglia
  const beat = 60 / MT.bpm, vis = mtW / MT.pps;
  let step = beat;
  while (step * MT.pps < 10) step *= 2;
  for (let t = Math.floor(MT.scroll / step) * step; t < MT.scroll + vis; t += step) {
    const x = Math.round(tx(t)) + 0.5, bar = Math.abs(t / (beat * 4) - Math.round(t / (beat * 4))) < 1e-6;
    g.fillStyle = bar ? 'rgba(255,255,255,.10)' : 'rgba(255,255,255,.04)';
    g.fillRect(x, RULER, 1, mtH - RULER);
  }
  // ciclo
  if (cycleValid()) {
    const a = tx(MT.cycle[0]), b = tx(MT.cycle[1]);
    g.fillStyle = MT.cycleOn ? 'rgba(255,210,63,.07)' : 'rgba(255,255,255,.03)';
    g.fillRect(a, RULER, b - a, mtH - RULER);
  }
  // clip
  MT.tracks.forEach((t, i) => {
    const dim = !audible(t, anySolo);
    for (const c of t.clips) {
      const x0 = tx(c.start), x1 = tx(c.start + c.dur);
      if (x1 < 0 || x0 > mtW) continue;
      const y = RULER + i * ROW + 3, h = ROW - 6, sel = c.id === MT.selClip;
      g.globalAlpha = dim ? 0.35 : 1;
      roundRect(g, x0, y, Math.max(2, x1 - x0), h, 5);
      g.fillStyle = t.color + '30'; g.fill();
      g.lineWidth = sel ? 2 : 1; g.strokeStyle = sel ? '#fff' : t.color + 'aa'; g.stroke();
      g.save(); g.clip();
      g.fillStyle = t.color + '55'; g.fillRect(x0, y, x1 - x0, 15);
      g.fillStyle = '#fff'; g.font = '11px system-ui, sans-serif';
      g.fillText(c.name, Math.max(x0, 0) + 5, y + 11);
      const pk = peaksOf(c.data), wy = y + 17, wh = h - 19, mid = wy + wh / 2;
      g.fillStyle = t.color;
      const xa = Math.max(0, Math.floor(x0)), xb = Math.min(mtW, Math.ceil(x1));
      for (let x = xa; x < xb; x++) {
        const tt = c.off + (x - x0) / MT.pps, b0 = Math.floor(tt * pk.bps), b1 = Math.max(b0 + 1, Math.floor((tt + 1 / MT.pps) * pk.bps));
        let mn = 0, mx = 0;
        for (let b = Math.max(0, b0); b < b1 && b < pk.n; b++) { if (pk.mn[b] < mn) mn = pk.mn[b]; if (pk.mx[b] > mx) mx = pk.mx[b]; }
        mn = Math.max(mn, -1); mx = Math.min(mx, 1);
        g.fillRect(x, mid - (mx * wh) / 2, 1, Math.max(1, ((mx - mn) * wh) / 2));
      }
      g.restore();
      g.globalAlpha = 1;
    }
  });
  // righello
  g.fillStyle = '#16161f'; g.fillRect(0, 0, mtW, RULER);
  g.fillStyle = '#2c2c3c'; g.fillRect(0, RULER - 1, mtW, 1);
  if (cycleValid()) {
    const a = tx(MT.cycle[0]), b = tx(MT.cycle[1]);
    g.fillStyle = MT.cycleOn ? '#ffd23f' : '#55556a';
    roundRect(g, a, 3, Math.max(3, b - a), 8, 3); g.fill();
  }
  let bstep = beat * 4;
  while (bstep * MT.pps < 44) bstep *= 2;
  g.font = '11px ui-monospace, monospace';
  for (let t = Math.floor(MT.scroll / bstep) * bstep; t < MT.scroll + vis; t += bstep) {
    const x = Math.round(tx(t)) + 0.5;
    g.fillStyle = '#8a8aa0'; g.fillRect(x, 14, 1, RULER - 14);
    g.fillText(String(Math.round(t / (beat * 4)) + 1), x + 3, 23);
  }
  // playhead
  const ph = tx(mtPos());
  if (ph >= -2 && ph <= mtW + 2) {
    g.fillStyle = '#fff'; g.fillRect(Math.round(ph), 0, 1.5, mtH);
    g.beginPath(); g.moveTo(ph - 6, 0); g.lineTo(ph + 6, 0); g.lineTo(ph, 9); g.fill();
  }
}
function mtLoop() {
  requestAnimationFrame(mtLoop);
  mtTick(); // anche in altre schede, così il ciclo continua
  if (currentTab() !== 'mt') return;
  if (MT.dirty) { MT.dirty = false; mtDraw(); updateMtClock(); }
}
function updateMtClock() {
  const pos = mtPos(), beat = 60 / MT.bpm, bt = pos / beat;
  $('#mtTime').textContent = fmtT(pos);
  $('#mtBar').textContent = `${Math.floor(bt / 4) + 1}.${(Math.floor(bt) % 4) + 1}`;
}

/* ---------------------------------------------------- INTERAZIONE MOUSE */
function hitClip(x, y) {
  const ti = Math.floor((y - RULER) / ROW), t = MT.tracks[ti];
  if (!t) return null;
  for (let i = t.clips.length - 1; i >= 0; i--) {
    const c = t.clips[i], x0 = tx(c.start), x1 = tx(c.start + c.dur);
    if (x >= x0 && x <= x1) {
      const edge = Math.min(8, (x1 - x0) / 4);
      return { track: t, clip: c, zone: x - x0 < edge ? 'trimL' : x1 - x < edge ? 'trimR' : 'move' };
    }
  }
  return null;
}
let mdrag = null;
mcv.addEventListener('pointerdown', e => {
  const x = e.offsetX, y = e.offsetY;
  mcv.setPointerCapture(e.pointerId);
  if (y < RULER) { mdrag = { type: 'ruler', x, t0: xt(x), moved: false }; return; }
  const h = hitClip(x, y);
  if (h) {
    MT.selClip = h.clip.id;
    mdrag = { type: h.zone, x, track: h.track, clip: h.clip, grab: xt(x) - h.clip.start, orig: { ...h.clip }, pushed: false, copy: e.altKey && h.zone === 'move' };
  } else {
    MT.selClip = null;
    MT.playhead = Math.max(0, xt(x));
    if (MT.player) mtPlay(MT.playhead);
    mdrag = null;
  }
  updateClipBar();
  MT.dirty = true;
});
mcv.addEventListener('pointermove', e => {
  const x = e.offsetX, y = e.offsetY;
  if (!mdrag) {
    const h = y >= RULER ? hitClip(x, y) : null;
    mcv.style.cursor = y < RULER ? 'text' : !h ? 'default' : h.zone === 'move' ? 'grab' : 'ew-resize';
    return;
  }
  if (Math.abs(x - mdrag.x) < 3 && !mdrag.moved && !mdrag.pushed) return;
  if (mdrag.type === 'ruler') {
    mdrag.moved = true;
    const a = Math.max(0, snapT(mdrag.t0)), b = Math.max(0, snapT(xt(x)));
    MT.cycle = [Math.min(a, b), Math.max(a, b)];
    MT.cycleOn = true;
    updateMtTransport();
    MT.dirty = true;
    return;
  }
  const c = mdrag.clip, o = mdrag.orig;
  if (!mdrag.pushed) {
    mtPush();
    mdrag.pushed = true;
    if (mdrag.copy) { // Alt+trascina = duplica
      const copy = { ...c, id: uid() };
      mdrag.track.clips.push(copy);
    }
  }
  if (mdrag.type === 'move') {
    c.start = Math.max(0, snapT(xt(x) - mdrag.grab));
    const ti = clamp(Math.floor((y - RULER) / ROW), 0, MT.tracks.length - 1), nt = MT.tracks[ti];
    if (nt && nt !== mdrag.track) {
      mdrag.track.clips = mdrag.track.clips.filter(k => k !== c);
      nt.clips.push(c);
      mdrag.track = nt;
    }
  } else if (mdrag.type === 'trimL') {
    let ns = snapT(xt(x));
    ns = clamp(ns, Math.max(0, o.start - o.off), o.start + o.dur - 0.01);
    const d = ns - o.start;
    c.start = ns; c.off = o.off + d; c.dur = o.dur - d;
  } else if (mdrag.type === 'trimR') {
    c.dur = clamp(snapT(xt(x)) - c.start, 0.01, c.data.dur - c.off);
  }
  MT.dirty = true;
});
mcv.addEventListener('pointerup', () => {
  if (!mdrag) return;
  if (mdrag.type === 'ruler' && !mdrag.moved) {
    MT.playhead = Math.max(0, mdrag.t0);
    if (MT.player) mtPlay(MT.playhead);
  }
  if (mdrag.pushed) { mtChanged(false); mtRestart(); }
  mdrag = null;
  MT.dirty = true;
});
mcv.addEventListener('dblclick', e => {
  const h = hitClip(e.offsetX, e.offsetY);
  if (h) editClipInEditor(h.clip.id);
});
mcv.addEventListener('wheel', e => {
  if (e.ctrlKey || e.metaKey) { e.preventDefault(); mtZoom(e.deltaY > 0 ? 0.8 : 1.25, xt(e.offsetX)); }
  else if (e.shiftKey || Math.abs(e.deltaX) > Math.abs(e.deltaY)) {
    e.preventDefault();
    const d = (e.shiftKey ? e.deltaY : e.deltaX) || e.deltaY;
    setMtScroll(MT.scroll + d / MT.pps);
  }
}, { passive: false });

/* ----------------------------------------------------------- INTESTAZIONI */
function renderHeads() {
  const box = $('#mtHeads');
  box.innerHTML = '<div class="ruler-sp"></div>';
  for (const t of MT.tracks) {
    const h = document.createElement('div');
    h.className = 'head';
    h.style.setProperty('--tc', t.color);
    h.innerHTML = `
      <div class="hrow"><input type="text" class="tname" value="${esc(t.name)}" title="Nome traccia"><button class="ib del" title="Elimina traccia">✕</button></div>
      <div class="hrow"><button class="ib m${t.mute ? ' on' : ''}" title="Muto">M</button><button class="ib s${t.solo ? ' on' : ''}" title="Solo">S</button>
        <input type="range" class="vol" min="0" max="1.5" step="0.01" value="${t.vol}" title="Volume"></div>
      <div class="hrow"><span class="pl">L</span><input type="range" class="pan" min="-1" max="1" step="0.01" value="${t.pan}" title="Pan (doppio clic = centro)"><span class="pl">R</span>
        <button class="ib imp" title="Importa un file in questa traccia (al playhead)">📂</button><button class="ib dl" title="Scarica la traccia (WAV)">⬇</button></div>`;
    const $h = s => h.querySelector(s);
    $h('.tname').onchange = e => { mtPush(); t.name = e.target.value || t.name; mtChanged(false); };
    $h('.del').onclick = () => { mtPush(); MT.tracks = MT.tracks.filter(k => k !== t); mtChanged(true); mtRestart(); };
    $h('.m').onclick = e => { t.mute = !t.mute; e.target.classList.toggle('on', t.mute); mtLiveMix(); MT.dirty = true; };
    $h('.s').onclick = e => { t.solo = !t.solo; e.target.classList.toggle('on', t.solo); mtLiveMix(); MT.dirty = true; };
    $h('.vol').oninput = e => { t.vol = +e.target.value; mtLiveMix(); };
    const pan = $h('.pan');
    pan.oninput = () => { t.pan = +pan.value; mtLiveMix(); };
    pan.ondblclick = () => { pan.value = 0; t.pan = 0; mtLiveMix(); };
    $h('.imp').onclick = () => { mtFileTarget = t; $('#mtFile').click(); };
    $h('.dl').onclick = () => { if (!t.clips.length) return toast('La traccia è vuota', true); downloadWav(renderTrackRaw(t), mtSr(), t.name); };
    box.appendChild(h);
  }
  const add = document.createElement('div');
  add.className = 'head addhead';
  add.innerHTML = '<button class="btn sm">＋ Nuova traccia</button>';
  add.querySelector('button').onclick = () => { mtPush(); addTrack(); mtChanged(true); };
  box.appendChild(add);
}

/* Da chiamare dopo ogni modifica alla struttura del progetto */
function mtChanged(structural) {
  if (structural) renderHeads();
  mtResize();
  updateClipBar();
  updateMtTransport();
  updateLinkBar();
  $('#mtEmpty').hidden = MT.tracks.some(t => t.clips.length);
  document.dispatchEvent(new CustomEvent('tracks'));
  MT.dirty = true;
}
function updateMtTransport() {
  $('#mtPlay').textContent = MT.player ? '❚❚ Pausa' : '▶ Play';
  $('#mtCycle').classList.toggle('on', MT.cycleOn);
  $('#mtUndo').disabled = !MT.undo.length;
  $('#mtRedo').disabled = !MT.redo.length;
}
function updateClipBar() {
  const s = selected();
  $('#mtClipName').textContent = s ? `${s.clip.name} · ${s.clip.dur.toFixed(2)} s` : 'nessuna (clic su una clip)';
  document.querySelectorAll('#mtClipBar button, #mtClipBar select, #mtClipBar input').forEach(el => (el.disabled = !s));
}

/* ------------------------------------------------------------- AVVIO UI */
let mtFileTarget = null;
function mtInit() {
  // elenco effetti per le clip
  const sel = $('#cFx');
  sel.innerHTML = Object.entries(GROUPS).map(([g, label]) =>
    `<optgroup label="${label}">${EFFECTS.filter(e => e.g === g).map(e => `<option value="${e.id}">${e.name}</option>`).join('')}</optgroup>`).join('');

  $('#mtPlay').onclick = () => (MT.player ? mtStop() : mtPlay());
  $('#mtStopBtn').onclick = () => { mtStop(); };
  $('#mtHome').onclick = () => { MT.playhead = 0; setMtScroll(0); if (MT.player) mtPlay(0); MT.dirty = true; };
  $('#mtCycle').onclick = () => {
    if (!cycleValid()) { // ciclo predefinito: la clip selezionata o 4 battute dal playhead
      const s = selected();
      MT.cycle = s ? [s.clip.start, s.clip.start + s.clip.dur] : [MT.playhead, MT.playhead + (60 / MT.bpm) * 16];
    }
    MT.cycleOn = !MT.cycleOn;
    updateMtTransport();
    mtRestart();
    MT.dirty = true;
  };
  $('#mtBpm').onchange = e => { MT.bpm = clamp(+e.target.value || 120, 30, 300); e.target.value = MT.bpm; MT.dirty = true; };
  $('#mtSnap').onchange = e => { MT.snapDiv = +e.target.value; };
  $('#mtZIn').onclick = () => mtZoom(1.5);
  $('#mtZOut').onclick = () => mtZoom(1 / 1.5);
  $('#mtZFit').onclick = mtFit;
  $('#mtUndo').onclick = mtUndo;
  $('#mtRedo').onclick = mtRedo;
  $('#mtScroll').oninput = e => {
    const vis = mtW / MT.pps, max = Math.max(0, timelineLen() - vis);
    setMtScroll((e.target.value / 1000) * max);
  };
  $('#mtAddTrack').onclick = () => { mtPush(); addTrack(); mtChanged(true); };
  $('#mtImport').onclick = () => { mtFileTarget = null; $('#mtFile').click(); };
  $('#mtFile').onchange = async e => {
    const files = e.target.files;
    await mtImportFiles(files, { track: mtFileTarget });
    e.target.value = '';
  };
  $('#mtFromEditor').onclick = editorToMt;
  $('#toMt').onclick = editorToMt;
  $('#mtBounceEd').onclick = () => busy(async () => {
    const ch = await renderMix();
    mtStop();
    showTab('editor');
    loadChannels(ch, mtSr(), 'mix');
    toast('Mix caricato nell\'editor');
  }, 'Bounce del mix…');
  $('#mtBounceTr').onclick = () => busy(async () => {
    const ch = await renderMix();
    mtPush();
    MT.tracks.forEach(t => (t.mute = true));
    const t = addTrack('Bounce');
    addClip(t, makeData(ch, mtSr()), 0, 'bounce');
    mtChanged(true);
    mtRestart();
    toast('Mix su una nuova traccia (le altre tracce sono state silenziate)');
  }, 'Bounce del mix…');
  $('#mtExport').onclick = () => busy(async () => downloadWav(await renderMix(), mtSr(), $('#mtName').value || 'mix', $('#mtFmt').value), 'Esporto il mix…');

  // clip
  $('#cEdit').onclick = () => { const s = selected(); if (s) editClipInEditor(s.clip.id); };
  $('#cMosh').onclick = () => { const st = randomMoshSteps(); applyToClip(st, 'Mosh: ' + st.map(s => s.eff.name).join(' → ')); };
  $('#cFxApply').onclick = () => {
    const eff = EFFECTS.find(e => e.id === $('#cFx').value), card = document.querySelector(`.card[data-id="${eff.id}"]`);
    applyToClip([{ eff, params: readParams(card, eff) }], eff.name);
  };
  $('#cSplit').onclick = () => clipOp(s => splitAt(s, mtPos()), 'Clip divisa');
  $('#cDup').onclick = () => clipOp(({ track, clip }) => {
    const c = { ...clip, id: uid(), start: clip.start + clip.dur };
    track.clips.push(c);
    MT.selClip = c.id;
  }, 'Clip duplicata');
  $('#cRep').onclick = () => clipOp(({ track, clip }) => {
    const n = clamp(+$('#cRepN').value || 4, 2, 64);
    for (let i = 1; i < n; i++) track.clips.push({ ...clip, id: uid(), start: clip.start + clip.dur * i });
  }, 'Loop creato');
  $('#cRev').onclick = () => clipOp(({ clip }) => {
    const data = makeData(sliceClip(clip).map(c => c.reverse()), mtSr());
    clip.data = data; clip.off = 0; clip.dur = data.dur;
  }, 'Clip invertita');
  $('#cDel').onclick = () => clipOp(({ track, clip }) => {
    track.clips = track.clips.filter(c => c !== clip);
    MT.selClip = null;
  }, 'Clip eliminata');

  // collegamento con l'editor
  $('#linkSave').onclick = () => {
    const s = S.link && findClip(S.link.clipId);
    if (!s || !S.ch) return;
    mtPush();
    const data = makeData(S.ch.map(c => c.slice()), S.sr);
    s.clip.data = data; s.clip.off = 0; s.clip.dur = data.dur;
    mtChanged(true);
    showTab('mt');
    toast('✓ Clip aggiornata');
  };
  $('#linkDrop').onclick = () => { S.link = null; updateLinkBar(); };
  document.addEventListener('editorload', updateLinkBar);

  // drag & drop sulla timeline
  const zone = $('#mt');
  zone.addEventListener('dragover', e => { e.preventDefault(); zone.classList.add('over'); });
  zone.addEventListener('dragleave', e => { if (!zone.contains(e.relatedTarget)) zone.classList.remove('over'); });
  zone.addEventListener('drop', async e => {
    e.preventDefault();
    zone.classList.remove('over');
    const files = e.dataTransfer.files;
    if (!files.length) return;
    const r = mcv.getBoundingClientRect(), x = e.clientX - r.left, y = e.clientY - r.top;
    const inside = x >= 0 && x <= r.width && y >= RULER && y <= r.height;
    const time = inside ? Math.max(0, snapT(xt(x))) : MT.playhead;
    const track = inside ? MT.tracks[Math.floor((y - RULER) / ROW)] || null : null;
    await mtImportFiles(files, { track, time });
  });

  // libreria del sito
  document.addEventListener('library', e => {
    const files = e.detail;
    $('#mtLibSel').innerHTML = files.map(f => `<option value="${encodeURIComponent(f)}">${esc(f)}</option>`).join('');
    $('#mtLib').hidden = false;
  });
  $('#mtLibAdd').onclick = async () => {
    const f = $('#mtLibSel').value, name = decodeURIComponent(f);
    try {
      const r = await fetch('audio/' + f);
      if (!r.ok) throw new Error(r.status);
      const blob = await r.blob();
      await mtImportFiles([new File([blob], name)]);
    } catch (err) { toast('Impossibile caricare ' + name + ': ' + err.message, true); }
  };

  // tastiera (solo nella scheda multitraccia)
  document.addEventListener('keydown', e => {
    if (currentTab() !== 'mt' || e.target.matches('input[type=text], input[type=number], select, textarea')) return;
    const mod = e.ctrlKey || e.metaKey, k = e.key.toLowerCase();
    if (e.code === 'Space') { e.preventDefault(); MT.player ? mtStop() : mtPlay(); }
    else if (mod && k === 'z') { e.preventDefault(); e.shiftKey ? mtRedo() : mtUndo(); }
    else if (mod && k === 'y') { e.preventDefault(); mtRedo(); }
    else if (mod && k === 'd') { e.preventDefault(); $('#cDup').click(); }
    else if (mod && k === 't') { e.preventDefault(); $('#cSplit').click(); }
    else if ((e.key === 'Delete' || e.key === 'Backspace') && selected()) { e.preventDefault(); $('#cDel').click(); }
    else if (k === 'c' && !mod) $('#mtCycle').click();
    else if (e.key === 'Enter' || e.key === 'Home') $('#mtHome').click();
    else if (e.key === 'Escape') { MT.selClip = null; updateClipBar(); MT.dirty = true; }
  });

  document.addEventListener('tabchange', e => { if (e.detail === 'mt') requestAnimationFrame(() => mtChanged(false)); });
  window.addEventListener('resize', () => { if (currentTab() === 'mt') mtResize(); });

  renderHeads();
  updateClipBar();
  updateMtTransport();
  requestAnimationFrame(mtLoop);
}
mtInit();

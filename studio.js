'use strict';
/* Cross-mosh tra tracce, stem splitter, job nel Web Worker, anteprima. */

/* ------------------------------------------------------------ JOB WORKER */
let jobWorker = null, jobSeq = 0;
const jobs = new Map();
function getWorker() {
  if (jobWorker === false) return null;
  if (!jobWorker) {
    try {
      jobWorker = new Worker('worker.js');
      jobWorker.onmessage = e => {
        const j = jobs.get(e.data.id);
        if (!j) return;
        if ('progress' in e.data) j.progress(e.data.progress);
        else { jobs.delete(e.data.id); e.data.error ? j.reject(new Error(e.data.error)) : j.resolve(e.data.result); }
      };
      jobWorker.onerror = e => { // es. pagina aperta da file:// → si ripiega sul thread principale
        e.preventDefault();
        jobWorker = false;
        for (const [id, j] of jobs) { jobs.delete(id); j.reject(Object.assign(new Error('worker'), { fallback: true })); }
      };
    } catch (e) { jobWorker = false; return null; }
  }
  return jobWorker;
}
async function runJob(type, args, label) {
  showBusy(label);
  await sleep(30);
  try {
    const w = getWorker();
    if (w) {
      try {
        return await new Promise((resolve, reject) => {
          const id = ++jobSeq;
          jobs.set(id, { resolve, reject, progress: p => setBusyProgress(label, p) });
          w.postMessage({ id, type, args });
        });
      } catch (e) { if (!e.fallback) throw e; }
    }
    return DSP[type](...args, () => {});
  } finally { hideBusy(); }
}

/* --------------------------------------------------------- PARAMETRI UI */
const withModes = (def, ...modes) => Object.assign(def, { modes });
function buildParamUI(box, defs) {
  box.innerHTML = '';
  for (const d of defs) {
    const w = document.createElement('div');
    w.className = 'param';
    if (d.modes) w.dataset.modes = d.modes.join(' ');
    if (d.type === 'range') {
      w.innerHTML = `<span>${d.label}</span><span class="val"></span><input type="range" data-k="${d.k}" min="${d.min}" max="${d.max}" step="${d.step}" value="${d.v}">`;
      const inp = w.querySelector('input'), val = w.querySelector('.val');
      const upd = () => (val.textContent = (+inp.value).toString() + d.unit);
      inp.addEventListener('input', upd);
      upd();
    } else {
      w.innerHTML = `<span>${d.label}</span><select data-k="${d.k}">${d.opts.map(([v, l]) => `<option value="${v}"${v === d.v ? ' selected' : ''}>${l}</option>`).join('')}</select>`;
    }
    box.appendChild(w);
  }
}
function readParamUI(box, defs, mode) {
  const p = { mode };
  for (const d of defs) {
    const el = box.querySelector(`[data-k="${d.k}"]`);
    p[d.k] = d.type === 'range' ? +el.value : el.value;
  }
  return p;
}
function filterParamUI(box, mode) {
  box.querySelectorAll('.param').forEach(w => (w.hidden = !!w.dataset.modes && !w.dataset.modes.split(' ').includes(mode)));
}

/* -------------------------------------------------------------- SORGENTI */
function sourceOptions(sel, { allowEditor = true } = {}) {
  const prev = sel.value;
  const opts = [];
  for (const t of MT.tracks) if (t.clips.length) opts.push([`t:${t.id}`, `🎚 ${t.name}`]);
  if (allowEditor && S.ch) opts.push(['editor', hasSel() ? '🎛 Editor (selezione)' : '🎛 Audio nell\'editor']);
  sel.innerHTML = opts.length ? opts.map(([v, l]) => `<option value="${v}">${esc(l)}</option>`).join('') : '<option value="">— nessuna sorgente —</option>';
  if (opts.some(o => o[0] === prev)) sel.value = prev;
  return opts.length;
}
/* Restituisce { ch, name, start, trackId } con audio alla frequenza del progetto */
function getSource(v, { stereo = true } = {}) {
  if (v === 'editor') {
    if (!S.ch) throw new Error('Nell\'editor non c\'è audio');
    const [a, b] = range();
    let ch = resampleCh(S.ch.map(c => c.slice(a, b)), S.sr, mtSr());
    if (stereo && ch.length === 1) ch = [ch[0], ch[0].slice()];
    return { ch, name: S.name, start: MT.playhead, trackId: null };
  }
  const t = trackById(+String(v).slice(2));
  if (!t) throw new Error('Scegli una sorgente');
  return { ch: renderTrackRaw(t), name: t.name, start: 0, trackId: t.id };
}
function sameChannels(ch) {
  if (ch.length < 2) return true;
  const [a, b] = ch;
  for (let i = 0; i < a.length; i += 7) if (a[i] !== b[i]) return false;
  return true;
}
function normalizeIfHot(ch) {
  let pk = 0;
  for (const c of ch) for (let i = 0; i < c.length; i++) pk = Math.max(pk, Math.abs(c[i]));
  return pk > 0.99 ? ch.map(c => c.map(v => (v / pk) * 0.95)) : ch;
}
/* Aggiunge un risultato come traccia, allineato al punto in cui c'è audio */
function addResultTrack(ch, name, start, color) {
  const { ch: trimmed, offset } = trimSilence(ch);
  const t = addTrack(name, color ? { color } : {});
  const c = addClip(t, makeData(trimmed, mtSr()), start + offset / mtSr(), name);
  return { track: t, clip: c };
}

/* --------------------------------------------------------------- ANTEPRIMA */
let PREV = null;
function previewPlay(ch, sr, btn) {
  if (PREV && PREV.btn === btn) { previewStop(); return; }
  stopOthers('preview');
  previewStop();
  const ctx = audioCtx();
  ctx.resume();
  const b = ctx.createBuffer(ch.length, ch[0].length, sr);
  ch.forEach((c, i) => b.getChannelData(i).set(c));
  const s = ctx.createBufferSource();
  s.buffer = b;
  s.connect(ctx.destination);
  s.start();
  PREV = { s, btn, label: btn.textContent };
  btn.textContent = '■ Stop';
  s.onended = () => { if (PREV && PREV.s === s) previewStop(); };
}
function previewStop() {
  if (!PREV) return;
  const p = PREV;
  PREV = null;
  try { p.s.stop(); } catch (e) {}
  p.btn.textContent = p.label;
}

/* ============================================================ CROSS-MOSH */
const XMODES = [
  { id: 'pframe', name: 'P-frame mosh (I-frame rimosso)', a: 'Immagine (prima del taglio)', b: 'Movimento (P-frame)',
    desc: 'Funziona come la classica transizione datamosh. Fino al punto di taglio senti A. Lì l\'I-frame di B viene eliminato e restano solo i suoi P-frame, cioè le differenze tra un frame e il successivo. Queste differenze "muovono" l\'ultimo spettro di A: ritmo e articolazione di B trascinano e spalmano il timbro di A.' },
  { id: 'gop', name: 'GOP mosh (I-frame da A ogni N ms)', a: 'I-frame (immagine)', b: 'P-frame (movimento)',
    desc: 'Ogni N millisecondi arriva un I-frame completo da A; nel mezzo ci sono solo i P-frame di B. Con un GOP lungo le sbavature sono lunghe; con un GOP corto A resta riconoscibile ma si muove come B.' },
  { id: 'cross', name: 'Cross-synthesis spettrale', a: 'Sorgente A', b: 'Sorgente B',
    desc: 'Mescola gli spettri: le ampiezze vengono interpolate e la fase viene presa da A oppure da B. Con "A→B nel tempo" un suono si trasforma gradualmente nell\'altro.' },
  { id: 'vocoder', name: 'Vocoder', a: 'Portante (il suono)', b: 'Modulante (voce o ritmo)',
    desc: 'Applica l\'inviluppo spettrale di B al suono di A: A "parla" o "suona" con le formanti di B.' },
  { id: 'splice', name: 'Splice a blocchi', a: 'Sorgente 1', b: 'Sorgente 2',
    desc: 'Alterna blocchi delle due tracce, come i frame di due video montati a caso.' },
  { id: 'bitwise', name: 'Mosh binario (byte)', a: 'Sorgente A', b: 'Sorgente B',
    desc: 'Combina i campioni PCM a 16 bit delle due tracce con operazioni sui bit. "Byte alto A + basso B" è come incollare insieme due file corrotti.' },
  { id: 'sidechain', name: 'Sidechain / inviluppo', a: 'Suono', b: 'Controllo',
    desc: 'L\'inviluppo di volume di B controlla A: ducking (A si abbassa quando B suona), gate (A si sente solo quando suona B) oppure trasferimento dell\'inviluppo.' },
];
const XPARAMS = [
  withModes(R('cut', 'Punto di taglio (I-frame rimosso)', 0, 60, 0.01, 0, ' s'), 'pframe'),
  withModes(R('gop', 'Lunghezza GOP', 20, 5000, 1, 600, ' ms'), 'gop'),
  withModes(R('strength', 'Forza del movimento', 0, 200, 1, 100, '%'), 'pframe', 'gop'),
  withModes(R('dup', 'Duplica P-frame (bloom)', 1, 16, 1, 1, '×'), 'pframe', 'gop'),
  withModes(R('refresh', 'Ritorno graduale a B', 0, 99, 1, 0, '%/s'), 'pframe'),
  withModes(Sel('energy', 'Dinamica', [['B', 'Segue B'], ['A', 'Segue A'], ['none', 'Libera (limitata)']], 'B'), 'pframe', 'gop'),
  withModes(R('amount', 'Quantità', 0, 100, 1, 70, '%'), 'cross', 'vocoder'),
  withModes(Sel('phase', 'Fase da', [['A', 'A'], ['B', 'B']], 'A'), 'cross'),
  withModes(Sel('ramp', 'Andamento', [['fixed', 'Fisso'], ['ab', 'A→B nel tempo']], 'fixed'), 'cross'),
  withModes(R('bands', 'Morbidezza inviluppo', 1, 64, 1, 10, ' bin'), 'vocoder'),
  withModes(Sel('fft', 'Dimensione FFT', [['1024', '1024'], ['2048', '2048'], ['4096', '4096']], '2048'), 'pframe', 'gop', 'cross', 'vocoder'),
  withModes(R('chunk', 'Blocco', 5, 2000, 1, 125, ' ms'), 'splice'),
  withModes(Sel('pattern', 'Pattern', [['alt', 'Alternato'], ['rnd', 'Casuale'], ['euclid', 'Euclideo']], 'rnd'), 'splice'),
  withModes(R('prob', 'Quantità di B', 0, 100, 1, 50, '%'), 'splice'),
  withModes(R('fade', 'Anti-click', 0, 20, 0.5, 3, ' ms'), 'splice'),
  withModes(Sel('op', 'Operazione', [['xor', 'XOR'], ['and', 'AND'], ['or', 'OR'], ['add', 'Somma con overflow'], ['hilo', 'Byte alto A + basso B'], ['lohi', 'Byte basso A + alto B']], 'xor'), 'bitwise'),
  withModes(R('mix', 'Mix', 0, 100, 1, 100, '%'), 'bitwise'),
  withModes(Sel('type', 'Tipo', [['duck', 'Ducking'], ['gate', 'Gate'], ['follow', 'Trasferisci inviluppo']], 'duck'), 'sidechain'),
  withModes(R('depth', 'Profondità', 0, 100, 1, 80, '%'), 'sidechain'),
  withModes(R('attack', 'Attacco', 1, 200, 1, 5, ' ms'), 'sidechain'),
  withModes(R('release', 'Rilascio', 10, 2000, 1, 150, ' ms'), 'sidechain'),
];
let xLast = null, xCutTouched = false;

function xRefresh() {
  const n1 = sourceOptions($('#xA')), n2 = sourceOptions($('#xB'));
  if (n1 >= 2 && $('#xA').value === $('#xB').value) $('#xB').selectedIndex = 1;
  $('#xGo').disabled = !n1;
  $('#xNone').hidden = !!n1;
  xSyncCut();
}
function xSyncCut() {
  const cut = $('#xParams [data-k="cut"]');
  if (!cut) return;
  let len = projectEnd();
  if (S.ch) len = Math.max(len, (range()[1] - range()[0]) / S.sr);
  cut.max = Math.max(1, Math.ceil(len));
  if (!xCutTouched) { // di default: il taglio cade dove inizia B (come nella transizione classica)
    const v = $('#xB').value;
    const t = v && v.startsWith('t:') ? trackById(+v.slice(2)) : null;
    const start = t && t.clips.length ? Math.min(...t.clips.map(c => c.start)) : 0;
    cut.value = start > 0.05 ? start : Math.min(len / 2, 2);
    cut.dispatchEvent(new Event('input'));
  }
}
function xModeChanged() {
  const m = XMODES.find(x => x.id === $('#xMode').value);
  $('#xLblA').textContent = m.a;
  $('#xLblB').textContent = m.b;
  $('#xDesc').textContent = m.desc;
  filterParamUI($('#xParams'), m.id);
}
async function xRun() {
  const mode = $('#xMode').value;
  let A, B;
  try { A = getSource($('#xA').value); B = getSource($('#xB').value); }
  catch (e) { toast(e.message, true); return; }
  const n = Math.max(A.ch[0].length, B.ch[0].length);
  const pad = ch => ch.map(c => { if (c.length === n) return c; const o = new Float32Array(n); o.set(c); return o; });
  const o = readParamUI($('#xParams'), XPARAMS, mode);
  let out;
  try { out = await runJob('crossMosh', [pad(A.ch), pad(B.ch), mtSr(), o], 'Cross-mosh…'); }
  catch (e) { console.error(e); toast('Errore: ' + e.message, true); return; }
  out = normalizeIfHot(out);
  const m = XMODES.find(x => x.id === mode);
  const name = `${A.name} ⧉ ${B.name}`;
  xLast = { ch: out, name };
  $('#xPrev').disabled = false;
  $('#xPrev').textContent = '▶ Ascolta risultato';
  if ($('#xDest').value === 'editor') {
    showTab('editor');
    loadChannels(out, mtSr(), name);
    toast(`✓ ${m.name}: risultato nell'editor`);
    return;
  }
  mtPush();
  if ($('#xMute').checked) for (const s of [A, B]) if (s.trackId) trackById(s.trackId).mute = true;
  addResultTrack(out, name, A.trackId || B.trackId ? 0 : MT.playhead);
  mtChanged(true);
  toast(`✓ ${m.name}: nuova traccia «${name}» nella Multitraccia`);
}

/* ========================================================= STEM SPLITTER */
const STMODES = [
  ['four', '4 stem: batteria, basso, voce, altro'],
  ['two', '2 stem: voce + strumentale (karaoke)'],
  ['hpss', 'Armonico + percussivo'],
  ['bands', 'Bande di frequenza: bassi, medi, alti'],
  ['midside', 'Mid / Side: centro e lati'],
];
const STPARAMS = [
  withModes(R('bass', 'Taglio dei bassi', 40, 500, 1, 160, ' Hz'), 'four', 'bands'),
  withModes(R('high', 'Taglio degli alti', 1000, 12000, 50, 4000, ' Hz'), 'bands'),
  withModes(R('focus', 'Focus sul centro (voce)', 1, 16, 0.5, 6), 'four', 'two'),
  withModes(R('vhi', 'Limite alto della voce', 2000, 16000, 100, 9000, ' Hz'), 'four', 'two'),
  withModes(R('hard', 'Nettezza della separazione', 1, 4, 0.5, 2), 'four', 'two', 'hpss'),
  withModes(R('hk', 'Kernel armonico (frame)', 2, 20, 1, 8), 'four', 'two', 'hpss'),
  withModes(R('pk', 'Kernel percussivo (bin)', 2, 20, 1, 8), 'four', 'two', 'hpss'),
];
const STEM_COLORS = { Batteria: '#ffd23f', Basso: '#b18cff', Voce: '#ff2e88', Altro: '#2ef2ff', Strumentale: '#2ef2ff', Armonico: '#3dffc5', Percussivo: '#ffd23f', Bassi: '#b18cff', Medi: '#7cff6b', Alti: '#ff8a3d' };
let STEMS = [];

function stRefresh() {
  const n = sourceOptions($('#stSrc'));
  $('#stGo').disabled = !n;
  $('#stNone').hidden = !!n;
}
async function stRun() {
  let src;
  try { src = getSource($('#stSrc').value, { stereo: false }); }
  catch (e) { toast(e.message, true); return; }
  let ch = src.ch;
  if (sameChannels(ch)) ch = [ch[0]]; // tracce mono: analisi mono
  const mode = $('#stMode').value;
  if (mode === 'midside' && ch.length < 2) { toast('Mid/Side richiede una sorgente stereo', true); return; }
  const o = readParamUI($('#stParams'), STPARAMS, mode);
  let res;
  try { res = await runJob('stemSplit', [ch, mtSr(), o], 'Separazione stem…'); }
  catch (e) { console.error(e); toast('Errore: ' + e.message, true); return; }
  STEMS = res.map(s => ({ ...s, src: src.name, start: src.start, added: false }));
  if ($('#stAuto').checked) {
    mtPush();
    if ($('#stMuteSrc').checked && src.trackId) trackById(src.trackId).mute = true;
    for (const s of STEMS) { addResultTrack(s.ch, `${s.src} · ${s.name}`, s.start, STEM_COLORS[s.name]); s.added = true; }
    mtChanged(true);
    toast(`✓ ${STEMS.length} stem aggiunti come tracce nella Multitraccia`);
  } else toast(`✓ ${STEMS.length} stem pronti`);
  stRenderResults();
}
function stRenderResults() {
  const box = $('#stResults');
  box.innerHTML = '';
  for (const s of STEMS) {
    let rms = 0;
    const c0 = s.ch[0];
    for (let i = 0; i < c0.length; i += 4) rms += c0[i] * c0[i];
    rms = Math.sqrt(rms / Math.max(1, c0.length / 4));
    const db = rms > 0 ? (20 * Math.log10(rms)).toFixed(1) : '-∞';
    const row = document.createElement('div');
    row.className = 'strow';
    row.style.setProperty('--tc', STEM_COLORS[s.name] || '#2ef2ff');
    row.innerHTML = `<span class="stname">${esc(s.name)}</span><span class="mono muted">${db} dB RMS</span>
      <div class="grp"><button class="btn sm p">▶ Ascolta</button><button class="btn sm d">⬇ WAV</button>
      <button class="btn sm e">→ Editor</button><button class="btn sm t">${s.added ? '✓ In multitraccia' : '＋ Traccia'}</button></div>`;
    row.querySelector('.p').onclick = e => previewPlay(s.ch, mtSr(), e.target);
    row.querySelector('.d').onclick = () => downloadWav(s.ch, mtSr(), `${s.src}_${s.name}`);
    row.querySelector('.e').onclick = () => { showTab('editor'); loadChannels(s.ch.map(c => c.slice()), mtSr(), `${s.src} ${s.name}`); };
    row.querySelector('.t').onclick = e => {
      mtPush();
      addResultTrack(s.ch, `${s.src} · ${s.name}`, s.start, STEM_COLORS[s.name]);
      s.added = true;
      mtChanged(true);
      e.target.textContent = '✓ In multitraccia';
      toast('Stem aggiunto come traccia');
    };
    box.appendChild(row);
  }
}

/* -------------------------------------------------------------- AVVIO */
function studioInit() {
  $('#xMode').innerHTML = XMODES.map(m => `<option value="${m.id}">${m.name}</option>`).join('');
  buildParamUI($('#xParams'), XPARAMS);
  $('#xParams [data-k="cut"]').addEventListener('input', e => { if (e.isTrusted) xCutTouched = true; });
  $('#xMode').onchange = xModeChanged;
  $('#xB').onchange = () => { xCutTouched = false; xSyncCut(); };
  $('#xSwap').onclick = () => { const a = $('#xA').value; $('#xA').value = $('#xB').value; $('#xB').value = a; xCutTouched = false; xSyncCut(); };
  $('#xGo').onclick = xRun;
  $('#xPrev').onclick = e => { if (xLast) previewPlay(xLast.ch, mtSr(), e.target); };
  xModeChanged();

  $('#stMode').innerHTML = STMODES.map(([v, l]) => `<option value="${v}">${l}</option>`).join('');
  buildParamUI($('#stParams'), STPARAMS);
  $('#stMode').onchange = () => filterParamUI($('#stParams'), $('#stMode').value);
  filterParamUI($('#stParams'), 'four');
  $('#stGo').onclick = stRun;

  const refresh = () => { xRefresh(); stRefresh(); };
  document.addEventListener('tracks', refresh);
  document.addEventListener('editorload', refresh);
  document.addEventListener('tabchange', e => { if (e.detail === 'xmosh' || e.detail === 'stems') refresh(); });
  refresh();
}
studioInit();

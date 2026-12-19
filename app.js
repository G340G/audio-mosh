'use strict';
/* AudioMosh: datamoshing audio nel browser. Nessuna dipendenza. */

const $ = (s, r = document) => r.querySelector(s);
const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
const rnd = Math.random;
const rint = (a, b) => a + Math.floor(rnd() * (b - a + 1));
const ms2n = (ms, sr) => Math.max(1, Math.round((ms * sr) / 1000));
const sleep = ms => new Promise(r => setTimeout(r, ms));

let actx = null;
const audioCtx = () => actx || (actx = new (window.AudioContext || window.webkitAudioContext)());

/* ------------------------------------------------------------------ STATO */
const S = {
  ch: null,          // Array<Float32Array>, un array per canale
  sr: 44100,
  name: 'audio',
  sel: [0, 0],       // selezione in campioni [inizio, fine)
  view: [0, 0],      // porzione visibile
  cursor: 0,
  undo: [],
  redo: [],
  loop: false,
  clip: null,        // appunti interni (copia/incolla)
  abuf: null,        // AudioBuffer in cache per la riproduzione
  player: null,      // { src, startTime, offset, loop: [a,b] | null }
};
const MAX_UNDO = 20;
const len = () => (S.ch ? S.ch[0].length : 0);
const hasSel = () => S.sel[1] - S.sel[0] > 0;
const range = () => (hasSel() ? [S.sel[0], S.sel[1]] : [0, len()]);

/* ------------------------------------------------------- CONVERSIONI PCM */
function toI16(r) {
  const n = r[0].length, nc = r.length, o = new Int16Array(n * nc);
  for (let c = 0; c < nc; c++) {
    const a = r[c];
    for (let i = 0; i < n; i++) {
      const v = clamp(a[i], -1, 1);
      o[i * nc + c] = v < 0 ? v * 32768 : v * 32767;
    }
  }
  return o;
}
function fromI16(d, nc) {
  const n = Math.floor(d.length / nc), out = [];
  for (let c = 0; c < nc; c++) {
    const a = new Float32Array(n);
    for (let i = 0; i < n; i++) a[i] = d[i * nc + c] / 32768;
    out.push(a);
  }
  return out;
}
function toU8(r) {
  const n = r[0].length, nc = r.length, o = new Uint8Array(n * nc);
  for (let c = 0; c < nc; c++) {
    const a = r[c];
    for (let i = 0; i < n; i++) o[i * nc + c] = Math.round(clamp(a[i], -1, 1) * 127.5 + 127.5);
  }
  return o;
}
function fromU8(d, nc) {
  const n = Math.floor(d.length / nc), out = [];
  for (let c = 0; c < nc; c++) {
    const a = new Float32Array(n);
    for (let i = 0; i < n; i++) a[i] = (d[i * nc + c] - 128) / 128;
    out.push(a);
  }
  return out;
}
function muLaw(b) {
  const u = ~b & 255, sign = u & 0x80, exp = (u >> 4) & 7, mant = u & 0x0f;
  const s = (((mant << 3) + 0x84) << exp) - 0x84;
  return (sign ? -s : s) / 32768;
}
function fadeEdges(a, s, e, f) {
  // brevi fade agli estremi di [s,e) per evitare click
  const n = Math.min(f, Math.floor((e - s) / 2));
  for (let i = 0; i < n; i++) {
    const g = i / n;
    a[s + i] *= g;
    a[e - 1 - i] *= g;
  }
}

const fft = DSP.fft; // FFT condivisa (dsp.js)

/* Elaborazione STFT generica: proc(mag, ph, half, frameIndex, state) modifica mag/ph in place */
function stft(c, N, proc) {
  const hop = N / 4, n = c.length;
  const win = new Float32Array(N);
  for (let i = 0; i < N; i++) win[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / N);
  const out = new Float32Array(n + N), norm = new Float32Array(n + N);
  const re = new Float32Array(N), im = new Float32Array(N);
  const half = N / 2, mag = new Float32Array(half + 1), ph = new Float32Array(half + 1);
  const st = {};
  let f = 0;
  for (let pos = -N + hop; pos < n; pos += hop, f++) {
    for (let i = 0; i < N; i++) {
      const k = pos + i;
      re[i] = (k >= 0 && k < n ? c[k] : 0) * win[i];
      im[i] = 0;
    }
    fft(re, im, false);
    for (let k = 0; k <= half; k++) {
      mag[k] = Math.hypot(re[k], im[k]);
      ph[k] = Math.atan2(im[k], re[k]);
    }
    proc(mag, ph, half, f, st);
    for (let k = 0; k <= half; k++) {
      re[k] = mag[k] * Math.cos(ph[k]);
      im[k] = mag[k] * Math.sin(ph[k]);
    }
    im[0] = 0; im[half] = 0;
    for (let k = 1; k < half; k++) { re[N - k] = re[k]; im[N - k] = -im[k]; }
    fft(re, im, true);
    for (let i = 0; i < N; i++) {
      const k = pos + i;
      if (k >= 0) { out[k] += re[i] * win[i]; norm[k] += win[i] * win[i]; }
    }
  }
  const o = new Float32Array(n);
  for (let i = 0; i < n; i++) o[i] = norm[i] > 1e-6 ? out[i] / norm[i] : 0;
  return o;
}

/* --------------------------------------------- RENDER OFFLINE (Web Audio) */
async function offline(r, sr, extra, build) {
  const n = r[0].length, total = Math.max(1, n + extra);
  const oc = new OfflineAudioContext(r.length, total, sr);
  const b = oc.createBuffer(r.length, Math.max(1, n), sr);
  r.forEach((c, i) => b.getChannelData(i).set(c));
  const src = oc.createBufferSource();
  src.buffer = b;
  build(oc, src, n / sr);
  src.start();
  const res = await oc.startRendering();
  return r.map((_, i) => res.getChannelData(i).slice(0, total));
}

/* ---------------------------------------------------------------- EFFETTI */
const R = (k, label, min, max, step, v, unit = '') => ({ k, label, type: 'range', min, max, step, v, unit });
const Sel = (k, label, opts, v) => ({ k, label, type: 'select', opts, v });

const GROUPS = { mosh: 'Datamosh', loop: 'Loop & ritmo', fx: 'Effetti', util: 'Utilità' };

const EFFECTS = [
  /* ============ DATAMOSH ============ */
  {
    id: 'corrupt', g: 'mosh', name: 'Corruzione byte',
    desc: 'Converte in PCM e danneggia byte a caso, come un file rovinato.',
    p: [
      R('rate', 'Errori al secondo', 1, 2000, 1, 40),
      R('burst', 'Lunghezza burst', 1, 512, 1, 2, ' byte'),
      Sel('bits', 'Formato', [['16', '16-bit'], ['8', '8-bit']], '16'),
      Sel('mode', 'Tipo', [['flip', 'Bit flip'], ['rand', 'Byte casuale'], ['zero', 'Azzera'], ['rot', 'Ruota bit'], ['dup', 'Ripeti byte']], 'flip'),
    ],
    fn(r, p, sr) {
      const nc = r.length, n = r[0].length, b16 = p.bits === '16';
      const data = b16 ? toI16(r) : toU8(r);
      const by = new Uint8Array(data.buffer), L = by.length;
      const hits = Math.max(1, Math.round((p.rate * n) / sr));
      for (let h = 0; h < hits; h++) {
        const s = Math.floor(rnd() * L), e = Math.min(L, s + p.burst);
        const src = by[s];
        for (let i = s; i < e; i++) {
          switch (p.mode) {
            case 'flip': by[i] ^= 1 << (rnd() * 8 | 0); break;
            case 'rand': by[i] = rnd() * 256 | 0; break;
            case 'zero': by[i] = 0; break;
            case 'rot': by[i] = ((by[i] << 1) | (by[i] >> 7)) & 255; break;
            case 'dup': by[i] = src; break;
          }
        }
      }
      return b16 ? fromI16(data, nc) : fromU8(data, nc);
    },
  },
  {
    id: 'reinterp', g: 'mosh', name: 'Reinterpretazione formato',
    desc: 'Legge i byte PCM con il formato sbagliato: endianness, segno, 8-bit, μ-law…',
    p: [
      Sel('mode', 'Errore', [
        ['endian', 'Endianness invertita'], ['sign', 'Signed ↔ unsigned'], ['offset', 'Disallineamento di 1 byte'],
        ['as8', '16-bit letto come 8-bit'], ['mulaw', 'Letto come μ-law'], ['chmix', 'Canali interlacciati sbagliati'],
      ], 'endian'),
      R('mix', 'Mix', 0, 100, 1, 100, '%'),
    ],
    fn(r, p) {
      const nc = r.length, i16 = toI16(r), by = new Uint8Array(i16.buffer);
      let out;
      switch (p.mode) {
        case 'endian':
          for (let i = 0; i + 1 < by.length; i += 2) { const t = by[i]; by[i] = by[i + 1]; by[i + 1] = t; }
          out = fromI16(i16, nc); break;
        case 'sign':
          for (let i = 0; i < i16.length; i++) i16[i] ^= 0x8000;
          out = fromI16(i16, nc); break;
        case 'offset': {
          const o = new Uint8Array(by.length); o.set(by.subarray(1));
          out = fromI16(new Int16Array(o.buffer), nc); break;
        }
        case 'as8': out = fromU8(by, nc); break;
        case 'mulaw': {
          const n = Math.floor(by.length / nc); out = [];
          for (let c = 0; c < nc; c++) {
            const a = new Float32Array(n);
            for (let i = 0; i < n; i++) a[i] = muLaw(by[i * nc + c]);
            out.push(a);
          }
          break;
        }
        case 'chmix':
          if (nc >= 2) {
            const a = new Float32Array(i16.length);
            for (let i = 0; i < i16.length; i++) a[i] = i16[i] / 32768;
            out = r.map(() => a.slice());
          } else {
            const n = Math.floor(r[0].length / 2), a = new Float32Array(n);
            for (let i = 0; i < n; i++) a[i] = r[0][i * 2 + 1];
            out = [a];
          }
          break;
      }
      const m = p.mix / 100;
      if (m < 1 && out[0].length === r[0].length) {
        out.forEach((a, c) => { for (let i = 0; i < a.length; i++) a[i] = r[c][i] * (1 - m) + a[i] * m; });
      }
      return out;
    },
  },
  {
    id: 'shuffle', g: 'mosh', name: 'Rimescola blocchi',
    desc: 'Divide il suono in blocchi e li scambia di posto a caso.',
    p: [R('chunk', 'Dimensione blocco', 5, 2000, 1, 120, ' ms'), R('prob', 'Probabilità', 0, 100, 1, 50, '%'), R('fade', 'Anti-click', 0, 20, 0.5, 2, ' ms')],
    fn(r, p, sr) {
      const n = r[0].length, size = ms2n(p.chunk, sr), nb = Math.ceil(n / size);
      const idx = [...Array(nb).keys()];
      for (let i = 0; i < nb; i++) if (rnd() < p.prob / 100) { const j = rnd() * nb | 0; [idx[i], idx[j]] = [idx[j], idx[i]]; }
      const f = ms2n(p.fade, sr) * (p.fade > 0 ? 1 : 0);
      return r.map(c => {
        const o = new Float32Array(n); let pos = 0;
        for (const k of idx) {
          const s = k * size, e = Math.min(n, s + size);
          o.set(c.subarray(s, e), pos);
          if (f) fadeEdges(o, pos, pos + e - s, f);
          pos += e - s;
        }
        return o;
      });
    },
  },
  {
    id: 'stutter', g: 'mosh', name: 'Stutter / glitch ripetuto',
    desc: 'Ripete a caso piccoli blocchi, come un CD che salta.',
    p: [
      R('chunk', 'Dimensione blocco', 5, 1000, 1, 60, ' ms'), R('prob', 'Probabilità', 0, 100, 1, 25, '%'),
      R('reps', 'Ripetizioni max', 2, 32, 1, 6), Sel('mode', 'Modalità', [['over', 'Sovrascrivi (stessa durata)'], ['ins', 'Inserisci (allunga)']], 'over'),
    ],
    fn(r, p, sr) {
      const n = r[0].length, size = ms2n(p.chunk, sr);
      const plan = []; // [inizio blocco, ripetizioni]
      for (let s = 0; s < n;) {
        if (rnd() < p.prob / 100) { const k = rint(2, p.reps); plan.push([s, k]); s += p.mode === 'over' ? size * k : size; }
        else { plan.push([s, 1]); s += size; }
      }
      return r.map(c => {
        const parts = [];
        for (const [s, k] of plan) {
          const e = Math.min(n, s + size);
          for (let i = 0; i < k; i++) parts.push(c.subarray(s, e));
        }
        const tot = p.mode === 'over' ? n : parts.reduce((a, b) => a + b.length, 0);
        const o = new Float32Array(tot); let pos = 0;
        for (const part of parts) { if (pos >= tot) break; const take = part.subarray(0, tot - pos); o.set(take, pos); pos += take.length; }
        return o;
      });
    },
  },
  {
    id: 'revchunks', g: 'mosh', name: 'Blocchi al contrario',
    desc: 'Inverte casualmente alcuni blocchi.',
    p: [R('chunk', 'Dimensione blocco', 5, 2000, 1, 150, ' ms'), R('prob', 'Probabilità', 0, 100, 1, 40, '%')],
    fn(r, p, sr) {
      const n = r[0].length, size = ms2n(p.chunk, sr), flags = [];
      for (let s = 0; s < n; s += size) flags.push(rnd() < p.prob / 100);
      return r.map(c => {
        const o = c.slice();
        flags.forEach((f, b) => { if (f) { const s = b * size, e = Math.min(n, s + size); o.subarray(s, e).reverse(); } });
        return o;
      });
    },
  },
  {
    id: 'dropout', g: 'mosh', name: 'Dropout',
    desc: 'Buchi di silenzio o blocchi congelati, come uno streaming che perde pacchetti.',
    p: [
      R('chunk', 'Dimensione blocco', 5, 1000, 1, 40, ' ms'), R('prob', 'Probabilità', 0, 100, 1, 20, '%'),
      Sel('mode', 'Pacchetto perso', [['zero', 'Silenzio'], ['hold', 'Ripeti blocco precedente'], ['noise', 'Rumore digitale']], 'hold'),
    ],
    fn(r, p, sr) {
      const n = r[0].length, size = ms2n(p.chunk, sr), flags = [];
      for (let s = 0; s < n; s += size) flags.push(rnd() < p.prob / 100);
      return r.map(c => {
        const o = c.slice();
        flags.forEach((f, b) => {
          if (!f) return;
          const s = b * size, e = Math.min(n, s + size);
          if (p.mode === 'zero') o.fill(0, s, e);
          else if (p.mode === 'noise') for (let i = s; i < e; i++) o[i] = (rnd() * 2 - 1) * 0.3 * (rnd() < 0.3 ? 1 : 0.2);
          else if (s >= size) o.copyWithin(s, s - size, e - size);
        });
        return o;
      });
    },
  },
  {
    id: 'granular', g: 'mosh', name: 'Granular scramble',
    desc: 'Ricostruisce il suono con grani presi da posizioni casuali vicine.',
    p: [R('grain', 'Grano', 5, 500, 1, 60, ' ms'), R('jitter', 'Dispersione', 0, 3000, 1, 250, ' ms'), R('rev', 'Grani al contrario', 0, 100, 1, 15, '%')],
    fn(r, p, sr) {
      const n = r[0].length, G = Math.max(4, ms2n(p.grain, sr)), hop = Math.max(1, G >> 1), J = ms2n(p.jitter, sr) * (p.jitter > 0 ? 1 : 0);
      const win = new Float32Array(G);
      for (let i = 0; i < G; i++) win[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / G);
      const plan = [];
      for (let t = -hop; t < n; t += hop) plan.push([t, clamp(t + Math.round((rnd() * 2 - 1) * J), 0, Math.max(0, n - G)), rnd() < p.rev / 100]);
      return r.map(c => {
        const o = new Float32Array(n);
        for (const [t, s, rev] of plan) {
          for (let i = 0; i < G; i++) {
            const k = t + i;
            if (k < 0 || k >= n) continue;
            const si = rev ? s + G - 1 - i : s + i;
            o[k] += (si < n ? c[si] : 0) * win[i];
          }
        }
        return o;
      });
    },
  },
  {
    id: 'bitcrush', g: 'mosh', name: 'Bitcrusher',
    desc: 'Riduce risoluzione (bit) e frequenza di campionamento.',
    p: [R('bits', 'Bit', 1, 16, 1, 6), R('down', 'Riduzione sample rate', 1, 64, 1, 4, '×'), R('mix', 'Mix', 0, 100, 1, 100, '%')],
    fn(r, p) {
      const q = Math.pow(2, p.bits - 1), m = p.mix / 100, d = Math.round(p.down);
      return r.map(c => {
        const o = new Float32Array(c.length); let hold = 0;
        for (let i = 0; i < c.length; i++) {
          if (i % d === 0) hold = Math.round(c[i] * q) / q;
          o[i] = c[i] * (1 - m) + hold * m;
        }
        return o;
      });
    },
  },
  {
    id: 'xor', g: 'mosh', name: 'XOR / logica binaria',
    desc: 'Combina i campioni a 16 bit con operazioni bit a bit.',
    p: [
      Sel('op', 'Operazione', [['xor', 'XOR con eco'], ['and', 'AND maschera'], ['or', 'OR maschera'], ['mul', 'Moltiplica (overflow)']], 'xor'),
      R('delay', 'Ritardo eco', 0, 1000, 1, 30, ' ms'), R('mask', 'Bit mascherati', 1, 15, 1, 8),
      R('mix', 'Mix', 0, 100, 1, 70, '%'),
    ],
    fn(r, p, sr) {
      const d = Math.round((p.delay * sr) / 1000), mask = (0xffff << p.mask) & 0xffff, m = p.mix / 100;
      return r.map(c => {
        const a = toI16([c]), o = new Float32Array(c.length);
        for (let i = 0; i < a.length; i++) {
          let v;
          switch (p.op) {
            case 'xor': v = a[i] ^ (i >= d ? a[i - d] : 0); break;
            case 'and': v = a[i] & (mask | 0xffff0000); break;
            case 'or': v = a[i] | ((1 << p.mask) - 1); break;
            case 'mul': v = (a[i] * (p.mask + 1)) << 16 >> 16; break;
          }
          v = (v << 16) >> 16; // forza int16 con overflow
          o[i] = c[i] * (1 - m) + (v / 32768) * m;
        }
        return o;
      });
    },
  },
  {
    id: 'spectral', g: 'mosh', name: 'Spectral mosh',
    desc: 'Altera lo spettro (FFT): scambia bande, congela, trasla, robotizza.',
    p: [
      Sel('mode', 'Modalità', [['scramble', 'Scambia frequenze'], ['freeze', 'Sbavatura / freeze'], ['shift', 'Trasla frequenze'], ['robot', 'Robot (fase zero)'], ['whisper', 'Sussurro (fase casuale)'], ['hold', 'Frame bloccati']], 'scramble'),
      R('amount', 'Intensità', 0, 100, 1, 50, '%'),
      Sel('size', 'Dimensione FFT', [['512', '512'], ['1024', '1024'], ['2048', '2048'], ['4096', '4096']], '2048'),
    ],
    fn(r, p) {
      const N = +p.size, a = p.amount / 100;
      return r.map(c => stft(c, N, (mag, ph, half, f, st) => {
        switch (p.mode) {
          case 'scramble': {
            const w = Math.max(1, Math.round(a * half * 0.25));
            for (let k = 1; k < half; k++) if (rnd() < a) {
              const j = clamp(k + rint(-w, w), 1, half - 1);
              let t = mag[k]; mag[k] = mag[j]; mag[j] = t;
              t = ph[k]; ph[k] = ph[j]; ph[j] = t;
            }
            break;
          }
          case 'freeze': {
            if (!st.m) st.m = mag.slice();
            for (let k = 0; k <= half; k++) { st.m[k] = st.m[k] * a + mag[k] * (1 - a); mag[k] = st.m[k]; }
            break;
          }
          case 'shift': {
            const s = Math.round((a * 2 - 1) * half * 0.3);
            const m2 = new Float32Array(half + 1), p2 = new Float32Array(half + 1);
            for (let k = 1; k < half; k++) { const j = k - s; if (j > 0 && j < half) { m2[k] = mag[j]; p2[k] = ph[j]; } }
            mag.set(m2); ph.set(p2);
            break;
          }
          case 'robot': for (let k = 0; k <= half; k++) ph[k] *= 1 - a; break;
          case 'whisper': for (let k = 0; k <= half; k++) ph[k] += (rnd() * 2 - 1) * Math.PI * a; break;
          case 'hold': {
            if (!st.m || rnd() > a * 0.97) { st.m = mag.slice(); st.p = ph.slice(); }
            else { mag.set(st.m); for (let k = 0; k <= half; k++) ph[k] = st.p[k] + (rnd() * 2 - 1) * Math.PI; }
            break;
          }
        }
      }));
    },
  },

  /* ============ LOOP ============ */
  {
    id: 'loopN', g: 'loop', name: 'Loop N volte',
    desc: 'Ripete la selezione (o tutto il file) N volte di seguito.',
    p: [R('times', 'Ripetizioni', 2, 64, 1, 4, '×'), R('fade', 'Anti-click', 0, 20, 0.5, 1, ' ms')],
    fn(r, p, sr) {
      const f = p.fade > 0 ? ms2n(p.fade, sr) : 0;
      return r.map(c => {
        const seg = c.slice(); if (f) fadeEdges(seg, 0, seg.length, f);
        const o = new Float32Array(c.length * p.times);
        for (let i = 0; i < p.times; i++) o.set(seg, i * c.length);
        return o;
      });
    },
  },
  {
    id: 'pingpong', g: 'loop', name: 'Loop ping-pong',
    desc: 'Avanti e indietro, ripetuto N volte.',
    p: [R('times', 'Cicli', 1, 32, 1, 2, '×')],
    fn(r, p) {
      return r.map(c => {
        const rev = c.slice().reverse(), n = c.length, o = new Float32Array(n * 2 * p.times);
        for (let i = 0; i < p.times; i++) { o.set(c, i * 2 * n); o.set(rev, i * 2 * n + n); }
        return o;
      });
    },
  },
  {
    id: 'roll', g: 'loop', name: 'Beat roll / rullata',
    desc: "Riempie la regione ripetendo l'inizio, con accelerazione: il classico build-up.",
    p: [
      R('note', 'Lunghezza nota', 10, 2000, 1, 250, ' ms'), R('accel', 'Accelerazione', 50, 100, 1, 85, '%'),
      R('decay', 'Volume per ripetizione', 50, 110, 1, 100, '%'), R('min', 'Nota minima', 2, 200, 1, 15, ' ms'),
    ],
    fn(r, p, sr) {
      const n = r[0].length, minN = ms2n(p.min, sr);
      return r.map(c => {
        const o = new Float32Array(n);
        let seg = Math.min(n, ms2n(p.note, sr)), pos = 0, g = 1;
        while (pos < n) {
          const take = Math.min(seg, n - pos);
          for (let i = 0; i < take; i++) o[pos + i] = c[i] * g;
          fadeEdges(o, pos, pos + take, Math.min(64, take >> 3));
          pos += take;
          seg = Math.max(minN, Math.round(seg * (p.accel / 100)));
          g = Math.min(4, g * (p.decay / 100));
        }
        return o;
      });
    },
  },
  {
    id: 'slicer', g: 'loop', name: 'Trance gate / slicer',
    desc: 'Taglia il volume a ritmo con un pattern ripetuto.',
    p: [
      R('bpm', 'BPM', 40, 240, 1, 120), Sel('div', 'Suddivisione', [['4', '1/4'], ['8', '1/8'], ['16', '1/16'], ['32', '1/32']], '16'),
      Sel('pat', 'Pattern', [['1010', 'x-x-'], ['1101', 'xx-x'], ['1001', 'x--x'], ['1110', 'xxx-'], ['rnd', 'Casuale']], '1010'),
      R('depth', 'Profondità', 0, 100, 1, 100, '%'),
    ],
    fn(r, p, sr) {
      const step = Math.max(1, Math.round((60 / p.bpm) * (4 / +p.div) * sr)), n = r[0].length, d = p.depth / 100;
      const steps = Math.ceil(n / step);
      const on = Array.from({ length: steps }, (_, i) => (p.pat === 'rnd' ? rnd() < 0.55 : p.pat[i % 4] === '1'));
      const f = Math.min(ms2n(3, sr), step >> 2);
      return r.map(c => {
        const o = c.slice();
        for (let s = 0; s < steps; s++) if (!on[s]) {
          const a = s * step, b = Math.min(n, a + step);
          for (let i = a; i < b; i++) {
            const e = Math.min(1, (i - a) / f, (b - 1 - i) / f); // rampa morbida
            o[i] *= 1 - d * Math.max(0, e);
          }
        }
        return o;
      });
    },
  },

  /* ============ EFFETTI ============ */
  {
    id: 'speed', g: 'fx', name: 'Velocità / pitch',
    desc: 'Cambia velocità e intonazione insieme (come un nastro).',
    p: [R('rate', 'Velocità', 0.1, 4, 0.01, 0.75, '×')],
    fn(r, p) {
      return r.map(c => {
        const n = Math.max(1, Math.floor(c.length / p.rate)), o = new Float32Array(n);
        for (let i = 0; i < n; i++) {
          const x = i * p.rate, j = x | 0, f = x - j, a = c[j] || 0, b = j + 1 < c.length ? c[j + 1] : a;
          o[i] = a + (b - a) * f;
        }
        return o;
      });
    },
  },
  {
    id: 'tape', g: 'fx', name: 'Tape stop / start',
    desc: 'Il nastro rallenta fino a fermarsi (o parte da fermo).',
    p: [Sel('mode', 'Tipo', [['stop', 'Stop'], ['start', 'Start']], 'stop'), R('curve', 'Curva', 0.3, 4, 0.1, 1.5)],
    fn(r, p) {
      const n = r[0].length, rate = new Float32Array(n);
      let tot = 0;
      for (let i = 0; i < n; i++) {
        const t = i / n;
        rate[i] = p.mode === 'stop' ? Math.pow(1 - t, p.curve) : Math.pow(t, p.curve);
        tot += rate[i];
      }
      const start = p.mode === 'stop' ? 0 : n - tot;
      return r.map(c => {
        const o = new Float32Array(n); let pos = start;
        for (let i = 0; i < n; i++) {
          const j = Math.floor(pos), f = pos - j;
          const a = j >= 0 && j < n ? c[j] : 0, b = j + 1 >= 0 && j + 1 < n ? c[j + 1] : a;
          o[i] = a + (b - a) * f;
          pos += rate[i];
        }
        return o;
      });
    },
  },
  {
    id: 'echo', g: 'fx', name: 'Eco / delay',
    desc: 'Ripetizioni con feedback.',
    p: [R('time', 'Tempo', 10, 2000, 1, 300, ' ms'), R('fb', 'Feedback', 0, 95, 1, 45, '%'), R('mix', 'Mix', 0, 100, 1, 50, '%'), R('tail', 'Coda aggiunta', 0, 10, 0.1, 0, ' s')],
    fn(r, p, sr) {
      const d = ms2n(p.time, sr), fb = p.fb / 100, m = p.mix / 100, extra = Math.round(p.tail * sr);
      return r.map(c => {
        const n = c.length + extra, w = new Float32Array(n), o = new Float32Array(n);
        for (let i = 0; i < n; i++) {
          const x = i < c.length ? c[i] : 0;
          if (i >= d) w[i] = (i - d < c.length ? c[i - d] : 0) + fb * w[i - d];
          o[i] = x + w[i] * m;
        }
        return o;
      });
    },
  },
  {
    id: 'reverb', g: 'fx', name: 'Riverbero',
    desc: 'Riverbero a convoluzione con risposta generata.',
    p: [R('size', 'Durata', 0.2, 8, 0.1, 2.5, ' s'), R('decay', 'Decadimento', 0.5, 8, 0.1, 3), R('mix', 'Mix', 0, 100, 1, 35, '%'), Sel('tail', 'Coda', [['1', 'Aggiungi coda'], ['0', 'Mantieni durata']], '1')],
    async fn(r, p, sr) {
      const irLen = Math.round(p.size * sr), extra = p.tail === '1' ? irLen : 0;
      return offline(r, sr, extra, (oc, src) => {
        const ir = oc.createBuffer(2, irLen, sr);
        for (let c = 0; c < 2; c++) {
          const d = ir.getChannelData(c);
          for (let i = 0; i < irLen; i++) d[i] = (rnd() * 2 - 1) * Math.pow(1 - i / irLen, p.decay);
        }
        const conv = oc.createConvolver(); conv.buffer = ir;
        const wet = oc.createGain(); wet.gain.value = p.mix / 100;
        const dry = oc.createGain(); dry.gain.value = 1 - (p.mix / 100) * 0.5;
        src.connect(dry).connect(oc.destination);
        src.connect(conv).connect(wet).connect(oc.destination);
      });
    },
  },
  {
    id: 'filter', g: 'fx', name: 'Filtro',
    desc: 'Passa-basso, passa-alto, passa-banda o notch, anche con sweep.',
    p: [
      Sel('type', 'Tipo', [['lowpass', 'Passa-basso'], ['highpass', 'Passa-alto'], ['bandpass', 'Passa-banda'], ['notch', 'Notch']], 'lowpass'),
      R('freq', 'Frequenza', 20, 20000, 1, 800, ' Hz'), R('q', 'Risonanza (Q)', 0.1, 30, 0.1, 4),
      Sel('sweep', 'Sweep', [['none', 'Nessuno'], ['up', 'Verso 20 kHz'], ['down', 'Verso 40 Hz']], 'none'),
    ],
    async fn(r, p, sr) {
      return offline(r, sr, 0, (oc, src, dur) => {
        const f = oc.createBiquadFilter();
        f.type = p.type; f.Q.value = p.q;
        const nyq = sr / 2 - 10;
        f.frequency.setValueAtTime(Math.min(p.freq, nyq), 0);
        if (p.sweep !== 'none') f.frequency.exponentialRampToValueAtTime(p.sweep === 'up' ? Math.min(20000, nyq) : 40, Math.max(0.01, dur));
        src.connect(f).connect(oc.destination);
      });
    },
  },
  {
    id: 'distort', g: 'fx', name: 'Distorsione',
    desc: 'Saturazione, clipping duro o wavefolding.',
    p: [Sel('type', 'Tipo', [['soft', 'Morbida (tanh)'], ['hard', 'Clipping duro'], ['fold', 'Wavefolder'], ['rect', 'Raddrizzatore']], 'soft'), R('drive', 'Drive', 1, 60, 0.5, 8), R('mix', 'Mix', 0, 100, 1, 100, '%')],
    fn(r, p) {
      const d = p.drive, m = p.mix / 100, td = Math.tanh(d);
      const f = { soft: x => Math.tanh(x * d) / td, hard: x => clamp(x * d, -1, 1), fold: x => Math.sin(x * d), rect: x => Math.abs(x * d) * 2 - 1 }[p.type];
      return r.map(c => { const o = new Float32Array(c.length); for (let i = 0; i < c.length; i++) o[i] = c[i] * (1 - m) + clamp(f(c[i]), -1, 1) * m; return o; });
    },
  },
  {
    id: 'ring', g: 'fx', name: 'Ring modulator',
    desc: 'Moltiplica per una sinusoide: suoni metallici e robotici.',
    p: [R('freq', 'Frequenza', 1, 3000, 1, 220, ' Hz'), R('mix', 'Mix', 0, 100, 1, 100, '%')],
    fn(r, p, sr) {
      const w = (2 * Math.PI * p.freq) / sr, m = p.mix / 100;
      return r.map(c => { const o = new Float32Array(c.length); for (let i = 0; i < c.length; i++) o[i] = c[i] * (1 - m) + c[i] * Math.sin(w * i) * m; return o; });
    },
  },
  {
    id: 'reverse', g: 'fx', name: 'Reverse',
    desc: 'Riproduce al contrario.',
    p: [],
    fn: r => r.map(c => c.slice().reverse()),
  },

  /* ============ UTILITÀ ============ */
  {
    id: 'gain', g: 'util', name: 'Volume',
    desc: 'Alza o abbassa il volume.',
    p: [R('db', 'Guadagno', -40, 24, 0.5, -3, ' dB')],
    fn(r, p) { const g = Math.pow(10, p.db / 20); return r.map(c => c.map(v => v * g)); },
  },
  {
    id: 'normalize', g: 'util', name: 'Normalizza',
    desc: 'Porta il picco al livello scelto.',
    p: [R('peak', 'Picco', -24, 0, 0.1, -0.3, ' dB')],
    fn(r, p) {
      let pk = 0; for (const c of r) for (let i = 0; i < c.length; i++) pk = Math.max(pk, Math.abs(c[i]));
      const g = pk > 0 ? Math.pow(10, p.peak / 20) / pk : 1;
      return r.map(c => c.map(v => v * g));
    },
  },
  {
    id: 'fadein', g: 'util', name: 'Fade in',
    desc: 'Dissolvenza in entrata sulla regione.',
    p: [Sel('curve', 'Curva', [['lin', 'Lineare'], ['exp', 'Esponenziale'], ['log', 'Logaritmica']], 'lin')],
    fn(r, p) { return r.map(c => { const n = c.length; return c.map((v, i) => v * curve(i / n, p.curve)); }); },
  },
  {
    id: 'fadeout', g: 'util', name: 'Fade out',
    desc: 'Dissolvenza in uscita sulla regione.',
    p: [Sel('curve', 'Curva', [['lin', 'Lineare'], ['exp', 'Esponenziale'], ['log', 'Logaritmica']], 'lin')],
    fn(r, p) { return r.map(c => { const n = c.length; return c.map((v, i) => v * curve(1 - i / n, p.curve)); }); },
  },
  {
    id: 'stereo', g: 'util', name: 'Canali',
    desc: 'Operazioni sui canali stereo.',
    p: [Sel('op', 'Operazione', [['swap', 'Scambia L/R'], ['mono', 'Somma in mono'], ['invert', 'Inverti fase (L)'], ['wide', 'Allarga (Haas 15 ms)']], 'swap')],
    fn(r, p, sr) {
      if (r.length < 2) { toast('Il file è mono: operazione non applicabile', true); return r.map(c => c.slice()); }
      const [L, Rr] = r;
      switch (p.op) {
        case 'swap': return [Rr.slice(), L.slice(), ...r.slice(2).map(c => c.slice())];
        case 'mono': { const m = L.map((v, i) => (v + Rr[i]) / 2); return r.map(() => m.slice()); }
        case 'invert': return [L.map(v => -v), ...r.slice(1).map(c => c.slice())];
        case 'wide': { const d = ms2n(15, sr), o = new Float32Array(Rr.length); o.set(Rr.subarray(0, Rr.length - d), d); return [L.slice(), o, ...r.slice(2).map(c => c.slice())]; }
      }
    },
  },
];
function curve(t, k) { return k === 'exp' ? t * t : k === 'log' ? Math.sqrt(t) : t; }

/* ------------------------------------------------------------ APPLICAZIONE */
function cleanup(a) { for (let i = 0; i < a.length; i++) if (!Number.isFinite(a[i])) a[i] = 0; return a; }

function pushUndo(label) {
  S.undo.push({ ch: S.ch, sel: S.sel.slice(), label });
  if (S.undo.length > MAX_UNDO) S.undo.shift();
  S.redo = [];
}

/* Sostituisce [a,b) con i canali "out" (lunghezza libera) */
function splice(a, b, out, keepSel = true) {
  S.ch = S.ch.map((c, i) => {
    const r = out[i], n = new Float32Array(a + r.length + (c.length - b));
    n.set(c.subarray(0, a), 0);
    n.set(cleanup(r), a);
    n.set(c.subarray(b), a + r.length);
    return n;
  });
  if (keepSel && hasSel()) S.sel = [a, a + out[0].length];
}

function showBusy(label = 'Elaborazione…') { $('#busy .box').textContent = label; $('#busy').classList.add('on'); }
function setBusyProgress(label, p) { $('#busy .box').textContent = `${label} ${Math.round(clamp(p, 0, 1) * 100)}%`; }
function hideBusy() { $('#busy').classList.remove('on'); }
async function busy(fn, label) {
  showBusy(label);
  await sleep(30);
  try { return await fn(); }
  catch (e) { console.error(e); toast('Errore: ' + e.message, true); }
  finally { hideBusy(); }
}

async function applyChain(steps, label) {
  if (!S.ch) return;
  const [a, b] = range();
  if (b - a < 2) { toast('La regione è troppo corta', true); return; }
  await busy(async () => {
    let region = S.ch.map(c => c.slice(a, b));
    for (const { eff, params } of steps) {
      region = await eff.fn(region, params, S.sr);
      if (!region[0].length) break;
    }
    const wasPlaying = !!S.player, pos = playPos();
    pushUndo(label);
    splice(a, b, region);
    changed();
    if (wasPlaying) play(Math.min(pos, len() - 1));
    toast('✓ ' + label);
  });
}

function readParams(card, eff) {
  const p = {};
  for (const d of eff.p) {
    const el = card.querySelector(`[data-k="${d.k}"]`);
    p[d.k] = d.type === 'range' ? +el.value : el.value;
  }
  return p;
}
function randomParams(eff) {
  const p = {};
  for (const d of eff.p) {
    if (d.type === 'range') {
      const v = d.min + Math.pow(rnd(), 1.6) * (d.max - d.min);
      p[d.k] = +(Math.round(v / d.step) * d.step).toFixed(4);
    } else p[d.k] = d.opts[rnd() * d.opts.length | 0][0];
  }
  return p;
}

/* -------------------------------------------------------------- UI EFFETTI */
function buildFx() {
  const tabs = $('#tabs'), cards = $('#cards');
  let first = true;
  for (const [g, label] of Object.entries(GROUPS)) {
    const t = document.createElement('button');
    t.className = 'tab' + (first ? ' on' : '');
    t.textContent = label;
    t.dataset.g = g;
    t.onclick = () => {
      tabs.querySelectorAll('.tab').forEach(x => x.classList.toggle('on', x === t));
      cards.querySelectorAll('.card').forEach(c => (c.hidden = c.dataset.g !== g));
    };
    tabs.appendChild(t);
    first = false;
  }
  for (const eff of EFFECTS) {
    const card = document.createElement('div');
    card.className = 'card';
    card.dataset.g = eff.g;
    card.dataset.id = eff.id;
    card.hidden = eff.g !== 'mosh';
    card.innerHTML = `<h3>${eff.name}</h3><p>${eff.desc}</p>`;
    for (const d of eff.p) {
      const w = document.createElement('div');
      w.className = 'param';
      if (d.type === 'range') {
        w.innerHTML = `<span>${d.label}</span><span class="val"></span><input type="range" data-k="${d.k}" min="${d.min}" max="${d.max}" step="${d.step}" value="${d.v}">`;
        const inp = w.querySelector('input'), val = w.querySelector('.val');
        const upd = () => (val.textContent = (+inp.value).toString() + d.unit);
        inp.addEventListener('input', upd);
        upd();
      } else {
        w.innerHTML = `<span>${d.label}</span><select data-k="${d.k}">${d.opts.map(([v, l]) => `<option value="${v}"${v === d.v ? ' selected' : ''}>${l}</option>`).join('')}</select>`;
      }
      card.appendChild(w);
    }
    const act = document.createElement('div');
    act.className = 'actions';
    act.innerHTML = `<button class="btn accent">Applica</button><button class="btn" title="Parametri casuali">🎲</button><button class="btn" title="Ripristina parametri">↺</button>`;
    const [bApply, bDice, bReset] = act.querySelectorAll('button');
    bApply.onclick = () => applyChain([{ eff, params: readParams(card, eff) }], eff.name);
    bDice.onclick = () => setParams(card, eff, randomParams(eff));
    bReset.onclick = () => setParams(card, eff, Object.fromEntries(eff.p.map(d => [d.k, d.v])));
    card.appendChild(act);
    cards.appendChild(card);
  }
}
function setParams(card, eff, p) {
  for (const d of eff.p) {
    const el = card.querySelector(`[data-k="${d.k}"]`);
    el.value = p[d.k];
    el.dispatchEvent(new Event('input'));
  }
}

function randomMosh() {
  const pool = EFFECTS.filter(e => e.g === 'mosh');
  const k = rint(2, 4), steps = [];
  for (let i = 0; i < k; i++) {
    const eff = pool[rnd() * pool.length | 0];
    const params = randomParams(eff);
    if (eff.id === 'corrupt') params.rate = Math.min(params.rate, 200);
    if (eff.id === 'spectral') params.size = '1024';
    steps.push({ eff, params });
  }
  applyChain(steps, 'Mosh casuale: ' + steps.map(s => s.eff.name).join(' → '));
}

/* ------------------------------------------------------------ CARICAMENTO */
/* Decodifica un file (audio o RAW). Restituisce { ch, sr } */
async function decodeFile(ab, forceRaw = $('#rawMode').checked) {
  if (forceRaw) return rawImport(ab);
  try {
    const buf = await audioCtx().decodeAudioData(ab.slice(0));
    return { ch: Array.from({ length: buf.numberOfChannels }, (_, i) => buf.getChannelData(i).slice()), sr: buf.sampleRate };
  } catch (e) {
    toast('Formato audio non riconosciuto: importato come dati RAW', true);
    return rawImport(ab);
  }
}
async function loadData(ab, name) {
  await busy(async () => {
    const { ch, sr } = await decodeFile(ab);
    loadChannels(ch, sr, name);
    toast('Caricato: ' + name);
  });
}
/* Carica dei canali nell'editor. link = { trackId, clipId } se arrivano da una clip della multitraccia */
function loadChannels(ch, sr, name, link = null) {
  if (!ch[0] || !ch[0].length) throw new Error('audio vuoto');
  stop();
  S.ch = ch; S.sr = sr;
  S.name = name.replace(/\.[^.]+$/, '') || 'audio';
  S.sel = [0, 0]; S.cursor = 0; S.undo = []; S.redo = [];
  S.view = [0, len()];
  S.link = link;
  $('#outName').value = S.name + '_mosh';
  ['#editor', '#fx', '#export'].forEach(s => ($(s).hidden = false));
  resize();
  changed();
  document.dispatchEvent(new CustomEvent('editorload'));
}
function rawImport(ab) {
  const fmt = $('#rawFormat').value, nc = +$('#rawCh').value, sr = +$('#rawSr').value;
  const MAX = 30_000_000;
  let src;
  if (fmt === 's16') src = new Int16Array(ab, 0, Math.min(Math.floor(ab.byteLength / 2), MAX));
  else src = new Uint8Array(ab, 0, Math.min(ab.byteLength, MAX));
  const n = Math.floor(src.length / nc), ch = [];
  for (let c = 0; c < nc; c++) {
    const a = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      const b = src[i * nc + c];
      a[i] = fmt === 's16' ? b / 32768 : fmt === 'u8' ? (b - 128) / 128 : ((b << 24) >> 24) / 128;
    }
    ch.push(a);
  }
  return { ch, sr };
}

async function loadLibrary() {
  let files = [];
  const exts = /\.(wav|mp3|ogg|oga|flac|m4a|aac|webm|opus|aif|aiff)$/i;
  try {
    const r = await fetch('audio/files.json', { cache: 'no-store' });
    if (r.ok) files = (await r.json()).map(f => (typeof f === 'string' ? f : f.name)).filter(Boolean);
  } catch (e) { /* nessun manifest */ }
  if (!files.length && location.hostname.endsWith('.github.io')) {
    // elenco automatico tramite API GitHub
    const owner = location.hostname.split('.')[0];
    const seg = location.pathname.split('/').filter(Boolean)[0];
    const repo = seg && !seg.includes('.') ? seg : `${owner}.github.io`;
    try {
      const r = await fetch(`https://api.github.com/repos/${owner}/${repo}/contents/audio`);
      if (r.ok) files = (await r.json()).filter(f => f.type === 'file').map(f => f.name);
    } catch (e) { /* offline o limite API */ }
  }
  files = files.filter(f => exts.test(f));
  if (!files.length) return;
  const sel = $('#libSelect');
  sel.innerHTML = files.map(f => `<option value="${encodeURIComponent(f)}">${f.replace(/</g, '&lt;')}</option>`).join('');
  $('#library').hidden = false;
  window.LIB_FILES = files;
  document.dispatchEvent(new CustomEvent('library', { detail: files }));
  $('#libLoad').onclick = async () => {
    const f = sel.value, name = decodeURIComponent(f);
    try {
      const r = await fetch('audio/' + f);
      if (!r.ok) throw new Error(r.status);
      await loadData(await r.arrayBuffer(), name);
    } catch (e) { toast('Impossibile caricare ' + name + ': ' + e.message, true); }
  };
}

/* ------------------------------------------------------------- RIPRODUZIONE */
function getABuf() {
  if (!S.abuf) {
    const b = audioCtx().createBuffer(S.ch.length, Math.max(1, len()), S.sr);
    S.ch.forEach((c, i) => b.getChannelData(i).set(c));
    S.abuf = b;
  }
  return S.abuf;
}
function play(fromSample) {
  if (!S.ch) return;
  const ctx = audioCtx();
  ctx.resume();
  stopOthers('editor');
  stopSource();
  const src = ctx.createBufferSource();
  src.buffer = getABuf();
  src.connect(ctx.destination);
  let off = fromSample ?? S.cursor;
  let loop = null;
  if (S.loop && hasSel()) {
    loop = [S.sel[0] / S.sr, S.sel[1] / S.sr];
    src.loop = true;
    src.loopStart = loop[0];
    src.loopEnd = loop[1];
    if (off < S.sel[0] || off >= S.sel[1]) off = S.sel[0];
  } else if (S.loop) {
    src.loop = true;
    loop = [0, len() / S.sr];
  }
  if (off >= len()) off = 0;
  const t = off / S.sr;
  src.start(0, t);
  const pl = { src, startTime: ctx.currentTime, offset: t, loop };
  src.onended = () => { if (S.player === pl) { S.player = null; updateTransport(); } };
  S.player = pl;
  updateTransport();
}
function stopSource() {
  if (S.player) { const s = S.player.src; S.player = null; s.onended = null; try { s.stop(); } catch (e) {} }
}
function pause() { if (S.player) { S.cursor = Math.round(playPos()); stopSource(); updateTransport(); } }
function stop() { stopSource(); updateTransport(); }
function playPos() {
  const p = S.player;
  if (!p) return S.cursor;
  let t = p.offset + (actx.currentTime - p.startTime);
  if (p.loop && t >= p.loop[1]) t = p.loop[0] + ((t - p.loop[0]) % (p.loop[1] - p.loop[0]));
  return Math.min(len(), t * S.sr);
}
function updateTransport() {
  $('#btnPlay').textContent = S.player ? '❚❚ Pausa' : '▶ Play';
  $('#btnLoop').classList.toggle('on', S.loop);
  $('#btnUndo').disabled = !S.undo.length;
  $('#btnRedo').disabled = !S.redo.length;
}

/* ---------------------------------------------------------- FORMA D'ONDA */
const cv = $('#wave'), g2 = cv.getContext('2d');
let peaks = null, W = 0, H = 0, dpr = 1;

function resize() {
  dpr = window.devicePixelRatio || 1;
  W = Math.max(1, Math.round(cv.clientWidth * dpr));
  H = Math.max(1, Math.round(cv.clientHeight * dpr));
  cv.width = W; cv.height = H;
  renderPeaks();
}
function renderPeaks() {
  if (!S.ch || !W) return;
  peaks = document.createElement('canvas');
  peaks.width = W; peaks.height = H;
  const g = peaks.getContext('2d');
  const [v0, v1] = S.view, spp = (v1 - v0) / W, nc = S.ch.length, lane = H / nc;
  g.fillStyle = '#ff2e88';
  for (let c = 0; c < nc; c++) {
    const a = S.ch[c], mid = lane * c + lane / 2, hh = lane / 2 - 2;
    g.fillStyle = 'rgba(255,255,255,.07)';
    g.fillRect(0, Math.round(mid), W, 1);
    g.fillStyle = c % 2 ? '#2ef2ff' : '#ff2e88';
    for (let x = 0; x < W; x++) {
      const s0 = Math.floor(v0 + x * spp), s1 = Math.max(s0 + 1, Math.floor(v0 + (x + 1) * spp));
      let mn = 1, mx = -1;
      const stride = Math.max(1, Math.floor((s1 - s0) / 600));
      for (let i = s0; i < s1 && i < a.length; i += stride) { const v = a[i]; if (v < mn) mn = v; if (v > mx) mx = v; }
      if (mx < mn) continue;
      mn = clamp(mn, -1, 1); mx = clamp(mx, -1, 1);
      g.fillRect(x, mid - mx * hh, 1, Math.max(1, (mx - mn) * hh));
    }
  }
}
const s2x = s => ((s - S.view[0]) / (S.view[1] - S.view[0])) * W;
const x2s = x => Math.round(clamp(S.view[0] + (x / W) * (S.view[1] - S.view[0]), 0, len()));

function draw() {
  requestAnimationFrame(draw);
  if (!S.ch || !peaks) return;
  g2.clearRect(0, 0, W, H);
  g2.drawImage(peaks, 0, 0);
  if (hasSel()) {
    const a = s2x(S.sel[0]), b = s2x(S.sel[1]);
    g2.fillStyle = 'rgba(46,242,255,.16)';
    g2.fillRect(a, 0, b - a, H);
    g2.fillStyle = '#2ef2ff';
    g2.fillRect(a, 0, dpr, H); g2.fillRect(b - dpr, 0, dpr, H);
  }
  g2.fillStyle = 'rgba(255,255,255,.5)';
  g2.fillRect(s2x(S.cursor), 0, dpr, H);
  const pos = playPos();
  if (S.player) {
    g2.fillStyle = '#fff';
    g2.fillRect(s2x(pos), 0, 2 * dpr, H);
  }
  $('#time').textContent = `${fmtT(pos / S.sr)} / ${fmtT(len() / S.sr)}`;
}
function fmtT(t) {
  const m = Math.floor(t / 60), s = t - m * 60;
  return `${m}:${s.toFixed(3).padStart(6, '0')}`;
}

function setView(v0, v1) {
  const L = len(), span = clamp(v1 - v0, Math.min(L, 64), L);
  v0 = clamp(v0, 0, L - span);
  S.view = [v0, v0 + span];
  const sc = $('#scroll');
  sc.disabled = span >= L;
  sc.value = L > span ? Math.round((v0 / (L - span)) * 1000) : 0;
  renderPeaks();
}
function zoom(f, center) {
  const [v0, v1] = S.view;
  center ??= (v0 + v1) / 2;
  setView(center - (center - v0) * f, center + (v1 - center) * f);
}

let drag = null;
cv.addEventListener('pointerdown', e => {
  if (!S.ch) return;
  cv.setPointerCapture(e.pointerId);
  const x = e.offsetX * dpr, s = x2s(x);
  const anchor = e.shiftKey && hasSel() ? (Math.abs(s - S.sel[0]) < Math.abs(s - S.sel[1]) ? S.sel[1] : S.sel[0]) : s;
  drag = { x, anchor, moved: e.shiftKey };
  if (e.shiftKey) { S.sel = [Math.min(anchor, s), Math.max(anchor, s)]; updateSel(); }
});
cv.addEventListener('pointermove', e => {
  if (!drag) return;
  const x = e.offsetX * dpr;
  if (Math.abs(x - drag.x) > 3 * dpr) drag.moved = true;
  if (drag.moved) { const s = x2s(x); S.sel = [Math.min(drag.anchor, s), Math.max(drag.anchor, s)]; updateSel(); }
});
cv.addEventListener('pointerup', e => {
  if (!drag) return;
  if (!drag.moved) {
    S.sel = [0, 0];
    S.cursor = x2s(drag.x);
    if (S.player) play(S.cursor);
  } else {
    S.cursor = S.sel[0];
    if (S.player && S.loop) play(S.sel[0]);
  }
  drag = null;
  updateSel();
});
cv.addEventListener('wheel', e => {
  if (!S.ch) return;
  e.preventDefault();
  const span = S.view[1] - S.view[0];
  if (e.shiftKey || Math.abs(e.deltaX) > Math.abs(e.deltaY)) {
    const d = (e.shiftKey ? e.deltaY : e.deltaX) || e.deltaY;
    setView(S.view[0] + (d / 500) * span, S.view[1] + (d / 500) * span);
  } else zoom(e.deltaY > 0 ? 1.25 : 0.8, x2s(e.offsetX * dpr));
}, { passive: false });
$('#scroll').addEventListener('input', e => {
  const span = S.view[1] - S.view[0], v0 = (e.target.value / 1000) * (len() - span);
  setView(v0, v0 + span);
});

function updateSel() {
  const el = $('#selInfo');
  if (hasSel()) {
    const [a, b] = S.sel;
    el.textContent = `${fmtT(a / S.sr)} → ${fmtT(b / S.sr)}  (${((b - a) / S.sr).toFixed(3)} s)`;
    el.classList.remove('muted');
  } else {
    el.textContent = 'nessuna (gli effetti agiscono su tutto il file)';
    el.classList.add('muted');
  }
  ['#sCrop', '#sDel', '#sSil', '#sCopy'].forEach(s => ($(s).disabled = !hasSel()));
  $('#sPaste').disabled = !S.clip;
}

function changed() {
  S.abuf = null;
  const L = len();
  S.sel = [clamp(S.sel[0], 0, L), clamp(S.sel[1], 0, L)];
  S.cursor = clamp(S.cursor, 0, L);
  const [v0, v1] = S.view;
  if (v1 > L || v1 - v0 >= L || (v0 === 0 && v1 >= S._lastLen)) setView(0, L);
  else setView(v0, v1);
  S._lastLen = L;
  const ch = S.ch.length;
  $('#fname').textContent = S.name;
  $('#finfo').textContent = `${(L / S.sr).toFixed(2)} s · ${S.sr} Hz · ${ch === 1 ? 'mono' : ch === 2 ? 'stereo' : ch + ' canali'}`;
  updateSel();
  updateTransport();
}

/* ------------------------------------------------------- OPERAZIONI EDIT */
function editOp(label, fn) {
  if (!S.ch) return;
  const wasPlaying = !!S.player;
  stopSource();
  pushUndo(label);
  fn();
  changed();
  if (wasPlaying) play(S.cursor);
  toast('✓ ' + label);
}
function undo() {
  if (!S.undo.length) return;
  stopSource();
  const u = S.undo.pop();
  S.redo.push({ ch: S.ch, sel: S.sel.slice(), label: u.label });
  S.ch = u.ch; S.sel = u.sel;
  changed();
  toast('↶ Annullato: ' + u.label);
}
function redo() {
  if (!S.redo.length) return;
  stopSource();
  const r = S.redo.pop();
  S.undo.push({ ch: S.ch, sel: S.sel.slice(), label: r.label });
  S.ch = r.ch; S.sel = r.sel;
  changed();
  toast('↷ Ripetuto: ' + r.label);
}

/* ------------------------------------------------------------ ESPORTAZIONE */
function encodeWav(ch, sr, fmt) {
  const nc = ch.length, n = ch[0].length;
  const bps = { u8: 1, s16: 2, s24: 3, f32: 4 }[fmt];
  const dataLen = n * nc * bps, buf = new ArrayBuffer(44 + dataLen), v = new DataView(buf);
  const str = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  str(0, 'RIFF'); v.setUint32(4, 36 + dataLen, true); str(8, 'WAVE');
  str(12, 'fmt '); v.setUint32(16, 16, true); v.setUint16(20, fmt === 'f32' ? 3 : 1, true);
  v.setUint16(22, nc, true); v.setUint32(24, sr, true); v.setUint32(28, sr * nc * bps, true);
  v.setUint16(32, nc * bps, true); v.setUint16(34, bps * 8, true);
  str(36, 'data'); v.setUint32(40, dataLen, true);
  let o = 44;
  for (let i = 0; i < n; i++) {
    for (let c = 0; c < nc; c++) {
      const x = clamp(ch[c][i], -1, 1);
      switch (fmt) {
        case 'u8': v.setUint8(o, Math.round(x * 127.5 + 127.5)); break;
        case 's16': v.setInt16(o, x < 0 ? x * 32768 : x * 32767, true); break;
        case 's24': { const s = Math.round(x < 0 ? x * 8388608 : x * 8388607); v.setUint8(o, s & 255); v.setUint8(o + 1, (s >> 8) & 255); v.setUint8(o + 2, (s >> 16) & 255); break; }
        case 'f32': v.setFloat32(o, x, true); break;
      }
      o += bps;
    }
  }
  return new Blob([buf], { type: 'audio/wav' });
}
function exportWav() {
  if (!S.ch) return;
  const [a, b] = $('#outSel').checked && hasSel() ? S.sel : [0, len()];
  let ch = S.ch.map(c => c.slice(a, b));
  if ($('#outNorm').checked) ch = EFFECTS.find(e => e.id === 'normalize').fn(ch, { peak: -0.3 });
  const blob = encodeWav(ch, S.sr, $('#outFmt').value);
  const name = ($('#outName').value.trim() || 'mosh').replace(/[\\/:*?"<>|]/g, '_') + '.wav';
  const url = URL.createObjectURL(blob);
  const el = document.createElement('a');
  el.href = url; el.download = name;
  document.body.appendChild(el); el.click(); el.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
  toast(`⬇ ${name} (${(blob.size / 1048576).toFixed(1)} MB)`);
}

/* ------------------------------------------------------------------ TOAST */
let toastT;
function toast(msg, err = false) {
  const t = $('#toast');
  t.textContent = msg;
  t.classList.toggle('err', err);
  t.classList.add('on');
  clearTimeout(toastT);
  toastT = setTimeout(() => t.classList.remove('on'), err ? 4000 : 2200);
}

/* ----------------------------------------------------------------- SCHEDE */
const currentTab = () => document.body.dataset.tab || 'editor';
function showTab(tab) {
  document.body.dataset.tab = tab;
  document.querySelectorAll('#nav button').forEach(b => b.classList.toggle('on', b.dataset.tab === tab));
  document.querySelectorAll('[data-panel]').forEach(el => el.classList.toggle('tabhide', el.dataset.panel !== tab));
  if (tab === 'editor' && S.ch) resize();
  document.dispatchEvent(new CustomEvent('tabchange', { detail: tab }));
}
/* Ferma gli altri lettori quando ne parte uno */
function stopOthers(who) {
  if (who !== 'editor' && S.player) pause();
  if (who !== 'mt' && typeof mtStop === 'function') mtStop();
  if (who !== 'preview' && typeof previewStop === 'function') previewStop();
}

/* --------------------------------------------------------- COLLEGAMENTI UI */
function init() {
  buildFx();
  document.querySelectorAll('#nav button').forEach(b => (b.onclick = () => showTab(b.dataset.tab)));
  showTab('editor');
  const fileIn = $('#file'), drop = $('#drop');
  $('#pick').onclick = () => fileIn.click();
  fileIn.onchange = async () => { const f = fileIn.files[0]; if (f) await loadData(await f.arrayBuffer(), f.name); fileIn.value = ''; };
  ['dragenter', 'dragover'].forEach(ev => document.addEventListener(ev, e => { e.preventDefault(); drop.classList.add('over'); }));
  ['dragleave', 'drop'].forEach(ev => document.addEventListener(ev, e => { e.preventDefault(); if (ev === 'drop' || !e.relatedTarget) drop.classList.remove('over'); }));
  document.addEventListener('drop', async e => {
    if (currentTab() === 'mt') return; // la multitraccia gestisce i propri drop
    const f = e.dataTransfer.files[0];
    if (f) { showTab('editor'); await loadData(await f.arrayBuffer(), f.name); }
  });
  $('#rawMode').onchange = e => $('#rawOpts').classList.toggle('on', e.target.checked);

  $('#btnPlay').onclick = () => (S.player ? pause() : play());
  $('#btnStop').onclick = () => { stop(); };
  $('#btnLoop').onclick = () => { S.loop = !S.loop; if (S.player) play(Math.round(playPos())); updateTransport(); };
  $('#zIn').onclick = () => zoom(0.5);
  $('#zOut').onclick = () => zoom(2);
  $('#zFit').onclick = () => setView(0, len());
  $('#zSel').onclick = () => { if (hasSel()) { const pad = (S.sel[1] - S.sel[0]) * 0.05; setView(S.sel[0] - pad, S.sel[1] + pad); } };
  $('#btnUndo').onclick = undo;
  $('#btnRedo').onclick = redo;

  $('#sAll').onclick = () => { S.sel = [0, len()]; updateSel(); };
  $('#sNone').onclick = () => { S.sel = [0, 0]; updateSel(); };
  $('#sCrop').onclick = () => hasSel() && editOp('Ritaglia', () => { const [a, b] = S.sel; S.ch = S.ch.map(c => c.slice(a, b)); S.sel = [0, 0]; S.cursor = 0; S.view = [0, len()]; });
  $('#sDel').onclick = () => hasSel() && editOp('Elimina', () => { const [a, b] = S.sel; splice(a, b, S.ch.map(() => new Float32Array(0)), false); S.sel = [0, 0]; S.cursor = a; });
  $('#sSil').onclick = () => hasSel() && editOp('Silenzio', () => { const [a, b] = S.sel; splice(a, b, S.ch.map(() => new Float32Array(b - a))); });
  $('#sCopy').onclick = () => { if (hasSel()) { S.clip = S.ch.map(c => c.slice(S.sel[0], S.sel[1])); updateSel(); toast('Copiato'); } };
  $('#sPaste').onclick = () => {
    if (!S.clip) return;
    editOp('Incolla', () => {
      const [a, b] = hasSel() ? S.sel : [S.cursor, S.cursor];
      const clip = S.ch.map((_, i) => S.clip[Math.min(i, S.clip.length - 1)].slice());
      splice(a, b, clip, false);
      S.sel = [a, a + clip[0].length];
    });
  };
  $('#btnRandom').onclick = randomMosh;
  $('#btnExport').onclick = exportWav;

  document.addEventListener('keydown', e => {
    if (currentTab() !== 'editor') return;
    if (!S.ch || e.target.matches('input[type=text], input[type=number], select, textarea')) return;
    const mod = e.ctrlKey || e.metaKey;
    if (e.code === 'Space') { e.preventDefault(); S.player ? pause() : play(); }
    else if (mod && e.key.toLowerCase() === 'z') { e.preventDefault(); e.shiftKey ? redo() : undo(); }
    else if (mod && e.key.toLowerCase() === 'y') { e.preventDefault(); redo(); }
    else if (mod && e.key.toLowerCase() === 'a') { e.preventDefault(); S.sel = [0, len()]; updateSel(); }
    else if (mod && e.key.toLowerCase() === 'c') $('#sCopy').click();
    else if (mod && e.key.toLowerCase() === 'v') $('#sPaste').click();
    else if (e.key === 'Delete' || e.key === 'Backspace') { if (hasSel()) { e.preventDefault(); $('#sDel').click(); } }
    else if (e.key.toLowerCase() === 'l' && !mod) $('#btnLoop').click();
    else if (e.key === 'Escape') { S.sel = [0, 0]; updateSel(); }
  });
  window.addEventListener('resize', () => S.ch && resize());

  updateTransport();
  requestAnimationFrame(draw);
  loadLibrary();
}
init();

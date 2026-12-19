'use strict';
/* DSP condiviso tra pagina e Web Worker (nessun accesso al DOM).
   Espone un unico oggetto globale: DSP. */
const DSP = (() => {
  const clampN = (v, a, b) => (v < a ? a : v > b ? b : v);
  const TAU = Math.PI * 2;

  /* FFT complessa radix-2 in place */
  function fft(re, im, inv) {
    const n = re.length;
    for (let i = 1, j = 0; i < n; i++) {
      let bit = n >> 1;
      for (; j & bit; bit >>= 1) j ^= bit;
      j ^= bit;
      if (i < j) {
        let t = re[i]; re[i] = re[j]; re[j] = t;
        t = im[i]; im[i] = im[j]; im[j] = t;
      }
    }
    for (let size = 2; size <= n; size <<= 1) {
      const half = size >> 1, ang = ((inv ? 2 : -2) * Math.PI) / size;
      const wr = Math.cos(ang), wi = Math.sin(ang);
      for (let i = 0; i < n; i += size) {
        let cr = 1, ci = 0;
        for (let j = 0; j < half; j++) {
          const a = i + j, b = a + half;
          const tr = re[b] * cr - im[b] * ci, ti = re[b] * ci + im[b] * cr;
          re[b] = re[a] - tr; im[b] = im[a] - ti;
          re[a] += tr; im[a] += ti;
          const t = cr * wr - ci * wi;
          ci = cr * wi + ci * wr;
          cr = t;
        }
      }
    }
    if (inv) for (let i = 0; i < n; i++) { re[i] /= n; im[i] /= n; }
  }

  /* Finestra sqrt-Hann periodica: analisi x sintesi = Hann, somma 2 con hop N/4 */
  function sqrtHann(N) {
    const w = new Float32Array(N);
    for (let i = 0; i < N; i++) w[i] = Math.sqrt(0.5 - 0.5 * Math.cos((TAU * i) / N));
    return w;
  }

  function median(buf, n) {
    for (let i = 1; i < n; i++) {
      const v = buf[i];
      let j = i - 1;
      while (j >= 0 && buf[j] > v) { buf[j + 1] = buf[j]; j--; }
      buf[j + 1] = v;
    }
    return n & 1 ? buf[n >> 1] : 0.5 * (buf[(n >> 1) - 1] + buf[n >> 1]);
  }

  function toI16(a) {
    const o = new Int16Array(a.length);
    for (let i = 0; i < a.length; i++) { const v = clampN(a[i], -1, 1); o[i] = v < 0 ? v * 32768 : v * 32767; }
    return o;
  }
  function clean(a) { for (let i = 0; i < a.length; i++) if (!Number.isFinite(a[i])) a[i] = 0; return a; }

  /* =====================================================================
     STEM SPLITTER (DSP, senza AI)
     - HPSS (Fitzgerald): mediana nel tempo = armonico, mediana in frequenza = percussivo
     - Analisi stereo: similarità L/R per isolare ciò che è al centro (di solito la voce)
     - Pesi in frequenza per il basso
     Le maschere sommano a 1, quindi la somma degli stem ricostruisce l'originale.
     ===================================================================== */
  const STEM_NAMES = {
    four: ['Batteria', 'Basso', 'Voce', 'Altro'],
    two: ['Voce', 'Strumentale'],
    hpss: ['Armonico', 'Percussivo'],
    bands: ['Bassi', 'Medi', 'Alti'],
    midside: ['Mid (centro)', 'Side (lati)'],
  };

  function stemSplit(ch, sr, o, prog = () => {}) {
    o = Object.assign({ mode: 'four', bass: 160, focus: 6, hard: 2, vlo: 150, vhi: 9000, high: 4000, hk: 8, pk: 8 }, o);
    const n = ch[0].length, stereo = ch.length >= 2;
    const L = ch[0], R = stereo ? ch[1] : ch[0];
    const names = STEM_NAMES[o.mode];
    if (!names) throw new Error('Modalità sconosciuta');

    if (o.mode === 'midside') {
      if (!stereo) throw new Error('Mid/Side richiede un audio stereo');
      const mid = new Float32Array(n), side = new Float32Array(n), sneg = new Float32Array(n);
      for (let i = 0; i < n; i++) { mid[i] = (L[i] + R[i]) / 2; side[i] = (L[i] - R[i]) / 2; sneg[i] = -side[i]; }
      prog(1);
      return [{ name: names[0], ch: [mid, mid.slice()] }, { name: names[1], ch: [side, sneg] }];
    }

    const N = 2048, hop = N / 4, B = N / 2 + 1, win = sqrtHann(N);
    const frames = Math.ceil((n + N - hop) / hop);
    if (frames * B > 70e6) throw new Error('Audio troppo lungo per la separazione (max ~10 minuti): seleziona una parte');
    const M = new Float32Array(frames * B);
    const re = new Float32Array(N), im = new Float32Array(N);
    const posOf = f => f * hop - (N - hop);
    // L nella parte reale, R nella parte immaginaria: una sola FFT per entrambi i canali
    const load = pos => {
      for (let i = 0; i < N; i++) {
        const k = pos + i, ok = k >= 0 && k < n;
        re[i] = ok ? L[k] * win[i] : 0;
        im[i] = ok ? R[k] * win[i] : 0;
      }
      fft(re, im, false);
    };

    // Passo 1: spettrogramma di ampiezza
    for (let f = 0; f < frames; f++) {
      load(posOf(f));
      const base = f * B;
      for (let k = 0; k < B; k++) {
        const nk = (N - k) % N;
        const lr = (re[k] + re[nk]) / 2, li = (im[k] - im[nk]) / 2;
        const rr = (im[k] + im[nk]) / 2, ri = (re[nk] - re[k]) / 2;
        M[base + k] = 0.5 * (Math.hypot(lr, li) + Math.hypot(rr, ri));
      }
      if ((f & 255) === 0) prog((0.35 * f) / frames);
    }

    // Pesi in frequenza
    const binHz = sr / N;
    const lowW = new Float32Array(B), vW = new Float32Array(B), hiW = new Float32Array(B);
    for (let k = 0; k < B; k++) {
      const fz = Math.max(1e-3, k * binHz);
      lowW[k] = 1 / (1 + Math.pow(fz / o.bass, 6));
      vW[k] = (1 - 1 / (1 + Math.pow(fz / o.vlo, 4))) * (1 / (1 + Math.pow(fz / o.vhi, 4)));
      hiW[k] = 1 / (1 + Math.pow(o.high / fz, 6));
    }

    const ns = names.length;
    const acc = Array.from({ length: ns - 1 }, () => [new Float32Array(n + 2 * N), new Float32Array(n + 2 * N)]);
    const masks = Array.from({ length: ns - 1 }, () => new Float32Array(B));
    const tmp = new Float32Array(80);
    const zr = new Float32Array(N), zi = new Float32Array(N);
    const hk = Math.min(30, o.hk | 0), pk = Math.min(30, o.pk | 0), p = o.hard;

    // Passo 2: maschere e risintesi
    for (let f = 0; f < frames; f++) {
      const pos = posOf(f);
      load(pos);
      const base = f * B;
      for (let k = 0; k < B; k++) {
        let c = 0;
        for (let j = -hk; j <= hk; j++) { const g = f + j; if (g >= 0 && g < frames) tmp[c++] = M[g * B + k]; }
        const Hm = median(tmp, c);
        c = 0;
        for (let j = -pk; j <= pk; j++) { const q = k + j; if (q >= 0 && q < B) tmp[c++] = M[base + q]; }
        const Pm = median(tmp, c);
        const hp = Math.pow(Hm, p), pp = Math.pow(Pm, p);
        const mH = hp + pp > 1e-30 ? hp / (hp + pp) : 0.5, mP = 1 - mH;

        let V = 0;
        if (o.mode === 'four' || o.mode === 'two') {
          if (stereo) {
            const nk = (N - k) % N;
            const lr = (re[k] + re[nk]) / 2, li = (im[k] - im[nk]) / 2;
            const rr = (im[k] + im[nk]) / 2, ri = (re[nk] - re[k]) / 2;
            const den = lr * lr + li * li + rr * rr + ri * ri;
            const cen = den > 1e-30 ? Math.pow(Math.max(0, (2 * (lr * rr + li * ri)) / den), o.focus) : 0;
            V = mH * (1 - lowW[k]) * vW[k] * cen;
          } else {
            // mono: componente "residua" (né chiaramente armonica né percussiva)
            const r = 1 - Math.abs(mH - mP);
            V = (1 - lowW[k]) * vW[k] * r * r;
          }
        }
        switch (o.mode) {
          case 'four':
            if (stereo) { masks[0][k] = mP; masks[1][k] = mH * lowW[k]; masks[2][k] = V; }
            else { masks[0][k] = mP * (1 - V); masks[1][k] = mH * lowW[k] * (1 - V); masks[2][k] = V; }
            break;
          case 'two': masks[0][k] = V; break;
          case 'hpss': masks[0][k] = mH; break;
          case 'bands': {
            let lo = lowW[k], hi = hiW[k];
            const s = lo + hi;
            if (s > 1) { lo /= s; hi /= s; }
            masks[0][k] = lo; masks[1][k] = 1 - lo - hi;
            break;
          }
        }
      }
      for (let s = 0; s < ns - 1; s++) {
        const m = masks[s];
        for (let k = 0; k < B; k++) {
          zr[k] = re[k] * m[k]; zi[k] = im[k] * m[k];
          if (k > 0 && k < N / 2) { zr[N - k] = re[N - k] * m[k]; zi[N - k] = im[N - k] * m[k]; }
        }
        fft(zr, zi, true);
        const [aL, aR] = acc[s];
        for (let i = 0; i < N; i++) {
          const idx = pos + i + N, w = win[i] * 0.5;
          aL[idx] += zr[i] * w; aR[idx] += zi[i] * w;
        }
      }
      if ((f & 127) === 0) prog(0.35 + (0.65 * f) / frames);
    }

    const out = [];
    const resL = Float32Array.from(L), resR = Float32Array.from(R);
    for (let s = 0; s < ns - 1; s++) {
      const sl = clean(acc[s][0].slice(N, N + n)), srr = clean(acc[s][1].slice(N, N + n));
      for (let i = 0; i < n; i++) { resL[i] -= sl[i]; resR[i] -= srr[i]; }
      out.push({ name: names[s], ch: stereo ? [sl, srr] : [sl] });
    }
    out.push({ name: names[ns - 1], ch: stereo ? [resL, resR] : [resL] });
    prog(1);
    return out;
  }

  /* =====================================================================
     CROSS-MOSH tra due sorgenti A e B (stessa lunghezza, stessi canali)
     ===================================================================== */
  function crossMosh(A, B, sr, o, prog = () => {}) {
    const nc = A.length;
    let out;
    switch (o.mode) {
      case 'splice': out = A.map((a, c) => splice(a, B[c], sr, o, c)); break;
      case 'bitwise': out = A.map((a, c) => bitwise(a, B[c], o)); break;
      case 'sidechain': out = sidechain(A, B, sr, o); break;
      default: out = A.map((a, c) => spectralX(a, B[c], sr, o, p => prog((c + p) / nc)));
    }
    prog(1);
    return out.map(clean);
  }

  let spliceSeq = null;
  function splice(a, b, sr, o, c) {
    const n = a.length, size = Math.max(8, Math.round((o.chunk * sr) / 1000)), f = Math.min(size >> 2, Math.round((o.fade * sr) / 1000));
    const nb = Math.ceil(n / size);
    if (c === 0) { // stessa sequenza per tutti i canali
      spliceSeq = new Uint8Array(nb);
      for (let i = 0; i < nb; i++) spliceSeq[i] = o.pattern === 'alt' ? i & 1 : o.pattern === 'euclid' ? (Math.floor(((i + 1) * o.prob) / 100) - Math.floor((i * o.prob) / 100)) : Math.random() < o.prob / 100 ? 1 : 0;
    }
    const out = new Float32Array(n);
    for (let bk = 0; bk < nb; bk++) {
      const s = bk * size, e = Math.min(n, s + size), src = spliceSeq[bk] ? b : a;
      const prev = bk > 0 ? spliceSeq[bk - 1] : spliceSeq[bk], next = bk < nb - 1 ? spliceSeq[bk + 1] : spliceSeq[bk];
      for (let i = s; i < e; i++) {
        let g = 1;
        if (f > 0) {
          if (prev !== spliceSeq[bk] && i - s < f) g = (i - s) / f;
          if (next !== spliceSeq[bk] && e - 1 - i < f) g = Math.min(g, (e - 1 - i) / f);
        }
        out[i] = src[i] * g;
      }
    }
    return out;
  }

  function bitwise(a, b, o) {
    const ia = toI16(a), ib = toI16(b), m = o.mix / 100, out = new Float32Array(a.length);
    for (let i = 0; i < a.length; i++) {
      const x = ia[i], y = ib[i];
      let v;
      switch (o.op) {
        case 'xor': v = x ^ y; break;
        case 'and': v = x & y; break;
        case 'or': v = x | y; break;
        case 'add': v = x + y; break;
        case 'hilo': v = (x & 0xff00) | (y & 0x00ff); break;
        case 'lohi': v = ((x & 0x00ff) << 8) | ((y >> 8) & 0xff); break;
      }
      v = (v << 16) >> 16; // overflow a 16 bit
      out[i] = a[i] * (1 - m) + (v / 32768) * m;
    }
    return out;
  }

  function envelope(chs, sr, attMs, relMs) {
    const n = chs[0].length, env = new Float32Array(n);
    const att = 1 - Math.exp(-1 / Math.max(1, (attMs * sr) / 1000)), rel = 1 - Math.exp(-1 / Math.max(1, (relMs * sr) / 1000));
    let e = 0;
    for (let i = 0; i < n; i++) {
      let x = 0;
      for (const c of chs) x = Math.max(x, Math.abs(c[i]));
      e += (x > e ? att : rel) * (x - e);
      env[i] = e;
    }
    return env;
  }
  function sidechain(A, B, sr, o) {
    const eB = envelope(B, sr, o.attack, o.release);
    let pk = 0;
    for (let i = 0; i < eB.length; i++) pk = Math.max(pk, eB[i]);
    const d = o.depth / 100, nB = pk > 0 ? 1 / pk : 0;
    const eA = o.type === 'follow' ? envelope(A, sr, o.attack, o.release) : null;
    return A.map(a => {
      const out = new Float32Array(a.length);
      for (let i = 0; i < a.length; i++) {
        const e = eB[i] * nB;
        let g;
        if (o.type === 'duck') g = 1 - d * e;
        else if (o.type === 'gate') g = 1 - d + d * Math.min(1, e * e * 4);
        else g = (1 - d) + d * Math.min(10, eB[i] / (eA[i] + 1e-3));
        out[i] = a[i] * g;
      }
      return out;
    });
  }

  /* Modalità spettrali: P-frame, GOP, cross-synthesis, vocoder */
  function spectralX(a, b, sr, o, prog) {
    const N = +o.fft || 2048, hop = N / 4, H = N / 2, win = sqrtHann(N), n = a.length;
    const frames = Math.ceil((n + N - hop) / hop);
    const ar = new Float32Array(N), ai = new Float32Array(N), br = new Float32Array(N), bi = new Float32Array(N);
    const out = new Float32Array(n + 2 * N);
    const mA = new Float32Array(H + 1), pA = new Float32Array(H + 1), mB = new Float32Array(H + 1), pB = new Float32Array(H + 1);
    const pmB = new Float32Array(H + 1), ppB = new Float32Array(H + 1);
    const sM = new Float32Array(H + 1), sP = new Float64Array(H + 1);
    const dM = new Float32Array(H + 1), dP = new Float32Array(H + 1);
    const oM = new Float32Array(H + 1), oP = new Float32Array(H + 1);
    const eA = new Float32Array(H + 1), eB = new Float32Array(H + 1);
    const eps = 1e-4 * N;
    const strength = (o.strength ?? 100) / 100;
    const dup = Math.max(1, o.dup | 0 || 1);
    const gopF = Math.max(1, Math.round(((o.gop || 1000) * sr) / 1000 / hop));
    const cutS = (o.cut || 0) * sr;
    const r = clampN((o.refresh || 0) / 100, 0, 0.999), alpha = r > 0 ? 1 - Math.pow(1 - r, hop / sr) : 0;
    const smooth = (src, dst, w) => {
      let s = 0;
      const pre = new Float64Array(H + 2);
      for (let k = 0; k <= H; k++) { s += src[k]; pre[k + 1] = s; }
      for (let k = 0; k <= H; k++) { const lo = Math.max(0, k - w), hi = Math.min(H, k + w); dst[k] = (pre[hi + 1] - pre[lo]) / (hi - lo + 1); }
    };
    let pIndex = 0; // contatore dei P-frame dall'ultimo I-frame

    for (let f = 0; f < frames; f++) {
      const pos = f * hop - (N - hop);
      for (let i = 0; i < N; i++) {
        const k = pos + i, ok = k >= 0 && k < n;
        ar[i] = ok ? a[k] * win[i] : 0; ai[i] = 0;
        br[i] = ok ? b[k] * win[i] : 0; bi[i] = 0;
      }
      fft(ar, ai, false);
      fft(br, bi, false);
      let EA = 0, EB = 0;
      for (let k = 0; k <= H; k++) {
        mA[k] = Math.hypot(ar[k], ai[k]); pA[k] = Math.atan2(ai[k], ar[k]);
        mB[k] = Math.hypot(br[k], bi[k]); pB[k] = Math.atan2(bi[k], br[k]);
        EA += mA[k] * mA[k]; EB += mB[k] * mB[k];
      }

      switch (o.mode) {
        case 'pframe':
        case 'gop': {
          const iframe = f === 0 || (o.mode === 'gop' ? f % gopF === 0 : pos + H < cutS);
          if (iframe) {
            sM.set(mA);
            for (let k = 0; k <= H; k++) sP[k] = pA[k];
            pIndex = 0;
          } else {
            // il "vettore di movimento" di B: variazione di ampiezza e di fase tra due frame
            if (pIndex % dup === 0) {
              for (let k = 0; k <= H; k++) {
                dM[k] = Math.pow(clampN((mB[k] + eps) / (pmB[k] + eps), 0.125, 8), strength);
                dP[k] = pB[k] - ppB[k];
              }
            }
            pIndex++;
            let ES = 0;
            for (let k = 0; k <= H; k++) {
              let m = sM[k] * dM[k];
              if (alpha > 0) m = m * (1 - alpha) + mB[k] * alpha;
              sM[k] = Math.max(m, 1e-7);
              sP[k] = (sP[k] + dP[k]) % TAU;
              ES += sM[k] * sM[k];
            }
            let g = 1;
            if (o.energy === 'B') g = ES > 1e-20 ? Math.sqrt(EB / ES) : 0;
            else if (o.energy === 'A') g = ES > 1e-20 ? Math.sqrt(EA / ES) : 0;
            else { const cap = 4 * Math.max(EA, EB, 1e-6); if (ES > cap) g = Math.sqrt(cap / ES); }
            g = Math.min(g, 1e4);
            if (g !== 1) for (let k = 0; k <= H; k++) sM[k] = Math.max(sM[k] * g, 1e-7);
          }
          oM.set(sM);
          for (let k = 0; k <= H; k++) oP[k] = sP[k];
          break;
        }
        case 'cross': {
          const x = o.ramp === 'ab' ? f / Math.max(1, frames - 1) : (o.amount ?? 70) / 100;
          for (let k = 0; k <= H; k++) {
            oM[k] = Math.pow(mA[k] + 1e-9, 1 - x) * Math.pow(mB[k] + 1e-9, x);
            oP[k] = o.phase === 'B' ? pB[k] : pA[k];
          }
          break;
        }
        case 'vocoder': {
          const w = Math.max(1, o.bands | 0), m = (o.amount ?? 100) / 100;
          smooth(mA, eA, w); smooth(mB, eB, w);
          for (let k = 0; k <= H; k++) {
            const v = mA[k] * Math.min(100, eB[k] / (eA[k] + eps * 0.01));
            oM[k] = mA[k] * (1 - m) + v * m;
            oP[k] = pA[k];
          }
          break;
        }
        default: throw new Error('Modalità sconosciuta: ' + o.mode);
      }
      pmB.set(mB); ppB.set(pB);

      for (let k = 0; k <= H; k++) { ar[k] = oM[k] * Math.cos(oP[k]); ai[k] = oM[k] * Math.sin(oP[k]); }
      ai[0] = 0; ai[H] = 0;
      for (let k = 1; k < H; k++) { ar[N - k] = ar[k]; ai[N - k] = -ai[k]; }
      fft(ar, ai, true);
      for (let i = 0; i < N; i++) out[pos + i + N] += ar[i] * win[i] * 0.5;
      if ((f & 127) === 0) prog(f / frames);
    }
    return out.slice(N, N + n);
  }

  return { fft, sqrtHann, stemSplit, crossMosh, STEM_NAMES };
})();
if (typeof self !== 'undefined') self.DSP = DSP;

'use strict';
/* Esegue i calcoli pesanti (stem, cross-mosh) fuori dal thread della pagina. */
importScripts('dsp.js');

self.onmessage = e => {
  const { id, type, args } = e.data;
  try {
    let last = 0;
    const prog = p => {
      const now = Date.now();
      if (now - last > 100) { last = now; self.postMessage({ id, progress: p }); }
    };
    const result = DSP[type](...args, prog);
    const transfer = new Set();
    const collect = v => {
      if (v instanceof Float32Array) transfer.add(v.buffer);
      else if (Array.isArray(v)) v.forEach(collect);
      else if (v && typeof v === 'object') Object.values(v).forEach(collect);
    };
    collect(result);
    self.postMessage({ id, result }, [...transfer]);
  } catch (err) {
    self.postMessage({ id, error: err.message || String(err) });
  }
};

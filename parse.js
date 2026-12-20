/* Lector de plantillas de papercraft (formato Paperking): piezas, pestañas numeradas y tipo de doblez.
   Todo se calcula en el dispositivo con PDF.js; no se guarda ni se envía nada. */
(function () {
  'use strict';
  const S = 2; // escala de análisis
  const LABEL_RE = /^(\d{1,2}([A-Z]{1,2}(-[RL])?)?|[A-Z])$/;
  const NUM_RE = /^\d{1,4}$/;

  function mul(a, b) { return pdfjsLib.Util.transform(a, b); }

  // Prefiltro rápido: ¿esta página parece una hoja de piezas?
  async function quickScan(page) {
    const tc = await page.getTextContent();
    let labels = 0, nums = 0;
    for (const it of tc.items) {
      const s = (it.str || '').trim(); if (!s) continue;
      const size = Math.hypot(it.transform[2], it.transform[3]);
      if (size >= 11 && LABEL_RE.test(s)) labels++;
      else if (size <= 9 && NUM_RE.test(s)) nums++;
    }
    return labels >= 1 && nums >= 8;
  }

  // Componentes conexos de las zonas "blancas" (cada pieza es una; el fondo es la que toca el borde)
  function components(wall, W, H) {
    const cc = new Int32Array(W * H); const q = new Int32Array(W * H); const sizes = [0];
    let n = 0;
    for (let s0 = 0; s0 < W * H; s0++) {
      if (wall[s0] || cc[s0]) continue;
      n++; let h = 0, t = 0; q[t++] = s0; cc[s0] = n; let area = 0;
      while (h < t) {
        const p = q[h++]; const x = p % W; area++;
        if (x > 0 && !wall[p - 1] && !cc[p - 1]) { cc[p - 1] = n; q[t++] = p - 1; }
        if (x < W - 1 && !wall[p + 1] && !cc[p + 1]) { cc[p + 1] = n; q[t++] = p + 1; }
        if (p >= W && !wall[p - W] && !cc[p - W]) { cc[p - W] = n; q[t++] = p - W; }
        if (p < W * H - W && !wall[p + W] && !cc[p + W]) { cc[p + W] = n; q[t++] = p + W; }
      }
      sizes.push(area);
    }
    // fondo = componente más grande que toca el borde de la hoja
    let bg = 0, bgSize = 0;
    const edge = (p) => { const c = cc[p]; if (c && sizes[c] > bgSize) { bg = c; bgSize = sizes[c]; } };
    for (let x = 0; x < W; x += 3) { edge(x); edge((H - 1) * W + x); }
    for (let y = 0; y < H; y += 3) { edge(y * W); edge(y * W + W - 1); }
    return { cc, sizes, bg };
  }
  // Cada etiqueta toma el componente más cercano a su centro (sin contar fondo ni líneas)
  function pickComponents(C, W, H, labels) {
    labels.forEach((l) => {
      l.comp = 0;
      const R = Math.max(14, Math.round(l.w / 2 + l.size * S));
      for (let r = 0; r <= R && !l.comp; r += 2) {
        for (let k = 0; k < (r ? 24 : 1) && !l.comp; k++) {
          const ang = (k / 24) * Math.PI * 2;
          const x = Math.round(l.x + Math.cos(ang) * r), y = Math.round(l.y + Math.sin(ang) * r);
          if (x < 0 || y < 0 || x >= W || y >= H) continue;
          const c = C.cc[y * W + x]; if (c && c !== C.bg && C.sizes[c] > 1500) l.comp = c;
        }
      }
    });
  }
  function compBBoxes(C, W, H, comps) {
    const bb = new Map(); comps.forEach((c) => c && bb.set(c, { minx: W, miny: H, maxx: 0, maxy: 0, area: C.sizes[c] }));
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const b = bb.get(C.cc[y * W + x]); if (!b) continue;
      if (x < b.minx) b.minx = x; if (x > b.maxx) b.maxx = x; if (y < b.miny) b.miny = y; if (y > b.maxy) b.maxy = y;
    }
    return bb;
  }
  function dilate(wall, W, H) {
    const out = new Uint8Array(wall);
    for (let y = 1; y < H - 1; y++) for (let x = 1; x < W - 1; x++) {
      const p = y * W + x;
      if (wall[p]) { out[p - 1] = 1; out[p + 1] = 1; out[p - W] = 1; out[p + W] = 1; }
    }
    return out;
  }

  async function analyzePage(pdf, pn) {
    const page = await pdf.getPage(pn);
    const vp = page.getViewport({ scale: S });
    const W = Math.round(vp.width), H = Math.round(vp.height);
    const canvas = document.createElement('canvas'); canvas.width = W; canvas.height = H;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, W, H);
    await page.render({ canvasContext: ctx, viewport: vp }).promise;
    const px = ctx.getImageData(0, 0, W, H).data;
    let wall = new Uint8Array(W * H);
    for (let i = 0, p = 0; p < W * H; i += 4, p++) wall[p] = (px[i] * 0.3 + px[i + 1] * 0.59 + px[i + 2] * 0.11) < 205 ? 1 : 0;

    // textos
    const tc = await page.getTextContent();
    const labels = [], nums = [];
    for (const it of tc.items) {
      const s = (it.str || '').trim(); if (!s) continue;
      const m = mul(vp.transform, it.transform);
      const size = Math.hypot(m[2], m[3]) / S;
      const len = Math.hypot(m[0], m[1]) || 1;
      const dx = m[0] / len, dy = m[1] / len;
      const w = (it.width || 0) * S;
      const ux = m[2] / Math.hypot(m[2], m[3]), uy = m[3] / Math.hypot(m[2], m[3]);
      const cx = m[4] + dx * w / 2 + ux * size * S * 0.35, cy = m[5] + dy * w / 2 + uy * size * S * 0.35;
      if (size >= 11 && LABEL_RE.test(s)) labels.push({ name: s, x: cx, y: cy, size, w });
      else if (size <= 9 && NUM_RE.test(s)) nums.push({ n: parseInt(s, 10), x: cx, y: cy, dx, dy });
    }

    // regiones: componente de cada etiqueta
    const C = components(wall, W, H);
    pickComponents(C, W, H, labels);
    const bbs = compBBoxes(C, W, H, labels.map((l) => l.comp));
    labels.forEach((l) => { l.bbox = bbs.get(l.comp) || { minx: 0, miny: 0, maxx: 0, maxy: 0, area: 0 }; l.area = l.bbox.area; });
    const labByComp = new Map(); labels.forEach((l) => { if (l.comp) { if (!labByComp.has(l.comp)) labByComp.set(l.comp, []); labByComp.get(l.comp).push(l); } });

    // líneas de doblez (trazos con guiones)
    const segs = [];
    try {
      const ol = await page.getOperatorList(); const O = pdfjsLib.OPS;
      let ctm = [1, 0, 0, 1, 0, 0], stack = [], dash = [];
      for (let i = 0; i < ol.fnArray.length; i++) {
        const fn = ol.fnArray[i], a = ol.argsArray[i];
        if (fn === O.save) stack.push({ ctm: ctm.slice(), dash });
        else if (fn === O.restore) { const s = stack.pop(); if (s) { ctm = s.ctm; dash = s.dash; } }
        else if (fn === O.transform) ctm = mul(ctm, a);
        else if (fn === O.setDash) dash = (a[0] || []).filter((v) => v > 0);
        else if (fn === O.constructPath && dash.length) {
          const kind = dash.length >= 4 ? 'montana' : 'valle';
          const M = mul(vp.transform, ctm); const cs = a[1]; let c = 0, cur = null;
          const P = (x, y) => [M[0] * x + M[2] * y + M[4], M[1] * x + M[3] * y + M[5]];
          for (const op of a[0]) {
            if (op === O.moveTo) { cur = P(cs[c], cs[c + 1]); c += 2; }
            else if (op === O.lineTo) { const p = P(cs[c], cs[c + 1]); c += 2; if (cur) segs.push({ a: cur, b: p, kind }); cur = p; }
            else if (op === O.curveTo) { cur = P(cs[c + 4], cs[c + 5]); c += 6; }
            else if (op === O.curveTo2 || op === O.curveTo3) { cur = P(cs[c + 2], cs[c + 3]); c += 4; }
            else if (op === O.rectangle) c += 4;
          }
        }
      }
    } catch (e) { /* sin dobleces */ }

    // números de pestaña -> pieza y doblez
    for (const nu of nums) {
      let comp = 0;
      for (let r = 0; r <= 90 && !comp; r += 2) {
        for (let k = 0; k < (r ? 16 : 1) && !comp; k++) {
          const ang = (k / 16) * Math.PI * 2;
          const x = Math.round(nu.x + Math.cos(ang) * r), y = Math.round(nu.y + Math.sin(ang) * r);
          if (x >= 0 && y >= 0 && x < W && y < H) { const c = C.cc[y * W + x]; if (c && c !== C.bg && labByComp.has(c)) comp = c; }
        }
      }
      let lab = null;
      if (comp) { const ls = labByComp.get(comp); lab = ls.reduce((a, l) => (!a || Math.hypot(l.x - nu.x, l.y - nu.y) < Math.hypot(a.x - nu.x, a.y - nu.y) ? l : a), null); }
      nu.lab = lab; nu.piece = lab ? lab.name : null;
      let best = null, bd = 1e9;
      for (const sg of segs) {
        const vx = sg.b[0] - sg.a[0], vy = sg.b[1] - sg.a[1], L = Math.hypot(vx, vy) || 1;
        if (Math.abs((vx * nu.dx + vy * nu.dy) / L) < 0.85) continue; // debe ir paralelo al texto
        let t = ((nu.x - sg.a[0]) * vx + (nu.y - sg.a[1]) * vy) / (L * L); t = Math.max(0, Math.min(1, t));
        const d = Math.hypot(nu.x - (sg.a[0] + vx * t), nu.y - (sg.a[1] + vy * t));
        if (d < bd) { bd = d; best = sg; }
      }
      nu.fold = best && bd < 40 ? best.kind : null; nu.fdist = bd;
    }
    return { pn, W, H, canvas, cc: C.cc, bg: C.bg, labels, nums, segs };
  }

  function pageColor(tc) {
    const t = tc.items.map((i) => i.str).join(' ').replace(/\s+/g, ' ');
    const m = t.match(/COLOR:\s*([A-ZÁÉÍÓÚÑ\/ ]+?)(?=\s+\d|\s+Copyright|$)/);
    return m ? m[1].trim() : '';
  }
  async function parseModel(pdf, onProgress) {
    const found = [];
    let stepsPage = 0;
    for (let pn = 1; pn <= pdf.numPages; pn++) {
      if (onProgress) onProgress(pn, pdf.numPages);
      const page = await pdf.getPage(pn);
      if (!stepsPage && pn <= 6) { const t = (await page.getTextContent()).items.map((i) => i.str).join(' '); if (/PASO\s*1\b/i.test(t) && /PASO\s*2\b/i.test(t)) stepsPage = pn; }
      if (!(await quickScan(page))) continue;
      const a = await analyzePage(pdf, pn);
      a.canvas.width = a.canvas.height = 0; a.cc = null;
      a.color = pageColor(await page.getTextContent());
      found.push(a);
    }
    // nombres repetidos (por ejemplo varias "S"): se numeran
    const count = {}; found.forEach((a) => a.labels.forEach((l) => { count[l.name] = (count[l.name] || 0) + 1; }));
    const used = {};
    found.forEach((a) => a.labels.forEach((l) => {
      if (count[l.name] > 1) { used[l.name] = (used[l.name] || 0) + 1; l.display = `${l.name} ${used[l.name]}`; } else l.display = l.name;
    }));
    const pieces = {}; const tabs = {};
    found.forEach((a) => {
      a.labels.forEach((l) => { if (!pieces[l.display]) pieces[l.display] = { name: l.display, page: a.pn, color: a.color, bbox: l.bbox, comp: l.comp, x: Math.round(l.x), y: Math.round(l.y), tabs: [] }; });
      a.nums.forEach((nu) => {
        if (!nu.lab) return;
        const name = nu.lab.display;
        (tabs[nu.n] = tabs[nu.n] || []).push({ piece: name, page: a.pn, fold: nu.fold, x: Math.round(nu.x), y: Math.round(nu.y) });
        pieces[name].tabs.push({ n: nu.n, fold: nu.fold, x: Math.round(nu.x), y: Math.round(nu.y) });
      });
    });
    const order = Object.keys(pieces).sort((p, q) => p.localeCompare(q, 'es', { numeric: true }));
    order.forEach((n) => pieces[n].tabs.sort((p, q) => p.n - q.n));
    let paired = 0, lonely = 0;
    Object.values(tabs).forEach((v) => { if (v.length === 2) paired++; else lonely++; });
    return { order, pieces, tabs, stepsPage, stats: { pieces: order.length, paired, lonely } };
  }

  window.Armables = { S, analyzePage, parseModel, quickScan };
})();

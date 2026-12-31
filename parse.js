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


  /* ---------- formato Sweet Hearty Things (Gengar, etc.) ----------
     Las líneas vienen como imagen: rojo = cortar, azul = montaña, verde = valle.
     Cada número de borde viene partido en dígitos sueltos. */
  const PAPEL = { A: 'MORADO', B: 'BLANCO', C: 'ROJO', D: 'NEGRO' };
  async function isSHT(pdf) {
    if (pdf._sht === undefined) {
      const t = (await (await pdf.getPage(1)).getTextContent()).items.map((i) => i.str).join('');
      pdf._sht = /Sweet\s*Hearty/i.test(t);
    }
    return pdf._sht;
  }
  async function shtTexts(page, vp) {
    const tc = await page.getTextContent();
    // cada número empieza con un carácter de marca (sin texto visible) y sigue con sus dígitos
    const labels = [], groups = [], seen = new Set();
    let g = null;
    for (const it of tc.items) {
      const raw = it.str || '';
      const s = raw.replace(/[^A-Z0-9]/g, '');
      if (!s) continue;
      const m = mul(vp.transform, it.transform);
      const key = Math.round(m[4]) + ':' + Math.round(m[5]);
      if (/^\d+$/.test(s)) {
        if (/\./.test(raw)) continue; // sello del programa que generó el PDF
        // trozos repetidos o encimados en el mismo punto: se queda el más largo
        const prev = g && g.find((c) => Math.hypot(c.x - m[4], c.y - m[5]) < 3);
        if (prev) { if (s.length > prev.s.length) prev.s = s; continue; }
        // sigue el mismo número si está junto al dígito anterior y en la misma dirección
        const last = g && g[g.length - 1];
        let sigue = !!last && g.length < 3 && Math.abs(last.k - m[0]) + Math.abs(last.k2 - m[3]) < 0.2 && Math.hypot(last.x - m[4], last.y - m[5]) < 12 * S;
        if (sigue && g.length === 2) {
          const ax = last.x - g[0].x, ay = last.y - g[0].y, bx = m[4] - last.x, by = m[5] - last.y;
          sigue = (ax * bx + ay * by) / (Math.hypot(ax, ay) * Math.hypot(bx, by)) > 0.3;
        }
        if (sigue) g.push({ s, x: m[4], y: m[5], k: m[0], k2: m[3] }); else { g = [{ s, x: m[4], y: m[5], k: m[0], k2: m[3] }]; groups.push(g); }
        continue;
      }
      if (seen.has(s + key)) continue; seen.add(s + key);
      if (/^[A-D]\d{1,2}$/.test(s)) {
        const h = Math.hypot(m[2], m[3]), w = (it.width || 0) * S;
        labels.push({ name: s, x: m[4] + w / 2, y: m[5] - h * 0.35, size: h / S, w });
      }
    }
    // la dirección del número (puede ir girado) sale de la posición de sus dígitos
    // cada trozo puede traer su dígito y el siguiente: vale el primero de cada uno y el último completo
    const nums = groups.filter((d) => d.length && d.length <= 3).map((d) => {
      const a = d[0], b = d[d.length - 1];
      const len = Math.hypot(b.x - a.x, b.y - a.y);
      let dx = 0, dy = 0, cx = a.x, cy = a.y;
      if (len > 0) {
        dx = (b.x - a.x) / len; dy = (b.y - a.y) / len;
        const half = (len + len / (d.length - 1)) / 2;
        cx = a.x + dx * half + dy * 2.5 * S; cy = a.y + dy * half - dx * 2.5 * S;
      }
      return { n: parseInt(d.map((c, i) => (i < d.length - 1 ? c.s[0] : c.s)).join(''), 10), x: cx, y: cy, dx, dy };
    });
    return { labels, nums };
  }
  async function analyzeSHT(pdf, pn) {
    const page = await pdf.getPage(pn);
    const vp = page.getViewport({ scale: S });
    const W = Math.round(vp.width), H = Math.round(vp.height);
    const canvas = document.createElement('canvas'); canvas.width = W; canvas.height = H;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, W, H);
    await page.render({ canvasContext: ctx, viewport: vp }).promise;
    const px = ctx.getImageData(0, 0, W, H).data;
    const kind = new Uint8Array(W * H); // 1 rojo, 2 azul, 3 verde
    for (let i = 0, p = 0; p < W * H; i += 4, p++) {
      const r = px[i], g = px[i + 1], b = px[i + 2];
      if (r > 170 && g < 140 && b < 140) kind[p] = 1;
      else if (b > 150 && r < 110 && g < 130) kind[p] = 2;
      else if (g > 100 && r < 130 && b < 130) kind[p] = 3;
    }
    // los dobleces tapan el rojo en las esquinas: lo azul/verde pegado al rojo también es orilla
    let red = new Uint8Array(W * H);
    for (let p = 0; p < W * H; p++) red[p] = kind[p] === 1 ? 1 : 0;
    let near = red;
    for (let i = 0; i < 12; i++) near = dilate(near, W, H);
    let wall = new Uint8Array(W * H);
    for (let p = 0; p < W * H; p++) wall[p] = red[p] || (kind[p] && near[p]) ? 1 : 0;
    for (let i = 0; i < 4; i++) wall = dilate(wall, W, H);
    const { labels, nums } = await shtTexts(page, vp);
    const C = components(wall, W, H);
    pickComponents(C, W, H, labels);
    const bbs = compBBoxes(C, W, H, labels.map((l) => l.comp));
    labels.forEach((l) => { l.bbox = bbs.get(l.comp) || { minx: 0, miny: 0, maxx: 0, maxy: 0, area: 0 }; l.area = l.bbox.area; });
    const labByComp = new Map(); labels.forEach((l) => { if (l.comp) labByComp.set(l.comp, l); });
    for (const nu of nums) {
      let lab = null;
      for (let r = 0; r <= 40 && !lab; r += 2) {
        for (let k = 0; k < (r ? 16 : 1) && !lab; k++) {
          const a = (k / 16) * Math.PI * 2;
          const x = Math.round(nu.x + Math.cos(a) * r), y = Math.round(nu.y + Math.sin(a) * r);
          if (x >= 0 && y >= 0 && x < W && y < H) lab = labByComp.get(C.cc[y * W + x]) || null;
        }
      }
      nu.lab = lab; nu.piece = lab ? lab.name : null;
      // la línea más cercana dice el tipo de borde (en perpendicular al número cuando se conoce su giro)
      let found = 0, fd = null;
      const single = !nu.dx && !nu.dy;
      for (let d = 0; d <= 34 && !found; d++) {
        const probes = [];
        if (single) for (let k = 0; k < 32; k++) probes.push([nu.x + Math.cos(k * Math.PI / 16) * d, nu.y + Math.sin(k * Math.PI / 16) * d]);
        else for (const side of [1, -1]) for (const off of [0, -5, 5, -10, 10]) probes.push([nu.x - nu.dy * d * side + nu.dx * off, nu.y + nu.dx * d * side + nu.dy * off]);
        for (const [fx, fy] of probes) {
          const x = Math.round(fx), y = Math.round(fy);
          if (!found && x >= 0 && y >= 0 && x < W && y < H && kind[y * W + x]) { found = kind[y * W + x]; fd = d; }
        }
      }
      nu.fold = found === 2 ? 'montana' : found === 3 ? 'valle' : null; nu.fdist = fd;
    }
    return { pn, W, H, canvas, cc: C.cc, bg: C.bg, labels, nums, segs: [], grow: 11 };
  }
  // "Step 07. Attach PARTS A7 and A41" (las páginas del PDF traen letras repetidas encimadas)
  async function shtSteps(pdf) {
    const steps = [], pages = [];
    for (let pn = 1; pn <= Math.min(15, pdf.numPages); pn++) {
      const tc = await (await pdf.getPage(pn)).getTextContent();
      // cada trozo de texto repite la letra del siguiente: se empalman quitando lo repetido
      let t = '';
      for (const it of tc.items) {
        const s = it.str || '';
        let k = Math.min(s.length, t.length);
        while (k > 0 && !t.endsWith(s.slice(0, k))) k--;
        t += s.slice(k);
      }
      const re = /Step\s*(\d+)\.\s*Attach\s*PARTS?\s*((?:[A-D]\d{1,2}(?:\s*,\s*|\s+and\s+|\s*)?)+)/g;
      let m, any = false;
      while ((m = re.exec(t))) { any = true; steps.push({ n: parseInt(m[1], 10), parts: m[2].match(/[A-D]\d{1,2}/g), page: pn }); }
      if (any) pages.push(pn);
    }
    steps.sort((a, b) => a.n - b.n);
    return { steps, pages };
  }

  async function analyzePage(pdf, pn) {
    if (await isSHT(pdf)) return analyzeSHT(pdf, pn);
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
    const sweet = await isSHT(pdf);
    const orden = sweet ? await shtSteps(pdf) : null;
    if (sweet && orden.pages.length) stepsPage = orden.pages[0];
    for (let pn = 1; pn <= pdf.numPages; pn++) {
      if (onProgress) onProgress(pn, pdf.numPages);
      const page = await pdf.getPage(pn);
      if (!stepsPage && pn <= 6) { const t = (await page.getTextContent()).items.map((i) => i.str).join(' '); if (/PASO\s*1\b/i.test(t) && /PASO\s*2\b/i.test(t)) stepsPage = pn; }
      if (sweet) {
        // solo las hojas sin relleno traen los números de borde
        const t = await shtTexts(page, page.getViewport({ scale: S }));
        if (!t.labels.length || (await page.getTextContent()).items.some((i) => /Chapter/.test(i.str)) || (stepsPage && pn <= orden.pages[orden.pages.length - 1]) || (t.nums.length < 3 && !/color\s*pap/i.test((await page.getTextContent()).items.map((i) => i.str).join(' ')))) continue;
      } else if (!(await quickScan(page))) continue;
      const a = await analyzePage(pdf, pn);
      a.canvas.width = a.canvas.height = 0; a.cc = null;
      a.color = sweet ? '' : pageColor(await page.getTextContent());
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
      a.labels.forEach((l) => { if (!pieces[l.display]) pieces[l.display] = { name: l.display, page: a.pn, color: sweet ? PAPEL[l.name[0]] : a.color, bbox: l.bbox, comp: l.comp, x: Math.round(l.x), y: Math.round(l.y), tabs: [] }; });
      a.nums.forEach((nu) => {
        if (!nu.lab) return;
        const name = nu.lab.display;
        (tabs[nu.n] = tabs[nu.n] || []).push({ piece: name, page: a.pn, fold: nu.fold, x: Math.round(nu.x), y: Math.round(nu.y) });
        pieces[name].tabs.push({ n: nu.n, fold: nu.fold, x: Math.round(nu.x), y: Math.round(nu.y) });
      });
    });
    const order = Object.keys(pieces).sort((p, q) => p.localeCompare(q, 'es', { numeric: true }));
    order.forEach((n) => pieces[n].tabs.sort((p, q) => p.n - q.n));
    if (orden) {
      // primero en el orden de armado del PDF
      const pos = {}; orden.steps.forEach((s) => s.parts.forEach((n) => { if (pieces[n] && !pos[n]) { pos[n] = s.n; pieces[n].step = s.n; } }));
      order.sort((p, q) => (pos[p] || 999) - (pos[q] || 999));
    }
    let paired = 0, lonely = 0;
    Object.values(tabs).forEach((v) => { if (v.length === 2) paired++; else lonely++; });
    return { order, pieces, tabs, stepsPage, stepPages: orden ? orden.pages : null, steps: orden ? orden.steps : null, stats: { pieces: order.length, paired, lonely } };
  }

  window.Armables = { S, analyzePage, parseModel, quickScan };
})();

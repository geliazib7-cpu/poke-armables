(function () {
  'use strict';
  const $ = (s) => document.querySelector(s);
  pdfjsLib.GlobalWorkerOptions.workerSrc = 'pdf.worker.min.js';
  const A = window.Armables;

  /* ---------- utilidades ---------- */
  let toastT = 0;
  function toast(m) { const t = $('#toast'); t.textContent = m; t.hidden = false; clearTimeout(toastT); toastT = setTimeout(() => { t.hidden = true; }, 2600); }
  function show(id) { ['home', 'pieces', 'piece', 'lamp'].forEach((s) => { $('#' + s).hidden = s !== id; }); window.scrollTo(0, 0); }
  const readJSON = (k, d) => { try { return JSON.parse(localStorage.getItem(k)) || d; } catch (e) { return d; } };
  const writeJSON = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) { /* sin almacenamiento */ } };
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

  /* ---------- base de datos local ---------- */
  function db() {
    return new Promise((res, rej) => {
      const r = indexedDB.open('poke-armables', 1);
      r.onupgradeneeded = () => r.result.createObjectStore('models', { keyPath: 'id' });
      r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
    });
  }
  async function tx(mode, fn) {
    const d = await db();
    return new Promise((res, rej) => { const t = d.transaction('models', mode); const out = fn(t.objectStore('models')); t.oncomplete = () => res(out.result); t.onerror = () => rej(t.error); });
  }
  const dbAll = () => tx('readonly', (s) => s.getAll());
  const dbGet = (id) => tx('readonly', (s) => s.get(id));
  const dbPut = (rec) => tx('readwrite', (s) => s.put(rec));
  const dbDel = (id) => tx('readwrite', (s) => s.delete(id));

  /* ---------- estado ---------- */
  const settings = Object.assign({ swap: false }, readJSON('pa-settings', {}));
  let cur = null;      // { rec, pdf, data, prog }
  let marg = 0, curPiece = null, selTab = null, zoom = 1, fit = 1, pageCache = null, base = null, drawToken = 0;
  const saveProg = () => writeJSON('pa-prog-' + cur.rec.id, cur.prog);
  const foldOf = (f) => (!f ? null : (settings.swap ? (f === 'valle' ? 'montana' : 'valle') : f));
  const foldName = (f) => (f === 'valle' ? 'valle ⌄ (dobla hacia ti)' : 'montaña ⌃ (dobla hacia atrás)');

  /* ---------- inicio ---------- */
  async function renderHome() {
    const list = await dbAll().catch(() => []);
    const box = $('#models'); box.innerHTML = '';
    $('#empty').hidden = list.length > 0;
    list.sort((a, b) => b.added - a.added).forEach((r) => {
      const prog = readJSON('pa-prog-' + r.id, { pieces: {} });
      const done = Object.values(prog.pieces).filter(Boolean).length;
      const el = document.createElement('div'); el.className = 'model';
      el.innerHTML = `<div class="info"><div class="name">${esc(r.name.replace(/\.pdf$/i, ''))}</div><div class="sub">${r.data.lamp ? 'Lámpara de sombra · ' + r.data.stats.pieces + ' hojas' : r.data.stats.pieces + ' piezas'} · ${done} listas</div></div><button class="icon" aria-label="Quitar">🗑</button>`;
      el.querySelector('.info').addEventListener('click', () => openModel(r.id));
      el.querySelector('button').addEventListener('click', async () => { if (confirm('¿Quitar este modelo de la app? (tu PDF original no se borra)')) { await dbDel(r.id); try { localStorage.removeItem('pa-prog-' + r.id); } catch (e) { /* nada */ } renderHome(); } });
      box.appendChild(el);
    });
  }
  function loading(on, text, frac) {
    $('#loading').hidden = !on; if (text) $('#load-text').textContent = text;
    if (frac !== undefined) $('#load-bar').style.width = Math.round(frac * 100) + '%';
  }
  $('#file').addEventListener('change', async (ev) => {
    const f = ev.target.files[0]; ev.target.value = ''; if (!f) return;
    loading(true, 'Leyendo el PDF…', 0);
    try {
      const buf = await f.arrayBuffer();
      const pdf = await pdfjsLib.getDocument({ data: new Uint8Array(buf.slice(0)) }).promise;
      let data = await A.parseModel(pdf, (n, t) => loading(true, `Analizando página ${n} de ${t}…`, n / t));
      if (data.stats.pieces < 3) {
        loading(false);
        if (!confirm('No encontré pestañas numeradas. ¿Es una plantilla de lámpara de sombra (solo recortar)?')) { toast('Este PDF no tiene el formato que entiendo todavía.'); return; }
        data = { lamp: true, stats: { pieces: pdf.numPages } };
      }
      const id = f.name + '|' + f.size;
      await dbPut({ id, name: f.name, blob: f, data, added: Date.now() });
      loading(false); toast(data.lamp ? `Listo: ${data.stats.pieces} hojas` : `Listo: ${data.stats.pieces} piezas, ${data.stats.paired} pares de pestañas`);
      await openModel(id);
    } catch (e) { console.error(e); loading(false); toast('No pude leer ese PDF.'); }
  });

  /* ---------- lista de piezas ---------- */
  async function openModel(id) {
    loading(true, 'Abriendo…', 0.3);
    try {
      const rec = await dbGet(id);
      if (!rec) { loading(false); return; }
      const pdf = await pdfjsLib.getDocument({ data: new Uint8Array(await rec.blob.arrayBuffer()) }).promise;
      cur = { rec, pdf, data: rec.data, prog: readJSON('pa-prog-' + id, { pieces: {}, tabs: {} }) };
      if (!cur.prog.pieces) cur.prog.pieces = {}; if (!cur.prog.tabs) cur.prog.tabs = {};
      if (rec.data.lamp) { await openLamp(); loading(false); return; }
      pageCache = null;
      $('#p-title').textContent = rec.name.replace(/\.pdf$/i, '');
      const colors = [...new Set(cur.data.order.map((n) => cur.data.pieces[n].color).filter(Boolean))];
      $('#p-color').innerHTML = '<option value="">Todos los colores</option>' + colors.map((c) => `<option>${esc(c)}</option>`).join('');
      $('#p-search').value = '';
      $('#p-steps').hidden = !cur.data.stepsPage;
      renderGrid(); show('pieces');
    } catch (e) { console.error(e); toast('No pude abrir el modelo.'); }
    loading(false);
  }
  /* ---------- lámpara de sombra (plantillas sin pestañas numeradas) ---------- */
  // Acomodo sugerido para la plantilla de 4 hojas con agujeros (las hojas no traen instrucciones)
  const LAMP4 = [
    'Cartel: va al frente, tapando la luz.',
    'Dos piezas. La de abajo de la hoja va ARRIBA; la de arriba va ABAJO, girada 180°.',
    'Lado DERECHO: agujeros hacia el centro, recortes hacia afuera.',
    'Lado IZQUIERDO: agujeros hacia el centro, recortes hacia afuera.'
  ];
  async function openLamp() {
    const { rec, pdf, prog } = cur;
    $('#l-title').textContent = rec.name.replace(/\.pdf$/i, '');
    const box = $('#l-pages'); box.innerHTML = '';
    const known = pdf.numPages === 4 && /shadow-lamp/i.test(rec.name);
    show('lamp');
    for (let i = 1; i <= pdf.numPages; i++) {
      const page = await pdf.getPage(i); const vp = page.getViewport({ scale: 1 });
      const v = page.getViewport({ scale: 900 / vp.width });
      const cv = document.createElement('canvas'); cv.width = Math.round(v.width); cv.height = Math.round(v.height);
      cv.style.width = '100%'; cv.style.background = '#fff';
      await page.render({ canvasContext: cv.getContext('2d'), viewport: v }).promise;
      const el = document.createElement('div');
      el.innerHTML = `<h2>Hoja ${i}</h2>${known ? `<p>${LAMP4[i - 1]}</p>` : ''}<label class="check"><input type="checkbox" ${prog.pieces[i] ? 'checked' : ''}> Recortada</label>`;
      el.querySelector('input').addEventListener('change', (ev) => { prog.pieces[i] = ev.target.checked; saveProg(); });
      el.appendChild(cv); box.appendChild(el);
    }
  }
  $('#l-back').addEventListener('click', () => { renderHome(); show('home'); });

  function pieceState(n) {
    if (cur.prog.pieces[n]) return 'done';
    const t = cur.data.pieces[n].tabs; if (t.some((x) => cur.prog.tabs[x.n])) return 'part';
    return '';
  }
  function renderGrid() {
    const q = $('#p-search').value.trim().toLowerCase(), col = $('#p-color').value;
    const grid = $('#p-grid'); grid.innerHTML = '';
    let done = 0;
    cur.data.order.forEach((n) => { if (cur.prog.pieces[n]) done++; });
    cur.data.order.forEach((n) => {
      const p = cur.data.pieces[n];
      if (q && !n.toLowerCase().includes(q)) return;
      if (col && p.color !== col) return;
      const b = document.createElement('button'); b.className = 'chip ' + pieceState(n);
      b.innerHTML = `<b>${esc(n)}</b><small>${p.step ? 'paso ' + p.step + ' · ' : ''}${p.tabs.length} pestañas</small>`;
      b.addEventListener('click', () => openPiece(n));
      grid.appendChild(b);
    });
    const total = cur.data.order.length;
    $('#p-bar').style.width = (done / total * 100) + '%';
    $('#p-count').textContent = `${done} de ${total} piezas listas`;
  }
  $('#p-search').addEventListener('input', renderGrid);
  $('#p-color').addEventListener('change', renderGrid);
  $('#p-back').addEventListener('click', () => { renderHome(); show('home'); });

  /* ---------- vista de una pieza ---------- */
  function partnerOf(n, name, x, y) {
    const arr = cur.data.tabs[n] || [];
    const me = arr.find((e) => e.piece === name && e.x === x && e.y === y) || arr.find((e) => e.piece === name);
    return { me, other: arr.find((e) => e !== me) };
  }
  async function openPiece(name, sel) {
    curPiece = name; selTab = sel || null; zoom = 1; show('piece');
    const p = cur.data.pieces[name];
    $('#v-title').textContent = 'Pieza ' + name;
    $('#v-meta').textContent = `${p.step ? 'Paso ' + p.step + ' · ' : ''}${p.color ? 'Papel: ' + p.color.toLowerCase() + ' · ' : ''}hoja ${p.page} del PDF · ${p.tabs.length} pestañas/bordes numerados`;
    updateDone(); renderTabs();
    const token = ++drawToken;
    $('#v-canvas').style.visibility = 'hidden';
    try {
      if (!pageCache || pageCache.pn !== p.page) {
        if (pageCache) pageCache.a.canvas.width = 0;
        pageCache = null;
        const a = await A.analyzePage(cur.pdf, p.page);
        pageCache = { pn: p.page, a };
      }
      if (token !== drawToken) return;
      base = buildBase(pageCache.a, p);
      layoutCanvas(true); paint();
      $('#v-canvas').style.visibility = 'visible';
    } catch (e) { console.error(e); toast('No pude dibujar la pieza.'); }
  }
  function buildBase(a, p) {
    let lab = null, bd = 1e9;
    a.labels.forEach((l) => { const d = Math.hypot(l.x - p.x, l.y - p.y); if (d < bd) { bd = d; lab = l; } });
    const bb = lab.bbox, pad = 36;
    const x0 = Math.max(0, bb.minx - pad), y0 = Math.max(0, bb.miny - pad);
    const x1 = Math.min(a.W, bb.maxx + pad), y1 = Math.min(a.H, bb.maxy + pad);
    const w = x1 - x0, h = y1 - y0;
    const c = document.createElement('canvas'); c.width = w; c.height = h;
    const ctx = c.getContext('2d'); ctx.drawImage(a.canvas, x0, y0, w, h, 0, 0, w, h);
    const img = ctx.getImageData(0, 0, w, h); const d = img.data;
    let mask = new Uint8Array(w * h);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) mask[y * w + x] = a.cc[(y + y0) * a.W + x + x0] === lab.comp ? 1 : 0;
    for (let it = 0; it < (a.grow || 5); it++) {
      const m2 = new Uint8Array(mask);
      for (let y = 1; y < h - 1; y++) for (let x = 1; x < w - 1; x++) { const i = y * w + x; if (mask[i]) { m2[i - 1] = 1; m2[i + 1] = 1; m2[i - w] = 1; m2[i + w] = 1; } }
      mask = m2;
    }
    for (let i = 0; i < w * h; i++) if (!mask[i]) { const k = i * 4; d[k] = 255 - (255 - d[k]) * 0.1; d[k + 1] = 255 - (255 - d[k + 1]) * 0.1; d[k + 2] = 255 - (255 - d[k + 2]) * 0.1; }
    ctx.putImageData(img, 0, 0);
    return { canvas: c, w, h, x0, y0 };
  }
  function layoutCanvas(reset) {
    const wrap = $('#v-wrap'), cv = $('#v-canvas');
    if (reset) { const maxH = window.innerHeight * 0.5; fit = Math.min(((wrap.clientWidth || 340) - 92) / base.w, maxH / base.h); }
    const k = fit * zoom; marg = Math.round(46 / k);
    cv.width = base.w + marg * 2; cv.height = base.h + marg * 2;
    cv.style.width = Math.round(cv.width * k) + 'px'; cv.style.height = Math.round(cv.height * k) + 'px';
  }
  const COL = { valle: '#3d8bff', montana: '#ff7a3d', none: '#6b7280' };
  function paint() {
    if (!base) return;
    const cv = $('#v-canvas'), ctx = cv.getContext('2d'); const k = fit * zoom;
    ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, cv.width, cv.height);
    ctx.drawImage(base.canvas, marg, marg);
    const p = cur.data.pieces[curPiece];
    ctx.textBaseline = 'middle'; ctx.font = `bold ${13 / k}px system-ui,sans-serif`;
    p.tabs.forEach((t) => {
      const x = t.x - base.x0 + marg, y = t.y - base.y0 + marg, f = foldOf(t.fold), sel = selTab === t.n;
      ctx.lineWidth = (sel ? 4 : 2.5) / k; ctx.strokeStyle = sel ? '#ffd23a' : COL[f || 'none'];
      ctx.beginPath(); ctx.arc(x, y, (sel ? 13 : 8) / k, 0, Math.PI * 2); ctx.stroke();
    });
    p.tabs.forEach((t) => {
      const x = t.x - base.x0 + marg, y = t.y - base.y0 + marg, f = foldOf(t.fold), sel = selTab === t.n;
      const txt = String(t.n), w = ctx.measureText(txt).width;
      ctx.fillStyle = sel ? '#ffd23a' : 'rgba(255,255,255,.88)';
      ctx.fillRect(x + 7 / k, y - 17 / k, w + 6 / k, 15 / k);
      ctx.fillStyle = sel ? '#111' : COL[f || 'none'];
      ctx.fillText(txt, x + 10 / k, y - 9.5 / k);
    });
  }
  $('#v-canvas').addEventListener('click', (ev) => {
    const cv = $('#v-canvas'), r = cv.getBoundingClientRect(); const k = fit * zoom;
    const x = (ev.clientX - r.left) / k + base.x0 - marg, y = (ev.clientY - r.top) / k + base.y0 - marg;
    let best = null, bd = 28 / k;
    cur.data.pieces[curPiece].tabs.forEach((t) => { const d = Math.hypot(t.x - x, t.y - y); if (d < bd) { bd = d; best = t; } });
    if (best) { selTab = best.n; paint(); renderTabs(); const row = document.querySelector(`.tab[data-n="${best.n}"]`); if (row) row.scrollIntoView({ block: 'center', behavior: 'smooth' }); }
  });
  function zoomBy(f) { zoom = Math.max(0.6, Math.min(5, zoom * f)); layoutCanvas(false); paint(); }
  $('#z-in').addEventListener('click', () => zoomBy(1.4));
  $('#z-out').addEventListener('click', () => zoomBy(1 / 1.4));

  function renderTabs() {
    const p = cur.data.pieces[curPiece]; const box = $('#v-tabs'); box.innerHTML = '';
    if (!p.tabs.length) { box.innerHTML = '<p class="hint">Esta pieza no tiene pestañas ni bordes numerados en la plantilla.</p>'; return; }
    p.tabs.forEach((t) => {
      const { me, other } = partnerOf(t.n, curPiece, t.x, t.y);
      const f = foldOf(t.fold), fo = other ? foldOf(other.fold) : null;
      let html;
      const link = other ? `<a data-go="${esc(other.piece)}" data-n="${t.n}">pieza ${esc(other.piece)}</a>` : '(no encontré su pareja)';
      const same = other && other.piece === curPiece;
      if (same && !f && fo) return; // en uniones de una pieza consigo misma se muestra solo el lado de la pestaña
      const where = same ? 'otro borde <b>de esta misma pieza</b>' : `el borde ${t.n} de la ${link}`;
      if (f && !fo) html = `<b>Pestaña</b> · ${foldName(f)}.<br>Dóblala y pégala en ${where}.`;
      else if (!f && fo) html = `<b>Borde</b> · aquí se pega la pestaña ${t.n} de la ${same ? 'misma pieza' : link}.`;
      else if (f && fo) html = `<b>Pestaña</b> · ${foldName(f)}.<br>Se une con ${same ? 'otra pestaña de esta misma pieza' : 'la ' + link}${fo !== f ? ` (la otra es ${fo})` : ''}.`;
      else html = `Une este borde con ${same ? 'otro borde de esta misma pieza' : 'el de la ' + link}.`;
      const el = document.createElement('div');
      el.className = 'tab' + (selTab === t.n ? ' sel' : '') + (cur.prog.tabs[t.n] ? ' glued' : '');
      el.dataset.n = t.n;
      el.innerHTML = `<div class="num ${f || ''}">${t.n}</div><div class="txt">${html}</div><input type="checkbox" aria-label="Pegada" ${cur.prog.tabs[t.n] ? 'checked' : ''}>`;
      el.addEventListener('click', (ev) => {
        if (ev.target.closest('a') || ev.target.tagName === 'INPUT') return;
        selTab = selTab === t.n ? null : t.n; paint(); renderTabs();
      });
      el.querySelector('input').addEventListener('change', (ev) => { cur.prog.tabs[t.n] = ev.target.checked; saveProg(); el.classList.toggle('glued', ev.target.checked); });
      const a = el.querySelector('a'); if (a) a.addEventListener('click', () => openPiece(a.dataset.go, parseInt(a.dataset.n, 10)));
      box.appendChild(el);
    });
  }
  function updateDone() {
    const d = !!cur.prog.pieces[curPiece];
    $('#v-done').textContent = d ? '↩ Quitar marca de lista' : '✓ Pieza lista';
  }
  function step(dir) {
    const i = cur.data.order.indexOf(curPiece), n = cur.data.order[i + dir];
    if (n) openPiece(n); else toast(dir > 0 ? 'Esa era la última pieza' : 'Esa es la primera pieza');
  }
  $('#v-prev').addEventListener('click', () => step(-1));
  $('#v-next').addEventListener('click', () => step(1));
  $('#v-back').addEventListener('click', () => { renderGrid(); show('pieces'); });
  $('#v-done').addEventListener('click', () => {
    const was = !!cur.prog.pieces[curPiece];
    cur.prog.pieces[curPiece] = !was; saveProg(); updateDone();
    if (!was) { toast('Pieza ' + curPiece + ' lista'); step(1); }
  });

  /* ---------- paso a paso del PDF y ajustes ---------- */
  $('#p-steps').addEventListener('click', async () => {
    if (!cur.data.stepsPage) { toast('Este PDF no trae paso a paso.'); return; }
    $('#steps').hidden = false;
    const cv = $('#steps-canvas'), ctx = cv.getContext('2d');
    const list = cur.data.stepPages || [cur.data.stepsPage];
    for (let i = 0; i < list.length; i++) {
      const page = await cur.pdf.getPage(list[i]); const vp = page.getViewport({ scale: 1.8 });
      const tmp = document.createElement('canvas'); tmp.width = Math.round(vp.width); tmp.height = Math.round(vp.height);
      await page.render({ canvasContext: tmp.getContext('2d'), viewport: vp }).promise;
      if (i === 0) { cv.style.width = '100%'; cv.width = tmp.width; cv.height = tmp.height * list.length; }
      ctx.drawImage(tmp, 0, i * tmp.height);
    }
  });
  $('#steps-close').addEventListener('click', () => { $('#steps').hidden = true; });
  $('#p-set').addEventListener('click', () => { $('#set-swap').checked = settings.swap; $('#settings').hidden = false; });
  $('#set-close').addEventListener('click', () => { $('#settings').hidden = true; });
  $('#set-swap').addEventListener('change', (ev) => { settings.swap = ev.target.checked; writeJSON('pa-settings', settings); });
  $('#set-reset').addEventListener('click', () => { if (confirm('¿Borrar tu avance de este modelo?')) { cur.prog = { pieces: {}, tabs: {} }; saveProg(); renderGrid(); $('#settings').hidden = true; toast('Avance borrado'); } });
  window.addEventListener('resize', () => { if (!$('#piece').hidden && base) { layoutCanvas(true); paint(); } });

  if ('serviceWorker' in navigator && location.protocol.startsWith('http')) navigator.serviceWorker.register('sw.js').catch(() => {});
  renderHome(); show('home');
})();

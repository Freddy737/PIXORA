/**
 * Modo Color por Número.
 *
 * Documento (doc):
 *   cols, rows   tamaño del grid
 *   palette      colores cuantizados (0xAARRGGBB). El número visible de un
 *                color es su índice + 1.
 *   target       Int16Array con el índice de color correcto de cada celda
 *                (-1 = celda vacía, no se pinta ni muestra número)
 *   painted      Int16Array con lo que ha pintado el usuario (-1 = sin pintar)
 *
 * Render: una capa "papel" de cols×rows píxeles (blanco, color pintado o
 * resaltado) se escala sin suavizado, y encima se dibujan los números de las
 * celdas visibles usando glifos pre-renderizados (rápido incluso a 128×128).
 */
import { Pro, FREE } from './pro.js';
import { PixelViewport, StaticLayer, softShadow } from './viewport.js';
import { History } from './history.js';
import {
  clamp, intToHex, intToRgb, contrastColor, luminance, debounce, makeCanvas, bresenham,
  loadImageFromFile, sanitizeFilename, canvasToBlob, downloadBlob,
} from './utils.js';
import { loadJSON, saveJSON, serializeCbn, deserializeCbn, Projects } from './storage.js';
import { TimelapseRecorder, emptyTimelapse } from './timelapse.js';
import { openSpeedArt } from './speedart.js';
import { confirmDialog, promptDialog, toast } from './ui.js';
import { gridSizeFor, pixelate, quantize, denoise, compactPalette, MAX_GRID } from './imageProcessing.js';
import { cbnTemplateCanvas, cbnColoredCanvas, cbnLegendCanvas, cbnSheetCanvas, numberFontSize, font, pixelsToCanvas } from './exporter.js';

const $ = (s) => document.querySelector(s);
const PAPER = 0xffffffff;          // fondo blanco de la hoja
const MIN_NUMBER_SCALE = 9;        // px por celda a partir de los cuales se ven los números

export class CbnMode {
  constructor(app) {
    this.app = app;
    this.doc = null;
    this.selected = -1;
    this.view = 'template';
    this.tool = 'paint';
    this.hideNumbers = false;
    this.highlight = true;
    this.strict = true;
    this.history = new History(100);
    this.glyphs = new Map();
    this.glyphKey = '';
    this.saveSession = debounce(() => this._saveSession(), 500);
    this.src = null;      // imagen subida (para la configuración)
    this.preview = null;  // resultado previo a crear la hoja

    this.sheetLayer = new StaticLayer();
    this.sheetRev = 0;
    this.touched = new Set();   // celdas pintadas desde el último cuadro
    this.viewport = new PixelViewport($('#cbn-stage'), {
      render: (ctx, v) => this.render(ctx, v),
      onDown: (x, y, e) => this.onDown(x, y, e),
      onMove: (x, y) => this.onMove(x, y),
      onUp: () => this.onUp(),
      onCancel: () => this.onCancel(),
      isPanTool: () => this.tool === 'pan',
      onViewChange: (v) => {
        $('#cbn-zoom').textContent = Math.round(v.zoom * 100) + '%';
        this._updateZoomHint();
      },
    });

    const st = loadJSON('cbnSetup', {});
    if (st.grid) {
      const opt = [...$('#cbn-grid').options].some((o) => o.value === String(st.grid));
      $('#cbn-grid').value = opt ? String(st.grid) : 'otro';
      if (!opt) $('#cbn-grid-custom').value = String(st.grid);
    }
    $('#cbn-grid-custom').hidden = $('#cbn-grid').value !== 'otro';
    if (st.colors) $('#cbn-colors').value = String(st.colors);
    if (typeof st.denoise === 'boolean') $('#cbn-denoise').checked = st.denoise;

    this._bindUI();
    this._restoreSession();
  }

  /* =========================================================
   * Configuración: subir imagen y generar plantilla
   * ========================================================= */
  async setImage(file) {
    try {
      const img = await loadImageFromFile(file);
      this.src = img;
      this.srcName = (file.name || 'Imagen').replace(/\.[^.]+$/, '');
      // Vista previa del original (miniatura ligera)
      const s = Math.min(1, 640 / Math.max(img.width, img.height));
      const { canvas, ctx } = makeCanvas(img.width * s, img.height * s);
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
      $('#cbn-original').src = canvas.toDataURL('image/png');
      $('#cbn-dz-empty').hidden = true;
      $('#cbn-dz-preview').hidden = false;
      this.generatePreview();
    } catch (e) {
      toast(e.message || 'No se pudo cargar la imagen', 'error');
    }
  }

  /**
   * Procesa la imagen con la configuración actual:
   *   1) pixeliza a cols×rows   2) cuantiza a N colores   3) quita ruido
   */
  generatePreview() {
    if (!this.src) return;
    const cols = this._gridCols();
    if (!cols) return;
    const maxColors = +$('#cbn-colors').value;
    const useDenoise = $('#cbn-denoise').checked;
    saveJSON('cbnSetup', { grid: cols, colors: maxColors, denoise: useDenoise });

    const { rows } = gridSizeFor(this.src.width, this.src.height, cols);
    const rgba = pixelate(this.src, cols, rows);
    let { palette, indices } = quantize(rgba, maxColors);
    if (useDenoise && palette.length) {
      ({ palette, indices } = compactPalette(palette, denoise(indices, cols, rows)));
    }
    if (!palette.length) {
      this.preview = null;
      $('#cbn-create').disabled = true;
      $('#cbn-setup-info').textContent = 'La imagen es completamente transparente.';
      return;
    }
    this.preview = { cols, rows, palette, target: indices };
    const px = new Uint32Array(cols * rows);
    for (let i = 0; i < px.length; i++) px[i] = indices[i] >= 0 ? palette[indices[i]] : 0;
    const pc = $('#cbn-preview');
    pc.width = cols; pc.height = rows;
    pc.getContext('2d').putImageData(pixelsToCanvas(px, cols, rows, 1).getContext('2d').getImageData(0, 0, cols, rows), 0, 0);
    $('#cbn-setup-info').textContent = `${cols} × ${rows} celdas · ${palette.length} colores`;
    $('#cbn-create').disabled = false;
  }

  /** Ancho del grid elegido (lista o valor personalizado entre 8 y MAX_GRID). */
  _gridCols() {
    const sel = $('#cbn-grid').value;
    if (sel !== 'otro') return +sel;
    const v = parseInt($('#cbn-grid-custom').value, 10);
    if (!(v >= 8 && v <= MAX_GRID)) {
      $('#cbn-setup-info').textContent = `Escribe un ancho entre 8 y ${MAX_GRID} celdas.`;
      $('#cbn-create').disabled = true;
      return 0;
    }
    return v;
  }

  async createFromPreview() {
    if (!this.preview) return;
    if (this.doc && this._hasProgress() && !Projects.exists(this.doc.id)) {
      const ok = await confirmDialog('Tu hoja actual tiene progreso y no está guardada en la galería. Si continúas, se reemplazará.', { title: 'Reemplazar hoja', ok: 'Continuar' });
      if (!ok) return;
    }
    const p = this.preview;
    if ((p.cols > FREE.cbnGrid || p.palette.length > FREE.cbnColors) && !Pro.require(`Hojas de más de ${FREE.cbnGrid} de ancho o ${FREE.cbnColors} colores`)) return;
    this.setDoc({
      id: null, name: this.srcName || 'Mi hoja', cols: p.cols, rows: p.rows,
      palette: p.palette.slice(), target: p.target.slice(), painted: new Int16Array(p.cols * p.rows).fill(-1),
    });
    this.dirty = true;
    this.showWork();
    this.select(0);
    toast('¡Plantilla creada! Elige un color de la leyenda y pinta las celdas con su número.', 'ok', 4000);
  }

  showSetup() {
    $('#cbn-setup').hidden = false;
    $('#cbn-work').hidden = true;
    $('#cbn-back').hidden = !this.doc;
  }

  showWork() {
    if (!this.doc) return this.showSetup();
    $('#cbn-setup').hidden = true;
    $('#cbn-work').hidden = false;
    this.viewport._resize();
  }

  /* =========================================================
   * Documento
   * ========================================================= */
  setDoc(doc) {
    this.doc = doc;
    const { cols, rows } = doc;
    const { canvas, ctx } = makeCanvas(cols, rows);
    this.layer = canvas; this.layerCtx = ctx;
    this.layerData = ctx.createImageData(cols, rows);
    this.solution = cbnColoredCanvas(doc, 1);
    this.history.clear();
    this.selected = clamp(this.selected, -1, doc.palette.length - 1);
    this._recount();
    this._syncDone();
    this._buildLegend();
    this._rebuildLayer();
    this.viewport.setWorld(cols, rows);
    // Speed art: graba el progreso de pintado
    if (!doc.tl) doc.tl = emptyTimelapse();
    this.tl = new TimelapseRecorder(doc.tl, () => [this.doc.painted], () => new Int16Array(cols * rows).fill(-1), 1);
    this._updateUndoUI();
    this._updateProgressUI();
    this.dirty = false;
    this.saveSession();
  }

  _hasProgress() {
    return !!this.doc && this.doc.painted.some((v) => v >= 0);
  }

  /** Recalcula contadores de progreso (total y por color). */
  _recount() {
    const { target, painted, palette } = this.doc;
    this.totalPer = new Int32Array(palette.length);
    this.correctPer = new Int32Array(palette.length);
    this.total = 0; this.correct = 0;
    for (let i = 0; i < target.length; i++) {
      const t = target[i];
      if (t < 0) continue;
      this.total++; this.totalPer[t]++;
      if (painted[i] === t) { this.correct++; this.correctPer[t]++; }
    }
  }

  /** Color de la capa papel para una celda. */
  _cellColor(i) {
    const t = this.doc.target[i];
    if (t < 0) return PAPER;
    const p = this.doc.painted[i];
    if (p >= 0) return this.doc.palette[p];
    if (this.highlight && t === this.selected && this.selected >= 0) return this.highlightColor;
    return PAPER;
  }

  _rebuildLayer() {
    // Tono de resaltado: color seleccionado mezclado con blanco (o gris si es muy claro)
    if (this.selected >= 0) {
      const [r, g, b] = intToRgb(this.doc.palette[this.selected]);
      const mix = (c) => Math.round(255 + (c - 255) * 0.38);
      this.highlightColor = luminance(r, g, b) > 0.7
        ? 0xffc9ced8
        : ((0xff << 24) | (mix(r) << 16) | (mix(g) << 8) | mix(b)) >>> 0;
    }
    const n = this.doc.cols * this.doc.rows;
    for (let i = 0; i < n; i++) this._writeLayer(i);
    this.layerDirty = true;
    this.sheetRev++;
    this.viewport.requestRender();
  }

  _writeLayer(i) {
    const c = this._cellColor(i), d = this.layerData.data, j = i * 4;
    d[j] = (c >>> 16) & 255; d[j + 1] = (c >>> 8) & 255; d[j + 2] = c & 255; d[j + 3] = 255;
    this.layerDirty = true;
  }

  /* =========================================================
   * Pintar
   * ========================================================= */
  _paintCell(x, y) {
    const { cols, rows, target, painted } = this.doc;
    if (x < 0 || y < 0 || x >= cols || y >= rows) return false;
    const i = y * cols + x;
    const t = target[i];
    if (t < 0) return false;
    const prev = painted[i];
    let next;
    if (this.tool === 'erase') {
      next = -1;
    } else {
      if (this.selected < 0) return false;
      if (this.strict && t !== this.selected) return false;
      next = this.selected;
    }
    if (prev === next) return false;
    painted[i] = next;
    // Actualización incremental de contadores
    if (prev === t) { this.correct--; this.correctPer[t]--; }
    if (next === t) { this.correct++; this.correctPer[t]++; }
    this._writeLayer(i);
    this.touched.add(i);
    if (next >= 0) this.viewport.pulse(x, y);
    return true;
  }

  onDown(x, y, e) {
    if (this.view === 'colored') { this.setView('template'); }
    if (e.button === 2 && this.tool === 'paint') this._tempErase = true;
    if (this.tool === 'paint' && this.selected < 0 && !this._tempErase) {
      toast('Primero elige un color en la leyenda de abajo');
      return;
    }
    const prevTool = this.tool;
    if (this._tempErase) this.tool = 'erase';
    this.stroke = { before: this.doc.painted.slice(), last: [x, y], changed: false, prevTool };
    this.stroke.changed = this._paintCell(x, y);
    this.viewport.requestRender();
  }

  onMove(x, y) {
    const s = this.stroke;
    if (!s) return;
    const [lx, ly] = s.last;
    if (lx === x && ly === y) return;
    bresenham(lx, ly, x, y, (px, py) => { if (this._paintCell(px, py)) s.changed = true; });
    s.last = [x, y];
    this.viewport.requestRender();
  }

  onUp() {
    const s = this.stroke;
    this.stroke = null;
    if (!s) return;
    if (this._tempErase) { this.tool = s.prevTool; this._tempErase = false; }
    if (s.changed) this._commit(s.before);
  }

  onCancel() {
    const s = this.stroke;
    this.stroke = null;
    if (!s) return;
    if (this._tempErase) { this.tool = s.prevTool; this._tempErase = false; }
    if (s.changed) {
      this.doc.painted.set(s.before);
      this._recount();
      this._rebuildLayer();
    }
  }

  _commit(before) {
    const prevDone = this._prevDone || new Set();
    this.history.push(before);
    this.dirty = true;
    this._updateUndoUI();
    this._updateProgressUI();
    this.tl.record();
    this.saveSession();
    this._celebrate(prevDone);
  }

  /** Índices de los colores ya completados. */
  _computeDone() {
    const done = new Set();
    for (let k = 0; k < this.totalPer.length; k++) if (this.totalPer[k] > 0 && this.correctPer[k] === this.totalPer[k]) done.add(k);
    return done;
  }

  _syncDone() { this._prevDone = this._computeDone(); }

  /** Avisa de colores recién completados o de la hoja terminada. */
  _celebrate(prevDone) {
    const done = this._computeDone();
    const newly = [...done].filter((k) => !prevDone.has(k));
    this._prevDone = done;
    if (this.total > 0 && this.correct === this.total) {
      if (newly.length) toast('🎉 ¡Hoja completada! Puedes ocultar los números o descargar tu obra.', 'big', 5000);
      return;
    }
    if (newly.includes(this.selected)) {
      toast(`✓ Color ${this.selected + 1} completado`, 'ok');
      // Selecciona automáticamente el siguiente color pendiente
      const n = this.doc.palette.length;
      for (let d = 1; d < n; d++) {
        const k = (this.selected + d) % n;
        if (this.correctPer[k] < this.totalPer[k]) { this.select(k); break; }
      }
    }
  }

  undo() {
    if (!this.doc || this.stroke) return;
    const prev = this.history.undo(this.doc.painted.slice());
    if (prev) this._restore(prev);
  }

  redo() {
    if (!this.doc || this.stroke) return;
    const next = this.history.redo(this.doc.painted.slice());
    if (next) this._restore(next);
  }

  _restore(painted) {
    this.doc.painted.set(painted);
    this._recount();
    this._syncDone();
    this._rebuildLayer();
    this._updateUndoUI();
    this._updateProgressUI();
    this.dirty = true;
    this.saveSession();
  }

  /** Rellena automáticamente todas las celdas del número seleccionado. */
  fillSelected() {
    if (!this.doc) return;
    if (this.selected < 0) { toast('Elige primero un color de la leyenda'); return; }
    const before = this.doc.painted.slice();
    const { target, painted } = this.doc;
    let changed = false;
    for (let i = 0; i < target.length; i++) {
      if (target[i] === this.selected && painted[i] !== this.selected) { painted[i] = this.selected; changed = true; }
    }
    if (!changed) { toast(`El color ${this.selected + 1} ya está completo`); return; }
    this._recount();
    this._rebuildLayer();
    this._commit(before);
  }

  async resetProgress() {
    if (!this._hasProgress()) return;
    if (!(await confirmDialog('Se borrará todo lo que has coloreado en esta hoja. Podrás deshacerlo con Ctrl+Z.', { title: 'Reiniciar progreso', ok: 'Reiniciar', danger: true }))) return;
    const before = this.doc.painted.slice();
    this.doc.painted.fill(-1);
    this._recount();
    this._rebuildLayer();
    this._commit(before);
  }

  /* =========================================================
   * Selección de color / vistas
   * ========================================================= */
  select(k) {
    if (!this.doc) return;
    this.selected = clamp(k, -1, this.doc.palette.length - 1);
    document.querySelectorAll('#cbn-legend .legend-item').forEach((el) => {
      const on = +el.dataset.k === this.selected;
      el.classList.toggle('active', on);
      el.setAttribute('aria-selected', String(on));
      if (on) el.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'smooth' });
    });
    if (this.tool !== 'paint') this.setTool('paint');
    this._rebuildLayer();
    this.saveSession();
  }

  setTool(t) {
    this.tool = t;
    document.querySelectorAll('[data-cbn-tool]').forEach((b) => b.classList.toggle('active', b.dataset.cbnTool === t));
    this.viewport.updateCursor('draw');
  }

  setView(v) {
    this.view = v;
    document.querySelectorAll('#cbn-view button').forEach((b) => b.classList.toggle('active', b.dataset.view === v));
    this._updateZoomHint();
    this.viewport.requestRender();
    this.saveSession();
  }

  toggleNumbers(v = !this.hideNumbers) {
    this.hideNumbers = v;
    $('#cbn-hide-numbers').classList.toggle('active', v);
    this._updateZoomHint();
    this.viewport.requestRender();
    this.saveSession();
  }

  toggleHighlight(v = !this.highlight) {
    this.highlight = v;
    $('#cbn-highlight').classList.toggle('active', v);
    if (this.doc) this._rebuildLayer();
    this.saveSession();
  }

  toggleStrict(v = !this.strict) {
    this.strict = v;
    $('#cbn-strict').classList.toggle('active', v);
    this.saveSession();
  }

  /* =========================================================
   * Leyenda y progreso
   * ========================================================= */
  _buildLegend() {
    const el = $('#cbn-legend');
    el.innerHTML = '';
    this.doc.palette.forEach((c, k) => {
      const hex = intToHex(c);
      const b = document.createElement('button');
      b.className = 'legend-item';
      b.dataset.k = k;
      b.setAttribute('role', 'option');
      b.title = `Color ${k + 1} · ${hex.toUpperCase()}`;
      b.innerHTML = `<span class="legend-swatch" style="background:${hex};color:${contrastColor(c)}">${k + 1}</span>
        <span class="legend-hex">${hex}</span>
        <span class="legend-prog"><span></span></span>`;
      b.addEventListener('click', () => this.select(k));
      el.appendChild(b);
    });
  }

  _updateProgressUI() {
    if (!this.doc) return;
    const pct = this.total ? Math.floor((this.correct / this.total) * 100) : 0;
    $('#cbn-progress-fill').style.width = pct + '%';
    document.querySelectorAll('.cbn-pct').forEach((el) => { el.textContent = pct + '%'; });
    const items = document.querySelectorAll('#cbn-legend .legend-item');
    items.forEach((el) => {
      const k = +el.dataset.k;
      const tot = this.totalPer[k] || 0;
      const p = tot ? this.correctPer[k] / tot : 0;
      el.querySelector('.legend-prog span').style.width = (p * 100).toFixed(1) + '%';
      el.classList.toggle('done', tot > 0 && this.correctPer[k] === tot);
    });
  }

  _updateUndoUI() {
    $('#cbn-undo').disabled = !this.history.canUndo;
    $('#cbn-redo').disabled = !this.history.canRedo;
  }

  _updateZoomHint() {
    const show = !!this.doc && this.view === 'template' && !this.hideNumbers && this.viewport.scale < MIN_NUMBER_SCALE;
    $('#cbn-zoom-hint').hidden = !show;
  }

  /* =========================================================
   * Renderizado
   * ========================================================= */
  /** Glifo pre-renderizado de un número (por tamaño de celda y color). */
  _glyph(n, color, cellPx) {
    const key = n + '|' + color;
    let g = this.glyphs.get(key);
    if (!g) {
      const { canvas, ctx } = makeCanvas(cellPx, cellPx);
      ctx.fillStyle = color;
      ctx.font = font(numberFontSize(cellPx, n));
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(String(n), cellPx / 2, cellPx / 2 + cellPx * 0.03);
      g = canvas;
      this.glyphs.set(key, g);
    }
    return g;
  }

  _renderSheet(ctx, v) {
    const { cols, rows } = this.doc;
    const s = v.scale, x0 = v.ox, y0 = v.oy;
    // Rango de celdas visibles
    const cx0 = Math.max(0, Math.floor(-x0 / s)), cx1 = Math.min(cols, Math.ceil((v.width - x0) / s));
    const cy0 = Math.max(0, Math.floor(-y0 / s)), cy1 = Math.min(rows, Math.ceil((v.height - y0) / s));

    // Líneas de la cuadrícula: grises finas, como en las hojas impresas
    if (s >= 4) {
      ctx.lineWidth = 1;
      ctx.strokeStyle = this.view === 'colored' ? 'rgba(0,0,0,.12)' : 'rgba(0,0,0,.22)';
      ctx.beginPath();
      for (let x = cx0; x <= cx1; x++) { const px = Math.round(x0 + x * s) + 0.5; ctx.moveTo(px, y0 + cy0 * s); ctx.lineTo(px, y0 + cy1 * s); }
      for (let y = cy0; y <= cy1; y++) { const py = Math.round(y0 + y * s) + 0.5; ctx.moveTo(x0 + cx0 * s, py); ctx.lineTo(x0 + cx1 * s, py); }
      ctx.stroke();
    }

    // Números centrados en cada celda (solo vista plantilla y con zoom suficiente)
    if (this.view === 'template' && !this.hideNumbers && s >= MIN_NUMBER_SCALE) {
      const dpr = this.viewport.dpr;
      const cellPx = Math.max(4, Math.ceil(s * dpr));
      const gk = cellPx + '';
      if (gk !== this.glyphKey) { this.glyphs.clear(); this.glyphKey = gk; }
      // El glifo se escala ligeramente (escala fraccionaria): suavizado activado
      // solo para el texto, así los números no se deforman.
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';
      for (let y = cy0; y < cy1; y++) for (let x = cx0; x < cx1; x++) this._drawNumber(ctx, v, x, y, cellPx);
    }
    ctx.imageSmoothingEnabled = false;
  }

  /** Número (y marca de error) de una celda. */
  _drawNumber(ctx, v, x, y, cellPx) {
    const { cols, target, painted, palette } = this.doc;
    const s = v.scale, x0 = v.ox, y0 = v.oy;
    const i = y * cols + x;
    const t = target[i];
    if (t < 0) return;
    const p = painted[i];
    if (p === t) return; // correcta: se oculta el número
    let color = '#3c3c46';
    if (p >= 0) color = contrastColor(palette[p]);
    else if (this.highlight && t === this.selected) color = contrastColor(this.highlightColor);
    ctx.drawImage(this._glyph(t + 1, color, cellPx), x0 + x * s, y0 + y * s, s, s);
    if (p >= 0) {
      // Celda pintada con un color equivocado: marca roja en la esquina
      ctx.fillStyle = '#ff3b4f';
      ctx.beginPath();
      const px = Math.round(x0 + (x + 1) * s), py = Math.round(y0 + y * s) + 1, m = s * 0.32;
      ctx.moveTo(px - m, py); ctx.lineTo(px, py); ctx.lineTo(px, py + m); ctx.closePath();
      ctx.fill();
    }
  }

  /** Rehace en la copia guardada solo las celdas que cambiaron. */
  _repaintNumbers(ctx, v, cells) {
    if (this.view !== 'template' || this.hideNumbers || v.scale < MIN_NUMBER_SCALE) return;
    const { cols } = this.doc, s = v.scale;
    const cellPx = Math.max(4, Math.ceil(s * this.viewport.dpr));
    ctx.imageSmoothingEnabled = true;
    for (const i of cells) {
      const x = i % cols, y = (i / cols) | 0, px = v.ox + x * s, py = v.oy + y * s;
      if (px + s < 0 || py + s < 0 || px > v.width || py > v.height) continue;
      // Se borra la celda con sus bordes y se vuelven a trazar
      const ax = Math.round(px), ay = Math.round(py), bx = Math.round(px + s), by = Math.round(py + s);
      ctx.clearRect(ax, ay, bx - ax + 1, by - ay + 1);
      ctx.lineWidth = 1;
      ctx.strokeStyle = 'rgba(0,0,0,.22)';
      ctx.strokeRect(ax + 0.5, ay + 0.5, bx - ax, by - ay);
      this._drawNumber(ctx, v, x, y, cellPx);
    }
  }

  render(ctx, v) {
    if (!this.doc) return;
    const { cols, rows } = this.doc;
    const s = v.scale, x0 = v.ox, y0 = v.oy, W = cols * s, H = rows * s;

    // Sombra de la hoja
    softShadow(ctx, x0, y0, W, H, 4);
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(x0, y0, W, H);

    ctx.imageSmoothingEnabled = false;
    if (this.view === 'colored') {
      ctx.drawImage(this.solution, x0, y0, W, H);
    } else {
      if (this.layerDirty) { this.layerCtx.putImageData(this.layerData, 0, 0); this.layerDirty = false; }
      ctx.drawImage(this.layer, x0, y0, W, H);
    }

    // Cuadrícula y números: copia guardada; al pintar solo se rehacen las celdas tocadas
    const key = [this.sheetRev, this.view, this.hideNumbers, this.highlight, this.selected].join();
    const L = this.sheetLayer;
    if (this.touched.size) {
      if (L.matches(v, this.viewport.dpr, key)) this._repaintNumbers(L.ctx, v, this.touched);
      else L.invalidate();
      this.touched = new Set();
    }
    L.draw(ctx, v, this.viewport.dpr, key, (c) => this._renderSheet(c, v));

    // Borde exterior de la hoja
    ctx.strokeStyle = 'rgba(0,0,0,.45)';
    ctx.lineWidth = 1;
    ctx.strokeRect(Math.round(x0) - 0.5, Math.round(y0) - 0.5, Math.round(W) + 1, Math.round(H) + 1);
  }

  /* =========================================================
   * Guardar / exportar
   * ========================================================= */
  async save() {
    if (!this.doc) { toast('Primero crea una plantilla a partir de una imagen'); return false; }
    let name = this.doc.name;
    let id = this.doc.id && Projects.exists(this.doc.id) ? this.doc.id : null;
    if (!id) {
      name = await promptDialog('Guardar hoja', name || 'Mi hoja para colorear');
      if (!name) return false;
    }
    const newId = Projects.save(serializeCbn({ ...this.doc, id, name }));
    if (!newId) { toast('No hay espacio suficiente en el almacenamiento local', 'error'); return false; }
    this.doc.id = newId;
    this.doc.name = name;
    this.dirty = false;
    this._saveSession();
    toast(`«${name}» guardado (plantilla y progreso)`, 'ok');
    return true;
  }

  downloadItems() {
    if (!this.doc) return [{ title: 'Color por número' }, { label: 'Crea una plantilla primero', sub: 'Sube una imagen para empezar', icon: 'i-image', run: () => {} }];
    return [
      { title: 'Color por número' },
      { label: 'Speed art (video)…', sub: 'Mira y comparte cómo lo coloreaste', icon: 'i-play', run: () => this.openSpeedArt() },
      { label: 'Plantilla en blanco con números', sub: 'PNG para imprimir y colorear', icon: 'i-hash', run: () => this._dl(cbnTemplateCanvas(this.doc, { margin: 2 }), 'plantilla') },
      { label: 'Versión coloreada', sub: 'PNG con la solución pixel art', icon: 'i-image', run: () => this._dl(cbnColoredCanvas(this.doc), 'coloreada') },
      { label: 'Leyenda de colores', sub: 'PNG con números y códigos HEX', icon: 'i-grid', run: () => this._dl(cbnLegendCanvas(this.doc), 'leyenda') },
      { label: 'Hoja completa imprimible', sub: 'Plantilla + leyenda en un solo PNG', icon: 'i-file', run: () => this._dl(cbnSheetCanvas(this.doc), 'hoja') },
      { label: 'Mi progreso', sub: 'Plantilla con lo que llevas coloreado', icon: 'i-brush', run: () => this._dl(cbnTemplateCanvas(this.doc, { withProgress: true, margin: 2 }), 'progreso') },
      { label: 'Proyecto (JSON)', sub: 'Para compartir o importar', icon: 'i-share', run: () => this.app.exportJSON() },
    ];
  }

  /** Reproducción en cámara rápida de cómo se coloreó la hoja. */
  openSpeedArt() {
    this.tl.record();
    const { cols, rows, target, palette } = this.doc;
    const out = new Uint32Array(cols * rows);
    openSpeedArt({
      name: this.doc.name || 'Color por número', width: cols, height: rows, tl: this.doc.tl, offset: 1, grid: true,
      blank: () => new Int16Array(cols * rows).fill(-1),
      toPixels: (state) => {
        const p = state[0];
        for (let i = 0; i < out.length; i++) out[i] = target[i] < 0 ? 0 : (p[i] >= 0 ? palette[p[i]] : PAPER);
        return out;
      },
    });
  }

  async _dl(canvas, suffix) {
    try {
      const blob = await canvasToBlob(canvas);
      downloadBlob(blob, `${sanitizeFilename(this.doc.name || 'color-por-numero')}_${suffix}.png`);
    } catch (e) {
      toast(e.message || 'No se pudo generar la imagen', 'error');
    }
  }

  serialize() {
    return this.doc ? serializeCbn(this.doc) : null;
  }

  async loadDoc(doc) {
    if (this.doc && this.dirty && this._hasProgress() && !Projects.exists(this.doc.id)) {
      const ok = await confirmDialog('Tu hoja actual tiene progreso sin guardar. ¿Abrir otra de todos modos?', { title: 'Cambios sin guardar', ok: 'Abrir' });
      if (!ok) return false;
    }
    this.setDoc(doc);
    this.showWork();
    if (this.selected < 0) this.select(0); else this.select(this.selected);
    this._saveSession();
    return true;
  }

  /* =========================================================
   * Sesión
   * ========================================================= */
  _saveSession() {
    if (this.tl && this.doc) { this.tl.record(); this.tl.tidy(); }
    const ok = saveJSON('session:cbn', {
      doc: this.doc ? serializeCbn(this.doc) : null,
      dirty: !!this.dirty,
      ui: { selected: this.selected, view: this.view, hideNumbers: this.hideNumbers, highlight: this.highlight, strict: this.strict },
    });
    if (!ok && !this._warnedQuota) { this._warnedQuota = true; toast('Almacenamiento lleno: libera espacio en la galería', 'error', 4000); }
  }

  _restoreSession() {
    const s = loadJSON('session:cbn');
    if (s && s.ui) {
      this.view = s.ui.view === 'colored' ? 'colored' : 'template';
      this.hideNumbers = !!s.ui.hideNumbers;
      this.highlight = s.ui.highlight !== false;
      this.strict = s.ui.strict !== false;
    }
    $('#cbn-hide-numbers').classList.toggle('active', this.hideNumbers);
    $('#cbn-highlight').classList.toggle('active', this.highlight);
    $('#cbn-strict').classList.toggle('active', this.strict);
    document.querySelectorAll('#cbn-view button').forEach((b) => b.classList.toggle('active', b.dataset.view === this.view));
    if (s && s.doc) {
      try {
        this.selected = s.ui ? s.ui.selected | 0 : 0;
        this.setDoc(deserializeCbn(s.doc));
        this.dirty = !!s.dirty;
        this.select(this.selected);
        this.showWork();
        return;
      } catch (e) { console.warn('Sesión de color por número no válida', e); }
    }
    this.showSetup();
  }

  flush() { this.saveSession.flush(); }

  activate() {
    if (this.doc && !$('#cbn-work').hidden) this.viewport._resize();
  }

  themeChanged() { this.viewport.requestRender(); }

  handleKey(e) {
    if (!this.doc || $('#cbn-work').hidden) return false;
    const k = e.key.toLowerCase();
    if (k === 'b' || k === 'p') { this.setTool('paint'); return true; }
    if (k === 'e') { this.setTool('erase'); return true; }
    if (k === 'h') { this.setTool('pan'); return true; }
    if (k === 'n') { this.toggleNumbers(); return true; }
    if (k === 'v') { this.setView(this.view === 'template' ? 'colored' : 'template'); return true; }
    if (/^[1-9]$/.test(k) && +k <= this.doc.palette.length) { this.select(+k - 1); return true; }
    if (k === 'arrowright' || k === '.') { this.select((this.selected + 1) % this.doc.palette.length); return true; }
    if (k === 'arrowleft' || k === ',') { this.select((this.selected - 1 + this.doc.palette.length) % this.doc.palette.length); return true; }
    return false;
  }

  /* =========================================================
   * Eventos de la interfaz
   * ========================================================= */
  _bindUI() {
    const file = $('#cbn-file');
    file.addEventListener('change', (e) => {
      const f = e.target.files[0];
      e.target.value = '';
      if (f) this.setImage(f);
    });
    const dz = $('#cbn-drop');
    dz.addEventListener('dragover', (e) => { e.preventDefault(); dz.classList.add('drag'); });
    dz.addEventListener('dragleave', () => dz.classList.remove('drag'));
    dz.addEventListener('drop', (e) => {
      e.preventDefault();
      dz.classList.remove('drag');
      const f = e.dataTransfer.files[0];
      if (f) this.setImage(f);
    });
    const regen = debounce(() => this.generatePreview(), 80);
    $('#cbn-grid').addEventListener('change', () => {
      const custom = $('#cbn-grid').value === 'otro';
      $('#cbn-grid-custom').hidden = !custom;
      if (custom) { if (!$('#cbn-grid-custom').value) $('#cbn-grid-custom').value = '150'; $('#cbn-grid-custom').focus(); }
      regen();
    });
    $('#cbn-grid-custom').addEventListener('input', debounce(() => this.generatePreview(), 400));
    $('#cbn-colors').addEventListener('change', regen);
    $('#cbn-denoise').addEventListener('change', regen);
    $('#cbn-create').addEventListener('click', () => this.createFromPreview());
    $('#cbn-back').addEventListener('click', () => this.showWork());

    document.querySelectorAll('#cbn-view button').forEach((b) => b.addEventListener('click', () => this.setView(b.dataset.view)));
    document.querySelectorAll('[data-cbn-tool]').forEach((b) => b.addEventListener('click', () => this.setTool(b.dataset.cbnTool)));
    $('#cbn-undo').addEventListener('click', () => this.undo());
    $('#cbn-redo').addEventListener('click', () => this.redo());
    $('#cbn-fill-all').addEventListener('click', () => this.fillSelected());
    $('#cbn-hide-numbers').addEventListener('click', () => this.toggleNumbers());
    $('#cbn-highlight').addEventListener('click', () => this.toggleHighlight());
    $('#cbn-strict').addEventListener('click', () => this.toggleStrict());
    $('#cbn-new').addEventListener('click', () => this.showSetup());
    $('#cbn-reset').addEventListener('click', () => this.resetProgress());

    $('#view-cbn').querySelectorAll('[data-zoom]').forEach((b) => b.addEventListener('click', () => {
      const z = b.dataset.zoom;
      if (z === 'fit') this.viewport.fit(); else this.viewport.zoomAt(z === 'in' ? 1.4 : 1 / 1.4);
    }));

    // Rueda vertical sobre la leyenda → desplazamiento horizontal
    const legend = $('#cbn-legend');
    legend.addEventListener('wheel', (e) => {
      if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) { legend.scrollLeft += e.deltaY; e.preventDefault(); }
    }, { passive: false });
  }
}

/**
 * Modo Dibujo Libre: editor de pixel art.
 */
import { PixelViewport, makeCheckerPattern } from './viewport.js';
import { History } from './history.js';
import { DEFAULT_PALETTE } from './palettes.js';
import {
  clamp, hexToInt, intToHex, intToRgb, rgbToInt, bresenham, debounce, makeCanvas,
  pixelsToImageData, loadImageFromFile, sanitizeFilename, canvasToBlob, downloadBlob,
} from './utils.js';
import { loadJSON, saveJSON, serializeDraw, deserializeDraw, Projects } from './storage.js';
import { showDialog, confirmDialog, promptDialog, toast } from './ui.js';
import { pixelsToCanvas } from './exporter.js';
import { pixelate } from './imageProcessing.js';

const $ = (s) => document.querySelector(s);
const MAX_SIZE = 256;

export class DrawMode {
  constructor(app) {
    this.app = app;
    this.tool = 'pencil';
    this.color = hexToInt('#e8454f');
    this.brush = 1;
    this.mirrorX = false;
    this.mirrorY = false;
    this.showGrid = true;
    this.history = new History(100);
    this.customColors = (loadJSON('customColors', []) || []).filter((h) => hexToInt(h) !== null);
    this.stroke = null;
    this.hoverCell = null;
    this.saveSession = debounce(() => this._saveSession(), 500);

    this.viewport = new PixelViewport($('#draw-stage'), {
      render: (ctx, v) => this.render(ctx, v),
      onDown: (x, y, e) => this.onDown(x, y, e),
      onMove: (x, y) => this.onMove(x, y),
      onUp: () => this.onUp(),
      onCancel: () => this.onCancel(),
      onHover: (c) => { this.hoverCell = c; this._updateCoords(); },
      isPanTool: () => this.tool === 'pan',
      onViewChange: (v) => { $('#draw-zoom').textContent = Math.round(v.zoom * 100) + '%'; },
    });

    this._bindUI();
    this._buildPalette();
    this._buildCustomPalette();

    // Restaurar el trabajo en curso (o crear un lienzo de 32×32)
    const s = loadJSON('session:draw');
    let restored = false;
    if (s && s.doc) {
      try {
        this.setDoc(deserializeDraw(s.doc), { keepHistory: false });
        if (s.ui) {
          if (hexToInt(s.ui.color) !== null) this.color = hexToInt(s.ui.color);
          this.brush = clamp(s.ui.brush | 0 || 1, 1, 8);
          this.mirrorX = !!s.ui.mirrorX; this.mirrorY = !!s.ui.mirrorY;
          this.showGrid = s.ui.showGrid !== false;
        }
        this.dirty = !!s.dirty;
        restored = true;
      } catch (e) { console.warn('Sesión de dibujo no válida', e); }
    }
    if (!restored) this.newDoc(32, 32);
    this._syncUI();
  }

  /* =========================================================
   * Documento
   * ========================================================= */
  newDoc(w, h) {
    this.setDoc({ id: null, name: '', width: w, height: h, pixels: new Uint32Array(w * h) });
  }

  setDoc(doc, { keepHistory = false } = {}) {
    this.doc = doc;
    const { canvas, ctx } = makeCanvas(doc.width, doc.height);
    this.off = canvas; this.offCtx = ctx;
    this.imgData = ctx.createImageData(doc.width, doc.height);
    this._refreshImage();
    if (!keepHistory) this.history.clear();
    this.dirty = false;
    this.viewport.setWorld(doc.width, doc.height);
    $('#draw-size').textContent = `${doc.width} × ${doc.height}`;
    this._updateProjectLabel();
    this._updateUndoUI();
    this.saveSession();
  }

  _refreshImage() {
    pixelsToImageData(this.doc.pixels, this.doc.width, this.doc.height, this.imgData);
    this.imgDirty = true;
    this.viewport.requestRender();
  }

  /** Cambia un píxel actualizando también el ImageData (rápido, sin recorrer todo). */
  _set(x, y, c) {
    const { width: w, height: h, pixels } = this.doc;
    if (x < 0 || y < 0 || x >= w || y >= h) return false;
    const i = y * w + x;
    if (pixels[i] === c) return false;
    pixels[i] = c;
    const d = this.imgData.data, j = i * 4;
    d[j] = (c >>> 16) & 255; d[j + 1] = (c >>> 8) & 255; d[j + 2] = c & 255; d[j + 3] = (c >>> 24) & 255;
    this.imgDirty = true;
    return true;
  }

  /** Puntos espejados según los modos activos. */
  _mirrorPoints(x, y) {
    const { width: w, height: h } = this.doc;
    const pts = [[x, y]];
    if (this.mirrorX) pts.push([w - 1 - x, y]);
    if (this.mirrorY) pts.push([x, h - 1 - y]);
    if (this.mirrorX && this.mirrorY) pts.push([w - 1 - x, h - 1 - y]);
    return pts;
  }

  /** Aplica el pincel (cuadrado de brush×brush) en una celda. */
  _plot(x, y, c) {
    const n = this.brush;
    const off = Math.floor((n - 1) / 2);
    let changed = false;
    for (const [px, py] of this._mirrorPoints(x, y)) {
      for (let dy = 0; dy < n; dy++) {
        for (let dx = 0; dx < n; dx++) {
          // Para el espejo, el pincel se refleja también (por eso restamos)
          const ax = px === x ? px - off + dx : px + off - dx;
          const ay = py === y ? py - off + dy : py + off - dy;
          if (this._set(ax, ay, c)) changed = true;
        }
      }
    }
    return changed;
  }

  /**
   * Relleno por inundación (4-conexo) con pila y barrido por líneas.
   * Rellena la región contigua del mismo color exacto.
   */
  _floodFill(sx, sy, c) {
    const { width: w, height: h, pixels } = this.doc;
    if (sx < 0 || sy < 0 || sx >= w || sy >= h) return false;
    const target = pixels[sy * w + sx];
    if (target === c) return false;
    const stack = [[sx, sy]];
    let changed = false;
    while (stack.length) {
      let [x, y] = stack.pop();
      while (x >= 0 && pixels[y * w + x] === target) x--;
      x++;
      let up = false, down = false;
      while (x < w && pixels[y * w + x] === target) {
        this._set(x, y, c); changed = true;
        if (y > 0) {
          const t = pixels[(y - 1) * w + x] === target;
          if (t && !up) { stack.push([x, y - 1]); up = true; } else if (!t) up = false;
        }
        if (y < h - 1) {
          const t = pixels[(y + 1) * w + x] === target;
          if (t && !down) { stack.push([x, y + 1]); down = true; } else if (!t) down = false;
        }
        x++;
      }
    }
    return changed;
  }

  /* =========================================================
   * Entrada de dibujo
   * ========================================================= */
  onDown(x, y, e) {
    const inside = x >= 0 && y >= 0 && x < this.doc.width && y < this.doc.height;
    let tool = this.tool;
    if (e.altKey && (tool === 'pencil' || tool === 'fill')) tool = 'picker';
    if (e.button === 2 && tool === 'pencil') tool = 'eraser'; // clic derecho borra

    if (tool === 'picker') {
      if (!inside) return;
      const c = this.doc.pixels[y * this.doc.width + x];
      if (c === 0) { toast('Ese píxel está vacío'); return; }
      this.setColor(c);
      if (this.tool === 'picker') this.setTool('pencil');
      return;
    }

    const before = this.doc.pixels.slice();
    if (tool === 'fill') {
      if (!inside) return;
      let changed = false;
      for (const [px, py] of this._mirrorPoints(x, y)) changed = this._floodFill(px, py, this.color) || changed;
      if (changed) this._commit(before);
      return;
    }

    // Pincel / borrador: empieza un trazo
    const c = tool === 'eraser' ? 0 : this.color;
    this.stroke = { before, last: [x, y], color: c, changed: false };
    this.stroke.changed = this._plot(x, y, c);
    this._afterPaint();
  }

  onMove(x, y) {
    const s = this.stroke;
    if (!s) return;
    const [lx, ly] = s.last;
    if (lx === x && ly === y) return;
    // Interpolamos con Bresenham para que no haya huecos en trazos rápidos.
    bresenham(lx, ly, x, y, (px, py) => { if (this._plot(px, py, s.color)) s.changed = true; });
    s.last = [x, y];
    this._afterPaint();
  }

  onUp() {
    const s = this.stroke;
    this.stroke = null;
    if (s && s.changed) this._commit(s.before);
  }

  onCancel() {
    // Gesto de dos dedos: deshacemos el trazo parcial.
    const s = this.stroke;
    this.stroke = null;
    if (s && s.changed) {
      this.doc.pixels.set(s.before);
      this._refreshImage();
    }
  }

  _afterPaint() {
    this.viewport.requestRender();
  }

  _commit(before) {
    this.history.push(before);
    this.dirty = true;
    this._updateUndoUI();
    this.viewport.requestRender();
    this.saveSession();
  }

  undo() {
    if (this.stroke) return;
    const prev = this.history.undo(this.doc.pixels.slice());
    if (!prev) return;
    this._restore(prev);
  }

  redo() {
    if (this.stroke) return;
    const next = this.history.redo(this.doc.pixels.slice());
    if (!next) return;
    this._restore(next);
  }

  _restore(pixels) {
    // Si el historial contiene un lienzo de otro tamaño (p.ej. tras redimensionar)
    if (pixels.length !== this.doc.pixels.length) return;
    this.doc.pixels.set(pixels);
    this.dirty = true;
    this._refreshImage();
    this._updateUndoUI();
    this.saveSession();
  }

  /* =========================================================
   * Renderizado
   * ========================================================= */
  render(ctx, v) {
    const { width: w, height: h } = this.doc;
    if (this.imgDirty) { this.offCtx.putImageData(this.imgData, 0, 0); this.imgDirty = false; }
    const x0 = v.ox, y0 = v.oy, W = w * v.scale, H = h * v.scale;

    // Sombra del lienzo y fondo de transparencia (tablero)
    ctx.save();
    ctx.shadowColor = 'rgba(0,0,0,.35)';
    ctx.shadowBlur = 24;
    ctx.fillStyle = '#888';
    ctx.fillRect(x0, y0, W, H);
    ctx.restore();
    if (!this.checker) this.checker = makeCheckerPattern(ctx, 8, ...this.app.checkerColors());
    ctx.fillStyle = this.checker;
    ctx.fillRect(x0, y0, W, H);

    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(this.off, x0, y0, W, H);

    // Cuadrícula (solo si las celdas son suficientemente grandes)
    if (this.showGrid && v.scale >= 5) {
      const cx0 = Math.max(0, Math.floor(-x0 / v.scale)), cx1 = Math.min(w, Math.ceil((v.width - x0) / v.scale));
      const cy0 = Math.max(0, Math.floor(-y0 / v.scale)), cy1 = Math.min(h, Math.ceil((v.height - y0) / v.scale));
      ctx.lineWidth = 1;
      ctx.strokeStyle = 'rgba(128,128,140,.32)';
      ctx.beginPath();
      for (let x = cx0; x <= cx1; x++) { const px = Math.round(x0 + x * v.scale) + 0.5; ctx.moveTo(px, y0 + cy0 * v.scale); ctx.lineTo(px, y0 + cy1 * v.scale); }
      for (let y = cy0; y <= cy1; y++) { const py = Math.round(y0 + y * v.scale) + 0.5; ctx.moveTo(x0 + cx0 * v.scale, py); ctx.lineTo(x0 + cx1 * v.scale, py); }
      ctx.stroke();
      // Líneas guía cada 8 celdas
      if (w > 16 || h > 16) {
        ctx.strokeStyle = 'rgba(128,128,150,.6)';
        ctx.beginPath();
        for (let x = 8; x < w; x += 8) { const px = Math.round(x0 + x * v.scale) + 0.5; ctx.moveTo(px, y0); ctx.lineTo(px, y0 + H); }
        for (let y = 8; y < h; y += 8) { const py = Math.round(y0 + y * v.scale) + 0.5; ctx.moveTo(x0, py); ctx.lineTo(x0 + W, py); }
        ctx.stroke();
      }
    }

    // Ejes de espejo
    if (this.mirrorX || this.mirrorY) {
      ctx.save();
      ctx.strokeStyle = this.app.accent();
      ctx.lineWidth = 2;
      ctx.setLineDash([6, 5]);
      ctx.beginPath();
      if (this.mirrorX) { ctx.moveTo(x0 + W / 2, y0 - 10); ctx.lineTo(x0 + W / 2, y0 + H + 10); }
      if (this.mirrorY) { ctx.moveTo(x0 - 10, y0 + H / 2); ctx.lineTo(x0 + W + 10, y0 + H / 2); }
      ctx.stroke();
      ctx.restore();
    }

    // Borde del lienzo
    ctx.strokeStyle = 'rgba(128,128,150,.7)';
    ctx.lineWidth = 1;
    ctx.strokeRect(Math.round(x0) - 0.5, Math.round(y0) - 0.5, Math.round(W) + 1, Math.round(H) + 1);

    // Vista previa del pincel bajo el cursor
    if (this.hoverCell && !this.viewport.spaceHeld && (this.tool === 'pencil' || this.tool === 'eraser')) {
      const n = this.brush, off = Math.floor((n - 1) / 2);
      const [hx, hy] = this.hoverCell;
      for (const [px, py] of this._mirrorPoints(hx, hy)) {
        const bx = (px === hx ? px - off : px + off - n + 1), by = (py === hy ? py - off : py + off - n + 1);
        const rx = x0 + bx * v.scale, ry = y0 + by * v.scale, s = n * v.scale;
        if (this.tool === 'pencil') {
          ctx.globalAlpha = 0.55;
          ctx.fillStyle = intToHex(this.color);
          ctx.fillRect(rx, ry, s, s);
          ctx.globalAlpha = 1;
        }
        ctx.strokeStyle = 'rgba(255,255,255,.9)';
        ctx.strokeRect(rx + 0.5, ry + 0.5, s - 1, s - 1);
        ctx.strokeStyle = 'rgba(0,0,0,.6)';
        ctx.strokeRect(rx - 0.5, ry - 0.5, s + 1, s + 1);
      }
    }
  }

  /* =========================================================
   * Color y paleta
   * ========================================================= */
  setColor(c, from) {
    this.color = c >>> 0;
    const hex = intToHex(this.color);
    const [r, g, b] = intToRgb(this.color);
    $('#draw-current').style.background = hex;
    $('#draw-current-mobile').style.background = hex;
    if (from !== 'picker') $('#draw-color-input').value = hex;
    if (from !== 'hex') $('#draw-hex').value = hex.toUpperCase();
    if (from !== 'rgb') { $('#draw-r').value = r; $('#draw-g').value = g; $('#draw-b').value = b; }
    document.querySelectorAll('#draw-palette .swatch, #draw-custom-palette .swatch').forEach((s) => {
      s.classList.toggle('active', s.dataset.hex === hex);
    });
    if (this.tool === 'eraser' || this.tool === 'pan') this.setTool('pencil');
    this.viewport.requestRender();
    this.saveSession();
  }

  _buildPalette() {
    const el = $('#draw-palette');
    el.innerHTML = '';
    for (const hex of DEFAULT_PALETTE) el.appendChild(this._swatch(hex));
  }

  _buildCustomPalette() {
    const el = $('#draw-custom-palette');
    el.innerHTML = '';
    if (!this.customColors.length) {
      el.innerHTML = '<p class="muted small">Añade colores con el botón «Añadir».</p>';
      return;
    }
    for (const hex of this.customColors) el.appendChild(this._swatch(hex, true));
  }

  _swatch(hex, custom = false) {
    const b = document.createElement('button');
    b.className = 'swatch';
    b.style.background = hex;
    b.dataset.hex = hex.toLowerCase();
    b.title = hex.toUpperCase() + (custom ? ' · clic derecho para quitar' : '');
    b.setAttribute('aria-label', 'Color ' + hex);
    b.addEventListener('click', () => this.setColor(hexToInt(hex)));
    if (custom) {
      b.addEventListener('contextmenu', (e) => { e.preventDefault(); this.removeCustomColor(hex); });
    }
    if (intToHex(this.color) === hex.toLowerCase()) b.classList.add('active');
    return b;
  }

  addCustomColor() {
    const hex = intToHex(this.color);
    if (this.customColors.includes(hex)) { toast('Ese color ya está en Mis colores'); return; }
    this.customColors.push(hex);
    if (this.customColors.length > 64) this.customColors.shift();
    saveJSON('customColors', this.customColors);
    this._buildCustomPalette();
    toast('Color añadido a Mis colores', 'ok');
  }

  removeCustomColor(hex = intToHex(this.color)) {
    const i = this.customColors.indexOf(hex.toLowerCase());
    if (i < 0) { toast('Selecciona un color de «Mis colores» para quitarlo'); return; }
    this.customColors.splice(i, 1);
    saveJSON('customColors', this.customColors);
    this._buildCustomPalette();
  }

  /* =========================================================
   * Herramientas
   * ========================================================= */
  setTool(t) {
    this.tool = t;
    document.querySelectorAll('#view-draw [data-tool]').forEach((b) => b.classList.toggle('active', b.dataset.tool === t));
    this.viewport.updateCursor(t === 'picker' ? 'picker' : 'draw');
    this.viewport.requestRender();
  }

  setBrush(n) {
    this.brush = n;
    document.querySelectorAll('#draw-brush button').forEach((b) => b.classList.toggle('active', +b.dataset.size === n));
    this.saveSession();
  }

  toggleGrid(v = !this.showGrid) {
    this.showGrid = v;
    $('#draw-grid').classList.toggle('active', v);
    this.viewport.requestRender();
    this.saveSession();
  }

  toggleMirror(axis) {
    if (axis === 'x') this.mirrorX = !this.mirrorX; else this.mirrorY = !this.mirrorY;
    $('#draw-mirror-x').classList.toggle('active', this.mirrorX);
    $('#draw-mirror-y').classList.toggle('active', this.mirrorY);
    this.viewport.requestRender();
    this.saveSession();
  }

  _syncUI() {
    this.setColor(this.color);
    this.setBrush(this.brush);
    this.toggleGrid(this.showGrid);
    $('#draw-mirror-x').classList.toggle('active', this.mirrorX);
    $('#draw-mirror-y').classList.toggle('active', this.mirrorY);
    this.setTool(this.tool);
  }

  _updateUndoUI() {
    $('#draw-undo').disabled = !this.history.canUndo;
    $('#draw-redo').disabled = !this.history.canRedo;
  }

  _updateCoords() {
    $('#draw-coords').textContent = this.hoverCell ? `x ${this.hoverCell[0] + 1}, y ${this.hoverCell[1] + 1}` : '—';
  }

  _updateProjectLabel() {
    const el = $('#draw-project-name');
    el.textContent = this.doc.name ? `Proyecto: ${this.doc.name}` : 'Proyecto sin guardar';
  }

  /* =========================================================
   * Acciones de lienzo
   * ========================================================= */
  async askNewCanvas() {
    const body = document.createElement('div');
    const presets = [16, 32, 48, 64, 128];
    body.innerHTML = `
      <p>Elige un tamaño predefinido o uno personalizado (máx. ${MAX_SIZE}).</p>
      <div class="preset-grid">${presets.map((p) => `<button type="button" data-p="${p}">${p}×${p}</button>`).join('')}</div>
      <div class="two-col">
        <label class="field"><span>Ancho</span><input type="number" min="1" max="${MAX_SIZE}" id="nc-w" value="${this.doc.width}"></label>
        <label class="field"><span>Alto</span><input type="number" min="1" max="${MAX_SIZE}" id="nc-h" value="${this.doc.height}"></label>
      </div>
      ${this.dirty ? '<p class="small" style="color:var(--danger)">Los cambios no guardados del lienzo actual se perderán.</p>' : ''}`;
    const w = body.querySelector('#nc-w'), h = body.querySelector('#nc-h');
    const mark = () => body.querySelectorAll('[data-p]').forEach((b) => b.classList.toggle('active', +w.value === +b.dataset.p && +h.value === +b.dataset.p));
    body.querySelectorAll('[data-p]').forEach((b) => b.addEventListener('click', () => { w.value = h.value = b.dataset.p; mark(); }));
    w.addEventListener('input', mark); h.addEventListener('input', mark);
    mark();
    const res = await showDialog({
      title: 'Nuevo lienzo',
      body,
      actions: [{ label: 'Cancelar', value: null }, { label: 'Crear', value: 'ok', variant: 'primary' }],
      getValue: () => {
        const W = parseInt(w.value, 10), H = parseInt(h.value, 10);
        if (!(W >= 1 && W <= MAX_SIZE && H >= 1 && H <= MAX_SIZE)) { toast(`El tamaño debe estar entre 1 y ${MAX_SIZE}`, 'error'); return undefined; }
        return [W, H];
      },
    });
    if (!res) return;
    this.newDoc(res[0], res[1]);
    toast(`Lienzo de ${res[0]}×${res[1]} creado`, 'ok');
  }

  async clearCanvas() {
    if (!this.doc.pixels.some((p) => p !== 0)) return;
    if (!(await confirmDialog('Se borrarán todos los píxeles del lienzo. Podrás deshacerlo con Ctrl+Z.', { title: 'Limpiar lienzo', ok: 'Limpiar', danger: true }))) return;
    const before = this.doc.pixels.slice();
    this.doc.pixels.fill(0);
    this._refreshImage();
    this._commit(before);
  }

  /** Importa un PNG (u otra imagen) como lienzo editable. */
  async importImage(file) {
    try {
      const img = await loadImageFromFile(file);
      let w = img.width, h = img.height;
      let rgba;
      if (w <= MAX_SIZE && h <= MAX_SIZE) {
        // Copia 1:1 sin suavizado: ideal para pixel art existente.
        const { ctx } = makeCanvas(w, h);
        ctx.drawImage(img, 0, 0);
        rgba = ctx.getImageData(0, 0, w, h).data;
      } else {
        // Imagen grande: la reducimos a máx. 128 px de lado.
        const s = 128 / Math.max(w, h);
        const nw = Math.max(1, Math.round(w * s)), nh = Math.max(1, Math.round(h * s));
        rgba = pixelate(img, nw, nh);
        toast(`Imagen reducida de ${w}×${h} a ${nw}×${nh} píxeles`);
        w = nw; h = nh;
      }
      const pixels = new Uint32Array(w * h);
      for (let i = 0; i < pixels.length; i++) {
        const a = rgba[i * 4 + 3];
        pixels[i] = a < 128 ? 0 : rgbToInt(rgba[i * 4], rgba[i * 4 + 1], rgba[i * 4 + 2]);
      }
      const name = (file.name || 'Importado').replace(/\.[^.]+$/, '');
      this.setDoc({ id: null, name, width: w, height: h, pixels });
      this.dirty = true;
      this.saveSession();
      toast(`«${name}» importado (${w}×${h})`, 'ok');
    } catch (e) {
      toast(e.message || 'No se pudo importar la imagen', 'error');
    }
  }

  /* =========================================================
   * Guardar / exportar (llamado desde la barra superior)
   * ========================================================= */
  async save({ asNew = false } = {}) {
    let name = this.doc.name;
    let id = this.doc.id && Projects.exists(this.doc.id) && !asNew ? this.doc.id : null;
    if (!id || !name) {
      name = await promptDialog('Guardar dibujo', name || `Dibujo ${this.doc.width}×${this.doc.height}`);
      if (!name) return false;
    }
    const data = serializeDraw({ ...this.doc, id, name });
    const newId = Projects.save(data);
    if (!newId) { toast('No hay espacio suficiente en el almacenamiento local', 'error'); return false; }
    this.doc.id = newId;
    this.doc.name = name;
    this.dirty = false;
    this._updateProjectLabel();
    this._saveSession();
    toast(`«${name}» guardado en la galería`, 'ok');
    return true;
  }

  downloadItems() {
    return [
      { title: 'Dibujo' },
      { label: 'Descargar PNG…', sub: 'Elige la escala (píxeles nítidos)', icon: 'i-image', run: () => this.askDownloadPNG() },
      { label: 'Descargar PNG 1:1', sub: `${this.doc.width}×${this.doc.height} px, tamaño original`, icon: 'i-download', run: () => this.downloadPNG(1) },
      { label: 'Proyecto (JSON)', sub: 'Para compartir o importar', icon: 'i-share', run: () => this.app.exportJSON() },
    ];
  }

  async askDownloadPNG() {
    const { width: w, height: h } = this.doc;
    const scales = [1, 2, 4, 8, 16, 32].filter((s) => Math.max(w, h) * s <= 8192);
    const def = scales.reduce((best, s) => (Math.max(w, h) * s <= 1024 ? s : best), 1);
    const body = document.createElement('div');
    body.innerHTML = `<label class="field"><span>Escala</span><select id="dl-scale">${scales.map((s) => `<option value="${s}" ${s === def ? 'selected' : ''}>${s}× — ${w * s}×${h * s} px</option>`).join('')}</select></label>
      <p class="small">Cada píxel se exporta como un bloque de color exacto, sin suavizado.</p>`;
    const v = await showDialog({
      title: 'Descargar PNG', body,
      actions: [{ label: 'Cancelar', value: null }, { label: 'Descargar', value: 'ok', variant: 'primary' }],
      getValue: (b) => +b.querySelector('#dl-scale').value,
    });
    if (v) this.downloadPNG(v);
  }

  async downloadPNG(scale) {
    const c = pixelsToCanvas(this.doc.pixels, this.doc.width, this.doc.height, scale);
    const blob = await canvasToBlob(c);
    downloadBlob(blob, `${sanitizeFilename(this.doc.name || 'pixel-art')}${scale > 1 ? '_x' + scale : ''}.png`);
  }

  serialize() {
    return serializeDraw(this.doc);
  }

  /** Carga un documento desde la galería o un JSON importado. */
  async loadDoc(doc) {
    if (this.dirty && !(await confirmDialog('Tienes cambios sin guardar en el lienzo actual. ¿Abrir de todos modos?', { title: 'Cambios sin guardar', ok: 'Abrir' }))) return false;
    this.setDoc(doc);
    this._saveSession();
    return true;
  }

  /* =========================================================
   * Sesión (autoguardado para no perder nada al recargar)
   * ========================================================= */
  _saveSession() {
    const ok = saveJSON('session:draw', {
      doc: serializeDraw(this.doc),
      dirty: this.dirty,
      ui: { color: intToHex(this.color), brush: this.brush, mirrorX: this.mirrorX, mirrorY: this.mirrorY, showGrid: this.showGrid },
    });
    if (!ok && !this._warnedQuota) { this._warnedQuota = true; toast('Almacenamiento lleno: libera espacio en la galería', 'error', 4000); }
  }

  flush() { this.saveSession.flush(); }

  activate() { this.viewport._resize(); }

  themeChanged() { this.checker = null; this.viewport.requestRender(); }

  handleKey(e) {
    const k = e.key.toLowerCase();
    const map = { b: 'pencil', p: 'pencil', e: 'eraser', f: 'fill', i: 'picker', h: 'pan' };
    if (map[k]) { this.setTool(map[k]); return true; }
    if (k === 'g') { this.toggleGrid(); return true; }
    if (k === 'x') { this.toggleMirror('x'); return true; }
    if (k === 'y') { this.toggleMirror('y'); return true; }
    if (k === '[') { this._brushStep(-1); return true; }
    if (k === ']') { this._brushStep(1); return true; }
    return false;
  }

  _brushStep(d) {
    const sizes = [1, 2, 3, 4, 6];
    const i = clamp(sizes.indexOf(this.brush) + d, 0, sizes.length - 1);
    this.setBrush(sizes[i] || 1);
  }

  /* =========================================================
   * Eventos de la interfaz
   * ========================================================= */
  _bindUI() {
    document.querySelectorAll('#view-draw [data-tool]').forEach((b) => b.addEventListener('click', () => this.setTool(b.dataset.tool)));
    $('#draw-undo').addEventListener('click', () => this.undo());
    $('#draw-redo').addEventListener('click', () => this.redo());
    $('#draw-grid').addEventListener('click', () => this.toggleGrid());
    $('#draw-mirror-x').addEventListener('click', () => this.toggleMirror('x'));
    $('#draw-mirror-y').addEventListener('click', () => this.toggleMirror('y'));
    document.querySelectorAll('#draw-brush button').forEach((b) => b.addEventListener('click', () => this.setBrush(+b.dataset.size)));

    $('#draw-color-input').addEventListener('input', (e) => this.setColor(hexToInt(e.target.value), 'picker'));
    $('#draw-hex').addEventListener('input', (e) => {
      const c = hexToInt(e.target.value);
      if (c !== null && e.target.value.replace('#', '').length === 6) this.setColor(c, 'hex');
    });
    $('#draw-hex').addEventListener('change', (e) => {
      const c = hexToInt(e.target.value);
      if (c !== null) this.setColor(c); else e.target.value = intToHex(this.color).toUpperCase();
    });
    for (const id of ['#draw-r', '#draw-g', '#draw-b']) {
      $(id).addEventListener('input', () => {
        const v = ['#draw-r', '#draw-g', '#draw-b'].map((s) => clamp(parseInt($(s).value, 10) || 0, 0, 255));
        this.setColor(rgbToInt(...v), 'rgb');
      });
      $(id).addEventListener('change', (e) => { e.target.value = clamp(parseInt(e.target.value, 10) || 0, 0, 255); });
    }
    $('#draw-add-color').addEventListener('click', () => this.addCustomColor());
    $('#draw-remove-color').addEventListener('click', () => this.removeCustomColor());

    $('#draw-new').addEventListener('click', () => { this._closeSheet(); this.askNewCanvas(); });
    $('#draw-clear').addEventListener('click', () => { this._closeSheet(); this.clearCanvas(); });
    $('#draw-import').addEventListener('click', () => $('#draw-import-file').click());
    $('#draw-import-file').addEventListener('change', (e) => {
      const f = e.target.files[0];
      e.target.value = '';
      if (f) { this._closeSheet(); this.importImage(f); }
    });

    $('#view-draw').querySelectorAll('[data-zoom]').forEach((b) => b.addEventListener('click', () => {
      const z = b.dataset.zoom;
      if (z === 'fit') this.viewport.fit(); else this.viewport.zoomAt(z === 'in' ? 1.4 : 1 / 1.4);
    }));

    // Panel inferior en móvil
    $('#draw-panel-toggle').addEventListener('click', () => this._toggleSheet(true));
    $('#draw-panel-close').addEventListener('click', () => this._toggleSheet(false));
    $('#draw-backdrop').addEventListener('click', () => this._toggleSheet(false));
    // Al elegir un color en móvil, cerramos la hoja para seguir dibujando
    $('#draw-palette').addEventListener('click', (e) => { if (e.target.closest('.swatch') && window.innerWidth <= 820) setTimeout(() => this._toggleSheet(false), 120); });
    $('#draw-custom-palette').addEventListener('click', (e) => { if (e.target.closest('.swatch') && window.innerWidth <= 820) setTimeout(() => this._toggleSheet(false), 120); });

    // Arrastrar y soltar una imagen sobre el lienzo para importarla
    const stage = $('#draw-stage');
    stage.addEventListener('dragover', (e) => { e.preventDefault(); });
    stage.addEventListener('drop', (e) => {
      e.preventDefault();
      const f = e.dataTransfer.files[0];
      if (f && f.type.startsWith('image/')) this.importImage(f);
    });
  }

  _toggleSheet(open) {
    $('#draw-panel').classList.toggle('open', open);
    $('#draw-backdrop').classList.toggle('open', open);
  }

  _closeSheet() { this._toggleSheet(false); }
}


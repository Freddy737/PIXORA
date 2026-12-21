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
import { encodeGIF, spriteSheetCanvas, playSequence } from './animation.js';
import { TimelapseRecorder, emptyTimelapse } from './timelapse.js';
import { openSpeedArt } from './speedart.js';
import { compositeInto, compositePixel, ensureLayers } from './layers.js';

const $ = (s) => document.querySelector(s);
const MAX_SIZE = 512;
const MAX_LAYERS = 16;
const DUR_OPTIONS = [0, 40, 60, 80, 100, 120, 150, 200, 250, 300, 400, 500, 750, 1000, 1500, 2000];
const MAX_FRAMES = 120;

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
    this.cur = 0;            // fotograma activo
    this.layer = 0;          // capa activa
    this.sel = null;         // selección {x, y, w, h}
    this.clip = null;        // portapapeles interno {x, y, w, h, px}
    this.onion = false;      // papel cebolla
    this.playing = false;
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
        const d = deserializeDraw(s.doc);
        if (s.ui) { d.cur = s.ui.frame | 0; d.layer = s.ui.layer | 0; }
        this.setDoc(d, { keepHistory: false });
        if (s.ui) {
          this.onion = !!s.ui.onion;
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
    this.stop();
    // Todo documento tiene al menos un fotograma y una capa.
    // doc.cels[f][l] = píxeles de la capa l en el fotograma f.
    // doc.frames[f]  = imagen combinada (lo que se ve y se exporta).
    ensureLayers(doc);
    doc.fps = doc.fps || 8;
    doc.loop = doc.loop === 'pingpong' ? 'pingpong' : 'loop';
    this.cur = clamp(doc.cur | 0, 0, doc.frames.length - 1);
    delete doc.cur;
    this.layer = clamp(doc.layer | 0, 0, doc.layers.length - 1);
    delete doc.layer;
    doc.pixels = doc.frames[this.cur];
    this.sel = null;
    this.doc = doc;
    this._onionCache = null;
    const { canvas, ctx } = makeCanvas(doc.width, doc.height);
    this.off = canvas; this.offCtx = ctx;
    this.imgData = ctx.createImageData(doc.width, doc.height);
    this._refreshImage();
    if (!keepHistory) this.history.clear();
    this.dirty = false;
    // Speed art: graba cada cambio del lienzo para reproducirlo después
    if (!doc.tl) doc.tl = emptyTimelapse();
    const n = doc.width * doc.height;
    this.tl = new TimelapseRecorder(doc.tl, () => this.doc.frames, () => new Uint32Array(n));
    this.viewport.setWorld(doc.width, doc.height);
    $('#draw-size').textContent = `${doc.width} × ${doc.height}`;
    this._updateProjectLabel();
    this._updateUndoUI();
    this._buildTimeline();
    this._buildLayers();
    this._updateSelBar();
    this.saveSession();
  }

  /** Píxeles de la capa activa en el fotograma activo (lo que se edita). */
  cel() { return this.doc.cels[this.cur][this.layer]; }

  _pxState() { return { t: 'px', f: this.cur, l: this.layer, d: this.cel().slice() }; }

  _allState() {
    const d = this.doc;
    return { t: 'all', cels: d.cels.map((fc) => fc.map((c) => c.slice())), layers: d.layers.map((l) => ({ ...l })), durs: d.durs.slice(), cur: this.cur, layer: this.layer };
  }

  /** Recalcula la imagen combinada de un fotograma. */
  _recomposite(f = this.cur) {
    compositeInto(this.doc.frames[f], this.doc.cels[f], this.doc.layers);
    if (f === this.cur) this._refreshImage();
  }

  _recompositeAll() {
    const d = this.doc, n = d.width * d.height;
    d.frames = d.cels.map((fc) => compositeInto(new Uint32Array(n), fc, d.layers));
    this.cur = clamp(this.cur, 0, d.frames.length - 1);
    d.pixels = d.frames[this.cur];
    this._onionCache = null;
    this._refreshImage();
  }

  /** No se puede dibujar en una capa oculta (no verías lo que haces). */
  _canDraw() {
    if (this.doc.layers[this.layer].visible) return true;
    toast('La capa activa está oculta. Muéstrala (👁) para editarla.');
    return false;
  }

  _refreshImage() {
    pixelsToImageData(this.doc.pixels, this.doc.width, this.doc.height, this.imgData);
    this.imgDirty = true;
    this.viewport.requestRender();
  }

  /** Cambia un píxel actualizando también el ImageData (rápido, sin recorrer todo). */
  _set(x, y, c) {
    const { width: w, height: h } = this.doc;
    if (x < 0 || y < 0 || x >= w || y >= h) return false;
    const i = y * w + x;
    const cel = this.cel();
    if (cel[i] === c) return false;
    cel[i] = c;
    // Actualizamos solo este píxel de la imagen combinada
    const v = compositePixel(this.doc.cels[this.cur], this.doc.layers, i);
    const fr = this.doc.frames[this.cur];
    if (fr[i] !== v) {
      fr[i] = v;
      const d = this.imgData.data, j = i * 4;
      d[j] = (v >>> 16) & 255; d[j + 1] = (v >>> 8) & 255; d[j + 2] = v & 255; d[j + 3] = (v >>> 24) & 255;
      this.imgDirty = true;
    }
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
    const { width: w, height: h } = this.doc;
    const pixels = this.cel();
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

    if (this.playing) { this.stop(); return; }
    if (tool === 'select') { this._selStart(x, y); return; }
    if (tool === 'move') { this._moveStart(x, y); return; }
    if (!this._canDraw()) return;
    const before = this._pxState();
    if (tool === 'fill') {
      if (!inside) return;
      let changed = false;
      for (const [px, py] of this._mirrorPoints(x, y)) changed = this._floodFill(px, py, this.color) || changed;
      if (changed) this._commit(before);
      return;
    }
    if (tool === 'line' || tool === 'rect' || tool === 'ellipse') {
      this.stroke = { shape: tool, before, x0: x, y0: y, x1: x, y1: y, color: this.color, changed: false };
      this._drawShape();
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
    if (s.sel) { this._selUpdate(x, y); return; }
    if (s.move) { this._moveUpdate(x, y); return; }
    if (s.shape) {
      if (s.x1 === x && s.y1 === y) return;
      s.x1 = x; s.y1 = y;
      this._drawShape();
      return;
    }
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
    if (!s) return;
    if (s.sel) {
      // Un toque sin arrastrar quita la selección
      if (!s.dragged) this.sel = null;
      this._updateSelBar();
      this.viewport.requestRender();
      return;
    }
    if (s.changed) this._commit(s.before);
  }

  onCancel() {
    // Gesto de dos dedos: deshacemos el trazo parcial.
    const s = this.stroke;
    this.stroke = null;
    if (!s) return;
    if (s.sel) { this.sel = s.prevSel || null; this._updateSelBar(); this.viewport.requestRender(); return; }
    if (s.move && s.prevSel !== undefined) this.sel = s.prevSel;
    if (s.changed || s.move || s.shape) {
      this.cel().set(s.before.d);
      this._recomposite();
    }
  }

  /* ---------- Formas: línea, rectángulo y elipse ---------- */
  _drawShape() {
    const s = this.stroke;
    this.cel().set(s.before.d);
    const pts = new Map();
    const add = (x, y) => pts.set(y * 65536 + x, [x, y]);
    const { x0, y0, x1, y1 } = s;
    if (s.shape === 'line') bresenham(x0, y0, x1, y1, add);
    else if (s.shape === 'rect') {
      bresenham(x0, y0, x1, y0, add); bresenham(x1, y0, x1, y1, add);
      bresenham(x1, y1, x0, y1, add); bresenham(x0, y1, x0, y0, add);
    } else ellipseRect(x0, y0, x1, y1, add);
    for (const [x, y] of pts.values()) this._plot(x, y, s.color);
    s.changed = true;
    this._recomposite();
  }

  /* ---------- Selección ---------- */
  _clampCell(x, y) {
    return [clamp(x, 0, this.doc.width - 1), clamp(y, 0, this.doc.height - 1)];
  }

  _selStart(x, y) {
    const [cx, cy] = this._clampCell(x, y);
    this.stroke = { sel: true, x0: cx, y0: cy, dragged: false, prevSel: this.sel };
    this.sel = { x: cx, y: cy, w: 1, h: 1 };
    this.viewport.requestRender();
  }

  _selUpdate(x, y) {
    const s = this.stroke;
    const [cx, cy] = this._clampCell(x, y);
    if (cx !== s.x0 || cy !== s.y0) s.dragged = true;
    this.sel = { x: Math.min(s.x0, cx), y: Math.min(s.y0, cy), w: Math.abs(cx - s.x0) + 1, h: Math.abs(cy - s.y0) + 1 };
    this.viewport.requestRender();
  }

  _readRect(cel, r) {
    const { width: w, height: h } = this.doc;
    const out = new Uint32Array(r.w * r.h);
    for (let y = 0; y < r.h; y++) {
      const sy = r.y + y;
      if (sy < 0 || sy >= h) continue;
      for (let x = 0; x < r.w; x++) {
        const sx = r.x + x;
        if (sx >= 0 && sx < w) out[y * r.w + x] = cel[sy * w + sx];
      }
    }
    return out;
  }

  _clearRect(cel, r) {
    const { width: w, height: h } = this.doc;
    for (let y = Math.max(0, r.y); y < Math.min(h, r.y + r.h); y++) {
      for (let x = Math.max(0, r.x); x < Math.min(w, r.x + r.w); x++) cel[y * w + x] = 0;
    }
  }

  /** Pega píxeles (solo los no transparentes) en la posición dada. */
  _stamp(cel, px, pw, ph, ox, oy) {
    const { width: w, height: h } = this.doc;
    for (let y = 0; y < ph; y++) {
      const ty = oy + y;
      if (ty < 0 || ty >= h) continue;
      for (let x = 0; x < pw; x++) {
        const tx = ox + x, v = px[y * pw + x];
        if (v !== 0 && tx >= 0 && tx < w) cel[ty * w + tx] = v;
      }
    }
  }

  /** Mover: arrastra el contenido de la selección (o toda la capa si no hay selección). */
  _moveStart(x, y) {
    if (!this._canDraw()) return;
    const cel = this.cel();
    const rect = this.sel ? { ...this.sel } : { x: 0, y: 0, w: this.doc.width, h: this.doc.height };
    const base = cel.slice();
    const px = this._readRect(cel, rect);
    this._clearRect(base, rect);
    this.stroke = { move: true, before: this._pxState(), base, px, rect, sx: x, sy: y, dx: 0, dy: 0, changed: false, prevSel: this.sel };
  }

  _moveUpdate(x, y) {
    const s = this.stroke;
    const dx = x - s.sx, dy = y - s.sy;
    if (dx === s.dx && dy === s.dy) return;
    s.dx = dx; s.dy = dy;
    s.changed = dx !== 0 || dy !== 0;
    const cel = this.cel();
    cel.set(s.base);
    this._stamp(cel, s.px, s.rect.w, s.rect.h, s.rect.x + dx, s.rect.y + dy);
    if (s.prevSel) this.sel = { ...s.rect, x: s.rect.x + dx, y: s.rect.y + dy };
    this._recomposite();
  }

  /** Mueve la selección (o la capa) 1 píxel con las flechas del teclado. */
  nudge(dx, dy) {
    if (!this._canDraw()) return;
    const before = this._pxState();
    const cel = this.cel();
    const rect = this.sel ? { ...this.sel } : { x: 0, y: 0, w: this.doc.width, h: this.doc.height };
    const px = this._readRect(cel, rect);
    this._clearRect(cel, rect);
    this._stamp(cel, px, rect.w, rect.h, rect.x + dx, rect.y + dy);
    if (this.sel) this.sel = { ...rect, x: rect.x + dx, y: rect.y + dy };
    this._recomposite();
    this._commit(before);
  }

  selectAll() {
    this.sel = { x: 0, y: 0, w: this.doc.width, h: this.doc.height };
    this._updateSelBar();
    this.viewport.requestRender();
  }

  deselect() {
    this.sel = null;
    this._updateSelBar();
    this.viewport.requestRender();
  }

  copySel(silent = false) {
    if (!this.sel) { toast('Primero selecciona un área con la herramienta Selección'); return false; }
    const r = this.sel;
    this.clip = { ...r, px: this._readRect(this.cel(), r) };
    if (!silent) toast('Copiado. Pégalo en otro fotograma o capa.', 'ok');
    this._updateSelBar();
    return true;
  }

  cutSel() {
    if (!this._canDraw() || !this.copySel(true)) return;
    const before = this._pxState();
    this._clearRect(this.cel(), this.sel);
    this._recomposite();
    this._commit(before);
    toast('Recortado', 'ok');
  }

  /** Pega en el mismo lugar de donde se copió, listo para moverlo. */
  paste() {
    if (!this.clip) { toast('No hay nada copiado todavía'); return; }
    if (!this._canDraw()) return;
    const c = this.clip;
    const before = this._pxState();
    this._stamp(this.cel(), c.px, c.w, c.h, c.x, c.y);
    this.sel = { x: c.x, y: c.y, w: c.w, h: c.h };
    this._recomposite();
    this._commit(before);
    this.setTool('move');
  }

  deleteSel() {
    if (!this.sel || !this._canDraw()) return;
    const before = this._pxState();
    this._clearRect(this.cel(), this.sel);
    this._recomposite();
    this._commit(before);
  }

  /** Voltear o rotar 90° la selección (o toda la capa). */
  transform(kind) {
    if (!this._canDraw()) return;
    const before = this._pxState();
    const cel = this.cel();
    const r = this.sel ? { ...this.sel } : { x: 0, y: 0, w: this.doc.width, h: this.doc.height };
    const px = this._readRect(cel, r);
    const { w, h } = r;
    let out, nw = w, nh = h;
    if (kind === 'flipH') {
      out = new Uint32Array(w * h);
      for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) out[y * w + (w - 1 - x)] = px[y * w + x];
    } else if (kind === 'flipV') {
      out = new Uint32Array(w * h);
      for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) out[(h - 1 - y) * w + x] = px[y * w + x];
    } else {
      // Rotación de 90° en el sentido de las agujas del reloj
      nw = h; nh = w;
      out = new Uint32Array(w * h);
      for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) out[x * nw + (h - 1 - y)] = px[y * w + x];
    }
    this._clearRect(cel, r);
    // Al rotar, mantenemos el centro de la selección
    const ox = kind === 'rotate' ? r.x + Math.floor((w - nw) / 2) : r.x;
    const oy = kind === 'rotate' ? r.y + Math.floor((h - nh) / 2) : r.y;
    this._stamp(cel, out, nw, nh, ox, oy);
    if (this.sel) this.sel = { x: ox, y: oy, w: nw, h: nh };
    this._recomposite();
    this._commit(before);
  }

  _updateSelBar() {
    const bar = $('#sel-bar');
    if (!bar) return;
    const show = !!this.sel || this.tool === 'select' || this.tool === 'move';
    bar.hidden = !show;
    if (!show) return;
    const has = !!this.sel;
    bar.querySelectorAll('[data-sel]').forEach((b) => {
      const a = b.dataset.sel;
      if (a === 'paste') b.disabled = !this.clip;
      else if (a === 'all') b.disabled = false;
      else if (a === 'flipH' || a === 'flipV' || a === 'rotate') b.disabled = false;
      else b.disabled = !has;
    });
    const info = $('#sel-info');
    if (info) info.textContent = has ? `${this.sel.w}×${this.sel.h}` : (this.tool === 'move' ? 'Capa completa' : 'Arrastra para seleccionar');
  }

  _afterPaint() {
    this.viewport.requestRender();
  }

  /**
   * Historial con dos tipos de estado:
   *   {t:'px', f, d}        píxeles de un fotograma (dibujar, rellenar, limpiar)
   *   {t:'all', frames, cur} todos los fotogramas (añadir, borrar, mover…)
   */
  _commit(before) {
    this.history.push(before);
    this.dirty = true;
    this._updateUndoUI();
    this._updateThumb(this.cur);
    this._updateLayerThumbs();
    this.viewport.requestRender();
    this.tl.record();
    this.saveSession();
  }

  _capture(like) {
    if (like.t === 'px') {
      const fc = this.doc.cels[like.f];
      return { t: 'px', f: like.f, l: like.l, d: fc && fc[like.l] ? fc[like.l].slice() : null };
    }
    return this._allState();
  }

  undo() {
    if (this.stroke) return;
    const top = this.history.undoStack[this.history.undoStack.length - 1];
    if (!top) return;
    this._restore(this.history.undo(this._capture(top)));
  }

  redo() {
    if (this.stroke) return;
    const top = this.history.redoStack[this.history.redoStack.length - 1];
    if (!top) return;
    this._restore(this.history.redo(this._capture(top)));
  }

  _restore(st) {
    this.stop();
    const n = this.doc.width * this.doc.height;
    if (st.t === 'px') {
      const fc = this.doc.cels[st.f];
      if (!fc || !fc[st.l] || !st.d || st.d.length !== n) return;
      fc[st.l].set(st.d);
      if (this.layer !== st.l) { this.layer = st.l; this._buildLayers(); }
      compositeInto(this.doc.frames[st.f], fc, this.doc.layers);
      this.selectFrame(st.f, { silent: true });
      this._updateThumb(st.f);
      this._updateLayerThumbs();
    } else {
      if (!st.cels || !st.cels.length || st.cels[0][0].length !== n) return;
      this.doc.cels = st.cels.map((fc) => fc.map((c) => c.slice()));
      this.doc.layers = st.layers.map((l) => ({ ...l }));
      this.doc.durs = st.durs.slice();
      this.layer = clamp(st.layer, 0, this.doc.layers.length - 1);
      this.cur = clamp(st.cur, 0, this.doc.cels.length - 1);
      this._recompositeAll();
      this._buildTimeline();
      this._buildLayers();
      this.selectFrame(this.cur, { silent: true });
    }
    this.dirty = true;
    this._onionCache = null;
    this._refreshImage();
    this._updateUndoUI();
    this.tl.record();
    this.saveSession();
  }

  /* =========================================================
   * Animación: fotogramas, papel cebolla y reproducción
   * ========================================================= */
  selectFrame(i, { silent = false } = {}) {
    if (this.stroke) return;
    if (this.playing && !silent) this.stop();
    this.cur = clamp(i, 0, this.doc.frames.length - 1);
    this.doc.pixels = this.doc.frames[this.cur];
    this._onionCache = null;
    this._refreshImage();
    document.querySelectorAll('#tl-frames .tl-frame').forEach((b) => {
      const on = +b.dataset.i === this.cur;
      b.classList.toggle('active', on);
      if (on) b.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    });
    this._updateFrameButtons();
    this._updateDurUI();
    this._updateLayerThumbs();
    if (!silent) this.saveSession();
  }

  /** Cambio estructural (fotogramas o capas): guarda todo para deshacer. */
  _structural(fn) {
    this.stop();
    const before = this._allState();
    const next = fn();
    if (next === false) return;
    this.history.push(before);
    this.dirty = true;
    if (typeof next === 'number') this.cur = next;
    this._recompositeAll();
    this._buildTimeline();
    this._buildLayers();
    this.selectFrame(this.cur, { silent: true });
    this._updateUndoUI();
    this.tl.record();
    this.saveSession();
  }

  addFrame(copy = false) {
    if (this.doc.cels.length >= MAX_FRAMES) { toast(`Máximo ${MAX_FRAMES} fotogramas`); return; }
    const n = this.doc.width * this.doc.height;
    this._structural(() => {
      const d = this.doc;
      const fc = copy ? d.cels[this.cur].map((c) => c.slice()) : d.layers.map(() => new Uint32Array(n));
      d.cels.splice(this.cur + 1, 0, fc);
      d.durs.splice(this.cur + 1, 0, copy ? d.durs[this.cur] | 0 : 0);
      return this.cur + 1;
    });
  }

  async deleteFrame() {
    if (this.doc.cels.length <= 1) { toast('La animación necesita al menos un fotograma'); return; }
    this._structural(() => {
      this.doc.cels.splice(this.cur, 1);
      this.doc.durs.splice(this.cur, 1);
      return Math.min(this.cur, this.doc.cels.length - 1);
    });
  }

  moveFrame(d) {
    const j = this.cur + d;
    if (j < 0 || j >= this.doc.cels.length) return;
    this._structural(() => {
      const c = this.doc.cels, du = this.doc.durs;
      [c[this.cur], c[j]] = [c[j], c[this.cur]];
      [du[this.cur], du[j]] = [du[j], du[this.cur]];
      return j;
    });
  }

  /** Duración propia del fotograma actual (0 = según los FPS). */
  setFrameDuration(ms) {
    this.doc.durs[this.cur] = Math.max(0, ms | 0);
    this.dirty = true;
    this._buildTimeline();
    if (this.playing) { this.stop(); this.play(); }
    this.saveSession();
  }

  _frameDelay(i) { return this.doc.durs[i] || 1000 / this.doc.fps; }

  _updateDurUI() {
    const sel = $('#tl-dur');
    if (!sel || !this.doc) return;
    const v = this.doc.durs[this.cur] | 0;
    if (!DUR_OPTIONS.includes(v)) {
      const o = document.createElement('option'); o.value = v; o.textContent = `${v} ms`; sel.appendChild(o);
    }
    sel.value = String(v);
  }

  /* =========================================================
   * Capas
   * ========================================================= */
  selectLayer(i) {
    this.layer = clamp(i, 0, this.doc.layers.length - 1);
    this._buildLayers();
    this.saveSession();
  }

  addLayer() {
    if (this.doc.layers.length >= MAX_LAYERS) { toast(`Máximo ${MAX_LAYERS} capas`); return; }
    const n = this.doc.width * this.doc.height;
    this._structural(() => {
      const d = this.doc, at = this.layer + 1;
      let k = d.layers.length + 1;
      while (d.layers.some((l) => l.name === `Capa ${k}`)) k++;
      d.layers.splice(at, 0, { name: `Capa ${k}`, visible: true });
      d.cels.forEach((fc) => fc.splice(at, 0, new Uint32Array(n)));
      this.layer = at;
    });
  }

  duplicateLayer() {
    if (this.doc.layers.length >= MAX_LAYERS) { toast(`Máximo ${MAX_LAYERS} capas`); return; }
    this._structural(() => {
      const d = this.doc, at = this.layer + 1;
      d.layers.splice(at, 0, { name: (d.layers[this.layer].name + ' copia').slice(0, 40), visible: true });
      d.cels.forEach((fc) => fc.splice(at, 0, fc[this.layer].slice()));
      this.layer = at;
    });
  }

  async deleteLayer() {
    if (this.doc.layers.length <= 1) { toast('El dibujo necesita al menos una capa'); return; }
    const name = this.doc.layers[this.layer].name;
    if (!(await confirmDialog(`Se borrará «${name}» en todos los fotogramas. Podrás deshacerlo con Ctrl+Z.`, { title: 'Eliminar capa', ok: 'Eliminar', danger: true }))) return;
    this._structural(() => {
      const d = this.doc;
      d.layers.splice(this.layer, 1);
      d.cels.forEach((fc) => fc.splice(this.layer, 1));
      this.layer = Math.max(0, this.layer - 1);
    });
  }

  moveLayer(dir) {
    const j = this.layer + dir;
    if (j < 0 || j >= this.doc.layers.length) return;
    this._structural(() => {
      const d = this.doc, i = this.layer;
      [d.layers[i], d.layers[j]] = [d.layers[j], d.layers[i]];
      d.cels.forEach((fc) => { [fc[i], fc[j]] = [fc[j], fc[i]]; });
      this.layer = j;
    });
  }

  /** Combina la capa activa con la de abajo (en todos los fotogramas). */
  mergeDown() {
    if (this.layer === 0) { toast('No hay ninguna capa debajo para combinar'); return; }
    this._structural(() => {
      const d = this.doc, i = this.layer;
      for (const fc of d.cels) {
        const top = fc[i], low = fc[i - 1];
        if (d.layers[i].visible) for (let k = 0; k < top.length; k++) if (top[k] !== 0) low[k] = top[k];
        fc.splice(i, 1);
      }
      d.layers[i - 1].visible = d.layers[i - 1].visible || d.layers[i].visible;
      d.layers.splice(i, 1);
      this.layer = i - 1;
    });
  }

  toggleLayerVisible(i) {
    const l = this.doc.layers[i];
    l.visible = !l.visible;
    this.dirty = true;
    this._recompositeAll();
    this._buildTimeline();
    this._buildLayers();
    this.tl.record();
    this.saveSession();
  }

  async renameLayer() {
    const l = this.doc.layers[this.layer];
    const name = await promptDialog('Renombrar capa', l.name, { ok: 'Renombrar' });
    if (!name) return;
    l.name = name.slice(0, 40);
    this.dirty = true;
    this._buildLayers();
    this.saveSession();
  }

  _buildLayers() {
    const list = $('#layers-list');
    if (!list || !this.doc) return;
    list.innerHTML = '';
    const d = this.doc;
    for (let i = d.layers.length - 1; i >= 0; i--) {
      const l = d.layers[i];
      const row = document.createElement('div');
      row.className = 'layer-row' + (i === this.layer ? ' active' : '') + (l.visible ? '' : ' hidden-layer');
      row.dataset.i = i;
      const eye = document.createElement('button');
      eye.className = 'btn btn-icon layer-eye';
      eye.title = l.visible ? 'Ocultar capa' : 'Mostrar capa';
      eye.innerHTML = `<svg class="ic"><use href="#${l.visible ? 'i-eye' : 'i-eye-off'}"/></svg>`;
      eye.addEventListener('click', (e) => { e.stopPropagation(); this.toggleLayerVisible(i); });
      const thumb = this._layerThumb(i);
      const name = document.createElement('span');
      name.className = 'layer-name';
      name.textContent = l.name;
      row.append(eye, thumb, name);
      row.addEventListener('click', () => this.selectLayer(i));
      row.addEventListener('dblclick', () => this.renameLayer());
      list.appendChild(row);
    }
    $('#layer-up').disabled = this.layer >= d.layers.length - 1;
    $('#layer-down').disabled = this.layer <= 0;
    $('#layer-merge').disabled = this.layer <= 0;
    $('#layer-del').disabled = d.layers.length <= 1;
    const chip = $('#tl-layer-name');
    if (chip) chip.textContent = d.layers[this.layer].name;
  }

  _layerThumb(i) {
    const c = pixelsToCanvas(this.doc.cels[this.cur][i], this.doc.width, this.doc.height, 1);
    c.className = 'layer-thumb';
    return c;
  }

  _updateLayerThumbs() {
    document.querySelectorAll('#layers-list .layer-row').forEach((row) => {
      const i = +row.dataset.i;
      if (!this.doc.cels[this.cur] || !this.doc.cels[this.cur][i]) return;
      row.querySelector('canvas').replaceWith(this._layerThumb(i));
    });
  }

  toggleOnion(v = !this.onion) {
    this.onion = v;
    $('#tl-onion').classList.toggle('active', v);
    this.viewport.requestRender();
    this.saveSession();
  }

  setFps(fps) {
    this.doc.fps = clamp(fps | 0, 1, 30);
    $('#tl-fps').value = String(this.doc.fps);
    if (this.playing) { this.stop(); this.play(); }
    this.dirty = true;
    this.saveSession();
  }

  toggleLoopMode() {
    this.doc.loop = this.doc.loop === 'pingpong' ? 'loop' : 'pingpong';
    this._updateLoopUI();
    if (this.playing) { this.stop(); this.play(); }
    this.dirty = true;
    this.saveSession();
  }

  _updateLoopUI() {
    const pp = this.doc.loop === 'pingpong';
    const b = $('#tl-loop');
    b.querySelector('use').setAttribute('href', pp ? '#i-pingpong' : '#i-loop');
    b.title = pp ? 'Modo de repetición: ida y vuelta' : 'Modo de repetición: bucle';
    b.classList.toggle('active', pp);
  }

  togglePlay() { if (this.playing) this.stop(); else this.play(); }

  play() {
    if (this.doc.frames.length < 2) { toast('Añade más fotogramas para ver la animación'); return; }
    if (this.stroke) return;
    // Pre-renderizamos cada fotograma para que la reproducción sea fluida
    this._playCanvases = this.doc.frames.map((f) => pixelsToCanvas(f, this.doc.width, this.doc.height, 1));
    this._seq = playSequence(this.doc.frames.length, this.doc.loop);
    this._seqPos = 0;
    this.playIdx = this._seq[0];
    this.playing = true;
    $('#tl-play use').setAttribute('href', '#i-pause');
    $('#tl-play').title = 'Pausar (Enter)';
    // Cada fotograma dura lo que indique su duración propia o los FPS
    const step = () => {
      this._seqPos = (this._seqPos + 1) % this._seq.length;
      this.playIdx = this._seq[this._seqPos];
      document.querySelectorAll('#tl-frames .tl-frame').forEach((b) => b.classList.toggle('playing', +b.dataset.i === this.playIdx));
      this.viewport.requestRender();
      this._timer = setTimeout(step, this._frameDelay(this.playIdx));
    };
    this._timer = setTimeout(step, this._frameDelay(this.playIdx));
    this.viewport.requestRender();
  }

  stop() {
    if (!this.playing) return;
    clearTimeout(this._timer);
    this.playing = false;
    this._playCanvases = null;
    $('#tl-play use').setAttribute('href', '#i-play');
    $('#tl-play').title = 'Reproducir (Enter)';
    document.querySelectorAll('#tl-frames .tl-frame.playing').forEach((b) => b.classList.remove('playing'));
    this.viewport.requestRender();
  }

  _buildTimeline() {
    const el = $('#tl-frames');
    el.innerHTML = '';
    this.doc.frames.forEach((f, i) => {
      const b = document.createElement('button');
      b.className = 'tl-frame' + (i === this.cur ? ' active' : '');
      b.dataset.i = i;
      b.title = `Fotograma ${i + 1}`;
      const du = this.doc.durs[i] | 0;
      b.innerHTML = `<span>${i + 1}</span>` + (du ? `<em class="tl-ms">${du}</em>` : '');
      b.prepend(this._thumbCanvas(f));
      b.addEventListener('click', () => this.selectFrame(i));
      el.appendChild(b);
    });
    $('#tl-fps').value = String(this.doc.fps);
    this._updateLoopUI();
    $('#tl-onion').classList.toggle('active', this.onion);
    this._updateFrameButtons();
    this._updateDurUI();
  }

  _thumbCanvas(f) {
    const c = pixelsToCanvas(f, this.doc.width, this.doc.height, 1);
    const k = 38 / Math.max(this.doc.width, this.doc.height);
    c.style.width = Math.max(1, Math.round(this.doc.width * k)) + 'px';
    c.style.height = Math.max(1, Math.round(this.doc.height * k)) + 'px';
    return c;
  }

  _updateThumb(i) {
    const b = document.querySelector(`#tl-frames .tl-frame[data-i="${i}"]`);
    if (!b || !this.doc.frames[i]) return;
    b.querySelector('canvas').replaceWith(this._thumbCanvas(this.doc.frames[i]));
  }

  _updateFrameButtons() {
    const n = this.doc.frames.length;
    $('#tl-del').disabled = n <= 1;
    $('#tl-left').disabled = this.cur <= 0;
    $('#tl-right').disabled = this.cur >= n - 1;
  }

  /** Lienzos semitransparentes del fotograma anterior y siguiente. */
  _onionLayers() {
    if (this._onionCache) return this._onionCache;
    const fr = this.doc.frames, w = this.doc.width, h = this.doc.height;
    const prev = this.cur > 0 ? pixelsToCanvas(fr[this.cur - 1], w, h, 1) : null;
    const next = this.cur < fr.length - 1 ? pixelsToCanvas(fr[this.cur + 1], w, h, 1) : null;
    this._onionCache = { prev, next };
    return this._onionCache;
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
    if (this.playing && this._playCanvases) {
      ctx.drawImage(this._playCanvases[this.playIdx], x0, y0, W, H);
    } else {
      // Papel cebolla: fotograma anterior y siguiente en transparencia
      if (this.onion && this.doc.frames.length > 1) {
        const { prev, next } = this._onionLayers();
        if (next) { ctx.globalAlpha = 0.18; ctx.drawImage(next, x0, y0, W, H); }
        if (prev) { ctx.globalAlpha = 0.35; ctx.drawImage(prev, x0, y0, W, H); }
        ctx.globalAlpha = 1;
      }
      ctx.drawImage(this.off, x0, y0, W, H);
    }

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

    // Selección (líneas discontinuas animadas)
    if (this.sel && !this.playing) {
      const r = this.sel;
      const rx = Math.round(x0 + r.x * v.scale) + 0.5, ry = Math.round(y0 + r.y * v.scale) + 0.5;
      const rw = Math.round(r.w * v.scale) - 1, rh = Math.round(r.h * v.scale) - 1;
      ctx.save();
      ctx.lineWidth = 1.5;
      ctx.setLineDash([5, 4]);
      ctx.strokeStyle = '#000';
      ctx.strokeRect(rx, ry, rw, rh);
      ctx.lineDashOffset = 4.5;
      ctx.strokeStyle = '#fff';
      ctx.strokeRect(rx, ry, rw, rh);
      ctx.restore();
    }

    // Borde del lienzo
    ctx.strokeStyle = 'rgba(128,128,150,.7)';
    ctx.lineWidth = 1;
    ctx.strokeRect(Math.round(x0) - 0.5, Math.round(y0) - 0.5, Math.round(W) + 1, Math.round(H) + 1);

    // Vista previa del pincel bajo el cursor
    if (this.hoverCell && !this.playing && !this.viewport.spaceHeld && (this.tool === 'pencil' || this.tool === 'eraser' || this.tool === 'line' || this.tool === 'rect' || this.tool === 'ellipse') && !this.stroke) {
      const n = this.brush, off = Math.floor((n - 1) / 2);
      const [hx, hy] = this.hoverCell;
      for (const [px, py] of this._mirrorPoints(hx, hy)) {
        const bx = (px === hx ? px - off : px + off - n + 1), by = (py === hy ? py - off : py + off - n + 1);
        const rx = x0 + bx * v.scale, ry = y0 + by * v.scale, s = n * v.scale;
        if (this.tool !== 'eraser') {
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
    this.viewport.updateCursor(t === 'picker' ? 'picker' : t === 'move' ? 'move' : 'draw');
    this._updateSelBar();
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
    if (!this._canDraw()) return;
    const cel = this.cel();
    if (!cel.some((p) => p !== 0)) return;
    const what = this.doc.layers.length > 1 ? `de la capa «${this.doc.layers[this.layer].name}» en este fotograma` : (this.doc.cels.length > 1 ? 'de este fotograma' : 'del lienzo');
    if (!(await confirmDialog(`Se borrarán todos los píxeles ${what}. Podrás deshacerlo con Ctrl+Z.`, { title: 'Limpiar', ok: 'Limpiar', danger: true }))) return;
    const before = this._pxState();
    cel.fill(0);
    this._recomposite();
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
    const n = this.doc.frames.length;
    const items = [{ title: 'Dibujo' }];
    items.push({ label: 'Speed art (video)…', sub: 'Mira y comparte cómo hiciste tu dibujo', icon: 'i-play', run: () => this.openSpeedArt() });
    if (n > 1) {
      items.push(
        { label: 'GIF animado…', sub: `${n} fotogramas a ${this.doc.fps} FPS`, icon: 'i-film', run: () => this.askExportAnim('gif') },
        { label: 'Hoja de sprites (PNG)…', sub: 'Todos los fotogramas en una imagen', icon: 'i-grid', run: () => this.askExportAnim('sheet') },
      );
    }
    items.push(
      { label: n > 1 ? 'PNG del fotograma actual…' : 'Descargar PNG…', sub: 'Elige la escala (píxeles nítidos)', icon: 'i-image', run: () => this.askDownloadPNG() },
      { label: 'Descargar PNG 1:1', sub: `${this.doc.width}×${this.doc.height} px, tamaño original`, icon: 'i-download', run: () => this.downloadPNG(1) },
      { label: 'Proyecto (JSON)', sub: 'Para compartir o importar', icon: 'i-share', run: () => this.app.exportJSON() },
    );
    return items;
  }

  /** Abre la reproducción en cámara rápida del proceso de dibujo. */
  openSpeedArt() {
    this.stop();
    this.tl.record();
    const { width, height } = this.doc;
    const n = width * height;
    openSpeedArt({
      name: this.doc.name || 'Dibujo', width, height, tl: this.doc.tl, offset: 0,
      blank: () => new Uint32Array(n),
      toPixels: (state, f) => state[f] || state[0],
    });
  }

  /** Exporta la animación como GIF o como hoja de sprites. */
  async askExportAnim(kind) {
    const { width: w, height: h } = this.doc;
    const maxSide = kind === 'gif' ? 1024 : 4096;
    const scales = [1, 2, 4, 8, 16].filter((s) => Math.max(w, h) * s <= maxSide);
    const def = scales.reduce((best, s) => (Math.max(w, h) * s <= 512 ? s : best), 1);
    const body = document.createElement('div');
    body.innerHTML = `<label class="field"><span>Escala</span><select id="an-scale">${scales.map((s) => `<option value="${s}" ${s === def ? 'selected' : ''}>${s}× — ${w * s}×${h * s} px por fotograma</option>`).join('')}</select></label>
      <p class="small">${kind === 'gif'
        ? `${this.doc.frames.length} fotogramas a ${this.doc.fps} FPS, ${this.doc.loop === 'pingpong' ? 'ida y vuelta' : 'en bucle'}. Se repite sin fin.`
        : 'Los fotogramas se colocan en orden, de izquierda a derecha.'}</p>`;
    const scale = await showDialog({
      title: kind === 'gif' ? 'Exportar GIF animado' : 'Exportar hoja de sprites', body,
      actions: [{ label: 'Cancelar', value: null }, { label: 'Descargar', value: 'ok', variant: 'primary' }],
      getValue: (b) => +b.querySelector('#an-scale').value,
    });
    if (!scale) return;
    const base = sanitizeFilename(this.doc.name || 'animacion');
    try {
      if (kind === 'gif') {
        const blob = encodeGIF(this.doc.frames, w, h, { scale, fps: this.doc.fps, mode: this.doc.loop, delays: this.doc.durs });
        downloadBlob(blob, `${base}.gif`);
      } else {
        const { canvas, cols, rows } = spriteSheetCanvas(this.doc.frames, w, h, scale);
        downloadBlob(await canvasToBlob(canvas), `${base}_sprites_${cols}x${rows}.png`);
      }
    } catch (e) {
      toast(e.message || 'No se pudo exportar', 'error');
    }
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
    if (this.tl && !this.stroke) this.tl.record();
    const ok = saveJSON('session:draw', {
      doc: serializeDraw(this.doc),
      dirty: this.dirty,
      ui: { color: intToHex(this.color), brush: this.brush, mirrorX: this.mirrorX, mirrorY: this.mirrorY, showGrid: this.showGrid, frame: this.cur, layer: this.layer, onion: this.onion },
    });
    if (!ok && !this._warnedQuota) { this._warnedQuota = true; toast('Almacenamiento lleno: libera espacio en la galería', 'error', 4000); }
  }

  flush() { this.saveSession.flush(); }

  activate() { this.viewport._resize(); }

  themeChanged() { this.checker = null; this.viewport.requestRender(); }

  handleKey(e) {
    const k = e.key.toLowerCase();
    const map = { b: 'pencil', p: 'pencil', e: 'eraser', f: 'fill', i: 'picker', h: 'pan', m: 'select', v: 'move', l: 'line', r: 'rect', c: 'ellipse' };
    if (map[k]) { this.setTool(map[k]); return true; }
    if (k === 'escape') { this.deselect(); return true; }
    if (k === 'delete' || k === 'backspace') { if (this.sel) { this.deleteSel(); return true; } return false; }
    // Con una selección o la herramienta Mover, las flechas mueven 1 píxel
    if ((this.sel || this.tool === 'move') && k.startsWith('arrow')) {
      const d = { arrowleft: [-1, 0], arrowright: [1, 0], arrowup: [0, -1], arrowdown: [0, 1] }[k];
      if (d) { this.nudge(d[0], d[1]); return true; }
    }
    if (k === 'g') { this.toggleGrid(); return true; }
    if (k === 'x') { this.toggleMirror('x'); return true; }
    if (k === 'y') { this.toggleMirror('y'); return true; }
    if (k === 'arrowleft' || k === ',') { this.selectFrame(this.cur - 1); return true; }
    if (k === 'arrowright' || k === '.') { this.selectFrame(this.cur + 1); return true; }
    if (k === 'enter') { this.togglePlay(); return true; }
    if (k === 'o') { this.toggleOnion(); return true; }
    if (k === 'n') { this.addFrame(false); return true; }
    if (k === 'd') { this.addFrame(true); return true; }
    if (k === '[') { this._brushStep(-1); return true; }
    if (k === ']') { this._brushStep(1); return true; }
    return false;
  }

  /** Atajos con Ctrl/Cmd: copiar, cortar, pegar, seleccionar todo. */
  handleModKey(k) {
    if (k === 'c') { this.copySel(); return true; }
    if (k === 'x') { this.cutSel(); return true; }
    if (k === 'v') { this.paste(); return true; }
    if (k === 'a') { this.selectAll(); return true; }
    if (k === 'd') { this.deselect(); return true; }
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

    // Línea de tiempo
    $('#tl-play').addEventListener('click', () => this.togglePlay());
    $('#tl-fps').addEventListener('change', (e) => this.setFps(+e.target.value));
    $('#tl-loop').addEventListener('click', () => this.toggleLoopMode());
    $('#tl-onion').addEventListener('click', () => this.toggleOnion());
    $('#tl-add').addEventListener('click', () => this.addFrame(false));
    $('#tl-dup').addEventListener('click', () => this.addFrame(true));
    $('#tl-left').addEventListener('click', () => this.moveFrame(-1));
    $('#tl-right').addEventListener('click', () => this.moveFrame(1));
    $('#tl-del').addEventListener('click', () => this.deleteFrame());

    $('#tl-dur').addEventListener('change', (e) => this.setFrameDuration(+e.target.value));
    $('#tl-layer').addEventListener('click', () => this._openLayers());

    // Capas
    $('#layer-add').addEventListener('click', () => this.addLayer());
    $('#layer-dup').addEventListener('click', () => this.duplicateLayer());
    $('#layer-del').addEventListener('click', () => this.deleteLayer());
    $('#layer-up').addEventListener('click', () => this.moveLayer(1));
    $('#layer-down').addEventListener('click', () => this.moveLayer(-1));
    $('#layer-merge').addEventListener('click', () => this.mergeDown());
    $('#layer-rename').addEventListener('click', () => this.renameLayer());
    $('#draw-layers-toggle').addEventListener('click', () => this._openLayers());

    // Barra de selección
    document.querySelectorAll('#sel-bar [data-sel]').forEach((b) => b.addEventListener('click', () => {
      const a = b.dataset.sel;
      if (a === 'copy') this.copySel();
      else if (a === 'cut') this.cutSel();
      else if (a === 'paste') this.paste();
      else if (a === 'delete') this.deleteSel();
      else if (a === 'all') this.selectAll();
      else if (a === 'none') this.deselect();
      else this.transform(a);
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

  /** Muestra el panel de capas (en móvil abre la hoja inferior). */
  _openLayers() {
    if (window.innerWidth <= 820) this._toggleSheet(true);
    const sec = $('#layers-section');
    const panel = $('#draw-panel');
    panel.scrollTo({ top: Math.max(0, sec.offsetTop - panel.offsetTop - 8), behavior: 'smooth' });
    sec.classList.remove('flash'); void sec.offsetWidth; sec.classList.add('flash');
  }
}

/**
 * Elipse dentro de un rectángulo (algoritmo de Alois Zingl).
 * Llama a plot(x, y) para cada píxel del contorno.
 */
function ellipseRect(x0, y0, x1, y1, plot) {
  let a = Math.abs(x1 - x0), b = Math.abs(y1 - y0), b1 = b & 1;
  let dx = 4 * (1 - a) * b * b, dy = 4 * (b1 + 1) * a * a;
  let err = dx + dy + b1 * a * a, e2;
  if (x0 > x1) { x0 = x1; x1 += a; }
  if (y0 > y1) y0 = y1;
  y0 += (b + 1) >> 1; y1 = y0 - b1;
  a = 8 * a * a; b1 = 8 * b * b;
  do {
    plot(x1, y0); plot(x0, y0); plot(x0, y1); plot(x1, y1);
    e2 = 2 * err;
    if (e2 <= dy) { y0++; y1--; err += dy += a; }
    if (e2 >= dx || 2 * err > dy) { x0++; x1--; err += dx += b1; }
  } while (x0 <= x1);
  while (y0 - y1 <= b) {
    plot(x0 - 1, y0); plot(x1 + 1, y0++);
    plot(x0 - 1, y1); plot(x1 + 1, y1--);
  }
}

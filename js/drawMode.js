/**
 * Modo Dibujo Libre: editor de pixel art.
 */
import { PixelViewport, StaticLayer, makeCheckerPattern, softShadow } from './viewport.js';
import { History } from './history.js';
import { DEFAULT_PALETTE } from './palettes.js';
import {
  clamp, hexToInt, intToHex, intToRgb, rgbToInt, bresenham, debounce, makeCanvas, shadeColor,
  pixelsToImageData, loadImageFromFile, sanitizeFilename, canvasToBlob, downloadBlob, uid,
} from './utils.js';
import { loadJSON, saveJSON, serializeDraw, deserializeDraw, Projects } from './storage.js';
import { showDialog, closeDialog, confirmDialog, promptDialog, toast } from './ui.js';
import { pixelsToCanvas } from './exporter.js';
import { pixelate } from './imageProcessing.js';
import { encodeGIF, spriteSheetCanvas, playSequence } from './animation.js';
import { TimelapseRecorder, emptyTimelapse } from './timelapse.js';
import { openSpeedArt, pickMime } from './speedart.js';
import { compositeInto, compositePixel, ensureLayers, TAG_COLORS, BLEND_MODES, blendPixel, referenceInto } from './layers.js';
import { exportAseprite, importAseprite } from './aseprite.js';
import { Pro, FREE } from './pro.js';

const $ = (s) => document.querySelector(s);
const MAX_SIZE = 1024;
const MAX_LAYERS = 32;
// Límite de memoria: píxeles totales (fotogramas × capas × ancho × alto)
const MAX_TOTAL_PX = 48e6;
// Memoria máxima para deshacer (bytes aproximados)
const MAX_HISTORY_BYTES = 256e6;
const MAX_BRUSH = 100;       // tamaño máximo del pincel
const MAX_BRUSHES = 12;
const DUR_OPTIONS = [0, 8, 17, 25, 33, 40, 60, 80, 100, 120, 150, 200, 250, 300, 400, 500, 750, 1000, 1500, 2000];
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
    this.pixelPerfect = true;
    this.pressure = true;
    this.showPointer = true;   // puntero de precisión sobre el lienzo
    this.shadeDir = -1;      // -1 oscurecer, +1 aclarar
    this.playTag = -1;       // etiqueta que se reproduce (-1 = todo)
    this.audio = null;       // pista de audio {id, name, data, el}
    this.audioMuted = false;
    this.history = new History(100);
    this.customColors = (loadJSON('customColors', []) || []).filter((h) => hexToInt(h) !== null);
    this.stroke = null;
    this.hoverCell = null;
    this.cur = 0;            // fotograma activo
    this.layer = 0;          // capa activa
    this.sel = null;         // selección {x, y, w, h}
    this.clip = null;        // portapapeles interno {x, y, w, h, px}
    this.onion = false;      // papel cebolla
    this.onionCfg = { before: 1, after: 1, opacity: 40, tint: true, wrap: false, layer: false }; // ajustes del papel cebolla
    this.playing = false;
    this.brushShape = 'square';                 // forma del pincel: cuadrado o círculo
    this.stamp = null;                          // pincel personalizado {w, h, px}
    this.stampMono = false;                     // pintar el pincel con el color actual
    this.brushes = (loadJSON('brushes', []) || []).filter((b) => b && b.w > 0 && b.h > 0 && Array.isArray(b.px) && b.px.length === b.w * b.h);
    this.tilePreview = false;                   // vista repetida 3×3 (mosaicos sin costuras)
    this.tileSnap = true;                       // la selección se ajusta a los mosaicos
    // Guardado automático: espera a que dejes de dibujar y usa el tiempo libre del navegador
    this.saveSession = debounce(() => {
      if (this.stroke) { this.saveSession(); return; }
      const run = () => { if (this.stroke) { this.saveSession(); return; } try { this._saveSession(); } catch (err) { console.warn('No se pudo guardar la sesión', err); } };
      if (window.requestIdleCallback) requestIdleCallback(run, { timeout: 2000 }); else run();
    }, 1200);

    this.gridLayer = new StaticLayer();
    this.viewport = new PixelViewport($('#draw-stage'), {
      render: (ctx, v) => this.render(ctx, v),
      onDown: (x, y, e) => this.onDown(x, y, e),
      onMove: (x, y, e) => this.onMove(x, y, e),
      onUp: () => this.onUp(),
      onCancel: () => this.onCancel(),
      onHover: (c) => { this.hoverCell = c; this._updateCoords(); },
      isPanTool: () => this.tool === 'pan',
      wantsStabilizer: () => ['pencil', 'eraser', 'dither', 'shade'].includes(this.tool),
      wantsPointer: () => this.showPointer,
      onViewChange: (v) => { $('#draw-zoom').textContent = Math.round(v.zoom * 100) + '%'; },
    });

    this._bindUI();
    this._buildPalette();
    this._buildCustomPalette();
    this._buildBrushes();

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
          if (s.ui.onionCfg) Object.assign(this.onionCfg, s.ui.onionCfg);
          if (hexToInt(s.ui.color) !== null) this.color = hexToInt(s.ui.color);
          this.brush = clamp(s.ui.brush | 0 || 1, 1, MAX_BRUSH);
          this.mirrorX = !!s.ui.mirrorX; this.mirrorY = !!s.ui.mirrorY;
          this.showGrid = s.ui.showGrid !== false;
          this.pixelPerfect = s.ui.pixelPerfect !== false;
          this.pressure = s.ui.pressure !== false;
          this.showPointer = s.ui.showPointer !== false;
          this.shadeDir = s.ui.shadeDir === 1 ? 1 : -1;
          this.audioMuted = !!s.ui.audioMuted;
          this.brushShape = s.ui.brushShape === 'circle' ? 'circle' : 'square';
          this.stampMono = !!s.ui.stampMono;
          this.tilePreview = !!s.ui.tilePreview;
          this.tileSnap = s.ui.tileSnap !== false;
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
    this.playTag = -1;
    this._loadAudio();
    this._buildTimeline();
    this._buildLayers();
    this._buildIndexed();
    this._updateTileUI();
    this._updateSelBar();
    this.saveSession();
  }

  /* =========================================================
   * Audio (pista para sincronizar la animación)
   * El audio se guarda aparte (clave audio:<id>) para no reescribirlo
   * en cada autoguardado; el archivo .pixora lo incluye completo.
   * ========================================================= */
  _loadAudio() {
    const d = this.doc;
    if (this.audio && this.audio.el) this.audio.el.pause();
    this.audio = null;
    if (d.importAudio) {
      const id = uid();
      saveJSON('audio:' + id, { name: d.importAudio.name || 'audio', data: d.importAudio.data });
      d.audioId = id; d.audioName = d.importAudio.name || 'audio';
      delete d.importAudio;
    }
    if (d.audioId) {
      const rec = loadJSON('audio:' + d.audioId);
      if (rec && rec.data) this.audio = { id: d.audioId, name: rec.name, data: rec.data, el: new Audio(rec.data) };
      else { d.audioId = null; d.audioName = ''; }
    }
    this._updateAudioUI();
  }

  async addAudio(file) {
    if (file.size > 25 * 1024 * 1024) { toast('El audio es muy grande (máx. 25 MB)', 'error'); return; }
    const data = await new Promise((res, rej) => { const r = new FileReader(); r.onload = () => res(r.result); r.onerror = () => rej(r.error); r.readAsDataURL(file); });
    const id = uid();
    const name = (file.name || 'audio').slice(0, 80);
    saveJSON('audio:' + id, { name, data });
    this.doc.audioId = id; this.doc.audioName = name;
    this.dirty = true;
    this._loadAudio();
    this.saveSession();
    toast(`Audio «${name}» añadido. Suena al reproducir y en el video.`, 'ok', 3500);
  }

  removeAudio() {
    if (!this.audio) return;
    this.audio.el.pause();
    this.doc.audioId = null; this.doc.audioName = '';
    this.audio = null;
    this.dirty = true;
    this._updateAudioUI();
    this.saveSession();
  }

  _updateAudioUI() {
    const el = $('#audio-name');
    if (!el) return;
    el.textContent = this.audio ? `🎵 ${this.audio.name}` : 'Sin audio. Añade música, voces o efectos para sincronizar tu animación.';
    $('#audio-remove').disabled = !this.audio;
    $('#audio-mute').checked = this.audioMuted;
    $('#audio-mute').disabled = !this.audio;
  }

  exportExtras() {
    return this.audio ? { audio: { name: this.audio.name, data: this.audio.data } } : {};
  }

  /** Píxeles de la capa activa en el fotograma activo (lo que se edita). */
  cel() { return this.doc.cels[this.cur][this.layer]; }

  _pxState() { return { t: 'px', f: this.cur, l: this.layer, d: this.cel().slice() }; }

  _allState() {
    const d = this.doc;
    return { t: 'all', cels: d.cels.map((fc) => fc.map((c) => c.slice())), layers: d.layers.map((l) => ({ ...l })), durs: d.durs.slice(), tags: d.tags.map((t) => ({ ...t })), ipal: d.ipal ? d.ipal.slice() : null, cur: this.cur, layer: this.layer };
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
    this._refValid = false;
    pixelsToImageData(this.doc.pixels, this.doc.width, this.doc.height, this.imgData);
    this.imgDirty = true;
    this.dirtyBox = null;   // todo el lienzo
    this.viewport.requestRender();
  }

  /** Cambia un píxel actualizando también el ImageData (rápido, sin recorrer todo). */
  _set(x, y, c) {
    const { width: w, height: h } = this.doc;
    if (this.tilePreview && this.doc.tile) { x = ((x % w) + w) % w; y = ((y % h) + h) % h; }
    if (x < 0 || y < 0 || x >= w || y >= h) return false;
    const i = y * w + x;
    const cel = this.cel();
    if (cel[i] === c) return false;
    cel[i] = c;
    if (this.doc.layers[this.layer].ref) this._refValid = false;
    // Actualizamos solo este píxel de la imagen combinada
    const layers = this.doc.layers, L0 = layers[0];
    const v = layers.length === 1 && L0.visible && !L0.ref && !(L0.opacity < 1) && (!L0.blend || L0.blend === 'normal')
      ? c : compositePixel(this.doc.cels[this.cur], layers, i);
    const fr = this.doc.frames[this.cur];
    if (fr[i] !== v) {
      fr[i] = v;
      const d = this.imgData.data, j = i * 4;
      d[j] = (v >>> 16) & 255; d[j + 1] = (v >>> 8) & 255; d[j + 2] = v & 255; d[j + 3] = (v >>> 24) & 255;
      // Solo se vuelve a subir la zona tocada
      if (!this.imgDirty) { this.imgDirty = true; this.dirtyBox = [x, y, x, y]; } else if (this.dirtyBox) {
        const b = this.dirtyBox;
        if (x < b[0]) b[0] = x; else if (x > b[2]) b[2] = x;
        if (y < b[1]) b[1] = y; else if (y > b[3]) b[3] = y;
      }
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

  /** Filas del pincel: [primera, última] columna pintada en cada fila (cuadrado o círculo). */
  _brushSpans(n) {
    const round = this.brushShape === 'circle' && n >= 3;
    const key = n + (round ? 'c' : 's');
    if (this._spans && this._spans.key === key) return this._spans;
    const r2 = (n / 2) ** 2 - 0.5, a = [], b = [];
    for (let dy = 0; dy < n; dy++) {
      let i0 = 0;
      if (round) while (i0 < n && (i0 + 0.5 - n / 2) ** 2 + (dy + 0.5 - n / 2) ** 2 > r2) i0++;
      a.push(i0); b.push(n - 1 - i0);
    }
    return (this._spans = { key, a, b });
  }

  /**
   * Aplica el pincel en una celda. "prev" es la celda anterior del mismo trazo y
   * tamaño: lo que ya cubrió no se repite, así un pincel grande es igual de ágil.
   */
  _plot(x, y, c, n = this.brush, paint = null, prev = null) {
    const st = this.stroke;
    if (this.stamp && st && !st.shape && (st.tool === 'pencil' || st.tool === 'eraser' || st.tool === 'dither')) return this._plotStamp(x, y, c, paint);
    const off = Math.floor((n - 1) / 2);
    const { a, b } = this._brushSpans(n);
    const pts = this._mirrorPoints(x, y), old = prev ? this._mirrorPoints(prev[0], prev[1]) : null;
    let changed = false;
    for (let m = 0; m < pts.length; m++) {
      const [px, py] = pts[m];
      // Para el espejo, el pincel se refleja también (por eso restamos)
      const fx = px !== x, fy = py !== y;
      const ox = old ? old[m][0] : 0, oy = old ? old[m][1] : 0;
      const ofx = old && ox !== prev[0], ofy = old && oy !== prev[1];
      for (let dy = 0; dy < n; dy++) {
        const ay = fy ? py + off - dy : py - off + dy;
        const x0 = fx ? px + off - b[dy] : px - off + a[dy];
        const x1 = fx ? px + off - a[dy] : px - off + b[dy];
        let s0 = 1, s1 = 0;   // tramo ya pintado por el punto anterior
        if (old) {
          const pd = ofy ? oy + off - ay : ay - oy + off;
          if (pd >= 0 && pd < n) { s0 = ofx ? ox + off - b[pd] : ox - off + a[pd]; s1 = ofx ? ox + off - a[pd] : ox - off + b[pd]; }
        }
        for (let ax = x0; ax <= x1; ax++) {
          if (ax >= s0 && ax <= s1) { ax = s1; continue; }
          if (paint ? paint(ax, ay) : this._set(ax, ay, c)) changed = true;
        }
      }
    }
    return changed;
  }

  /** Pinta con un pincel personalizado (sus propios colores, o el color actual). */
  _plotStamp(x, y, c, paint) {
    const { w, h, px: data } = this.stamp;
    const hw = Math.floor(w / 2), hh = Math.floor(h / 2);
    let changed = false;
    for (const [px, py] of this._mirrorPoints(x, y)) {
      const fx = px !== x, fy = py !== y;
      for (let sy = 0; sy < h; sy++) {
        for (let sx = 0; sx < w; sx++) {
          const v = data[sy * w + sx];
          if (!v) continue;
          const tx = fx ? px + hw - sx : px - hw + sx;
          const ty = fy ? py + hh - sy : py - hh + sy;
          const col = c === 0 ? 0 : (this.stampMono ? c : v >>> 0);
          if (paint ? paint(tx, ty) : this._set(tx, ty, col)) changed = true;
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
      let c = this.doc.pixels[y * this.doc.width + x];
      if (c === 0 && this._refCanvas()) c = this._refBuf[y * this.doc.width + x];
      if (c === 0) { toast('Ese píxel está vacío'); return; }
      this.setColor(c);
      if (this.tool === 'picker') this.setTool('pencil');
      return;
    }

    if (this.playing) { this.stop(); return; }
    if (tool === 'select') { this._selStart(x, y); return; }
    if (tool === 'lasso') { this._lassoStart(x, y); return; }
    if (tool === 'move') { this._moveStart(x, y); return; }
    if (!this._canDraw()) return;
    if (tool !== 'eraser' && tool !== 'shade') this._ensureIndexedColor();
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

    // Pincel / borrador / tramado / sombreado: empieza un trazo
    const c = tool === 'eraser' ? 0 : this.color;
    const shadeDir = e.button === 2 ? -this.shadeDir : this.shadeDir;
    this.stroke = { before, last: [x, y], color: c, changed: false, tool, pts: [], shaded: new Set(), shadeDir };
    this.stroke.changed = this._strokePoint(x, y, e);
    this._afterPaint();
  }

  /** Tamaño del pincel según la presión del lápiz (Apple Pencil, S Pen…). */
  _pressureSize(e) {
    if (!this.pressure || !e || e.pointerType !== 'pen' || !(e.pressure > 0)) return this.brush;
    return clamp(Math.round(this.brush * Math.min(1, e.pressure * 1.4)), 1, this.brush);
  }

  /** Pinta un punto del trazo según la herramienta. */
  _strokePoint(x, y, e) {
    const s = this.stroke;
    const n = this._pressureSize(e);
    const w = this.doc.width;
    let paint = null;
    if (s.tool === 'dither') {
      // Tramado de tablero de ajedrez: solo una de cada dos celdas
      paint = (ax, ay) => (((ax + ay) & 1) === 0 ? this._set(ax, ay, s.color) : false);
    } else if (s.tool === 'shade') {
      // Sombreado: oscurece o aclara los píxeles ya pintados (una vez por trazo)
      const cel = this.cel();
      paint = (ax, ay) => {
        if (ax < 0 || ay < 0 || ax >= w || ay >= this.doc.height) return false;
        const i = ay * w + ax;
        if (s.shaded.has(i) || cel[i] === 0) return false;
        s.shaded.add(i);
        return this._set(ax, ay, shadeColor(cel[i], s.shadeDir));
      };
    }
    // Con pixel perfect (1 px) no hay solape que aprovechar
    const changed = this._plot(x, y, s.color, n, paint, n > 1 && s.plotN === n ? s.plotAt : null);
    s.plotAt = [x, y]; s.plotN = n;
    // Pixel perfect: quita las esquinas dobles de las líneas a mano alzada
    if (this.pixelPerfect && n === 1 && (s.tool === 'pencil' || s.tool === 'eraser')) {
      const pts = s.pts;
      pts.push([x, y, changed]);
      if (pts.length >= 3) {
        const [a, b, c] = pts.slice(-3);
        if ((a[0] === b[0] || a[1] === b[1]) && (c[0] === b[0] || c[1] === b[1]) && a[0] !== c[0] && a[1] !== c[1]) {
          // Si el trazo ya había pasado por esa esquina (un cruce), se queda
          if (b[2]) for (const [px, py] of this._mirrorPoints(b[0], b[1])) this._revert(px, py, s.before.d);
          pts.splice(pts.length - 2, 1);
        }
      }
    }
    return changed;
  }

  /** Devuelve una celda a como estaba antes del trazo. */
  _revert(x, y, d) {
    const { width: w, height: h } = this.doc;
    if (this.tilePreview && this.doc.tile) { x = ((x % w) + w) % w; y = ((y % h) + h) % h; }
    if (x >= 0 && y >= 0 && x < w && y < h) this._set(x, y, d[y * w + x]);
  }

  onMove(x, y, e) {
    const s = this.stroke;
    if (!s) return;
    if (s.lasso) { this._lassoUpdate(x, y); return; }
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
    let first = true;
    bresenham(lx, ly, x, y, (px, py) => {
      if (first) { first = false; return; }   // el punto inicial ya se pintó
      if (this._strokePoint(px, py, e)) s.changed = true;
    });
    s.last = [x, y];
    this._afterPaint();
  }

  onUp() {
    const s = this.stroke;
    this.stroke = null;
    if (!s) return;
    if (s.lasso) { this._lassoEnd(s); return; }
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
    if (s.sel || s.lasso) { this.sel = s.prevSel || null; this._updateSelBar(); this.viewport.requestRender(); return; }
    if (s.move && s.prevSel !== undefined) this.sel = s.prevSel;
    if (s.changed || s.move || s.shape) {
      this.cel().set(s.before.d);
      this._recomposite();
    }
  }

  /* ---------- Formas: línea, rectángulo y elipse ---------- */
  _drawShape() {
    const s = this.stroke;
    // Borra solo la vista previa anterior, sin recorrer todo el lienzo
    const w = this.doc.width, h = this.doc.height, wrap = this.tilePreview && this.doc.tile;
    if (s.cells) for (const i of s.cells) this._set(i % w, (i / w) | 0, s.before.d[i]);
    const cells = s.cells = [];
    const paint = (ax, ay) => {
      if (wrap) { ax = ((ax % w) + w) % w; ay = ((ay % h) + h) % h; }
      if (!this._set(ax, ay, s.color)) return false;
      cells.push(ay * w + ax);
      return true;
    };
    const pts = new Map();
    const add = (x, y) => pts.set(y * 65536 + x, [x, y]);
    const { x0, y0, x1, y1 } = s;
    if (s.shape === 'line') bresenham(x0, y0, x1, y1, add);
    else if (s.shape === 'rect') {
      bresenham(x0, y0, x1, y0, add); bresenham(x1, y0, x1, y1, add);
      bresenham(x1, y1, x0, y1, add); bresenham(x0, y1, x0, y0, add);
    } else ellipseRect(x0, y0, x1, y1, add);
    let prev = null;
    for (const p of pts.values()) { this._plot(p[0], p[1], s.color, this.brush, paint, prev); prev = p; }
    s.changed = cells.length > 0;
    this._afterPaint();
  }

  /* ---------- Selección ---------- */
  _clampCell(x, y) {
    return [clamp(x, 0, this.doc.width - 1), clamp(y, 0, this.doc.height - 1)];
  }

  _selStart(x, y) {
    const [cx, cy] = this._clampCell(x, y);
    this.stroke = { sel: true, x0: cx, y0: cy, dragged: false, prevSel: this.sel };
    this.sel = this._snapSel({ x: cx, y: cy, w: 1, h: 1 });
    this.viewport.requestRender();
  }

  /** Con el modo mosaico, la selección abarca mosaicos completos. */
  _snapSel(r) {
    const t = this.doc.tile;
    if (!t || !this.tileSnap) return r;
    const { width: W, height: H } = this.doc;
    const x0 = Math.floor(r.x / t.w) * t.w, y0 = Math.floor(r.y / t.h) * t.h;
    const x1 = Math.min(W, Math.ceil((r.x + r.w) / t.w) * t.w), y1 = Math.min(H, Math.ceil((r.y + r.h) / t.h) * t.h);
    return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
  }

  _selUpdate(x, y) {
    const s = this.stroke;
    const [cx, cy] = this._clampCell(x, y);
    if (cx !== s.x0 || cy !== s.y0) s.dragged = true;
    this.sel = this._snapSel({ x: Math.min(s.x0, cx), y: Math.min(s.y0, cy), w: Math.abs(cx - s.x0) + 1, h: Math.abs(cy - s.y0) + 1 });
    this.viewport.requestRender();
  }

  /* ---------- Selección de lazo (forma libre) ---------- */
  _lassoStart(x, y) {
    const [cx, cy] = this._clampCell(x, y);
    this.stroke = { lasso: true, pts: [[cx, cy]], prevSel: this.sel };
    this.sel = null;
    this.viewport.requestRender();
  }

  _lassoUpdate(x, y) {
    const s = this.stroke;
    const [cx, cy] = this._clampCell(x, y);
    const [lx, ly] = s.pts[s.pts.length - 1];
    if (lx === cx && ly === cy) return;
    s.pts.push([cx, cy]);
    this.viewport.requestRender();
  }

  /** Cierra el lazo: rellena el polígono y crea la máscara de la selección. */
  _lassoEnd(s) {
    const pts = s.pts;
    if (pts.length < 3) { this.sel = null; this._updateSelBar(); this.viewport.requestRender(); return; }
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const [x, y] of pts) { x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y); }
    const w = x1 - x0 + 1, h = y1 - y0 + 1, mask = new Uint8Array(w * h);
    // Interior (regla par-impar, en el centro de cada celda)
    for (let y = 0; y < h; y++) {
      const py = y0 + y;
      for (let x = 0; x < w; x++) {
        const px = x0 + x;
        let inside = false;
        for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
          const [xi, yi] = pts[i], [xj, yj] = pts[j];
          if ((yi > py) !== (yj > py) && px < ((xj - xi) * (py - yi)) / (yj - yi) + xi) inside = !inside;
        }
        if (inside) mask[y * w + x] = 1;
      }
    }
    // El contorno dibujado también queda dentro
    for (let i = 0; i < pts.length; i++) {
      const [ax, ay] = pts[i], [bx, by] = pts[(i + 1) % pts.length];
      bresenham(ax, ay, bx, by, (px, py) => { mask[(py - y0) * w + (px - x0)] = 1; });
    }
    this.sel = { x: x0, y: y0, w, h, mask };
    this._updateSelBar();
    this.viewport.requestRender();
  }

  /** ¿La celda (relativa al rectángulo) está dentro de la selección? */
  _inMask(r, x, y) { return !r.mask || r.mask[y * r.w + x] === 1; }

  /** Lee la selección; con lazo, lo de fuera queda transparente. */
  _readSel(cel, r) {
    const px = this._readRect(cel, r);
    if (r.mask) for (let i = 0; i < px.length; i++) if (!r.mask[i]) px[i] = 0;
    return px;
  }

  _clearSel(cel, r) {
    if (!r.mask) return this._clearRect(cel, r);
    const { width: w, height: h } = this.doc;
    for (let y = 0; y < r.h; y++) {
      const ty = r.y + y;
      if (ty < 0 || ty >= h) continue;
      for (let x = 0; x < r.w; x++) {
        const tx = r.x + x;
        if (tx >= 0 && tx < w && r.mask[y * r.w + x]) cel[ty * w + tx] = 0;
      }
    }
  }

  /** Bordes de la máscara (para dibujar las «hormigas»). */
  _maskEdges(r) {
    if (r._edges) return r._edges;
    const e = [], m = (x, y) => x >= 0 && y >= 0 && x < r.w && y < r.h && r.mask[y * r.w + x] === 1;
    for (let y = 0; y < r.h; y++) for (let x = 0; x < r.w; x++) {
      if (!m(x, y)) continue;
      if (!m(x, y - 1)) e.push(x, y, x + 1, y);
      if (!m(x, y + 1)) e.push(x, y + 1, x + 1, y + 1);
      if (!m(x - 1, y)) e.push(x, y, x, y + 1);
      if (!m(x + 1, y)) e.push(x + 1, y, x + 1, y + 1);
    }
    Object.defineProperty(r, '_edges', { value: e, enumerable: false, configurable: true });
    return e;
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
    const px = this._readSel(cel, rect);
    this._clearSel(base, rect);
    this.stroke = { move: true, before: this._pxState(), base, px, rect, sx: x, sy: y, dx: 0, dy: 0, changed: false, prevSel: this.sel };
  }

  _moveUpdate(x, y) {
    const s = this.stroke;
    let dx = x - s.sx, dy = y - s.sy;
    const t = this.doc.tile;
    if (t && this.tileSnap) { dx = Math.round(dx / t.w) * t.w; dy = Math.round(dy / t.h) * t.h; }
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
    const px = this._readSel(cel, rect);
    this._clearSel(cel, rect);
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
    this.clip = { ...r, px: this._readSel(this.cel(), r) };
    if (!silent) toast('Copiado. Pégalo en otro fotograma o capa.', 'ok');
    this._updateSelBar();
    return true;
  }

  cutSel() {
    if (!this._canDraw() || !this.copySel(true)) return;
    const before = this._pxState();
    this._clearSel(this.cel(), this.sel);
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
    this.sel = c.mask ? { x: c.x, y: c.y, w: c.w, h: c.h, mask: c.mask } : { x: c.x, y: c.y, w: c.w, h: c.h };
    this._recomposite();
    this._commit(before);
    this.setTool('move');
  }

  deleteSel() {
    if (!this.sel || !this._canDraw()) return;
    const before = this._pxState();
    this._clearSel(this.cel(), this.sel);
    this._recomposite();
    this._commit(before);
  }

  /** Voltear o rotar 90° la selección (o toda la capa). */
  transform(kind) {
    if (!this._canDraw()) return;
    const before = this._pxState();
    const cel = this.cel();
    const r = this.sel ? { ...this.sel } : { x: 0, y: 0, w: this.doc.width, h: this.doc.height };
    const px = this._readSel(cel, r);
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
    // La máscara del lazo se transforma igual que los píxeles
    let outMask = null;
    if (r.mask) {
      outMask = new Uint8Array(w * h);
      for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
        const v = r.mask[y * w + x];
        if (kind === 'flipH') outMask[y * w + (w - 1 - x)] = v;
        else if (kind === 'flipV') outMask[(h - 1 - y) * w + x] = v;
        else outMask[x * nw + (h - 1 - y)] = v;
      }
    }
    this._clearSel(cel, r);
    // Al rotar, mantenemos el centro de la selección
    const ox = kind === 'rotate' ? r.x + Math.floor((w - nw) / 2) : r.x;
    const oy = kind === 'rotate' ? r.y + Math.floor((h - nh) / 2) : r.y;
    this._stamp(cel, out, nw, nh, ox, oy);
    if (this.sel) this.sel = outMask ? { x: ox, y: oy, w: nw, h: nh, mask: outMask } : { x: ox, y: oy, w: nw, h: nh };
    this._recomposite();
    this._commit(before);
  }

  _updateSelBar() {
    const bar = $('#sel-bar');
    if (!bar) return;
    const show = !!this.sel || this.tool === 'select' || this.tool === 'lasso' || this.tool === 'move';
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
    if (info) info.textContent = has ? `${this.sel.w}×${this.sel.h}` : (this.tool === 'move' ? 'Capa completa' : this.tool === 'lasso' ? 'Dibuja el contorno' : 'Arrastra para seleccionar');
  }

  _afterPaint() {
    this.viewport.requestRender();
  }

  /**
   * Historial con dos tipos de estado:
   *   {t:'px', f, d}        píxeles de un fotograma (dibujar, rellenar, limpiar)
   *   {t:'all', frames, cur} todos los fotogramas (añadir, borrar, mover…)
   */
  /** Tamaño aproximado (bytes) de un estado guardado para deshacer. */
  _stateBytes(st) {
    if (st.t === 'px') return st.d ? st.d.length * 4 : 0;
    let b = 0;
    for (const fc of st.cels || []) for (const c of fc) b += c.length * 4;
    return b;
  }

  /** Con lienzos grandes, deshacer guarda menos pasos para no agotar la memoria. */
  _pruneHistory() {
    const u = this.history.undoStack;
    let total = 0;
    for (const st of u) total += this._stateBytes(st);
    while (u.length > 1 && total > MAX_HISTORY_BYTES) total -= this._stateBytes(u.shift());
  }

  /** ¿Cabe en memoria un documento con este número de cels? */
  _memOk(nCels) {
    if (nCels * this.doc.width * this.doc.height <= MAX_TOTAL_PX) return true;
    toast('Con este tamaño de lienzo no caben más fotogramas o capas', 'error', 3500);
    return false;
  }

  /** Las miniaturas se actualizan al terminar de dibujar, sin frenar el trazo siguiente. */
  _scheduleThumbs() {
    clearTimeout(this._thumbT);
    this._thumbT = setTimeout(() => {
      if (this.stroke) { this._scheduleThumbs(); return; }
      this._updateThumb(this.cur);
      this._updateLayerThumbs(this.layer);
    }, 150);
  }

  _commit(before) {
    this.history.push(before);
    this._pruneHistory();
    this.dirty = true;
    this._updateUndoUI();
    this._scheduleThumbs();
    this.viewport.requestRender();
    this.tl.record({ only: before.t === 'px' ? before.f : -1 });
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
    this.viewport?._flushPen?.();
    if (this.stroke) return;
    const top = this.history.undoStack[this.history.undoStack.length - 1];
    if (!top) return;
    this._restore(this.history.undo(this._capture(top)));
  }

  redo() {
    this.viewport?._flushPen?.();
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
      this.doc.tags = (st.tags || []).map((t) => ({ ...t }));
      this.doc.ipal = st.ipal ? st.ipal.slice() : null;
      this._buildIndexed();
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
    this._pruneHistory();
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
    if (!this._memOk((this.doc.cels.length + 1) * this.doc.layers.length)) return;
    const n = this.doc.width * this.doc.height;
    this._structural(() => {
      const d = this.doc;
      const fc = copy ? d.cels[this.cur].map((c) => c.slice()) : d.layers.map(() => new Uint32Array(n));
      d.cels.splice(this.cur + 1, 0, fc);
      d.durs.splice(this.cur + 1, 0, copy ? d.durs[this.cur] | 0 : 0);
      this._shiftTags(this.cur + 1, 1);
      return this.cur + 1;
    });
  }

  async deleteFrame() {
    if (this.doc.cels.length <= 1) { toast('La animación necesita al menos un fotograma'); return; }
    this._structural(() => {
      this.doc.cels.splice(this.cur, 1);
      this.doc.durs.splice(this.cur, 1);
      this._shiftTags(this.cur, -1);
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

  /** Ajusta las etiquetas al insertar (+1) o borrar (-1) el fotograma k. */
  _shiftTags(k, delta) {
    const n = this.doc.cels.length;
    this.doc.tags = this.doc.tags.filter((t) => {
      if (delta > 0) {
        if (t.from >= k) { t.from++; t.to++; } else if (t.to >= k - 1 && t.to < k) { /* añadido justo detrás: lo incluimos */ t.to++; } else if (t.to >= k) t.to++;
      } else {
        if (t.from > k) t.from--;
        if (t.to >= k) t.to--;
        if (t.to < t.from) return false;
      }
      t.from = clamp(t.from, 0, n - 1); t.to = clamp(t.to, t.from, n - 1);
      return true;
    });
    if (this.playTag >= this.doc.tags.length) this.playTag = -1;
  }

  /** Rango de fotogramas que se reproduce/exporta (etiqueta o todo). */
  _range(tagIdx = this.playTag) {
    const t = this.doc.tags[tagIdx];
    return t ? [t.from, t.to] : [0, this.doc.cels.length - 1];
  }

  /** Ventana de etiquetas: crear, reproducir y borrar animaciones con nombre. */
  async openTags() {
    const d = this.doc;
    const body = document.createElement('div');
    const render = () => {
      const n = d.cels.length;
      body.innerHTML = `
        <p class="small muted">Las etiquetas separan varias animaciones en un mismo archivo (caminar, saltar, parpadear…). Se exportan en el GIF, el video y el JSON de la hoja de sprites.</p>
        <div class="tag-list">${d.tags.length ? d.tags.map((t, i) => `
          <div class="tag-row${i === this.playTag ? ' active' : ''}">
            <span class="tag-dot" style="background:${t.color}"></span>
            <b>${t.name.replace(/</g, '&lt;')}</b>
            <span class="muted small">fotogramas ${t.from + 1}–${t.to + 1}</span>
            <button class="btn btn-sm" data-play="${i}">${i === this.playTag ? '✓ Activa' : 'Usar'}</button>
            <button class="btn btn-sm btn-icon" data-del="${i}" title="Eliminar etiqueta"><svg class="ic"><use href="#i-trash"/></svg></button>
          </div>`).join('') : '<p class="small muted">Todavía no hay etiquetas.</p>'}
          <button class="btn btn-sm" data-play="-1" ${this.playTag < 0 ? 'disabled' : ''}>Reproducir toda la línea de tiempo</button>
        </div>
        <h4 class="tag-h">Nueva etiqueta</h4>
        <div class="tag-form">
          <label class="field"><span>Nombre</span><input type="text" id="tag-name" maxlength="30" value="Animación ${d.tags.length + 1}"></label>
          <div class="two-col">
            <label class="field"><span>Desde</span><input type="number" id="tag-from" min="1" max="${n}" value="${this.cur + 1}"></label>
            <label class="field"><span>Hasta</span><input type="number" id="tag-to" min="1" max="${n}" value="${n}"></label>
          </div>
          <button class="btn btn-primary" id="tag-add">Añadir etiqueta</button>
        </div>`;
      body.querySelectorAll('[data-play]').forEach((b) => b.addEventListener('click', () => { this.playTag = +b.dataset.play; this._buildTimeline(); render(); }));
      body.querySelectorAll('[data-del]').forEach((b) => b.addEventListener('click', () => {
        const i = +b.dataset.del;
        this._structural(() => { d.tags.splice(i, 1); if (this.playTag === i) this.playTag = -1; else if (this.playTag > i) this.playTag--; });
        render();
      }));
      body.querySelector('#tag-add').addEventListener('click', () => {
        const name = body.querySelector('#tag-name').value.trim() || `Animación ${d.tags.length + 1}`;
        let from = clamp((+body.querySelector('#tag-from').value || 1) - 1, 0, n - 1);
        let to = clamp((+body.querySelector('#tag-to').value || n) - 1, 0, n - 1);
        if (to < from) [from, to] = [to, from];
        this._structural(() => { d.tags.push({ name: name.slice(0, 30), from, to, color: TAG_COLORS[d.tags.length % TAG_COLORS.length] }); });
        render();
      });
    };
    render();
    await showDialog({ title: 'Etiquetas de animación', body, actions: [{ label: 'Listo', value: null, variant: 'primary' }] });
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

  addLayer(props = {}) {
    if (this.doc.layers.length >= MAX_LAYERS) { toast(`Máximo ${MAX_LAYERS} capas`); return; }
    if (this.doc.layers.length >= FREE.layers && !Pro.require(`Más de ${FREE.layers} capas`)) return;
    if (!this._memOk(this.doc.cels.length * (this.doc.layers.length + 1))) return;
    const n = this.doc.width * this.doc.height;
    this._structural(() => {
      const d = this.doc, at = this.layer + 1;
      let k = d.layers.length + 1;
      while (d.layers.some((l) => l.name === `Capa ${k}`)) k++;
      d.layers.splice(at, 0, { name: `Capa ${k}`, visible: true, opacity: 1, ...props });
      d.cels.forEach((fc) => fc.splice(at, 0, new Uint32Array(n)));
      this.layer = at;
    });
  }

  duplicateLayer() {
    if (this.doc.layers.length >= MAX_LAYERS) { toast(`Máximo ${MAX_LAYERS} capas`); return; }
    if (this.doc.layers.length >= FREE.layers && !Pro.require(`Más de ${FREE.layers} capas`)) return;
    if (!this._memOk(this.doc.cels.length * (this.doc.layers.length + 1))) return;
    this._structural(() => {
      const d = this.doc, at = this.layer + 1;
      d.layers.splice(at, 0, { name: (d.layers[this.layer].name + ' copia').slice(0, 40), visible: true, opacity: d.layers[this.layer].opacity ?? 1, ...(d.layers[this.layer].blend ? { blend: d.layers[this.layer].blend } : {}), ref: !!d.layers[this.layer].ref });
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
        const L = d.layers[i], op = L.opacity ?? 1, mode = L.blend || 'normal';
        if (L.visible) for (let k = 0; k < top.length; k++) if (top[k] !== 0) low[k] = op >= 1 && mode === 'normal' ? top[k] : blendPixel(low[k], top[k], op, mode);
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
      if (l.ref || (l.blend && l.blend !== 'normal')) {
        const badge = document.createElement('span');
        badge.className = 'layer-badge';
        badge.textContent = l.ref ? 'REF' : (BLEND_MODES.find((m) => m[0] === l.blend) || ['', ''])[1];
        row.appendChild(badge);
      }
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
    const op = Math.round((d.layers[this.layer].opacity ?? 1) * 100);
    $('#layer-opacity').value = op;
    $('#layer-opacity-val').textContent = op + '%';
    $('#layer-blend').value = d.layers[this.layer].blend || 'normal';
    $('#layer-ref').checked = !!d.layers[this.layer].ref;
  }

  /** Modo de fusión de la capa activa. */
  setLayerBlend(mode) {
    if (mode !== 'normal' && !Pro.require('Los modos de fusión')) { $('#layer-blend').value = this.doc.layers[this.layer].blend || 'normal'; return; }
    this._structural(() => {
      const l = this.doc.layers[this.layer];
      if (mode === 'normal') delete l.blend; else l.blend = mode;
    });
  }

  /** Capa de referencia: se ve mientras dibujas, pero no sale en lo que exportas. */
  setLayerRef(on) {
    if (on && !Pro.require('La capa de referencia')) { $('#layer-ref').checked = false; return; }
    this._structural(() => { this.doc.layers[this.layer].ref = !!on; });
    toast(on ? 'Capa de referencia: se ve, pero no se exporta' : 'La capa vuelve a formar parte del dibujo');
  }

  /** Carga una imagen en una nueva capa de referencia, ajustada al lienzo. */
  async addReferenceImage(file) {
    if (!Pro.require('La capa de referencia')) return;
    try {
      const img = await loadImageFromFile(file);
      const { width: W, height: H } = this.doc;
      const s = Math.min(W / img.width, H / img.height);
      const w = Math.max(1, Math.round(img.width * s)), h = Math.max(1, Math.round(img.height * s));
      const { ctx } = makeCanvas(W, H);
      ctx.imageSmoothingEnabled = true;
      ctx.drawImage(img, Math.floor((W - w) / 2), Math.floor((H - h) / 2), w, h);
      const data = ctx.getImageData(0, 0, W, H).data;
      const px = new Uint32Array(W * H);
      for (let i = 0; i < px.length; i++) if (data[i * 4 + 3] >= 128) px[i] = rgbToInt(data[i * 4], data[i * 4 + 1], data[i * 4 + 2]);
      const before = this.doc.layers.length;
      this.addLayer({ name: 'Referencia', ref: true, opacity: 0.5 });
      if (this.doc.layers.length === before) return;
      this.doc.layers[this.layer].name = ('Ref: ' + (file.name || 'imagen').replace(/\.[^.]+$/, '')).slice(0, 40);
      // La imagen va en la capa nueva, en todos los fotogramas, y abajo del todo
      for (const fc of this.doc.cels) fc[this.layer].set(px);
      while (this.layer > 0) {
        const d = this.doc, i = this.layer, j = i - 1;
        [d.layers[i], d.layers[j]] = [d.layers[j], d.layers[i]];
        d.cels.forEach((fc) => { [fc[i], fc[j]] = [fc[j], fc[i]]; });
        this.layer = j;
      }
      this.layer = Math.min(1, this.doc.layers.length - 1);
      this._recompositeAll();
      this._buildLayers();
      this._buildTimeline();
      this.saveSession();
      toast('Referencia añadida al 50 %. No sale en tus exportaciones.', 'ok', 3500);
    } catch (e) {
      toast(e.message || 'No se pudo cargar la imagen', 'error');
    }
  }

  /** Imagen de las capas de referencia del fotograma actual (o null). */
  _refCanvas() {
    if (this._refValid) return this._refC;
    this._refValid = true;
    const d = this.doc, n = d.width * d.height;
    if (!this._refBuf || this._refBuf.length !== n) this._refBuf = new Uint32Array(n);
    this._refC = referenceInto(this._refBuf, d.cels[this.cur], d.layers) ? pixelsToCanvas(this._refBuf, d.width, d.height, 1) : null;
    const refs = d.layers.filter((l) => l.ref && l.visible);
    this._refAlpha = refs.length ? Math.max(0.05, refs[refs.length - 1].opacity ?? 0.5) : 0.5;
    return this._refC;
  }

  /** Opacidad de la capa activa (0–100). */
  setLayerOpacity(v, final = false) {
    const l = this.doc.layers[this.layer];
    l.opacity = clamp(v, 0, 100) / 100;
    $('#layer-opacity-val').textContent = Math.round(l.opacity * 100) + '%';
    if (!this._opRaf) this._opRaf = requestAnimationFrame(() => { this._opRaf = 0; this._recompositeAll(); });
    if (final) {
      this.dirty = true;
      this._recompositeAll();
      this._buildTimeline();
      this.tl.record();
      this.saveSession();
    }
  }

  _layerThumb(i) {
    const c = smallThumb(this.doc.cels[this.cur][i], this.doc.width, this.doc.height, 64);
    c.className = 'layer-thumb';
    return c;
  }

  _updateLayerThumbs(only = null) {
    document.querySelectorAll('#layers-list .layer-row').forEach((row) => {
      const i = +row.dataset.i;
      if (only !== null && i !== only) return;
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
    this.doc.fps = clamp(fps | 0, 1, 120);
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
    const [ra, rz] = this._range();
    if (rz - ra < 1) { toast('Añade más fotogramas para ver la animación'); return; }
    if (this.stroke) return;
    // Pre-renderizamos cada fotograma para que la reproducción sea fluida
    this._playCanvases = this.doc.frames.map((f) => pixelsToCanvas(f, this.doc.width, this.doc.height, 1));
    const [a, z] = this._range();
    this._seq = playSequence(z - a + 1, this.doc.loop).map((i) => i + a);
    this._seqPos = 0;
    this.playIdx = this._seq[0];
    this.playing = true;
    $('#tl-play use').setAttribute('href', '#i-pause');
    $('#tl-play').title = 'Pausar (Enter)';
    // Cada fotograma dura lo que indique su duración propia o los FPS
    // Se usa requestAnimationFrame con reloj acumulado: setTimeout no es
    // preciso a 60-120 FPS. Si la pantalla no llega a esa frecuencia, se
    // saltan fotogramas para mantener la velocidad real de la animación.
    let next = performance.now() + this._frameDelay(this.playIdx);
    const tick = (now) => {
      if (!this.playing) return;
      if (now >= next) {
        let guard = 0;
        while (now >= next && guard++ < 1000) {
          this._seqPos = (this._seqPos + 1) % this._seq.length;
          this.playIdx = this._seq[this._seqPos];
          next += this._frameDelay(this.playIdx);
        }
        if (now - next > 1000) next = now + this._frameDelay(this.playIdx); // tras pausa de pestaña
        document.querySelectorAll('#tl-frames .tl-frame.playing').forEach((b) => b.classList.remove('playing'));
        document.querySelector(`#tl-frames .tl-frame[data-i="${this.playIdx}"]`)?.classList.add('playing');
        this.viewport.requestRender();
      }
      this._timer = requestAnimationFrame(tick);
    };
    this._timer = requestAnimationFrame(tick);
    if (this.audio && !this.audioMuted) { this.audio.el.currentTime = 0; this.audio.el.play().catch(() => {}); }
    this.viewport.requestRender();
  }

  stop() {
    if (!this.playing) return;
    cancelAnimationFrame(this._timer);
    if (this.audio) this.audio.el.pause();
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
      const tag = this.doc.tags.find((t) => i >= t.from && i <= t.to);
      if (tag) {
        b.style.boxShadow = `inset 0 3px 0 ${tag.color}`;
        if (i === tag.from) { const lb = document.createElement('i'); lb.className = 'tl-tag'; lb.style.background = tag.color; lb.textContent = tag.name; b.appendChild(lb); }
      }
      b.prepend(this._thumbCanvas(f));
      b.addEventListener('click', () => this.selectFrame(i));
      el.appendChild(b);
    });
    $('#tl-fps').value = String(this.doc.fps);
    this._updateLoopUI();
    $('#tl-onion').classList.toggle('active', this.onion);
    $('#tl-tags').classList.toggle('active', this.playTag >= 0);
    $('#tl-tags').title = this.playTag >= 0 ? `Etiqueta activa: ${this.doc.tags[this.playTag].name}` : 'Etiquetas de animación';
    this._updateFrameButtons();
    this._updateDurUI();
  }

  _thumbCanvas(f) {
    const c = smallThumb(f, this.doc.width, this.doc.height, 76);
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

  /** Papel cebolla: fotogramas anteriores (rojo) y siguientes (verde), cada vez más tenues. */
  _onionLayers() {
    const cfg = this.onionCfg;
    const key = [this.cur, this.layer, cfg.before, cfg.after, cfg.tint, cfg.wrap, cfg.layer, this.doc.frames.length].join();
    if (this._onionCache && this._onionCache.key === key) return this._onionCache;
    const n = this.doc.frames.length, w = this.doc.width, h = this.doc.height;
    const list = [];
    const add = (k, dir) => {
      let f = this.cur + dir * k;
      if (cfg.wrap) f = ((f % n) + n) % n; else if (f < 0 || f >= n) return;
      if (f === this.cur) return;
      const px = cfg.layer ? this.doc.cels[f][this.layer] : this.doc.frames[f];
      const c = pixelsToCanvas(px, w, h, 1);
      if (cfg.tint) {
        const g = c.getContext('2d');
        g.globalCompositeOperation = 'source-atop';
        g.fillStyle = dir < 0 ? 'rgba(255,60,90,.8)' : 'rgba(40,220,140,.8)';
        g.fillRect(0, 0, w, h);
      }
      list.push({ c, k, dir });
    };
    for (let k = Math.max(cfg.before, cfg.after); k >= 1; k--) {   // los lejanos primero (quedan debajo)
      if (k <= cfg.after) add(k, 1);
      if (k <= cfg.before) add(k, -1);
    }
    this._onionCache = { key, list };
    return this._onionCache;
  }

  /** Ventana de ajustes del papel cebolla. */
  async askOnionSettings() {
    const cfg = this.onionCfg;
    const opts = (sel) => [0, 1, 2, 3, 4, 5].map((v) => `<option value="${v}"${v === sel ? ' selected' : ''}>${v}</option>`).join('');
    const body = document.createElement('div');
    body.innerHTML = `
      <div class="field-row">
        <label class="field"><span>Fotogramas antes</span><select id="on-before">${opts(cfg.before)}</select></label>
        <label class="field"><span>Fotogramas después</span><select id="on-after">${opts(cfg.after)}</select></label>
      </div>
      <label class="range-row"><span>Opacidad</span><input type="range" id="on-op" min="10" max="90" step="5" value="${cfg.opacity}"><b id="on-op-v">${cfg.opacity}%</b></label>
      <label class="check"><input type="checkbox" id="on-tint"${cfg.tint ? ' checked' : ''}> <span>Colores: anteriores en rojo, siguientes en verde</span></label>
      <label class="check"><input type="checkbox" id="on-wrap"${cfg.wrap ? ' checked' : ''}> <span>Bucle: el último fotograma se ve desde el primero</span></label>
      <label class="check"><input type="checkbox" id="on-layer"${cfg.layer ? ' checked' : ''}> <span>Solo la capa activa</span></label>
      <p class="muted small">Atajo: tecla O para activar o desactivar.</p>`;
    const live = () => {
      cfg.before = +body.querySelector('#on-before').value;
      cfg.after = +body.querySelector('#on-after').value;
      cfg.opacity = +body.querySelector('#on-op').value;
      cfg.tint = body.querySelector('#on-tint').checked;
      cfg.wrap = body.querySelector('#on-wrap').checked;
      cfg.layer = body.querySelector('#on-layer').checked;
      body.querySelector('#on-op-v').textContent = cfg.opacity + '%';
      this._onionCache = null;
      if (!this.onion) this.toggleOnion(true);
      this.viewport.requestRender();
    };
    body.addEventListener('input', live);
    body.addEventListener('change', live);
    await showDialog({ title: 'Papel cebolla', body, actions: [{ label: 'Listo', value: null, variant: 'primary' }] });
    this.saveSession();
  }

  /* =========================================================
   * Renderizado
   * ========================================================= */
  _renderGrid(ctx, v) {
    const { width: w, height: h } = this.doc;
    const x0 = v.ox, y0 = v.oy, W = w * v.scale, H = h * v.scale;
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

    // Cuadrícula de mosaicos
    const tile = this.doc.tile;
    if (tile && tile.w * v.scale >= 4) {
      ctx.save();
      ctx.strokeStyle = this.app.accent();
      ctx.globalAlpha = 0.75;
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      for (let x = tile.w; x < w; x += tile.w) { const px = Math.round(x0 + x * v.scale) + 0.5; ctx.moveTo(px, y0); ctx.lineTo(px, y0 + H); }
      for (let y = tile.h; y < h; y += tile.h) { const py = Math.round(y0 + y * v.scale) + 0.5; ctx.moveTo(x0, py); ctx.lineTo(x0 + W, py); }
      ctx.stroke();
      ctx.restore();
    }
  }

  render(ctx, v) {
    const { width: w, height: h } = this.doc;
    if (this.imgDirty) {
      const b = this.dirtyBox;
      if (b) this.offCtx.putImageData(this.imgData, 0, 0, b[0], b[1], b[2] - b[0] + 1, b[3] - b[1] + 1);
      else this.offCtx.putImageData(this.imgData, 0, 0);
      this.imgDirty = false; this.dirtyBox = null;
    }
    const x0 = v.ox, y0 = v.oy, W = w * v.scale, H = h * v.scale;

    // Sombra del lienzo y fondo de transparencia (tablero)
    softShadow(ctx, x0, y0, W, H);
    if (!this.checker) this.checker = makeCheckerPattern(ctx, 8, ...this.app.checkerColors());
    ctx.fillStyle = this.checker;
    ctx.fillRect(x0, y0, W, H);

    ctx.imageSmoothingEnabled = false;
    if (this.playing && this._playCanvases) {
      ctx.drawImage(this._playCanvases[this.playIdx], x0, y0, W, H);
    } else {
      // Papel cebolla: fotograma anterior y siguiente en transparencia
      if (this.onion && this.doc.frames.length > 1) {
        const { list } = this._onionLayers(), cfg = this.onionCfg;
        for (const { c, k, dir } of list) {
          const span = dir < 0 ? cfg.before : cfg.after;
          ctx.globalAlpha = (cfg.opacity / 100) * (1 - (k - 1) / (span + 1)) * (dir < 0 ? 1 : 0.75);
          ctx.drawImage(c, x0, y0, W, H);
        }
        ctx.globalAlpha = 1;
      }
      // Capa de referencia (debajo del dibujo, semitransparente)
      const ref = this._refCanvas();
      if (ref) { ctx.globalAlpha = this._refAlpha; ctx.drawImage(ref, x0, y0, W, H); ctx.globalAlpha = 1; }
      ctx.drawImage(this.off, x0, y0, W, H);
    }

    // Modo mosaico: vista repetida alrededor para crear mosaicos sin costuras
    if (this.tilePreview && this.doc.tile) {
      ctx.globalAlpha = 0.6;
      const src = this.playing && this._playCanvases ? this._playCanvases[this.playIdx] : this.off;
      for (let ty = -1; ty <= 1; ty++) for (let tx = -1; tx <= 1; tx++) {
        if (tx || ty) ctx.drawImage(src, x0 + tx * W, y0 + ty * H, W, H);
      }
      ctx.globalAlpha = 1;
    }

    // Cuadrícula y mosaicos: no cambian mientras dibujas, se reutiliza la copia guardada
    const tl = this.doc.tile;
    if ((this.showGrid && v.scale >= 5) || (tl && tl.w * v.scale >= 4)) {
      const key = [w, h, this.showGrid, tl ? tl.w + 'x' + tl.h : '', this.uiRev | 0].join();
      this.gridLayer.draw(ctx, v, this.viewport.dpr, key, (c) => this._renderGrid(c, v));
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
    if (this.sel && this.sel.mask && !this.playing) {
      const r = this.sel, e = this._maskEdges(r);
      ctx.save();
      ctx.beginPath();
      for (let i = 0; i < e.length; i += 4) {
        ctx.moveTo(Math.round(x0 + (r.x + e[i]) * v.scale) + 0.5, Math.round(y0 + (r.y + e[i + 1]) * v.scale) + 0.5);
        ctx.lineTo(Math.round(x0 + (r.x + e[i + 2]) * v.scale) + 0.5, Math.round(y0 + (r.y + e[i + 3]) * v.scale) + 0.5);
      }
      ctx.lineWidth = 1.5; ctx.setLineDash([5, 4]);
      ctx.strokeStyle = '#000'; ctx.stroke();
      ctx.lineDashOffset = 4.5; ctx.strokeStyle = '#fff'; ctx.stroke();
      ctx.restore();
    } else if (this.stroke && this.stroke.lasso) {
      const pts = this.stroke.pts;
      ctx.save();
      ctx.beginPath();
      pts.forEach(([px, py], i) => { const X = x0 + (px + 0.5) * v.scale, Y = y0 + (py + 0.5) * v.scale; i ? ctx.lineTo(X, Y) : ctx.moveTo(X, Y); });
      ctx.closePath();
      ctx.fillStyle = 'rgba(139,108,255,.15)'; ctx.fill();
      ctx.lineWidth = 1.5; ctx.setLineDash([5, 4]);
      ctx.strokeStyle = '#000'; ctx.stroke();
      ctx.lineDashOffset = 4.5; ctx.strokeStyle = '#fff'; ctx.stroke();
      ctx.restore();
    } else if (this.sel && !this.playing) {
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
    const drawing = !!this.stroke;
    if (this.hoverCell && !this.playing && !this.viewport.spaceHeld && ['pencil', 'eraser', 'line', 'rect', 'ellipse', 'dither', 'shade'].includes(this.tool) && (!drawing || (this.showPointer && !this.viewport._stab && ['pencil', 'eraser', 'dither', 'shade'].includes(this.tool)))) {
      const useStamp = this.stamp && ['pencil', 'eraser', 'dither'].includes(this.tool);
      const n = useStamp ? Math.max(this.stamp.w, this.stamp.h) : this.brush, off = useStamp ? Math.floor(n / 2) : Math.floor((n - 1) / 2);
      const [hx, hy] = this.hoverCell;
      for (const [px, py] of this._mirrorPoints(hx, hy)) {
        const bx = (px === hx ? px - off : px + off - n + 1), by = (py === hy ? py - off : py + off - n + 1);
        const rx = x0 + bx * v.scale, ry = y0 + by * v.scale, s = n * v.scale;
        if (!drawing && this.tool !== 'eraser' && this.tool !== 'shade') {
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
    // Puntero de precisión (ratón o lápiz flotando) y «hilo» del estabilizador
    const vpt = this.viewport, hp = vpt.hoverPx;
    if (this.showPointer && hp && !this.playing && !vpt.spaceHeld && this.tool !== 'pan') {
      const st = vpt._stab;
      if (st && drawing) {
        ctx.strokeStyle = 'rgba(255,255,255,.75)';
        ctx.setLineDash([4, 3]);
        ctx.beginPath(); ctx.moveTo(st.rx, st.ry); ctx.lineTo(st.x, st.y); ctx.stroke();
        ctx.setLineDash([]);
        ctx.fillStyle = '#8b6cff';
        ctx.beginPath(); ctx.arc(st.x, st.y, 3, 0, Math.PI * 2); ctx.fill();
      }
      const [px, py] = hp, r = 7, g = 3;
      for (const [col, w] of [['rgba(0,0,0,.75)', 3], ['#fff', 1]]) {
        ctx.strokeStyle = col; ctx.lineWidth = w;
        ctx.beginPath();
        ctx.moveTo(px - r - g, py); ctx.lineTo(px - g, py);
        ctx.moveTo(px + g, py); ctx.lineTo(px + r + g, py);
        ctx.moveTo(px, py - r - g); ctx.lineTo(px, py - g);
        ctx.moveTo(px, py + g); ctx.lineTo(px, py + r + g);
        ctx.stroke();
      }
      ctx.lineWidth = 1;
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
    document.querySelectorAll('#draw-palette .swatch, #draw-custom-palette .swatch, #idx-palette .swatch').forEach((s) => {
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
    if (this.customColors.length > 256) this.customColors.shift();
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
    this.viewport?._flushPen?.();
    this.tool = t;
    document.querySelectorAll('#view-draw [data-tool]').forEach((b) => b.classList.toggle('active', b.dataset.tool === t));
    this.viewport.updateCursor(t === 'picker' ? 'picker' : t === 'move' ? 'move' : 'draw');
    this._updateSelBar();
    this.viewport.requestRender();
  }

  setShadeDir(d) {
    this.shadeDir = d < 0 ? -1 : 1;
    document.querySelectorAll('#draw-shade-dir button').forEach((b) => b.classList.toggle('active', +b.dataset.dir === this.shadeDir));
    this.saveSession();
  }

  setBrush(n) {
    n = clamp(Math.round(+n) || 1, 1, MAX_BRUSH);
    this.brush = n;
    this.stamp = null;
    document.querySelectorAll('#draw-brush button').forEach((b) => b.classList.toggle('active', +b.dataset.size === n));
    const sl = $('#brush-size'), num = $('#brush-size-num');
    if (sl && +sl.value !== n) sl.value = n;
    if (num && document.activeElement !== num) num.value = n;
    this.viewport?.requestRender();
    this._markBrushes();
    this.saveSession();
  }

  setBrushShape(shape) {
    this.brushShape = shape === 'circle' ? 'circle' : 'square';
    document.querySelectorAll('#draw-brush-shape button').forEach((b) => b.classList.toggle('active', b.dataset.shape === this.brushShape));
    this.viewport.requestRender();
    this.saveSession();
  }

  /* ---------- Pinceles personalizados ---------- */
  _buildBrushes() {
    const el = $('#draw-brushes');
    if (!el) return;
    el.innerHTML = '';
    if (!this.brushes.length) {
      el.innerHTML = '<p class="muted small">Selecciona una zona del dibujo y toca «Desde selección» para crear un pincel.</p>';
    }
    this.brushes.forEach((b, i) => {
      const btn = document.createElement('button');
      btn.className = 'brush-thumb';
      btn.title = `Pincel ${b.w}×${b.h} · clic derecho para borrarlo`;
      btn.dataset.i = i;
      const c = pixelsToCanvas(Uint32Array.from(b.px), b.w, b.h, 1);
      btn.appendChild(c);
      btn.addEventListener('click', () => this.selectStamp(i));
      btn.addEventListener('contextmenu', (e) => { e.preventDefault(); this.deleteBrush(i); });
      el.appendChild(btn);
    });
    this._markBrushes();
    $('#brush-mono').checked = this.stampMono;
  }

  _markBrushes() {
    document.querySelectorAll('#draw-brushes .brush-thumb').forEach((b) => b.classList.toggle('active', !!this.stamp && this.stamp.i === +b.dataset.i));
    const del = $('#brush-del');
    if (del) del.disabled = !this.stamp;
  }

  selectStamp(i) {
    const b = this.brushes[i];
    if (!b) return;
    this.stamp = { i, w: b.w, h: b.h, px: Uint32Array.from(b.px) };
    document.querySelectorAll('#draw-brush button').forEach((x) => x.classList.remove('active'));
    if (!['pencil', 'eraser', 'dither'].includes(this.tool)) this.setTool('pencil');
    this._markBrushes();
    toast('Pincel personalizado activo');
  }

  /** Crea un pincel con el contenido de la selección (capa activa). */
  brushFromSelection() {
    if (!this.sel) { toast('Primero selecciona una zona con la herramienta Selección (M)'); return; }
    const r = this.sel;
    if (r.w > 64 || r.h > 64) { toast('El pincel puede medir como máximo 64×64'); return; }
    let px = this._readSel(this.cel(), r);
    if (!px.some((p) => p !== 0)) px = this._readSel(this.doc.pixels, r);
    if (!px.some((p) => p !== 0)) { toast('La selección está vacía'); return; }
    this.brushes.push({ w: r.w, h: r.h, px: Array.from(px) });
    if (this.brushes.length > MAX_BRUSHES) this.brushes.shift();
    saveJSON('brushes', this.brushes);
    this._buildBrushes();
    this.selectStamp(this.brushes.length - 1);
    this.deselect();
    this.setTool('pencil');
  }

  deleteBrush(i = this.stamp ? this.stamp.i : -1) {
    if (i < 0 || !this.brushes[i]) return;
    this.brushes.splice(i, 1);
    saveJSON('brushes', this.brushes);
    this.stamp = null;
    this._buildBrushes();
    this.setBrush(this.brush);
  }

  /* ---------- Modo indexado (paleta fija del dibujo) ---------- */
  _buildIndexed() {
    const el = $('#idx-palette');
    if (!el || !this.doc) return;
    const on = !!this.doc.ipal;
    $('#idx-toggle').checked = on;
    $('#idx-body').hidden = !on;
    el.innerHTML = '';
    if (!on) return;
    this.doc.ipal.forEach((c, i) => {
      const b = document.createElement('button');
      b.className = 'swatch';
      b.style.background = intToHex(c);
      b.dataset.hex = intToHex(c);
      b.title = `${i}: ${intToHex(c).toUpperCase()} · doble toque para cambiarlo en todo el dibujo`;
      b.addEventListener('click', () => this.setColor(c));
      b.addEventListener('dblclick', () => this.editIndexedColor(i));
      b.addEventListener('contextmenu', (e) => { e.preventDefault(); this.editIndexedColor(i); });
      if ((c >>> 0) === (this.color >>> 0)) b.classList.add('active');
      el.appendChild(b);
    });
    $('#idx-count').textContent = `${this.doc.ipal.length} / 256 colores`;
  }

  /** Color más cercano de la paleta indexada. */
  _nearest(c, pal) {
    let best = pal[0], bd = Infinity;
    const r = (c >>> 16) & 255, g = (c >>> 8) & 255, b = c & 255;
    for (const p of pal) {
      const dr = r - ((p >>> 16) & 255), dg = g - ((p >>> 8) & 255), db = b - (p & 255);
      const d = 2 * dr * dr + 4 * dg * dg + 3 * db * db;
      if (d < bd) { bd = d; best = p; }
    }
    return best >>> 0;
  }

  /** En modo indexado, el color con el que pintas debe estar en la paleta. */
  _ensureIndexedColor() {
    const pal = this.doc.ipal;
    if (!pal || pal.includes(this.color >>> 0)) return;
    if (pal.length < 256) { pal.push(this.color >>> 0); this._buildIndexed(); this.dirty = true; return; }
    this.setColor(this._nearest(this.color, pal));
    toast('La paleta está llena (256): se usó el color más parecido');
  }

  async setIndexed(on) {
    if (!on) {
      this._structural(() => { this.doc.ipal = null; });
      this._buildIndexed();
      return;
    }
    if (!Pro.require('El modo indexado')) { $('#idx-toggle').checked = false; return; }
    const used = this._usedColors();
    let pal = used.length ? used.slice(0, 256) : DEFAULT_PALETTE.map((h) => hexToInt(h) >>> 0);
    if (used.length > 256 && !(await confirmDialog(`El dibujo usa ${used.length} colores. Los menos usados se cambiarán por el más parecido de 256.`, { title: 'Modo indexado', ok: 'Continuar' }))) { $('#idx-toggle').checked = false; return; }
    this._structural(() => {
      const d = this.doc;
      if (used.length > 256) {
        const map = new Map();
        for (const fc of d.cels) for (const cel of fc) for (let i = 0; i < cel.length; i++) {
          const c = cel[i];
          if (c === 0 || pal.includes(c)) continue;
          let m = map.get(c);
          if (m === undefined) { m = this._nearest(c, pal); map.set(c, m); }
          cel[i] = m;
        }
      }
      d.ipal = pal;
    });
    this._buildIndexed();
    toast('Modo indexado: cambia un color de la paleta y se actualiza todo el dibujo', 'ok', 3500);
  }

  /** Cambia un color de la paleta y lo reemplaza en todas las capas y fotogramas. */
  async editIndexedColor(i) {
    const pal = this.doc.ipal;
    if (!pal || pal[i] === undefined) return;
    const old = pal[i] >>> 0;
    const body = document.createElement('div');
    body.innerHTML = `<p class="small muted">Color ${i}: ${intToHex(old).toUpperCase()}. El nuevo color se aplicará en todo el dibujo.</p>
      <label class="color-big"><input type="color" id="idx-new" value="${intToHex(old)}"><span class="current-swatch" style="background:${intToHex(old)}"></span></label>`;
    const inp = body.querySelector('#idx-new');
    inp.addEventListener('input', () => { body.querySelector('.current-swatch').style.background = inp.value; });
    const res = await showDialog({
      title: 'Cambiar color de la paleta', body,
      actions: [{ label: 'Quitar de la paleta', value: 'remove' }, { label: 'Cancelar', value: null }, { label: 'Aplicar', value: 'ok', variant: 'primary' }],
      getValue: (b, v) => (v === 'remove' ? 'remove' : hexToInt(b.querySelector('#idx-new').value)),
    });
    if (res === null || res === undefined) return;
    if (res === 'remove') {
      if (pal.length <= 1) return;
      const rest = pal.filter((_, k) => k !== i);
      const to = this._nearest(old, rest);
      this._structural(() => { this._remap(new Map([[old, to]])); this.doc.ipal = rest; });
    } else {
      const nc = res >>> 0;
      if (nc === old) return;
      this._structural(() => { this._remap(new Map([[old, nc]])); this.doc.ipal[i] = nc; });
      if ((this.color >>> 0) === old) this.setColor(nc);
    }
    this._buildIndexed();
  }

  _remap(map) {
    for (const fc of this.doc.cels) for (const cel of fc) for (let k = 0; k < cel.length; k++) {
      const m = map.get(cel[k]);
      if (m !== undefined) cel[k] = m;
    }
  }

  /** Cambia la paleta completa: el color 1 por el nuevo 1, el 2 por el 2… (cambio de paleta). */
  async swapIndexedPalette(file) {
    const pal = this.doc.ipal;
    if (!pal) return;
    try {
      const colors = await this._readPaletteFile(file);
      if (!colors.length) { toast('No se encontraron colores en el archivo', 'error'); return; }
      const map = new Map();
      pal.forEach((c, k) => { if (k < colors.length) map.set(c >>> 0, colors[k] >>> 0); });
      this._structural(() => {
        this._remap(map);
        this.doc.ipal = colors.slice(0, 256).map((c) => c >>> 0);
        if (pal.length > colors.length) this.doc.ipal.push(...pal.slice(colors.length));
        this.doc.ipal = this.doc.ipal.slice(0, 256);
      });
      this._buildIndexed();
      toast(`Paleta cambiada: ${Math.min(pal.length, colors.length)} colores reemplazados en todo el dibujo`, 'ok', 3500);
    } catch (e) {
      toast('No se pudo leer la paleta: ' + (e.message || e), 'error');
    }
  }

  addIndexedColor() {
    const pal = this.doc.ipal;
    if (!pal) return;
    if (pal.includes(this.color >>> 0)) { toast('Ese color ya está en la paleta'); return; }
    if (pal.length >= 256) { toast('La paleta indexada admite 256 colores'); return; }
    this._structural(() => { this.doc.ipal.push(this.color >>> 0); });
    this._buildIndexed();
  }

  /* ---------- Modo mosaico (tilemaps) ---------- */
  _updateTileUI() {
    const t = this.doc && this.doc.tile;
    const el = $('#draw-tile-info');
    if (el) el.textContent = t ? `Mosaicos de ${t.w}×${t.h}${this.tilePreview ? ' · vista repetida' : ''}` : '';
    const b = $('#draw-tile-preview');
    if (b) { b.hidden = !t; b.classList.toggle('active', !!t && this.tilePreview); }
    this.viewport.requestRender();
  }

  toggleTilePreview(v = !this.tilePreview) {
    this.tilePreview = v;
    this._updateTileUI();
    this.saveSession();
  }

  async askTiles() {
    if (!this.doc.tile && !Pro.require('El modo mosaico')) return;
    const t = this.doc.tile || { w: 16, h: 16 };
    const sizes = [8, 16, 24, 32, 48, 64];
    const opt = (v) => sizes.map((s) => `<option value="${s}" ${s === v ? 'selected' : ''}>${s} px</option>`).join('');
    const body = document.createElement('div');
    body.innerHTML = `<p class="small">Divide el lienzo en mosaicos (tiles) para escenarios de videojuegos. Puedes copiar y mover mosaicos completos y exportar el tileset con su mapa.</p>
      <label class="check"><input type="checkbox" id="tm-on" ${this.doc.tile ? 'checked' : ''}> <span>Activar modo mosaico</span></label>
      <div class="two-col">
        <label class="field"><span>Ancho del mosaico</span><select id="tm-w">${opt(t.w)}</select></label>
        <label class="field"><span>Alto del mosaico</span><select id="tm-h">${opt(t.h)}</select></label>
      </div>
      <label class="check"><input type="checkbox" id="tm-snap" ${this.tileSnap ? 'checked' : ''}> <span>Selección y Mover se ajustan a los mosaicos</span></label>
      <label class="check"><input type="checkbox" id="tm-prev" ${this.tilePreview ? 'checked' : ''}> <span>Vista repetida 3×3: dibuja mosaicos sin costuras (el trazo continúa por el otro lado)</span></label>`;
    const res = await showDialog({
      title: 'Modo mosaico (tilemap)', body,
      actions: [{ label: 'Cancelar', value: null }, { label: 'Aplicar', value: 'ok', variant: 'primary' }],
      getValue: (b) => ({ on: b.querySelector('#tm-on').checked, w: +b.querySelector('#tm-w').value, h: +b.querySelector('#tm-h').value, snap: b.querySelector('#tm-snap').checked, prev: b.querySelector('#tm-prev').checked }),
    });
    if (!res) return;
    this.doc.tile = res.on ? { w: res.w, h: res.h } : null;
    this.tileSnap = res.snap;
    this.tilePreview = res.on && res.prev;
    this.dirty = true;
    this._updateTileUI();
    this.saveSession();
    if (res.on) toast(`Mosaicos de ${res.w}×${res.h} activados`, 'ok');
  }

  /** Exporta el fotograma como tileset (mosaicos únicos) + mapa en formato Tiled (.tmj). */
  async exportTileset() {
    const t = this.doc.tile;
    if (!t) return;
    const { width: W, height: H } = this.doc;
    const src = this.doc.frames[this.cur];
    const cols = Math.ceil(W / t.w), rows = Math.ceil(H / t.h);
    const tiles = [], keys = new Map(), data = [];
    for (let ty = 0; ty < rows; ty++) for (let tx = 0; tx < cols; tx++) {
      const px = this._readRect(src, { x: tx * t.w, y: ty * t.h, w: t.w, h: t.h });
      if (!px.some((p) => p !== 0)) { data.push(0); continue; }
      const key = String.fromCharCode(...new Uint16Array(px.buffer));
      let id = keys.get(key);
      if (id === undefined) { id = tiles.length + 1; keys.set(key, id); tiles.push(px); }
      data.push(id);
    }
    if (!tiles.length) { toast('El fotograma está vacío'); return; }
    const tcols = Math.min(8, tiles.length), trows = Math.ceil(tiles.length / tcols);
    const all = new Uint32Array(tcols * t.w * trows * t.h);
    tiles.forEach((px, k) => {
      const ox = (k % tcols) * t.w, oy = Math.floor(k / tcols) * t.h;
      for (let y = 0; y < t.h; y++) for (let x = 0; x < t.w; x++) all[(oy + y) * tcols * t.w + ox + x] = px[y * t.w + x];
    });
    const base = sanitizeFilename(this.doc.name || 'mapa');
    const png = `${base}_tileset.png`;
    downloadBlob(await canvasToBlob(pixelsToCanvas(all, tcols * t.w, trows * t.h, 1)), png);
    const map = {
      compressionlevel: -1, type: 'map', version: '1.10', tiledversion: '1.10.2', orientation: 'orthogonal', renderorder: 'right-down', infinite: false,
      width: cols, height: rows, tilewidth: t.w, tileheight: t.h, nextlayerid: 2, nextobjectid: 1,
      layers: [{ id: 1, name: this.doc.name || 'Mapa', type: 'tilelayer', visible: true, opacity: 1, x: 0, y: 0, width: cols, height: rows, data }],
      tilesets: [{ firstgid: 1, name: base, image: png, imagewidth: tcols * t.w, imageheight: trows * t.h, tilewidth: t.w, tileheight: t.h, tilecount: tiles.length, columns: tcols, margin: 0, spacing: 0 }],
    };
    setTimeout(() => downloadBlob(new Blob([JSON.stringify(map, null, 1)], { type: 'application/json' }), `${base}.tmj`), 400);
    toast(`${tiles.length} mosaicos únicos de ${cols * rows}`, 'ok');
  }

  /* ---------- Archivos de Aseprite ---------- */
  async exportAseprite() {
    if (!Pro.require('Guardar archivos .aseprite')) return;
    try {
      const blob = await exportAseprite(this.doc);
      downloadBlob(blob, `${sanitizeFilename(this.doc.name || 'pixel-art')}.aseprite`);
    } catch (e) {
      toast('No se pudo crear el archivo .aseprite: ' + (e.message || e), 'error');
    }
  }

  async openAseprite(buf, fileName = '') {
    if (!Pro.require('Abrir archivos .aseprite')) return false;
    const d = await importAseprite(buf, { maxSize: MAX_SIZE, maxFrames: MAX_FRAMES, maxLayers: MAX_LAYERS });
    if (d.cels.length * d.layers.length * d.width * d.height > MAX_TOTAL_PX) throw new Error('El archivo es demasiado grande para este dispositivo');
    const doc = { id: null, name: fileName.replace(/\.(aseprite|ase)$/i, ''), width: d.width, height: d.height, layers: d.layers, cels: d.cels, frames: d.cels.map(() => new Uint32Array(d.width * d.height)), durs: d.durs, fps: d.fps, tags: d.tags, loop: d.loop };
    if (!(await this.loadDoc(doc))) return false;
    this.dirty = true;
    this.saveSession();
    for (const w of d.warnings) toast(w, '', 3500);
    return true;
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
    $('#draw-pixel-perfect').checked = this.pixelPerfect;
    $('#draw-pressure').checked = this.pressure;
    this.setShadeDir(this.shadeDir);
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
    const presets = [16, 32, 64, 128, 256, 512, 1024];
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
    if ((res[0] > FREE.canvas || res[1] > FREE.canvas) && !Pro.require(`Lienzos de más de ${FREE.canvas}×${FREE.canvas}`)) return;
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

  /** Colores usados en el dibujo (todas las capas y fotogramas), más usados primero. */
  _usedColors() {
    const counts = new Map();
    for (const fc of this.doc.cels) for (const cel of fc) for (let i = 0; i < cel.length; i++) {
      const c = cel[i];
      if (c !== 0) counts.set(c, (counts.get(c) || 0) + 1);
    }
    return [...counts.entries()].sort((a, b) => b[1] - a[1]).map(([c]) => c);
  }

  /** Reemplaza un color por otro en la capa, el fotograma o todo el dibujo. */
  async askReplaceColor() {
    const used = this._usedColors().slice(0, 64);
    if (!used.length) { toast('El dibujo está vacío'); return; }
    const body = document.createElement('div');
    let from = used.includes(this.color) ? this.color : used[0];
    body.innerHTML = `
      <p class="small muted">1. Toca el color que quieres cambiar:</p>
      <div class="palette rc-used">${used.map((c) => `<button type="button" class="swatch" data-c="${c}" style="background:${intToHex(c)}" title="${intToHex(c).toUpperCase()}"></button>`).join('')}</div>
      <p class="small muted" style="margin-top:10px">2. Elige el nuevo color:</p>
      <label class="color-big rc-to"><input type="color" id="rc-to" value="${intToHex(this.color)}"><span class="current-swatch" style="background:${intToHex(this.color)}"></span></label>
      <label class="field" style="margin-top:10px"><span>Dónde</span>
        <select id="rc-scope">
          <option value="all">Todo el dibujo (todas las capas y fotogramas)</option>
          <option value="layer">Capa actual, todos los fotogramas</option>
          <option value="cel">Capa actual, solo este fotograma</option>
        </select></label>`;
    const mark = () => body.querySelectorAll('.rc-used .swatch').forEach((b) => b.classList.toggle('active', +b.dataset.c === from));
    body.querySelectorAll('.rc-used .swatch').forEach((b) => b.addEventListener('click', () => { from = +b.dataset.c; mark(); }));
    const toIn = body.querySelector('#rc-to');
    toIn.addEventListener('input', () => { body.querySelector('.rc-to .current-swatch').style.background = toIn.value; });
    mark();
    const res = await showDialog({
      title: 'Reemplazar color', body,
      actions: [{ label: 'Cancelar', value: null }, { label: 'Reemplazar', value: 'ok', variant: 'primary' }],
      getValue: (b) => ({ to: hexToInt(b.querySelector('#rc-to').value), scope: b.querySelector('#rc-scope').value }),
    });
    if (!res || res.to === null) return;
    let count = 0;
    this._structural(() => {
      const d = this.doc;
      d.cels.forEach((fc, f) => fc.forEach((cel, l) => {
        if (res.scope !== 'all' && l !== this.layer) return;
        if (res.scope === 'cel' && f !== this.cur) return;
        for (let i = 0; i < cel.length; i++) if (cel[i] === from) { cel[i] = res.to; count++; }
      }));
      if (!count) return false;
    });
    toast(count ? `${count} píxeles cambiados` : 'Ese color no aparece en la zona elegida', count ? 'ok' : '');
  }

  /* ---------- Paletas: importar / exportar ---------- */
  async _readPaletteFile(file) {
    if (file.type.startsWith('image/')) {
      const img = await loadImageFromFile(file);
      const { ctx } = makeCanvas(img.width, img.height);
      ctx.drawImage(img, 0, 0);
      const data = ctx.getImageData(0, 0, img.width, img.height).data;
      const set = new Set();
      for (let i = 0; i < data.length && set.size < 256; i += 4) if (data[i + 3] > 127) set.add(rgbToInt(data[i], data[i + 1], data[i + 2]));
      return [...set];
    }
    return parsePalette(await file.text());
  }

  async importPalette(file) {
    try {
      let colors = [];
      if (file.type.startsWith('image/')) {
        const img = await loadImageFromFile(file);
        const { ctx } = makeCanvas(img.width, img.height);
        ctx.drawImage(img, 0, 0);
        const data = ctx.getImageData(0, 0, img.width, img.height).data;
        const set = new Set();
        for (let i = 0; i < data.length && set.size < 256; i += 4) if (data[i + 3] > 127) set.add(rgbToInt(data[i], data[i + 1], data[i + 2]));
        colors = [...set];
      } else {
        colors = parsePalette(await file.text());
      }
      if (!colors.length) { toast('No se encontraron colores en el archivo', 'error'); return; }
      const hexes = colors.map(intToHex);
      this.customColors = [...new Set([...this.customColors, ...hexes])].slice(-256);
      saveJSON('customColors', this.customColors);
      this._buildCustomPalette();
      toast(`${hexes.length} colores añadidos a Mis colores`, 'ok');
    } catch (e) {
      toast('No se pudo leer la paleta: ' + (e.message || e), 'error');
    }
  }

  exportPalette() {
    const cols = this.customColors.length ? this.customColors : this._usedColors().map(intToHex);
    if (!cols.length) { toast('No hay colores que exportar'); return; }
    // Formato .hex (Lospec, Aseprite): un color RRGGBB por línea
    const blob = new Blob([cols.map((h) => h.replace('#', '').toUpperCase()).join('\n') + '\n'], { type: 'text/plain' });
    downloadBlob(blob, `${sanitizeFilename(this.doc.name || 'paleta')}.hex`);
  }

  colorsFromDrawing() {
    const hexes = this._usedColors().slice(0, 256).map(intToHex);
    if (!hexes.length) { toast('El dibujo está vacío'); return; }
    this.customColors = [...new Set([...this.customColors, ...hexes])].slice(-256);
    saveJSON('customColors', this.customColors);
    this._buildCustomPalette();
    toast(`${hexes.length} colores del dibujo en Mis colores`, 'ok');
  }

  /** Importa un PNG (u otra imagen) como lienzo editable. */
  async importImage(file) {
    try {
      const img = await loadImageFromFile(file);
      let w = img.width, h = img.height;
      let rgba;
      const lim = Pro.active ? MAX_SIZE : FREE.canvas;
      if (w <= lim && h <= lim) {
        // Copia 1:1 sin suavizado: ideal para pixel art existente.
        const { ctx } = makeCanvas(w, h);
        ctx.drawImage(img, 0, 0);
        rgba = ctx.getImageData(0, 0, w, h).data;
      } else {
        // Imagen grande: la reducimos a máx. 128 px de lado.
        const s = Math.min(128, lim) / Math.max(w, h);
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
        { label: 'Video de la animación…', sub: this.audio ? 'MP4 con tu audio, listo para redes' : 'MP4 listo para redes', icon: 'i-film', run: () => this.askExportVideo() },
        { label: 'GIF animado…', sub: `${n} fotogramas a ${this.doc.fps} FPS`, icon: 'i-film', run: () => this.askExportAnim('gif') },
        { label: 'Hoja de sprites + JSON…' + (Pro.active ? '' : ' · PRO'), sub: 'Para Unity, Godot, GameMaker…', icon: 'i-grid', run: () => this.askExportAnim('sheet') },
      );
    }
    items.push(
      { label: n > 1 ? 'PNG del fotograma actual…' : 'Descargar PNG…', sub: 'Elige la escala (píxeles nítidos)', icon: 'i-image', run: () => this.askDownloadPNG() },
      { label: 'Descargar PNG 1:1', sub: `${this.doc.width}×${this.doc.height} px, tamaño original`, icon: 'i-download', run: () => this.downloadPNG(1) },
      { label: 'Archivo Aseprite (.aseprite)' + (Pro.active ? '' : ' · PRO'), sub: 'Capas, fotogramas y etiquetas para Aseprite, LibreSprite…', icon: 'i-layers', run: () => this.exportAseprite() },
      ...(this.doc.tile ? [{ label: 'Tileset + mapa (Tiled)', sub: `Mosaicos únicos de ${this.doc.tile.w}×${this.doc.tile.h} y mapa .tmj`, icon: 'i-grid', run: () => this.exportTileset() }] : []),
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
    if (kind === 'sheet' && !Pro.require('La hoja de sprites + JSON')) return;
    const { width: w, height: h } = this.doc;
    const maxSide = kind === 'gif' ? 1024 : 4096;
    const scales = [1, 2, 4, 8, 16].filter((s) => Math.max(w, h) * s <= maxSide);
    const def = scales.reduce((best, s) => (Math.max(w, h) * s <= 512 ? s : best), 1);
    const tags = this.doc.tags;
    const body = document.createElement('div');
    body.innerHTML = `<label class="field"><span>Escala</span><select id="an-scale">${scales.map((s) => `<option value="${s}" ${s === def ? 'selected' : ''}>${s}× — ${w * s}×${h * s} px por fotograma</option>`).join('')}</select></label>
      ${kind === 'gif' && tags.length ? `<label class="field"><span>Animación</span><select id="an-tag"><option value="-1">Toda la línea de tiempo</option>${tags.map((t, i) => `<option value="${i}" ${i === this.playTag ? 'selected' : ''}>${t.name.replace(/</g, '&lt;')} (${t.from + 1}–${t.to + 1})</option>`).join('')}</select></label>` : ''}
      ${kind === 'sheet' ? '<label class="check"><input type="checkbox" id="an-json" checked> <span>Incluir archivo JSON (formato Aseprite: posiciones, duraciones y etiquetas)</span></label>' : ''}
      <p class="small">${kind === 'gif'
        ? `Respeta la duración de cada fotograma y el modo ${this.doc.loop === 'pingpong' ? 'ida y vuelta' : 'bucle'}. Se repite sin fin.`
        : 'Los fotogramas se colocan en orden, de izquierda a derecha. El JSON lo leen Unity, Godot, GameMaker, Phaser y otros motores.'}</p>`;
    const opts = await showDialog({
      title: kind === 'gif' ? 'Exportar GIF animado' : 'Exportar hoja de sprites', body,
      actions: [{ label: 'Cancelar', value: null }, { label: 'Descargar', value: 'ok', variant: 'primary' }],
      getValue: (b) => ({ scale: +b.querySelector('#an-scale').value, tag: b.querySelector('#an-tag') ? +b.querySelector('#an-tag').value : -1, json: !!(b.querySelector('#an-json') && b.querySelector('#an-json').checked) }),
    });
    if (!opts) return;
    const { scale } = opts;
    const base = sanitizeFilename(this.doc.name || 'animacion');
    try {
      if (kind === 'gif') {
        const [a, z] = this._range(opts.tag);
        const blob = encodeGIF(this.doc.frames.slice(a, z + 1), w, h, { scale, fps: this.doc.fps, mode: this.doc.loop, delays: this.doc.durs.slice(a, z + 1) });
        downloadBlob(blob, `${base}${opts.tag >= 0 ? '_' + sanitizeFilename(tags[opts.tag].name) : ''}.gif`);
      } else {
        const { canvas, cols, rows } = spriteSheetCanvas(this.doc.frames, w, h, scale);
        const png = `${base}_sprites.png`;
        downloadBlob(await canvasToBlob(canvas), png);
        if (opts.json) {
          const json = this._spriteJSON(png, cols, rows, scale);
          setTimeout(() => downloadBlob(new Blob([JSON.stringify(json, null, 1)], { type: 'application/json' }), `${base}_sprites.json`), 400);
        }
      }
    } catch (e) {
      toast(e.message || 'No se pudo exportar', 'error');
    }
  }

  /** Datos de la hoja de sprites en el formato JSON de Aseprite (array). */
  _spriteJSON(image, cols, rows, scale) {
    const { width: w, height: h } = this.doc;
    const fw = w * scale, fh = h * scale;
    return {
      frames: this.doc.frames.map((_, i) => ({
        filename: `${this.doc.name || 'sprite'} ${i}.png`,
        frame: { x: (i % cols) * fw, y: Math.floor(i / cols) * fh, w: fw, h: fh },
        rotated: false, trimmed: false,
        spriteSourceSize: { x: 0, y: 0, w: fw, h: fh },
        sourceSize: { w: fw, h: fh },
        duration: Math.round(this._frameDelay(i)),
      })),
      meta: {
        app: 'PIXORA', version: '1.9', image, format: 'RGBA8888',
        size: { w: cols * fw, h: rows * fh }, scale: String(scale),
        frameTags: this.doc.tags.map((t) => ({ name: t.name, from: t.from, to: t.to, direction: this.doc.loop === 'pingpong' ? 'pingpong' : 'forward', color: t.color })),
        layers: this.doc.layers.filter((l) => !l.ref).map((l) => ({ name: l.name, opacity: Math.round((l.opacity ?? 1) * 255), blendMode: l.blend || 'normal' })),
      },
    };
  }

  /* ---------- Video de la animación (MP4/WebM, con audio) ---------- */
  async askExportVideo() {
    const mime = pickMime();
    if (!mime) { toast('Tu navegador no puede grabar video. Exporta un GIF.', 'error', 4000); return; }
    const { width: w, height: h } = this.doc;
    const scales = [1, 2, 3, 4, 6, 8, 10, 12, 16, 20, 24, 32].filter((s) => Math.max(w, h) * s <= 2160);
    const def = scales.reduce((best, s) => (Math.max(w, h) * s <= 1080 ? s : best), scales[0] || 1);
    const tags = this.doc.tags;
    const body = document.createElement('div');
    body.innerHTML = `
      <label class="field"><span>Tamaño</span><select id="vx-scale">${scales.map((s) => `<option value="${s}" ${s === def ? 'selected' : ''}>${evenUp(w * s)}×${evenUp(h * s)} px</option>`).join('')}</select></label>
      ${tags.length ? `<label class="field"><span>Animación</span><select id="vx-tag"><option value="-1">Toda la línea de tiempo</option>${tags.map((t, i) => `<option value="${i}" ${i === this.playTag ? 'selected' : ''}>${t.name.replace(/</g, '&lt;')}</option>`).join('')}</select></label>` : ''}
      <label class="field"><span>Duración</span><select id="vx-loops">
        ${this.audio ? '<option value="audio" selected>Lo que dure el audio</option>' : ''}
        <option value="1">1 vez</option><option value="2">2 veces</option><option value="3" ${this.audio ? '' : 'selected'}>3 veces</option><option value="5">5 veces</option><option value="10">10 veces</option>
      </select></label>
      <label class="field"><span>Fondo (donde no hay píxeles)</span><input type="color" id="vx-bg" value="#ffffff"></label>
      ${this.audio ? `<label class="check"><input type="checkbox" id="vx-audio" checked> <span>Incluir audio «${this.audio.name.replace(/</g, '&lt;')}»</span></label>` : ''}
      <p class="small muted">El video se graba en tiempo real: tarda lo mismo que dura.</p>`;
    const opts = await showDialog({
      title: 'Video de la animación', body,
      actions: [{ label: 'Cancelar', value: null }, { label: 'Grabar video', value: 'ok', variant: 'primary' }],
      getValue: (b) => ({
        scale: +b.querySelector('#vx-scale').value,
        tag: b.querySelector('#vx-tag') ? +b.querySelector('#vx-tag').value : -1,
        loops: b.querySelector('#vx-loops').value,
        bg: b.querySelector('#vx-bg').value,
        audio: !!(b.querySelector('#vx-audio') && b.querySelector('#vx-audio').checked),
      }),
    });
    if (!opts) return;
    this.stop();
    const prog = document.createElement('div');
    prog.innerHTML = '<p id="vx-status">Preparando…</p><div class="vx-bar"><div class="vx-fill" id="vx-fill" style="width:0%"></div></div>';
    let cancelled = false;
    showDialog({ title: 'Grabando video', body: prog, actions: [{ label: 'Cancelar', value: 'cancel' }] }).then((v) => { if (v === 'cancel') cancelled = true; });
    try {
      const blob = await this._recordVideo(opts, mime, (p, t) => {
        prog.querySelector('#vx-fill').style.width = Math.round(p * 100) + '%';
        prog.querySelector('#vx-status').textContent = `Grabando… ${Math.round(p * 100)}% (${t.toFixed(1)} s)`;
      }, () => cancelled);
      closeDialog(null);
      if (!blob) return;
      const ext = mime.includes('mp4') ? 'mp4' : 'webm';
      downloadBlob(blob, `${sanitizeFilename(this.doc.name || 'animacion')}.${ext}`);
      toast(`Video listo (${ext.toUpperCase()}, ${(blob.size / 1048576).toFixed(1)} MB)`, 'ok', 3500);
    } catch (e) {
      closeDialog(null);
      toast('No se pudo grabar el video: ' + (e.message || e), 'error', 4000);
    }
  }

  async _recordVideo(opts, mime, onProgress, isCancelled) {
    const { width: w, height: h } = this.doc;
    const W = evenUp(w * opts.scale), H = evenUp(h * opts.scale);
    const { canvas, ctx } = makeCanvas(W, H);
    const [a, z] = this._range(opts.tag);
    const seq = playSequence(z - a + 1, this.doc.loop).map((i) => i + a);
    const delays = seq.map((i) => this._frameDelay(i));
    const cycle = delays.reduce((x, y) => x + y, 0);
    const frames = this.doc.frames.map((f) => pixelsToCanvas(f, w, h, 1));
    const draw = (t) => {
      let pos = t % cycle, k = 0;
      while (k < seq.length - 1 && pos >= delays[k]) { pos -= delays[k]; k++; }
      ctx.fillStyle = opts.bg; ctx.fillRect(0, 0, W, H);
      ctx.imageSmoothingEnabled = false;
      ctx.drawImage(frames[seq[k]], 0, 0, w * opts.scale, h * opts.scale);
      if (!Pro.active) drawWatermark(ctx, W, H);
    };
    draw(0);
    const stream = canvas.captureStream(clamp(Math.ceil(1000 / Math.min(...delays)), 30, 120));
    let actx = null, el = null;
    let total = cycle * (opts.loops === 'audio' ? 1 : +opts.loops || 1);
    if (opts.audio && this.audio) {
      el = new Audio(this.audio.data);
      await new Promise((res) => { if (el.readyState >= 1) res(); else { el.onloadedmetadata = res; el.onerror = res; } });
      if (opts.loops === 'audio' && isFinite(el.duration) && el.duration > 0) total = Math.min(el.duration * 1000, 600000);
      actx = new (window.AudioContext || window.webkitAudioContext)();
      const src = actx.createMediaElementSource(el);
      const dest = actx.createMediaStreamDestination();
      src.connect(dest);
      dest.stream.getAudioTracks().forEach((t) => stream.addTrack(t));
      await actx.resume().catch(() => {});
    } else if (opts.loops === 'audio') total = cycle * 3;
    const rec = new MediaRecorder(stream, { mimeType: mime, videoBitsPerSecond: 8_000_000 });
    const chunks = [];
    rec.ondataavailable = (e) => { if (e.data && e.data.size) chunks.push(e.data); };
    const done = new Promise((res, rej) => { rec.onstop = res; rec.onerror = (e) => rej(e.error || new Error('error de grabación')); });
    rec.start(250);
    if (el) { el.currentTime = 0; await el.play().catch(() => {}); }
    const t0 = performance.now();
    await new Promise((res) => {
      const tick = () => {
        const t = performance.now() - t0;
        draw(Math.min(t, total - 1));
        onProgress(Math.min(1, t / total), t / 1000);
        if (t >= total || isCancelled()) { res(); return; }
        requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    });
    rec.stop();
    if (el) el.pause();
    stream.getTracks().forEach((t) => t.stop());
    await done;
    if (actx) actx.close().catch(() => {});
    if (isCancelled()) return null;
    return new Blob(chunks, { type: mime.split(';')[0] });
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
    if (this.tl && !this.stroke) { this.tl.record(); this.tl.tidy(); }
    const ok = saveJSON('session:draw', {
      doc: serializeDraw(this.doc),
      dirty: this.dirty,
      ui: { color: intToHex(this.color), brush: this.brush, mirrorX: this.mirrorX, mirrorY: this.mirrorY, showGrid: this.showGrid, frame: this.cur, layer: this.layer, onion: this.onion, onionCfg: this.onionCfg, pixelPerfect: this.pixelPerfect, pressure: this.pressure, showPointer: this.showPointer, shadeDir: this.shadeDir, audioMuted: this.audioMuted, brushShape: this.brushShape, stampMono: this.stampMono, tilePreview: this.tilePreview, tileSnap: this.tileSnap },
    });
    if (!ok && !this._warnedQuota) { this._warnedQuota = true; toast('Almacenamiento lleno: libera espacio en la galería', 'error', 4000); }
  }

  flush() { try { this._saveSession(); } catch (err) { console.warn(err); } }  // al salir: guardado inmediato

  activate() { this.viewport._resize(); }

  themeChanged() { this.checker = null; this.uiRev = (this.uiRev | 0) + 1; this.viewport.requestRender(); }

  handleKey(e) {
    const k = e.key.toLowerCase();
    const map = { b: 'pencil', p: 'pencil', e: 'eraser', f: 'fill', i: 'picker', h: 'pan', m: 'select', q: 'lasso', v: 'move', l: 'line', r: 'rect', c: 'ellipse', t: 'dither', s: 'shade' };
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
    // Pasos finos en tamaños chicos y más grandes después
    const b = this.brush, step = b < 10 ? 1 : b < 30 ? 2 : 5;
    this.setBrush(b + d * step);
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
    $('#brush-size').addEventListener('input', (e) => this.setBrush(+e.target.value));
    $('#brush-size-num').addEventListener('change', (e) => this.setBrush(+e.target.value));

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
    $('#tl-onion-cfg').addEventListener('click', () => this.askOnionSettings());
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

    // Fusión, referencia, pinceles, modo indexado y mosaicos
    $('#layer-blend').innerHTML = BLEND_MODES.map(([v, n]) => `<option value="${v}">${n}</option>`).join('');
    $('#layer-blend').addEventListener('change', (e) => this.setLayerBlend(e.target.value));
    $('#layer-ref').addEventListener('change', (e) => this.setLayerRef(e.target.checked));
    $('#layer-ref-img').addEventListener('click', () => $('#layer-ref-file').click());
    $('#layer-ref-file').addEventListener('change', (e) => { const f = e.target.files[0]; e.target.value = ''; if (f) this.addReferenceImage(f); });
    document.querySelectorAll('#draw-brush-shape button').forEach((b) => b.addEventListener('click', () => this.setBrushShape(b.dataset.shape)));
    $('#brush-from-sel').addEventListener('click', () => this.brushFromSelection());
    $('#brush-del').addEventListener('click', () => this.deleteBrush());
    $('#brush-mono').addEventListener('change', (e) => { this.stampMono = e.target.checked; this.saveSession(); });
    $('#idx-toggle').addEventListener('change', (e) => this.setIndexed(e.target.checked));
    $('#idx-add').addEventListener('click', () => this.addIndexedColor());
    $('#idx-edit').addEventListener('click', () => {
      const i = this.doc.ipal ? this.doc.ipal.indexOf(this.color >>> 0) : -1;
      if (i < 0) { toast('Toca primero un color de la paleta indexada'); return; }
      this.editIndexedColor(i);
    });
    $('#idx-swap').addEventListener('click', () => $('#idx-file').click());
    $('#idx-file').addEventListener('change', (e) => { const f = e.target.files[0]; e.target.value = ''; if (f) this.swapIndexedPalette(f); });
    $('#draw-tiles').addEventListener('click', () => { this._closeSheet(); this.askTiles(); });
    $('#draw-tile-preview').addEventListener('click', () => this.toggleTilePreview());

    // Opacidad de capa
    $('#layer-opacity').addEventListener('input', (e) => this.setLayerOpacity(+e.target.value));
    $('#layer-opacity').addEventListener('change', (e) => this.setLayerOpacity(+e.target.value, true));
    $('#tl-tags').addEventListener('click', () => this.openTags());

    // Opciones del pincel
    $('#draw-pixel-perfect').addEventListener('change', (e) => { this.pixelPerfect = e.target.checked; this.saveSession(); });
    $('#draw-pressure').addEventListener('change', (e) => { this.pressure = e.target.checked; this.saveSession(); });
    $('#draw-pointer').checked = this.showPointer;
    $('#draw-pointer').addEventListener('change', (e) => { this.showPointer = e.target.checked; this.viewport.host.classList.toggle('pointer-on', this.showPointer); this.viewport.requestRender(); this.saveSession(); });
    this.viewport.host.classList.toggle('pointer-on', this.showPointer);
    const stab = $('#stabilizer'), stabVal = $('#stabilizer-val');
    const showStab = () => { stabVal.textContent = PixelViewport.stabilizer ? String(PixelViewport.stabilizer) : 'No'; };
    stab.value = PixelViewport.stabilizer; showStab();
    stab.addEventListener('input', () => { PixelViewport.stabilizer = +stab.value; showStab(); });
    document.querySelectorAll('#draw-shade-dir button').forEach((b) => b.addEventListener('click', () => this.setShadeDir(+b.dataset.dir)));

    // Colores: reemplazar y paletas
    $('#draw-replace-color').addEventListener('click', () => { this._closeSheet(); this.askReplaceColor(); });
    $('#pal-import').addEventListener('click', () => $('#pal-file').click());
    $('#pal-file').addEventListener('change', (e) => { const f = e.target.files[0]; e.target.value = ''; if (f) this.importPalette(f); });
    $('#pal-export').addEventListener('click', () => this.exportPalette());
    $('#pal-from-doc').addEventListener('click', () => this.colorsFromDrawing());

    // Audio
    $('#audio-add').addEventListener('click', () => $('#audio-file').click());
    $('#audio-file').addEventListener('change', (e) => { const f = e.target.files[0]; e.target.value = ''; if (f) this.addAudio(f).catch((er) => toast('No se pudo leer el audio: ' + (er.message || er), 'error')); });
    $('#audio-remove').addEventListener('click', () => this.removeAudio());
    $('#audio-mute').addEventListener('change', (e) => { this.audioMuted = e.target.checked; if (this.audioMuted && this.audio) this.audio.el.pause(); this.saveSession(); });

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

/**
 * Lee paletas en los formatos más comunes:
 * .hex (Lospec), .gpl (GIMP/Aseprite), .pal (JASC/Paint Shop Pro), .txt (Paint.NET).
 */
function parsePalette(text) {
  const out = [];
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const isJasc = lines[0] === 'JASC-PAL';
  const isGpl = lines[0] === 'GIMP Palette';
  for (const [k, line] of lines.entries()) {
    if (line.startsWith(';') || line.startsWith('#') && !/^#[0-9a-f]{6}$/i.test(line)) continue;
    if (isJasc && k < 3) continue;
    if (isGpl && (/^(Name|Columns):/i.test(line) || k === 0)) continue;
    let m = line.match(/^(\d{1,3})\s+(\d{1,3})\s+(\d{1,3})/);
    if (m) { out.push(rgbToInt(+m[1] & 255, +m[2] & 255, +m[3] & 255)); continue; }
    m = line.match(/^#?(?:[0-9a-f]{2})?([0-9a-f]{6})$/i);
    if (m) out.push(hexToInt('#' + m[1]));
  }
  return [...new Set(out.filter((c) => c !== null))];
}

/** Redondea al par superior (los videos H.264 necesitan dimensiones pares). */
function evenUp(v) { return Math.max(2, Math.ceil(v / 2) * 2); }

/** Marca «Hecho con PIXORA» de la versión gratis (esquina inferior derecha). */
export function drawWatermark(ctx, W, H) {
  const fs = Math.max(10, Math.round(Math.min(W, H) * 0.045));
  ctx.save();
  ctx.font = `800 ${fs}px Inter, system-ui, sans-serif`;
  ctx.textAlign = 'right';
  ctx.textBaseline = 'bottom';
  ctx.lineWidth = Math.max(2, fs / 6);
  ctx.strokeStyle = 'rgba(0,0,0,0.55)';
  ctx.fillStyle = 'rgba(255,255,255,0.9)';
  const x = W - fs * 0.6, y = H - fs * 0.5;
  ctx.strokeText('Hecho con PIXORA', x, y);
  ctx.fillText('Hecho con PIXORA', x, y);
  ctx.restore();
}

/** Miniatura reducida directamente (sin crear un lienzo del tamaño completo). */
function smallThumb(px, w, h, max) {
  const k = Math.min(1, max / Math.max(w, h));
  const tw = Math.max(1, Math.round(w * k)), th = Math.max(1, Math.round(h * k));
  const { canvas, ctx } = makeCanvas(tw, th);
  const img = ctx.createImageData(tw, th), d = img.data;
  for (let y = 0; y < th; y++) {
    const sy = Math.min(h - 1, Math.floor((y + 0.5) / k)) * w;
    for (let x = 0; x < tw; x++) {
      const v = px[sy + Math.min(w - 1, Math.floor((x + 0.5) / k))], j = (y * tw + x) * 4;
      d[j] = (v >>> 16) & 255; d[j + 1] = (v >>> 8) & 255; d[j + 2] = v & 255; d[j + 3] = (v >>> 24) & 255;
    }
  }
  ctx.putImageData(img, 0, 0);
  return canvas;
}

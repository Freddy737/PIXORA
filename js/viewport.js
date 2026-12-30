/**
 * PixelViewport: lienzo <canvas> con zoom, desplazamiento (pan) y entrada
 * unificada de ratón, lápiz y táctil. Lo usan ambos modos.
 *
 * Por qué canvas y no una cuadrícula de <div>: con 128×128 = 16 384 celdas
 * un grid de divs es lento de crear y de repintar; con canvas solo dibujamos
 * las celdas visibles y el pintado es instantáneo incluso en móviles.
 *
 * Coordenadas:
 *   - "mundo" = celdas (0..cols, 0..rows)
 *   - "pantalla" = píxeles CSS del contenedor
 *   pantalla = mundo * scale + (ox, oy)
 *
 * Gestos:
 *   - Rueda: zoom centrado en el cursor (Mayús+rueda: desplazamiento horizontal)
 *   - Espacio + arrastrar, botón central, o herramienta "Mover": pan
 *   - Dos dedos: pellizcar para zoom y arrastrar para pan
 */
import { clamp } from './utils.js';

export class PixelViewport {
  /**
   * @param {HTMLElement} host
   * @param {object} h  callbacks:
   *   render(ctx, view)       dibuja el contenido
   *   onDown(x, y, e)         inicio de trazo sobre la celda (x,y) (puede estar fuera)
   *   onMove(x, y, e)         movimiento durante el trazo
   *   onUp(e)                 fin del trazo
   *   onCancel()              trazo cancelado (p.ej. empieza un gesto de 2 dedos)
   *   onHover(x, y|null)      posición del cursor
   *   isPanTool()             true si la herramienta activa es "Mover"
   *   onViewChange(view)      cambia zoom/pan
   */
  /** Nivel del estabilizador global (0 = apagado, 10 = máximo), compartido por todos los modos. */
  static get stabilizer() { return PixelViewport._stab ?? (PixelViewport._stab = Math.max(0, Math.min(10, parseInt(localStorage.getItem('pxa:stabilizer') || '0', 10) || 0))); }
  static set stabilizer(v) { PixelViewport._stab = Math.max(0, Math.min(10, v | 0)); try { localStorage.setItem('pxa:stabilizer', String(PixelViewport._stab)); } catch { /* sin almacenamiento */ } }

  constructor(host, h) {
    this.host = host;
    this.h = h;
    this.canvas = document.createElement('canvas');
    this.ctx = this.canvas.getContext('2d');
    host.appendChild(this.canvas);

    this.cols = 1; this.rows = 1;
    this.scale = 10; this.ox = 0; this.oy = 0;
    this.width = 0; this.height = 0; this.dpr = 1;

    this.pointers = new Map();
    this.mode = 'idle'; // idle | draw | pan | pinch | wait
    this.drawPointer = null;
    this.spaceHeld = false;
    this.hover = null;
    this.effects = [];   // animaciones de "pulso" al pintar
    this._raf = 0;
    this._needsFit = true;

    this._bind();
    this._ro = new ResizeObserver(() => this._resize());
    this._ro.observe(host);
  }

  /* ---------------- API ---------------- */
  setWorld(cols, rows, { fit = true } = {}) {
    this.cols = cols; this.rows = rows;
    if (fit) this.fit();
    this.requestRender();
  }

  get view() {
    return { scale: this.scale, zoom: this.scale / this.baseScale(), ox: this.ox, oy: this.oy, cols: this.cols, rows: this.rows, width: this.width, height: this.height };
  }

  get minScale() { return Math.min(1, this.fitScale() * 0.5); }
  get maxScale() { return Math.max(80, this.fitScale() * 2); }

  fitScale() {
    if (!this.width || !this.height) return 10;
    const pad = Math.min(48, Math.min(this.width, this.height) * 0.08);
    return Math.max(0.25, Math.min((this.width - pad * 2) / this.cols, (this.height - pad * 2) / this.rows));
  }

  /** Escala de "ajustar a pantalla" (entera si es ≥ 2): equivale al 100 %. */
  baseScale() {
    const s = this.fitScale();
    return s >= 2 ? Math.floor(s) : s;
  }

  /** Ajusta el zoom para que todo el lienzo quepa centrado. */
  fit() {
    if (!this.width || !this.height || !this.host.clientWidth) { this._needsFit = true; return; }
    this._needsFit = false;
    // Escala entera cuando es posible: píxeles del mismo tamaño, más nítidos.
    const s = this.baseScale();
    this.scale = s;
    this.ox = Math.round((this.width - this.cols * s) / 2);
    this.oy = Math.round((this.height - this.rows * s) / 2);
    this._changed();
  }

  /** Zoom multiplicativo alrededor de un punto de pantalla. */
  zoomAt(factor, sx = this.width / 2, sy = this.height / 2) {
    const ns = clamp(this.scale * factor, this.minScale, this.maxScale);
    const wx = (sx - this.ox) / this.scale;
    const wy = (sy - this.oy) / this.scale;
    this.scale = ns;
    this.ox = sx - wx * ns;
    this.oy = sy - wy * ns;
    this._clampPan();
    this._changed();
  }

  screenToCell(sx, sy) {
    return [Math.floor((sx - this.ox) / this.scale), Math.floor((sy - this.oy) / this.scale)];
  }

  setSpace(held) {
    this.spaceHeld = held;
    this.updateCursor();
  }

  updateCursor(kind) {
    if (kind) this._cursorKind = kind;
    const c = this.host.classList;
    c.remove('cursor-pan', 'cursor-panning', 'cursor-draw', 'cursor-picker', 'cursor-move');
    if (this.mode === 'pan') c.add('cursor-panning');
    else if (this.spaceHeld || (this.h.isPanTool && this.h.isPanTool())) c.add('cursor-pan');
    else c.add(this._cursorKind === 'picker' ? 'cursor-picker' : this._cursorKind === 'move' ? 'cursor-move' : 'cursor-draw');
  }

  /** Pequeña animación sobre una celda recién pintada. */
  pulse(x, y) {
    if (this.effects.length > 400) this.effects.shift();
    this.effects.push({ x, y, t: performance.now() });
  }

  requestRender() {
    if (this._raf) return;
    this._raf = requestAnimationFrame(() => { this._raf = 0; this._render(); });
  }

  /* ---------------- Interno ---------------- */
  _changed() {
    this.requestRender();
    if (this.h.onViewChange) this.h.onViewChange(this.view);
  }

  _clampPan() {
    // Mantiene al menos parte del lienzo dentro de la vista.
    const m = 40;
    const w = this.cols * this.scale, hgt = this.rows * this.scale;
    this.ox = clamp(this.ox, m - w, this.width - m);
    this.oy = clamp(this.oy, m - hgt, this.height - m);
  }

  _resize() {
    const r = this.host.getBoundingClientRect();
    if (r.width < 1 || r.height < 1) return; // vista oculta
    if (this._rect) this._rect = r;
    const prevW = this.width, prevH = this.height;
    this.width = r.width; this.height = r.height;
    this.dpr = Math.min(window.devicePixelRatio || 1, 3);
    this.canvas.width = Math.round(r.width * this.dpr);
    this.canvas.height = Math.round(r.height * this.dpr);
    if (this._needsFit || !prevW) this.fit();
    else {
      // Conserva el centro de la vista al cambiar el tamaño de la ventana.
      this.ox += (this.width - prevW) / 2;
      this.oy += (this.height - prevH) / 2;
      this._clampPan();
      this._changed();
    }
    this._render();
  }

  _render() {
    const { ctx } = this;
    if (!this.width) return;
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.clearRect(0, 0, this.width, this.height);
    ctx.imageSmoothingEnabled = false;
    this.h.render(ctx, this.view);

    // Efecto de pulso: un destello blanco que se desvanece en ~220 ms.
    if (this.effects.length) {
      const now = performance.now();
      const s = this.scale;
      this.effects = this.effects.filter((e) => now - e.t < 220);
      for (const e of this.effects) {
        const p = (now - e.t) / 220;
        const inset = s * 0.5 * p;
        ctx.fillStyle = `rgba(255,255,255,${0.55 * (1 - p)})`;
        ctx.fillRect(this.ox + e.x * s + inset, this.oy + e.y * s + inset, s - inset * 2, s - inset * 2);
      }
      if (this.effects.length) this.requestRender();
    }
  }

  /** Durante un gesto el contenedor no se mueve: medimos su posición una sola vez. */
  _local(e) {
    const r = this._rect || this.host.getBoundingClientRect();
    return [e.clientX - r.left, e.clientY - r.top];
  }

  /** Estabilizador: la punta sigue al lápiz «con un hilo», suavizando el temblor. */
  _stabStep(x, y, e) {
    const st = this._stab;
    st.rx = x; st.ry = y;
    const lvl = PixelViewport.stabilizer;
    const a = 1 / (1 + lvl * lvl * 0.35);          // 1 = sin suavizado … ~0.03 = muy suave
    st.x += (x - st.x) * a;
    st.y += (y - st.y) * a;
    const [cx, cy] = this.screenToCell(st.x, st.y);
    this.h.onMove?.(cx, cy, e);
  }

  /** Al levantar el lápiz, el trazo alcanza el punto final para no quedar corto. */
  _stabFinish(e) {
    const st = this._stab;
    for (let i = 0; i < 60 && Math.hypot(st.rx - st.x, st.ry - st.y) > this.scale * 0.25; i++) {
      st.x += (st.rx - st.x) * 0.25; st.y += (st.ry - st.y) * 0.25;
      const [cx, cy] = this.screenToCell(st.x, st.y);
      this.h.onMove?.(cx, cy, e);
    }
    const [cx, cy] = this.screenToCell(st.rx, st.ry);
    this.h.onMove?.(cx, cy, e);
  }

  /** Termina el trazo de lápiz que quedó en espera. */
  _flushPen() {
    if (!this._penHold) return;
    clearTimeout(this._penHold.t);
    this._penHold = null;
    this.h.onUp?.();
  }

  _bind() {
    const el = this.host;
    el.addEventListener('contextmenu', (e) => e.preventDefault());

    el.addEventListener('pointerdown', (e) => {
      if (e.pointerType === 'mouse' && e.button > 2) return;
      try { el.setPointerCapture?.(e.pointerId); } catch { /* algunos controladores de tableta no lo permiten */ }
      if (!this.pointers.size) this._rect = el.getBoundingClientRect();
      const [x, y] = this._local(e);
      this.pointers.set(e.pointerId, { x, y });

      if (e.pointerType !== 'pen') this._flushPen();
      if (this.pointers.size >= 2) {
        // Segundo dedo: cancelamos el trazo en curso y empezamos pellizco.
        // Si el trazo ya iba avanzado (se apoyó la mano sin querer), se conserva.
        if (this.mode === 'draw') {
          const g = this._gesture;
          this._stab = null;
          if (g && performance.now() - g.t > 300 && g.moved > 16) this.h.onUp?.(e); else this.h.onCancel?.();
        }
        this._startPinch();
        return;
      }
      if (this.mode === 'wait') return;

      const panIntent = this.spaceHeld || e.button === 1 || (this.h.isPanTool && this.h.isPanTool());
      if (panIntent) {
        this.mode = 'pan';
        this.panStart = { x, y, ox: this.ox, oy: this.oy };
        this.updateCursor();
        e.preventDefault();
        return;
      }
      this.mode = 'draw';
      this.drawPointer = e.pointerId;
      this._gesture = { t: performance.now(), x, y, moved: 0 };
      const [cx, cy] = this.screenToCell(x, y);
      const hold = this._penHold;
      if (hold && e.pointerType === 'pen' && Math.hypot(x - hold.x, y - hold.y) <= 24) {
        // Tabletas (Huion, Wacom…): la punta a veces pierde contacto un instante.
        // Si vuelve a tocar enseguida, continuamos el mismo trazo en lugar de empezar otro.
        clearTimeout(this._penHold.t);
        this._penHold = null;
        if (this._stab) { this._stabStep(x, y, e); return; }
        this.h.onMove?.(cx, cy, e);
        return;
      }
      this._flushPen();
      this._stab = (PixelViewport.stabilizer > 0 && this.h.wantsStabilizer?.() !== false) ? { x, y, rx: x, ry: y } : null;
      this.h.onDown?.(cx, cy, e);
    });

    el.addEventListener('pointermove', (e) => {
      const [x, y] = this._local(e);
      if (this.pointers.has(e.pointerId)) this.pointers.set(e.pointerId, { x, y });

      if (this.mode === 'pinch') { this._updatePinch(); return; }
      if (this.mode === 'pan') {
        this.ox = this.panStart.ox + (x - this.panStart.x);
        this.oy = this.panStart.oy + (y - this.panStart.y);
        this._clampPan();
        this._changed();
        return;
      }
      const [cx, cy] = this.screenToCell(x, y);
      if (this.mode === 'draw' && e.pointerId === this.drawPointer) {
        const g = this._gesture;
        if (g) g.moved = Math.max(g.moved, Math.hypot(x - g.x, y - g.y));
        // Usamos los eventos agrupados para no perder celdas en trazos rápidos.
        const evs = e.getCoalescedEvents ? e.getCoalescedEvents() : [e];
        for (const ce of evs.length ? evs : [e]) {
          const [lx, ly] = this._local(ce);
          if (this._stab) { this._stabStep(lx, ly, ce.pointerType ? ce : e); continue; }
          const [ccx, ccy] = this.screenToCell(lx, ly);
          this.h.onMove?.(ccx, ccy, ce.pointerType ? ce : e);
        }
      }
      if (e.pointerType === 'mouse' || e.pointerType === 'pen') {
        // Puntero: posición exacta (también con el lápiz flotando sobre la tableta)
        this.hoverPx = [x, y];
        if (this.h.wantsPointer?.()) this.requestRender();
        const inside = cx >= 0 && cy >= 0 && cx < this.cols && cy < this.rows;
        const next = inside ? [cx, cy] : null;
        if (String(next) !== String(this.hover)) {
          this.hover = next;
          this.h.onHover?.(next);
          this.requestRender();
        }
      }
    });

    const end = (e) => {
      if (!this.pointers.has(e.pointerId)) return;
      this.pointers.delete(e.pointerId);
      if (this.mode === 'draw' && e.pointerId === this.drawPointer) {
        this.mode = 'idle';
        this.drawPointer = null;
        if (this._stab && e.type !== 'pointercancel') this._stabFinish(e);
        if (e.pointerType === 'pen') {
          // Lápiz: esperamos un momento por si la punta solo rebotó, y nunca
          // deshacemos el trazo por un «pointercancel» del controlador.
          this._flushPen();
          this._penHold = { x: this._local(e)[0], y: this._local(e)[1], t: setTimeout(() => this._flushPen(), 90) };
        } else if (e.type === 'pointercancel') this.h.onCancel?.();
        else this.h.onUp?.(e);
      } else if (this.mode === 'pan' && this.pointers.size === 0) {
        this.mode = 'idle';
      } else if (this.mode === 'pinch') {
        // Tras un pellizco esperamos a que se levanten todos los dedos
        // para no pintar accidentalmente con el que queda.
        this.mode = this.pointers.size ? 'wait' : 'idle';
        if (this.pointers.size === 1) this._startPanFromRemaining();
      } else if (this.mode === 'wait' && this.pointers.size === 0) {
        this.mode = 'idle';
      }
      if (this.pointers.size === 0) { this._rect = null; if (this.mode !== 'idle') this.mode = 'idle'; }
      this.updateCursor();
    };
    el.addEventListener('pointerup', end);
    el.addEventListener('pointercancel', end);
    el.addEventListener('pointerleave', (e) => {
      if (e.pointerType === 'mouse' || e.pointerType === 'pen') { this.hoverPx = null; this.requestRender(); }
      if ((e.pointerType === 'mouse' || e.pointerType === 'pen') && this.hover && this.mode !== 'draw') {
        this.hover = null;
        this.h.onHover?.(null);
        this.requestRender();
      }
    });

    el.addEventListener('wheel', (e) => {
      e.preventDefault();
      const [x, y] = this._local(e);
      if (e.shiftKey && !e.ctrlKey) {
        this.ox -= e.deltaY || e.deltaX;
        this._clampPan();
        this._changed();
        return;
      }
      let dy = e.deltaY;
      if (e.deltaMode === 1) dy *= 16; // líneas → píxeles
      const factor = Math.exp(-clamp(dy, -100, 100) * (e.ctrlKey ? 0.01 : 0.0025));
      this.zoomAt(factor, x, y);
    }, { passive: false });
  }

  _startPinch() {
    const pts = [...this.pointers.values()].slice(0, 2);
    this.mode = 'pinch';
    this.pinch = {
      d: Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y) || 1,
      cx: (pts[0].x + pts[1].x) / 2, cy: (pts[0].y + pts[1].y) / 2,
      scale: this.scale, ox: this.ox, oy: this.oy,
    };
  }

  _updatePinch() {
    const pts = [...this.pointers.values()].slice(0, 2);
    if (pts.length < 2) return;
    const p = this.pinch;
    const d = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y) || 1;
    const cx = (pts[0].x + pts[1].x) / 2, cy = (pts[0].y + pts[1].y) / 2;
    const ns = clamp(p.scale * (d / p.d), this.minScale, this.maxScale);
    // Punto del mundo que estaba bajo el centro inicial → bajo el nuevo centro.
    const wx = (p.cx - p.ox) / p.scale, wy = (p.cy - p.oy) / p.scale;
    this.scale = ns;
    this.ox = cx - wx * ns;
    this.oy = cy - wy * ns;
    this._clampPan();
    this._changed();
  }

  _startPanFromRemaining() {
    // Con un dedo restante tras pellizcar, seguimos desplazando en lugar de pintar.
    const [p] = [...this.pointers.values()];
    this.mode = 'pan';
    this.panStart = { x: p.x, y: p.y, ox: this.ox, oy: this.oy };
  }
}

/**
 * Sombra suave alrededor de un rectángulo. Usa unos pocos bordes translúcidos en
 * lugar de shadowBlur, que en celulares es muy lento y se repetía en cada cuadro.
 */
export function softShadow(ctx, x, y, w, h, dy = 0) {
  ctx.fillStyle = 'rgba(0,0,0,.045)';
  for (let r = 2; r <= 16; r += 2) {
    // Solo el marco: el interior lo tapa el lienzo
    ctx.fillRect(x - r, y - r + dy, w + r * 2, r);
    ctx.fillRect(x - r, y + h + dy, w + r * 2, r);
    ctx.fillRect(x - r, y + dy, r, h);
    ctx.fillRect(x + w, y + dy, r, h);
  }
}

/**
 * Capa guardada de lo que no cambia mientras dibujas (cuadrícula, números…).
 * Solo se guarda cuando la vista lleva dos cuadros quieta: así el zoom y el
 * desplazamiento no pagan el costo de rehacerla en cada cuadro.
 */
export class StaticLayer {
  _key(view, dpr, key) { return [key, view.scale, view.ox, view.oy, view.width, view.height, dpr].join('|'); }

  /** ¿La copia guardada corresponde a esta vista y contenido? */
  matches(view, dpr, key) { return this.key === this._key(view, dpr, key); }

  invalidate() { this.key = this.seen = null; }

  /** paint(ctx) dibuja el contenido. Devuelve true si se usó la copia guardada. */
  draw(ctx, view, dpr, key, paint) {
    const k = this._key(view, dpr, key);
    if (this.key !== k) {
      if (this.seen !== k) { this.seen = k; paint(ctx); return false; }
      const W = Math.round(view.width * dpr), H = Math.round(view.height * dpr);
      if (!this.canvas) { this.canvas = document.createElement('canvas'); this.ctx = this.canvas.getContext('2d'); }
      if (this.canvas.width !== W || this.canvas.height !== H) { this.canvas.width = W; this.canvas.height = H; }
      this.ctx.setTransform(1, 0, 0, 1, 0, 0);
      this.ctx.clearRect(0, 0, W, H);
      this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      paint(this.ctx);
      this.key = k;
    }
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.drawImage(this.canvas, 0, 0);
    ctx.restore();
    return true;
  }
}

/** Crea un patrón de tablero para mostrar zonas transparentes. */
export function makeCheckerPattern(ctx, size = 8, a = '#3a3a46', b = '#2e2e38') {
  const c = document.createElement('canvas');
  c.width = c.height = size * 2;
  const g = c.getContext('2d');
  g.fillStyle = a; g.fillRect(0, 0, size * 2, size * 2);
  g.fillStyle = b; g.fillRect(0, 0, size, size); g.fillRect(size, size, size, size);
  return ctx.createPattern(c, 'repeat');
}

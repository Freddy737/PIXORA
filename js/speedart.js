/**
 * Ventana de Speed art: reproduce en cámara rápida cómo se hizo un dibujo
 * y lo exporta como video (MP4 o WebM, según el navegador) o como GIF.
 */
import { Pro } from './pro.js';
import { applyStep, formatDuration } from './timelapse.js';
import { encodeGIF } from './animation.js';
import { showDialog, toast } from './ui.js';
import { downloadBlob, makeCanvas, pixelsToImageData, sanitizeFilename } from './utils.js';

const VW = 1080, VH = 1350;          // lienzo del video (4:5, ideal para redes)
const HOLD = 2;                       // segundos que se queda la imagen final

/**
 * @param {object} src
 *   kind: 'draw' | 'cbn'
 *   name, width, height
 *   tl: {steps, ms}
 *   blank(): fotograma vacío
 *   offset: desplazamiento de valores (ver timelapse.js)
 *   toPixels(state, frameIdx): Uint32Array ARGB del estado a mostrar
 *   grid: dibujar cuadrícula (Color por número)
 */
export function openSpeedArt(src) {
  const steps = src.tl.steps;
  if (steps.length < 2) {
    toast('Aún no hay trazos grabados. Dibuja algo y vuelve aquí.', '', 3500);
    return;
  }
  const player = new Player(src);

  const body = document.createElement('div');
  body.className = 'speedart';
  body.innerHTML = `
    <div class="sa-preview"></div>
    <div class="sa-stats">
      <span><b>${steps.length}</b> trazos</span>
      <span>Tiempo de dibujo: <b>${formatDuration(src.tl.ms)}</b></span>
    </div>
    <div class="sa-row">
      <label class="field sa-dur"><span>Duración del video</span>
        <select id="sa-dur">
          <option value="10">10 s</option>
          <option value="15" selected>15 s</option>
          <option value="30">30 s</option>
          <option value="60">60 s</option>
        </select>
      </label>
      <button type="button" class="btn" id="sa-play">▶ Reproducir</button>
    </div>
    <div class="sa-actions">
      <button type="button" class="btn btn-primary" id="sa-video">Descargar video</button>
      <button type="button" class="btn" id="sa-gif">Descargar GIF</button>
    </div>
    <p class="small muted" id="sa-status">&nbsp;</p>`;
  const canvas = player.canvas;
  canvas.className = 'sa-canvas';
  body.querySelector('.sa-preview').appendChild(canvas);
  const status = body.querySelector('#sa-status');
  const playBtn = body.querySelector('#sa-play');
  const dur = () => +body.querySelector('#sa-dur').value;
  const setBusy = (b) => body.querySelectorAll('button, select').forEach((el) => { el.disabled = b; });

  playBtn.addEventListener('click', () => {
    if (player.running) { player.stop(); playBtn.textContent = '▶ Reproducir'; return; }
    playBtn.textContent = '■ Detener';
    player.play(dur(), null).then(() => { playBtn.textContent = '▶ Reproducir'; });
  });

  body.querySelector('#sa-video').addEventListener('click', async () => {
    const mime = pickMime();
    if (!mime) { toast('Tu navegador no puede grabar video. Usa «Descargar GIF».', 'error', 4000); return; }
    player.stop();
    setBusy(true);
    try {
      const blob = await player.record(dur(), mime, (p) => { status.textContent = `Grabando video… ${Math.round(p * 100)}%`; });
      const ext = mime.includes('mp4') ? 'mp4' : 'webm';
      downloadBlob(blob, `${sanitizeFilename(src.name || 'dibujo')}_speedart.${ext}`);
      status.textContent = `Video listo (${ext.toUpperCase()}, ${(blob.size / 1048576).toFixed(1)} MB)`;
    } catch (e) {
      status.textContent = 'No se pudo grabar el video: ' + (e.message || e);
    }
    setBusy(false);
    playBtn.textContent = '▶ Reproducir';
  });

  body.querySelector('#sa-gif').addEventListener('click', async () => {
    player.stop();
    setBusy(true);
    status.textContent = 'Creando GIF…';
    await new Promise((r) => setTimeout(r, 30));
    try {
      const blob = player.gif();
      downloadBlob(blob, `${sanitizeFilename(src.name || 'dibujo')}_speedart.gif`);
      status.textContent = `GIF listo (${(blob.size / 1048576).toFixed(1)} MB)`;
    } catch (e) {
      status.textContent = 'No se pudo crear el GIF: ' + (e.message || e);
    }
    setBusy(false);
    playBtn.textContent = '▶ Reproducir';
  });

  showDialog({ title: 'Speed art', body, actions: [{ label: 'Cerrar', value: null }] }).then(() => player.stop());
  // Empieza a reproducirse solo al abrir
  playBtn.textContent = '■ Detener';
  player.play(dur(), null).then(() => { playBtn.textContent = '▶ Reproducir'; });
}

/** Formato de video que el navegador sabe grabar (MP4 en iPhone/Safari). */
export function pickMime() {
  if (typeof MediaRecorder === 'undefined' || !HTMLCanvasElement.prototype.captureStream) return '';
  const list = ['video/mp4;codecs=avc1.42E01E', 'video/mp4', 'video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm'];
  return list.find((m) => { try { return MediaRecorder.isTypeSupported(m); } catch { return false; } }) || '';
}

class Player {
  constructor(src) {
    this.src = src;
    this.steps = src.tl.steps;
    const { canvas, ctx } = makeCanvas(VW, VH);
    this.canvas = canvas; this.ctx = ctx;
    const art = makeCanvas(src.width, src.height);
    this.art = art.canvas; this.artCtx = art.ctx;
    this.img = this.artCtx.createImageData(src.width, src.height);
    this.running = false;
    // Área del dibujo dentro del video, sin deformar y con píxeles enteros si se puede
    const box = 960;
    let s = Math.min(box / src.width, box / src.height);
    if (s >= 1) s = Math.floor(s);
    this.scale = s;
    this.aw = Math.round(src.width * s); this.ah = Math.round(src.height * s);
    this.ax = Math.round((VW - this.aw) / 2);
    this.ay = Math.round(60 + (box - this.ah) / 2);
    this.reset();
    this.drawFrame();
  }

  reset() {
    this.state = [this.src.blank()];
    this.k = 0;            // pasos aplicados
    this.frame = 0;
    this.elapsed = 0;      // tiempo de dibujo acumulado
  }

  /** Aplica pasos hasta llegar a n. */
  advanceTo(n) {
    n = Math.min(n, this.steps.length);
    while (this.k < n) {
      const r = applyStep(this.steps[this.k], this.state, this.src.offset, this.src.blank);
      this.elapsed += r.dt;
      if (r.frame >= 0) this.frame = r.frame;
      this.k++;
    }
    this.frame = Math.max(0, Math.min(this.frame, this.state.length - 1));
  }

  /** Dibuja el estado actual en el lienzo del video. */
  drawFrame() {
    const { ctx, src } = this;
    const px = src.toPixels(this.state, this.frame);
    pixelsToImageData(px, src.width, src.height, this.img);
    this.artCtx.putImageData(this.img, 0, 0);

    const g = ctx.createLinearGradient(0, 0, 0, VH);
    g.addColorStop(0, '#1d1636'); g.addColorStop(1, '#0f0d18');
    ctx.fillStyle = g; ctx.fillRect(0, 0, VW, VH);
    // Fondo de cuadros para la transparencia
    const { ax, ay, aw, ah } = this;
    ctx.save();
    ctx.beginPath(); ctx.rect(ax, ay, aw, ah); ctx.clip();
    const cs = 24;
    for (let y = 0; y < ah; y += cs) for (let x = 0; x < aw; x += cs) {
      ctx.fillStyle = ((x + y) / cs) % 2 ? '#d9d6e3' : '#f2f0f7';
      ctx.fillRect(ax + x, ay + y, cs, cs);
    }
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(this.art, ax, ay, aw, ah);
    if (src.grid && this.scale >= 6) {
      ctx.strokeStyle = 'rgba(0,0,0,0.12)'; ctx.lineWidth = 1;
      ctx.beginPath();
      for (let x = 0; x <= src.width; x++) { const X = ax + Math.round(x * this.scale) + 0.5; ctx.moveTo(X, ay); ctx.lineTo(X, ay + ah); }
      for (let y = 0; y <= src.height; y++) { const Y = ay + Math.round(y * this.scale) + 0.5; ctx.moveTo(ax, Y); ctx.lineTo(ax + aw, Y); }
      ctx.stroke();
    }
    ctx.restore();
    ctx.strokeStyle = 'rgba(139,108,255,0.9)'; ctx.lineWidth = 4;
    ctx.strokeRect(ax - 2, ay - 2, aw + 4, ah + 4);

    // Pie: cronómetro, barra de progreso y marca
    const p = this.steps.length ? this.k / this.steps.length : 0;
    ctx.fillStyle = 'rgba(255,255,255,0.12)';
    roundRect(ctx, 60, 1080, VW - 120, 14, 7); ctx.fill();
    const pg = ctx.createLinearGradient(60, 0, VW - 60, 0);
    pg.addColorStop(0, '#8b6cff'); pg.addColorStop(1, '#ff6eb4');
    ctx.fillStyle = pg;
    roundRect(ctx, 60, 1080, Math.max(14, (VW - 120) * p), 14, 7); ctx.fill();

    ctx.fillStyle = '#ffffff';
    ctx.font = '800 92px Inter, system-ui, sans-serif';
    ctx.textBaseline = 'alphabetic';
    ctx.textAlign = 'left';
    ctx.fillText('⏱ ' + formatDuration(this.elapsed), 60, 1215);
    ctx.textAlign = 'right';
    ctx.fillStyle = '#c9bfff';
    ctx.font = '700 44px Inter, system-ui, sans-serif';
    ctx.fillText('SPEED ART', VW - 60, Pro.active ? 1215 : 1170);
    if (!Pro.active) {
      // Versión gratis: marca de PIXORA
      ctx.fillStyle = '#ffffff';
      ctx.font = '900 54px Inter, system-ui, sans-serif';
      ctx.fillText('PIXORA', VW - 60, 1228);
    }
    ctx.textAlign = 'left';
    ctx.fillStyle = 'rgba(255,255,255,0.55)';
    ctx.font = '600 34px Inter, system-ui, sans-serif';
    const name = (src.name || '').slice(0, 40);
    if (name) ctx.fillText(name, 60, 1290);
  }

  /** Reproduce todos los pasos en "seconds" segundos. */
  play(seconds, onTick) {
    this.stop();
    this.reset();
    this.running = true;
    const token = (this.token = {});
    return new Promise((resolve) => {
      const t0 = performance.now();
      const total = seconds + HOLD;
      const tick = (now) => {
        if (this.token !== token) { resolve(false); return; }
        const t = (now - t0) / 1000;
        this.advanceTo(Math.ceil(Math.min(1, t / seconds) * this.steps.length));
        this.drawFrame();
        if (onTick) onTick(Math.min(1, t / total));
        if (t >= total) { this.running = false; resolve(true); return; }
        requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    });
  }

  stop() {
    this.token = null;
    this.running = false;
  }

  /** Graba la reproducción del lienzo como video. */
  async record(seconds, mime, onProgress) {
    const stream = this.canvas.captureStream(30);
    const rec = new MediaRecorder(stream, { mimeType: mime, videoBitsPerSecond: 6_000_000 });
    const chunks = [];
    rec.ondataavailable = (e) => { if (e.data && e.data.size) chunks.push(e.data); };
    const done = new Promise((res, rej) => { rec.onstop = res; rec.onerror = (e) => rej(e.error || new Error('error de grabación')); });
    this.reset(); this.drawFrame();
    rec.start(250);
    const ok = await this.play(seconds, onProgress);
    rec.stop();
    stream.getTracks().forEach((t) => t.stop());
    await done;
    if (!ok) throw new Error('grabación cancelada');
    return new Blob(chunks, { type: mime.split(';')[0] });
  }

  /** GIF de la reproducción (hasta 90 imágenes + 1 s final). */
  gif() {
    const { src } = this;
    const n = this.steps.length;
    const count = Math.min(n, 90);
    const frames = [];
    this.reset();
    for (let i = 1; i <= count; i++) {
      this.advanceTo(Math.round((i / count) * n));
      frames.push(src.toPixels(this.state, this.frame).slice());
    }
    for (let i = 0; i < 12; i++) frames.push(frames[frames.length - 1]);
    const maxSide = Math.max(src.width, src.height);
    const scale = Math.max(1, Math.floor(480 / maxSide));
    return encodeGIF(frames, src.width, src.height, { scale, fps: 12, mode: 'loop' });
  }
}

function roundRect(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}


/**
 * Speed art: grabación y reproducción del proceso de dibujo.
 *
 * El grabador guarda una copia "sombra" del estado del lienzo. Cada vez que el
 * usuario termina un trazo (o deshace, rellena, añade un fotograma…) se compara
 * el estado actual con la sombra y se guarda solo lo que cambió, como un "paso".
 *
 * Formato de un paso (texto compacto, números en base 36):
 *   <ms>~<segmento>|<segmento>|…
 *   ms        tiempo activo de dibujo transcurrido desde el paso anterior
 *   I<k>      insertar un fotograma vacío en la posición k
 *   D<k>      borrar el fotograma k
 *   L<n>      ajustar el número de fotogramas a n
 *   F<f>      los cambios siguientes son del fotograma f
 *   runs      "salto.valor[.largo]" separados por comas: a partir de la posición
 *             anterior se avanza "salto" celdas y se escriben "largo" celdas
 *             con "valor"
 *
 * El primer paso parte siempre de un lienzo vacío, así la reproducción
 * muestra el dibujo completo desde cero.
 */

const MAX_CHARS = 400000;   // límite para no llenar el almacenamiento local
const GAP_CAP = 15000;      // una pausa larga cuenta como máximo 15 s de dibujo

export function emptyTimelapse() { return { steps: [], ms: 0 }; }

/** Valida datos de speed art leídos de un archivo o del almacenamiento. */
export function sanitizeTimelapse(tl) {
  if (!tl || !Array.isArray(tl.steps)) return emptyTimelapse();
  const steps = tl.steps.filter((s) => typeof s === 'string').slice(0, 20000);
  return { steps, ms: Math.max(0, +tl.ms || 0) };
}

export class TimelapseRecorder {
  /**
   * @param {{steps:string[], ms:number}} data  objeto que se guarda con el proyecto (se modifica aquí)
   * @param {() => ArrayLike<number>[]} getFrames  devuelve los fotogramas actuales
   * @param {() => any} blank  crea un fotograma vacío
   * @param {number} offset  se suma a cada valor al codificarlo (CBN usa -1 = sin pintar)
   */
  constructor(data, getFrames, blank, offset = 0) {
    this.data = data;
    this.getFrames = getFrames;
    this.blank = blank;
    this.offset = offset;
    this.last = 0;
    this.chars = data.steps.reduce((a, s) => a + s.length, 0);
    const frames = getFrames();
    if (data.steps.length) {
      this.shadow = frames.map((f) => f.slice());
    } else {
      this.shadow = [blank()];
      this.record({ silentTime: true });
    }
  }

  /**
   * Compara con la sombra y guarda un paso si hubo cambios.
   * "only" indica el único fotograma que pudo cambiar (evita revisar toda la animación).
   */
  record({ silentTime = false, only = -1 } = {}) {
    const frames = this.getFrames();
    const one = only >= 0 && frames.length === this.shadow.length && frames[only] ? only : -1;
    let parts;
    if (one >= 0) {
      const runs = diffRuns(this.shadow[one], frames[one], this.offset);
      parts = runs ? 'F' + one.toString(36) + '|' + runs : '';
    } else parts = diffFrames(this.shadow, frames, this.offset, this.blank);
    if (!parts) return false;
    const now = performance.now();
    let dt = 0;
    if (!silentTime && this.last) dt = Math.min(now - this.last, GAP_CAP);
    this.last = now;
    this.data.ms += dt;
    const step = Math.round(dt).toString(36) + '~' + parts;
    this.data.steps.push(step);
    this.chars += step.length;
    if (one >= 0) this.shadow[one].set(frames[one]);
    else this.shadow = frames.map((f) => f.slice());
    return true;
  }

  /**
   * Resume la grabación si ocupa demasiado. Se llama al autoguardar, no al
   * soltar el trazo: recorre todo el proceso y se notaría al dibujar.
   */
  tidy() {
    if (this.chars <= (this.limit || MAX_CHARS)) return;
    for (let k = 0; k < 3 && this.chars > MAX_CHARS * 0.7 && this.data.steps.length > 60; k++) this._compact();
    // Un dibujo muy detallado puede no bajar más: no lo reintentamos en cada guardado
    this.limit = Math.max(MAX_CHARS, this.chars * 1.25);
  }

  /** Une los pasos de dos en dos cuando la grabación ocupa demasiado. */
  _compact() {
    const { steps } = this.data;
    const out = [];
    let state = [this.blank()];
    const keep = [this.blank()];
    let acc = 0;
    for (let k = 0; k < steps.length; k++) {
      acc += applyStep(steps[k], state, this.offset, this.blank).dt;
      if (k % 2 === 1 || k === steps.length - 1) {
        const parts = diffFrames(keep, state, this.offset, this.blank);
        if (parts) out.push(Math.round(acc).toString(36) + '~' + parts);
        acc = 0;
        for (let j = k - (k % 2); j <= k; j++) applyStep(steps[j], keep, this.offset, this.blank);
      }
    }
    this.data.steps = out;
    this.chars = out.reduce((a, s) => a + s.length, 0);
  }
}

function sameArray(a, b) {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/** Devuelve el texto de un paso (sin tiempo) o '' si no hay cambios. */
function diffFrames(shadow, frames, offset, blank) {
  const parts = [];
  const sh = shadow.slice();
  if (frames.length === sh.length + 1) {
    let k = 0;
    while (k < sh.length && sameArray(sh[k], frames[k])) k++;
    parts.push('I' + k.toString(36));
    sh.splice(k, 0, blank());
  } else if (frames.length === sh.length - 1) {
    let k = 0;
    while (k < frames.length && sameArray(sh[k], frames[k])) k++;
    parts.push('D' + k.toString(36));
    sh.splice(k, 1);
  } else if (frames.length !== sh.length) {
    parts.push('L' + frames.length.toString(36));
    while (sh.length < frames.length) sh.push(blank());
    sh.length = frames.length;
  }
  for (let f = 0; f < frames.length; f++) {
    const runs = diffRuns(sh[f], frames[f], offset);
    if (runs) parts.push('F' + f.toString(36), runs);
  }
  if (!parts.length) return '';
  return parts.join('|');
}

/** Codifica las celdas distintas entre a y b como tramos de un mismo valor. */
function diffRuns(a, b, offset) {
  const out = [];
  let pos = 0;
  const n = b.length;
  for (let i = 0; i < n; i++) {
    if (a[i] === b[i]) continue;
    const v = b[i];
    let j = i + 1;
    while (j < n && b[j] === v && a[j] !== v) j++;
    const len = j - i;
    let s = (i - pos).toString(36) + '.' + ((v + offset) >>> 0).toString(36);
    if (len > 1) s += '.' + len.toString(36);
    out.push(s);
    pos = j;
    i = j - 1;
  }
  return out.join(',');
}

/**
 * Aplica un paso sobre el estado (array de fotogramas, se modifica).
 * Devuelve el tiempo del paso y el último fotograma tocado.
 */
export function applyStep(step, state, offset, blank) {
  const t = step.indexOf('~');
  const dt = parseInt(step.slice(0, t), 36) || 0;
  const parts = step.slice(t + 1).split('|');
  let frame = -1;
  for (let p = 0; p < parts.length; p++) {
    const s = parts[p];
    const c = s[0];
    if (c === 'I') { const k = parseInt(s.slice(1), 36); state.splice(k, 0, blank()); frame = k; }
    else if (c === 'D') { const k = parseInt(s.slice(1), 36); state.splice(k, 1); frame = Math.min(k, state.length - 1); }
    else if (c === 'L') { const n = parseInt(s.slice(1), 36); while (state.length < n) state.push(blank()); state.length = n; }
    else if (c === 'F') {
      frame = parseInt(s.slice(1), 36);
      const runs = parts[++p];
      const arr = state[frame];
      if (!arr || !runs) continue;
      let pos = 0;
      for (const r of runs.split(',')) {
        const [skip, val, len] = r.split('.');
        const start = pos + parseInt(skip, 36);
        const v = parseInt(val, 36) - offset;
        const end = Math.min(arr.length, start + (len ? parseInt(len, 36) : 1));
        for (let i = start; i < end; i++) arr[i] = v;
        pos = end;
      }
    }
  }
  return { dt, frame };
}

/** Formatea milisegundos como 1:05:09 o 12:30. */
export function formatDuration(ms) {
  const s = Math.floor(ms / 1000);
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), r = s % 60;
  const p = (x) => String(x).padStart(2, '0');
  return h ? `${h}:${p(m)}:${p(r)}` : `${m}:${p(r)}`;
}

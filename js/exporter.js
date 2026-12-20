/**
 * Generación de imágenes PNG para descargar.
 *
 * Todas las escalas son enteras y el suavizado está desactivado, por lo que
 * cada píxel/celda se exporta con bordes perfectamente definidos.
 */
import { makeCanvas, pixelsToImageData, intToHex, contrastColor, clamp } from './utils.js';

export const NUM_FONT = '600 {px}px system-ui, -apple-system, "Segoe UI", Roboto, Arial, sans-serif';
export const font = (px) => NUM_FONT.replace('{px}', Math.max(1, Math.round(px)));

/** Tamaño de fuente legible para un número dentro de una celda. */
export function numberFontSize(cell, n) {
  const digits = String(n).length;
  return cell * (digits === 1 ? 0.56 : digits === 2 ? 0.48 : 0.38);
}

/* ---------------- Dibujo libre ---------------- */
export function pixelsToCanvas(pixels, w, h, scale = 1) {
  const small = makeCanvas(w, h);
  small.ctx.putImageData(pixelsToImageData(pixels, w, h), 0, 0);
  if (scale === 1) return small.canvas;
  const big = makeCanvas(w * scale, h * scale);
  big.ctx.imageSmoothingEnabled = false;
  big.ctx.drawImage(small.canvas, 0, 0, w * scale, h * scale);
  return big.canvas;
}

/* ---------------- Color por número ---------------- */

/** Celda de exportación adecuada: grande para que los números se lean al imprimir. */
export function exportCellSize(doc) {
  return clamp(Math.floor(3600 / Math.max(doc.cols, doc.rows)), 14, 48);
}

/**
 * Plantilla numerada (estilo hoja para colorear): fondo blanco, líneas grises
 * finas y el número del color en el centro de cada celda.
 * @param {boolean} withProgress  si true, rellena las celdas ya pintadas
 */
export function cbnTemplateCanvas(doc, { cell = exportCellSize(doc), withProgress = false, margin = 0 } = {}) {
  const W = doc.cols * cell, H = doc.rows * cell;
  const { canvas, ctx } = makeCanvas(W + margin * 2, H + margin * 2);
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  drawTemplate(ctx, doc, margin, margin, cell, { withProgress });
  return canvas;
}

export function drawTemplate(ctx, doc, x0, y0, cell, { withProgress = false } = {}) {
  const { cols, rows, target, painted, palette } = doc;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  for (let y = 0; y < rows; y++) {
    for (let x = 0; x < cols; x++) {
      const i = y * cols + x;
      const t = target[i];
      if (t < 0) continue;
      const px = x0 + x * cell, py = y0 + y * cell;
      const p = withProgress ? painted[i] : -1;
      if (p >= 0) {
        ctx.fillStyle = intToHex(palette[p]);
        ctx.fillRect(px, py, cell, cell);
        if (p === t) continue;
      }
      ctx.fillStyle = p >= 0 ? contrastColor(palette[p]) : '#3a3a3a';
      ctx.font = font(numberFontSize(cell, t + 1));
      ctx.fillText(String(t + 1), px + cell / 2, py + cell / 2 + cell * 0.03);
    }
  }
  // Líneas de la cuadrícula (gris claro) sobre celdas con contenido
  ctx.strokeStyle = '#b9b9b9';
  ctx.lineWidth = 1;
  ctx.beginPath();
  for (let y = 0; y < rows; y++) {
    for (let x = 0; x < cols; x++) {
      if (target[y * cols + x] < 0) continue;
      ctx.rect(x0 + x * cell + 0.5, y0 + y * cell + 0.5, cell, cell);
    }
  }
  ctx.stroke();
}

/** Versión coloreada (solución) con píxeles nítidos. */
export function cbnColoredCanvas(doc, scale) {
  const s = scale || clamp(Math.floor(2048 / Math.max(doc.cols, doc.rows)), 1, 64);
  const px = new Uint32Array(doc.cols * doc.rows);
  for (let i = 0; i < px.length; i++) px[i] = doc.target[i] >= 0 ? doc.palette[doc.target[i]] : 0;
  return pixelsToCanvas(px, doc.cols, doc.rows, s);
}

/** Leyenda: cuadros de color con su número grande y su código HEX. */
export function cbnLegendCanvas(doc, { width = 1200, title = 'Leyenda de colores' } = {}) {
  const { h } = layoutLegend(doc, width, title, null);
  const { canvas, ctx } = makeCanvas(width, h);
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, width, h);
  layoutLegend(doc, width, title, ctx);
  return canvas;
}

/** Calcula (y si se pasa un contexto, dibuja) la leyenda. Devuelve la altura usada. */
function layoutLegend(doc, width, title, ctx, yStart = 0) {
  const pad = 32, itemW = 132, itemH = 132, gap = 16;
  const perRow = Math.max(1, Math.floor((width - pad * 2 + gap) / (itemW + gap)));
  const rowsN = Math.ceil(doc.palette.length / perRow);
  const titleH = title ? 56 : 0;
  const h = pad + titleH + rowsN * (itemH + gap) - gap + pad;
  if (ctx) {
    ctx.textAlign = 'left';
    ctx.textBaseline = 'alphabetic';
    if (title) {
      ctx.fillStyle = '#1b1b26';
      ctx.font = '700 28px system-ui, -apple-system, Segoe UI, Roboto, Arial, sans-serif';
      ctx.fillText(title, pad, yStart + pad + 28);
    }
    const usedW = Math.min(doc.palette.length, perRow) * (itemW + gap) - gap;
    const startX = Math.round((width - usedW) / 2);
    doc.palette.forEach((c, k) => {
      const col = k % perRow, row = Math.floor(k / perRow);
      const x = startX + col * (itemW + gap);
      const y = yStart + pad + titleH + row * (itemH + gap);
      // tarjeta
      ctx.fillStyle = '#f4f4f7';
      roundRect(ctx, x, y, itemW, itemH, 14); ctx.fill();
      // cuadro de color
      ctx.fillStyle = intToHex(c);
      roundRect(ctx, x + 14, y + 12, itemW - 28, 80, 10); ctx.fill();
      ctx.strokeStyle = 'rgba(0,0,0,.18)'; ctx.lineWidth = 1.5; ctx.stroke();
      // número grande
      ctx.fillStyle = contrastColor(c);
      ctx.font = '800 40px system-ui, -apple-system, Segoe UI, Roboto, Arial, sans-serif';
      ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      ctx.fillText(String(k + 1), x + itemW / 2, y + 12 + 42);
      // hex
      ctx.fillStyle = '#4b4b5e';
      ctx.font = '600 16px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
      ctx.fillText(intToHex(c).toUpperCase(), x + itemW / 2, y + itemH - 20);
      ctx.textAlign = 'left'; ctx.textBaseline = 'alphabetic';
    });
  }
  return { h };
}

/** Hoja imprimible completa: título + plantilla + leyenda. */
export function cbnSheetCanvas(doc) {
  const cell = exportCellSize(doc);
  const pad = 48;
  const gridW = doc.cols * cell, gridH = doc.rows * cell;
  const width = Math.max(gridW + pad * 2, 900);
  const headH = 90;
  const legendH = layoutLegend(doc, width, 'Leyenda de colores', null).h;
  const { canvas, ctx } = makeCanvas(width, headH + gridH + pad + legendH);
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.fillStyle = '#1b1b26';
  ctx.font = '800 34px system-ui, -apple-system, Segoe UI, Roboto, Arial, sans-serif';
  ctx.textBaseline = 'alphabetic';
  ctx.fillText(doc.name || 'Pixel art por números', pad, 58);
  ctx.fillStyle = '#7a7a8e';
  ctx.font = '500 16px system-ui, -apple-system, Segoe UI, Roboto, Arial, sans-serif';
  ctx.textAlign = 'right';
  ctx.fillText(`${doc.cols} × ${doc.rows} · ${doc.palette.length} colores`, width - pad, 58);
  ctx.textAlign = 'left';
  const gx = Math.round((width - gridW) / 2);
  drawTemplate(ctx, doc, gx, headH, cell);
  // borde exterior más marcado
  ctx.strokeStyle = '#666';
  ctx.lineWidth = 2;
  ctx.strokeRect(gx, headH, gridW + 1, gridH + 1);
  layoutLegend(doc, width, 'Leyenda de colores', ctx, headH + gridH + pad / 2);
  return canvas;
}

/** Miniatura para la galería (lienzo pequeño, nítido). */
export function thumbnailCanvas(doc) {
  if (doc.type === 'draw') return pixelsToCanvas(doc.pixels, doc.width, doc.height, 1);
  // Para color por número mostramos el progreso: celdas pintadas a color y
  // el resto en gris muy claro.
  const px = new Uint32Array(doc.cols * doc.rows);
  for (let i = 0; i < px.length; i++) {
    const t = doc.target[i];
    if (t < 0) { px[i] = 0; continue; }
    const p = doc.painted[i];
    if (p >= 0) { px[i] = doc.palette[p]; continue; }
    // Sin pintar: la solución muy aclarada, como una vista previa
    const c = doc.palette[t];
    const f = (v) => Math.round(255 - (255 - v) * 0.22);
    px[i] = ((0xff << 24) | (f((c >>> 16) & 255) << 16) | (f((c >>> 8) & 255) << 8) | f(c & 255)) >>> 0;
  }
  return pixelsToCanvas(px, doc.cols, doc.rows, 1);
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

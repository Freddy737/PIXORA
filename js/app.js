/**
 * PIXORA — punto de entrada.
 * Gestiona: cambio de modo, barra superior, galería, tema, atajos de
 * teclado, importación/exportación JSON y registro de la PWA.
 */
import { Pro, FREE } from './pro.js';
import { isAseprite } from './aseprite.js';
import { DrawMode } from './drawMode.js';
import { CbnMode } from './cbnMode.js';
import { Projects, deserializeAny, loadJSON, saveJSON, storageUsage, initStorage } from './storage.js';
import { toast, setupMenu, showDialog, confirmDialog, promptDialog, escapeHtml, closeDialog } from './ui.js';
import { thumbnailCanvas } from './exporter.js';
import { downloadBlob, sanitizeFilename, formatDate, isTypingTarget, isNativeApp } from './utils.js';

const $ = (s) => document.querySelector(s);

class App {
  constructor() {
    this.theme = document.documentElement.dataset.theme || 'dark';
    this.draw = new DrawMode(this);
    this.cbn = new CbnMode(this);
    this.modes = { draw: this.draw, cbn: this.cbn };

    this._bindTopbar();
    this._bindGallery();
    this._bindKeyboard();
    this._bindLifecycle();
    this._updateThemeUI();
    // Si algo falla, avisamos una vez en lugar de dejar la app trabada
    const oops = (err) => {
      console.error(err);
      if (this.draw && this.draw.stroke) { try { this.draw.onCancel(); } catch { /* nada */ } }
      if (!this._oopsShown) { this._oopsShown = true; toast('Algo salió mal, pero tu dibujo sigue a salvo. Si notas algo raro, recarga la página.', 'error', 5000); setTimeout(() => { this._oopsShown = false; }, 15000); }
    };
    window.addEventListener('error', (e) => { if (e.error) oops(e.error); });
    window.addEventListener('unhandledrejection', (e) => oops(e.reason));
    Pro.onChange(() => this._updateProUI());
    Pro.init().then(() => this._updateProUI(), () => {});
    this._updateProUI();

    const last = loadJSON('lastMode', 'draw');
    this.setMode(last === 'cbn' ? 'cbn' : 'draw');
    this._bindHome();
    this.showHome(); // la app siempre abre en el menú de inicio
  }

  get mode() { return this.modes[this.modeName]; }

  /* ---------------- Menú de inicio ---------------- */
  _bindHome() {
    $('#home').addEventListener('click', (e) => {
      const b = e.target.closest('[data-home]');
      if (!b) return;
      const a = b.dataset.home;
      if (a === 'draw' || a === 'cbn') { this.setMode(a); this.hideHome(); }
      if (a === 'continue') this.hideHome();
      if (a === 'gallery') this.openGallery();
      if (a === 'theme') this.setTheme(this.theme === 'light' ? 'dark' : 'light');
    });
    const brand = $('#brand-home');
    brand.addEventListener('click', () => this.showHome());
    brand.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); this.showHome(); } });
  }

  showHome() {
    const n = Projects.list().length;
    $('#home-gallery-count').textContent = n ? `${n} proyecto${n === 1 ? '' : 's'} guardado${n === 1 ? '' : 's'}` : 'Tus proyectos guardados';
    $('#home-continue').querySelector('svg').nextSibling.textContent = `Continuar: ${this.modeName === 'cbn' ? 'Color por número' : 'Dibujo libre'}`;
    const h = $('#home');
    h.classList.remove('out');
    h.hidden = false;
    this.homeOpen = true;
  }

  /** Acción del botón «Atrás». Devuelve false si no queda nada que cerrar. */
  _handleBack() {
    const openDlg = [...document.querySelectorAll('dialog[open]')].pop();
    if (openDlg) {
      if (openDlg.id === 'app-dialog') closeDialog(null); else openDlg.close();
      return true;
    }
    const menu = [...document.querySelectorAll('.menu')].find((m) => !m.hidden);
    if (menu) { menu.hidden = true; return true; }
    if ($('#draw-panel')?.classList.contains('open')) { this.draw._closeSheet(); return true; }
    if (!this.homeOpen) {
      if (this.draw.playing) this.draw.stop();
      this.draw.flush(); this.cbn.flush();
      this.showHome();
      return true;
    }
    return false;
  }

  hideHome() {
    if (!this.homeOpen) return;
    this.homeOpen = false;
    const h = $('#home');
    h.classList.add('out');
    setTimeout(() => { if (!this.homeOpen) h.hidden = true; }, 200);
    this.mode.activate();
  }

  setMode(name) {
    if (this.homeOpen) this.hideHome();
    this.modeName = name;
    saveJSON('lastMode', name);
    $('#view-draw').hidden = name !== 'draw';
    $('#view-cbn').hidden = name !== 'cbn';
    document.querySelectorAll('.mode-switch [data-mode]').forEach((b) => b.setAttribute('aria-selected', String(b.dataset.mode === name)));
    this.mode.activate();
  }

  /* ---------------- Tema ---------------- */
  setTheme(t) {
    this.theme = t;
    document.documentElement.dataset.theme = t;
    try { localStorage.setItem('pxa:theme', t); } catch { /* sin almacenamiento */ }
    this._updateThemeUI();
    this.draw.themeChanged();
    this.cbn.themeChanged();
  }

  /** Colores de acento y fondo de la interfaz. */
  async askUiColors() {
    const ACC = [
      ['Morado', '#8b6cff', '#5ec8ff', '#b05cff'], ['Azul', '#3d8bff', '#5ee0ff', '#5a6cff'],
      ['Cian', '#14b8c4', '#5effc8', '#2b8cff'], ['Verde', '#2fbf71', '#b5f05e', '#14a88c'],
      ['Naranja', '#ff8a3d', '#ffd15e', '#ff5c5c'], ['Rosa', '#ff5ca8', '#ffb35e', '#c45cff'],
      ['Rojo', '#ef4444', '#ff9f5e', '#c026d3'], ['Dorado', '#d4a017', '#ffe27a', '#e07a1f'],
    ];
    const BG = [['dark', 'Oscuro', '#1b1b25', '#ececf3'], ['midnight', 'Medianoche', '#141c33', '#e8eeff'], ['amoled', 'Negro', '#000', '#f2f2f2'], ['light', 'Claro', '#fff', '#1b1b26']];
    const cur = (() => { try { return JSON.parse(localStorage.getItem('pxa:accent') || 'null'); } catch { return null; } })();
    const curAcc = cur ? cur[0] : '#8b6cff';
    const body = document.createElement('div');
    body.innerHTML = `
      <p class="muted small" style="margin:0 0 4px">Color principal</p>
      <div class="theme-swatches">${ACC.map(([n, a, , c]) => `<button type="button" class="theme-sw${a === curAcc ? ' active' : ''}" data-acc="${a}" style="background:linear-gradient(135deg,${a},${c})">${n}</button>`).join('')}</div>
      <label class="range-row"><span>Personalizado</span><input type="color" id="acc-custom" value="${curAcc}"></label>
      <p class="muted small" style="margin:14px 0 4px">Fondo</p>
      <div class="theme-bg">${BG.map(([k, n, bg, fg]) => `<button type="button" data-bg="${k}" class="${this.theme === k ? 'active' : ''}" style="background:${bg};color:${fg}">${n}</button>`).join('')}</div>`;
    const setAcc = (a, b, c) => {
      const st = document.documentElement.style;
      st.setProperty('--accent', a); st.setProperty('--accent-2', b); st.setProperty('--accent-3', c);
      try { localStorage.setItem('pxa:accent', JSON.stringify([a, b, c])); } catch { /* sin almacenamiento */ }
      body.querySelectorAll('.theme-sw').forEach((x) => x.classList.toggle('active', x.dataset.acc === a));
      this.draw.themeChanged(); this.cbn.themeChanged();
    };
    body.addEventListener('click', (e) => {
      const sw = e.target.closest('.theme-sw');
      if (sw) { const p = ACC.find((x) => x[1] === sw.dataset.acc); setAcc(p[1], p[2], p[3]); }
      const bg = e.target.closest('[data-bg]');
      if (bg) { this.setTheme(bg.dataset.bg); body.querySelectorAll('[data-bg]').forEach((x) => x.classList.toggle('active', x === bg)); }
    });
    body.querySelector('#acc-custom').addEventListener('input', (e) => setAcc(e.target.value, e.target.value, e.target.value));
    await showDialog({
      title: 'Colores de la interfaz', body,
      actions: [{ label: 'Restablecer', value: 'reset' }, { label: 'Listo', value: null, variant: 'primary' }],
    }).then((v) => {
      if (v !== 'reset') return;
      ['--accent', '--accent-2', '--accent-3'].forEach((k) => document.documentElement.style.removeProperty(k));
      try { localStorage.removeItem('pxa:accent'); } catch { /* sin almacenamiento */ }
      this.setTheme('dark');
    });
  }

  _updateThemeUI() {
    const light = this.theme === 'light';
    $('#theme-label').textContent = light ? 'Modo oscuro' : 'Modo claro';
    $('#home-theme-label').textContent = light ? 'Modo oscuro' : 'Modo claro';
    $('#home [data-home="theme"] use').setAttribute('href', light ? '#i-moon' : '#i-sun');
    $('#menu-more [data-action="theme"] use').setAttribute('href', light ? '#i-moon' : '#i-sun');
    document.querySelector('meta[name="theme-color"]').content = light ? '#ebebf3' : this.theme === 'amoled' ? '#000000' : this.theme === 'midnight' ? '#0f1628' : '#14141c';
  }

  /** Colores del tablero de transparencia según el tema. */
  checkerColors() {
    return this.theme === 'light' ? ['#ffffff', '#e3e3ea'] : ['#3a3a46', '#2e2e38'];
  }

  accent() {
    return getComputedStyle(document.documentElement).getPropertyValue('--accent').trim() || '#8b6cff';
  }

  /* ---------------- Barra superior ---------------- */
  _bindTopbar() {
    document.querySelectorAll('.mode-switch [data-mode]').forEach((b) => b.addEventListener('click', () => this.setMode(b.dataset.mode)));
    $('#btn-save').addEventListener('click', () => this.mode.save());
    $('#btn-gallery').addEventListener('click', () => this.openGallery());

    // Menú Descargar: su contenido depende del modo activo
    const dlBtn = $('#btn-download'), dlMenu = $('#menu-download');
    dlBtn.addEventListener('click', () => this._fillDownloadMenu(), true);
    setupMenu(dlBtn, dlMenu);

    setupMenu($('#btn-more'), $('#menu-more'));
    $('#menu-more').addEventListener('click', (e) => {
      const a = e.target.closest('[data-action]');
      if (!a) return;
      const act = a.dataset.action;
      if (act === 'theme') this.setTheme(this.theme === 'light' ? 'dark' : 'light');
      if (act === 'ui-colors') this.askUiColors();
      if (act === 'import-json') $('#json-import-file').click();
      if (act === 'export-json') this.exportJSON();
      if (act === 'shortcuts') this.showShortcuts();
      if (act === 'install') this._install();
      if (act === 'pro') { if (Pro.active) toast('PIXORA Pro está activo. ¡Gracias por tu apoyo! 💜', 'ok'); else Pro.showPaywall(); }
    });
    $('#json-import-file').addEventListener('change', (e) => {
      const f = e.target.files[0];
      e.target.value = '';
      if (f) this.importJSON(f);
    });
  }

  _fillDownloadMenu() {
    const menu = $('#menu-download');
    menu.innerHTML = '';
    for (const it of this.mode.downloadItems()) {
      if (it.title) {
        const t = document.createElement('div');
        t.className = 'menu-title';
        t.textContent = it.title;
        menu.appendChild(t);
        continue;
      }
      const b = document.createElement('button');
      b.setAttribute('role', 'menuitem');
      b.innerHTML = `<svg class="ic"><use href="#${it.icon}"/></svg><span>${escapeHtml(it.label)}<span class="menu-sub">${escapeHtml(it.sub || '')}</span></span>`;
      b.addEventListener('click', () => it.run());
      menu.appendChild(b);
    }
  }

  /** Menú y etiquetas «PRO» según si Pro está activo. */
  _updateProUI() {
    const show = Pro.native || !Pro.active;
    $('#menu-pro').hidden = !show;
    $('#menu-pro-label').textContent = Pro.active ? 'PIXORA Pro activo' : 'Desbloquear PIXORA Pro';
    const tag = (sel, limit) => document.querySelectorAll(sel + ' option').forEach((o) => {
      const v = parseInt(o.value, 10);
      if (!o.dataset.base) o.dataset.base = o.textContent;
      o.textContent = o.dataset.base + (!Pro.active && v > limit ? ' · PRO' : '');
    });
    tag('#cbn-grid', FREE.cbnGrid);
    tag('#cbn-colors', FREE.cbnColors);
  }

  /* ---------------- JSON (compartir proyectos) ---------------- */
  exportJSON() {
    const data = this.mode.serialize();
    if (!data) { toast('No hay ningún proyecto que exportar'); return; }
    const out = { app: 'PIXORA', ...data, exported: new Date().toISOString() };
    if (this.mode.exportExtras) Object.assign(out, this.mode.exportExtras());   // p. ej. el audio
    // Archivo .pixora: un JSON con todo el proyecto (capas, fotogramas, audio, speed art)
    const blob = new Blob([JSON.stringify(out)], { type: 'application/octet-stream' });
    downloadBlob(blob, `${sanitizeFilename(data.name || (data.type === 'cbn' ? 'color-por-numero' : 'pixel-art'))}.pixora`);
    toast('Archivo .pixora guardado. Ábrelo desde ⋮ → «Abrir archivo .pixora».', 'ok', 3500);
  }

  async importJSON(file) {
    try {
      // ¿Archivo de Aseprite? (.aseprite / .ase)
      const buf = await file.arrayBuffer();
      if (isAseprite(buf)) {
        this.setMode('draw');
        if (await this.draw.openAseprite(buf, file.name || '')) toast(`«${(file.name || 'Archivo').replace(/\.(aseprite|ase)$/i, '')}» abierto desde Aseprite`, 'ok');
        return;
      }
      const text = new TextDecoder().decode(buf);
      const obj = JSON.parse(text);
      const doc = deserializeAny(obj);
      doc.id = null; // un proyecto importado siempre es nuevo
      if (obj.audio && obj.audio.data && doc.type === 'draw') doc.importAudio = obj.audio;
      const target = doc.type === 'cbn' ? this.cbn : this.draw;
      this.setMode(doc.type);
      if (await target.loadDoc(doc)) toast(`«${doc.name || 'Proyecto'}» importado`, 'ok');
    } catch (e) {
      toast('No se pudo importar: ' + (e.message || 'archivo no válido'), 'error', 4000);
    }
  }

  /* ---------------- Galería ---------------- */
  _bindGallery() {
    const dlg = $('#gallery-dialog');
    this.galleryFilter = 'all';
    $('#gallery-close').addEventListener('click', () => dlg.close());
    dlg.addEventListener('click', (e) => { if (e.target === dlg) dlg.close(); });
    document.querySelectorAll('#gallery-filter button').forEach((b) => b.addEventListener('click', () => {
      this.galleryFilter = b.dataset.filter;
      document.querySelectorAll('#gallery-filter button').forEach((x) => x.classList.toggle('active', x === b));
      this.renderGallery();
    }));
  }

  openGallery() {
    this.renderGallery();
    const dlg = $('#gallery-dialog');
    if (!dlg.open) dlg.showModal();
  }

  renderGallery() {
    const grid = $('#gallery-grid');
    grid.innerHTML = '';
    const list = Projects.list().filter((p) => this.galleryFilter === 'all' || p.type === this.galleryFilter);
    if (!list.length) {
      grid.innerHTML = `<div class="g-empty">
        <p><strong>Aún no hay proyectos aquí.</strong></p>
        <p>Pulsa «Guardar» en la barra superior para añadir tu trabajo a la galería.</p></div>`;
    }
    for (const meta of list) {
      const card = document.createElement('div');
      card.className = 'g-card';
      let doc = null;
      try { const raw = Projects.get(meta.id); doc = raw ? deserializeAny(raw) : null; } catch { doc = null; }
      const thumbBtn = document.createElement('button');
      thumbBtn.className = 'g-thumb';
      thumbBtn.title = 'Abrir';
      if (doc) {
        const c = thumbnailCanvas(doc);
        // Escalado entero para que la miniatura se vea nítida
        const k = Math.max(1, Math.floor(150 / Math.max(c.width, c.height)));
        c.style.width = c.width * k + 'px';
        c.style.height = c.height * k + 'px';
        thumbBtn.appendChild(c);
      } else {
        thumbBtn.textContent = 'Archivo dañado';
      }
      const pct = doc && doc.type === 'cbn' ? cbnPercent(doc) : null;
      const nFrames = doc && doc.frames ? doc.frames.length : 1;
      card.appendChild(thumbBtn);
      const info = document.createElement('div');
      info.className = 'g-info';
      info.innerHTML = `<div class="g-name" title="${escapeHtml(meta.name)}">${escapeHtml(meta.name || 'Sin nombre')}</div>
        <div class="g-meta"><span class="badge ${meta.type === 'cbn' ? 'cbn' : ''}">${meta.type === 'cbn' ? 'Color por nº' : 'Dibujo'}</span>
        <span>${meta.w}×${meta.h}</span>${pct !== null ? `<span>· ${pct}%</span>` : ''}${nFrames > 1 ? `<span>· ${nFrames} fotogramas</span>` : ''}</div>
        <div class="g-meta">${escapeHtml(formatDate(meta.updated))}</div>`;
      card.appendChild(info);
      const actions = document.createElement('div');
      actions.className = 'g-actions';
      actions.innerHTML = `
        <button class="btn" data-a="open" title="Abrir"><svg class="ic"><use href="#i-open"/></svg></button>
        <button class="btn" data-a="rename" title="Renombrar"><svg class="ic"><use href="#i-edit"/></svg></button>
        <button class="btn" data-a="share" title="Compartir (JSON)"><svg class="ic"><use href="#i-share"/></svg></button>
        <button class="btn danger" data-a="delete" title="Eliminar"><svg class="ic"><use href="#i-trash"/></svg></button>`;
      card.appendChild(actions);

      const open = () => this.openProject(meta.id);
      thumbBtn.addEventListener('click', open);
      actions.querySelector('[data-a="open"]').addEventListener('click', open);
      actions.querySelector('[data-a="rename"]').addEventListener('click', () => this.renameProject(meta));
      actions.querySelector('[data-a="share"]').addEventListener('click', () => {
        const raw = Projects.get(meta.id);
        if (!raw) return;
        downloadBlob(new Blob([JSON.stringify({ app: 'PIXORA', ...raw, id: null })], { type: 'application/json' }), `${sanitizeFilename(meta.name)}.pixora.json`);
      });
      actions.querySelector('[data-a="delete"]').addEventListener('click', () => this.deleteProject(meta));
      grid.appendChild(card);
    }
    const kb = Math.round(storageUsage() / 1024);
    const used = kb >= 1024 ? `${(kb / 1024).toFixed(1)} MB` : `${kb} KB`;
    $('#gallery-storage').textContent = `${Projects.list().length} proyecto(s) guardados · ${used} usados en este dispositivo`;
  }

  async openProject(id) {
    const raw = Projects.get(id);
    if (!raw) { toast('No se encontró el proyecto', 'error'); return; }
    let doc;
    try { doc = deserializeAny(raw); } catch (e) { toast('El proyecto está dañado', 'error'); return; }
    $('#gallery-dialog').close();
    this.setMode(doc.type);
    const ok = await this.modes[doc.type].loadDoc(doc);
    if (ok) toast(`«${doc.name}» abierto`, 'ok');
  }

  async renameProject(meta) {
    const dlg = $('#gallery-dialog');
    dlg.close();
    const name = await promptDialog('Renombrar proyecto', meta.name, { ok: 'Renombrar' });
    if (name) {
      Projects.rename(meta.id, name);
      for (const m of Object.values(this.modes)) {
        if (m.doc && m.doc.id === meta.id) { m.doc.name = name; m._updateProjectLabel?.(); m._saveSession(); }
      }
    }
    this.openGallery();
  }

  async deleteProject(meta) {
    const dlg = $('#gallery-dialog');
    dlg.close();
    const ok = await confirmDialog(`«${meta.name}» se eliminará de la galería. Esta acción no se puede deshacer.`, { title: 'Eliminar proyecto', ok: 'Eliminar', danger: true });
    if (ok) {
      Projects.remove(meta.id);
      for (const m of Object.values(this.modes)) {
        if (m.doc && m.doc.id === meta.id) { m.doc.id = null; m.dirty = true; m._updateProjectLabel?.(); m._saveSession(); }
      }
      toast('Proyecto eliminado');
    }
    this.openGallery();
  }

  /* ---------------- Teclado ---------------- */
  _bindKeyboard() {
    window.addEventListener('keydown', (e) => {
      if ($('#app-dialog').open || $('#gallery-dialog').open) return;
      if (this.homeOpen) return;
      if (isTypingTarget(e.target)) return;
      const mod = e.ctrlKey || e.metaKey;
      const k = e.key.toLowerCase();

      if (e.code === 'Space') {
        e.preventDefault();
        if (!e.repeat) this.mode.viewport.setSpace(true);
        return;
      }
      if (mod && k === 'z' && !e.shiftKey) { e.preventDefault(); this.mode.undo(); return; }
      if (mod && (k === 'y' || (k === 'z' && e.shiftKey))) { e.preventDefault(); this.mode.redo(); return; }
      if (mod && k === 's') { e.preventDefault(); this.mode.save(); return; }
      if (mod && k === 'o') { e.preventDefault(); this.openGallery(); return; }
      if (mod && !e.shiftKey && this.mode.handleModKey && this.mode.handleModKey(k, e)) { e.preventDefault(); return; }
      if (mod || e.altKey) return;

      if (k === '+' || k === '=') { this.mode.viewport.zoomAt(1.25); return; }
      if (k === '-' || k === '_') { this.mode.viewport.zoomAt(0.8); return; }
      if (k === '0') { this.mode.viewport.fit(); return; }
      if (e.key === 'Enter' && e.target.closest && e.target.closest('button')) return;
      if (this.mode.handleKey(e)) e.preventDefault();
    });
    window.addEventListener('keyup', (e) => {
      if (e.code === 'Space') {
        if (!isTypingTarget(e.target)) e.preventDefault();
        this.draw.viewport.setSpace(false);
        this.cbn.viewport.setSpace(false);
      }
    });
    window.addEventListener('blur', () => {
      this.draw.viewport.setSpace(false);
      this.cbn.viewport.setSpace(false);
    });
  }

  showShortcuts() {
    const rows = [
      ['Ctrl + Z', 'Deshacer'], ['Ctrl + Y / Ctrl + Mayús + Z', 'Rehacer'], ['Ctrl + S', 'Guardar en la galería'],
      ['Ctrl + O', 'Abrir galería'], ['Espacio + arrastrar', 'Mover el lienzo'], ['Rueda / pellizcar', 'Zoom'],
      ['+ / − / 0', 'Acercar / alejar / ajustar'],
      ['B', 'Pincel / pintar'], ['E', 'Borrador'], ['F', 'Relleno (dibujo)'], ['I o Alt + clic', 'Cuentagotas (dibujo)'],
      ['H', 'Mano (desplazar la vista)'], ['M', 'Selección (dibujo)'], ['Q', 'Selección de lazo (dibujo)'], ['V · flechas', 'Mover selección o capa (1 píxel con flechas)'], ['L / R / C', 'Línea / rectángulo / elipse'], ['Ctrl + C / X / V', 'Copiar / cortar / pegar selección'], ['Ctrl + A · Esc', 'Seleccionar todo · quitar selección'], ['Supr', 'Borrar contenido de la selección'], ['G', 'Cuadrícula (dibujo)'], ['X / Y', 'Espejo horizontal / vertical'],
      ['[ / ]', 'Tamaño del pincel'], ['Clic derecho', 'Borrar'],
      ['Enter', 'Reproducir / pausar animación'], ['← / →', 'Fotograma anterior / siguiente'],
      ['N / D', 'Nuevo fotograma / duplicar'], ['O', 'Papel cebolla'],
      ['1 – 9, ← / →', 'Elegir color (color por nº)'], ['N', 'Ocultar números'], ['V', 'Plantilla / coloreada'],
    ];
    showDialog({
      title: 'Atajos de teclado',
      body: `<table class="kbd-table">${rows.map(([a, b]) => `<tr><td>${a.split(' / ').map((x) => x.split(' + ').map((k) => `<kbd>${escapeHtml(k)}</kbd>`).join(' + ')).join(' / ')}</td><td>${escapeHtml(b)}</td></tr>`).join('')}</table>`,
      actions: [{ label: 'Cerrar', value: true, variant: 'primary', autofocus: true }],
    });
  }

  /* ---------------- Ciclo de vida / PWA ---------------- */
  _bindLifecycle() {
    // Guardado inmediato al ocultar/cerrar la pestaña: nada se pierde al recargar.
    const flush = () => { this.draw.flush(); this.cbn.flush(); };
    window.addEventListener('pagehide', flush);
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') flush(); });

    window.addEventListener('beforeinstallprompt', (e) => {
      e.preventDefault();
      this.installPrompt = e;
      $('#menu-install').hidden = false;
    });
    window.addEventListener('appinstalled', () => { $('#menu-install').hidden = true; toast('¡Aplicación instalada!', 'ok'); });

    window.addEventListener('pixora:native-error', (e) => toast(e.detail, 'error'));
    if (isNativeApp()) {
      document.documentElement.classList.add('native-app');
      // Botón «Atrás» de Android: cierra lo que esté abierto, vuelve al menú
      // de inicio y, solo desde el menú, manda la app a segundo plano.
      const NativeApp = window.Capacitor.Plugins.App;
      if (NativeApp) NativeApp.addListener('backButton', () => { if (!this._handleBack()) NativeApp.minimizeApp(); });
    }
    if ('serviceWorker' in navigator && /^https?:$/.test(location.protocol) && !isNativeApp()) {
      navigator.serviceWorker.register('sw.js').catch((err) => console.info('Service worker no registrado:', err && err.message));
      // Cuando se instala una versión nueva, recargamos una vez para usarla completa.
      const hadController = !!navigator.serviceWorker.controller;
      let reloaded = false;
      navigator.serviceWorker.addEventListener('controllerchange', () => {
        if (!hadController || reloaded) return;
        reloaded = true;
        this.draw.flush(); this.cbn.flush();
        location.reload();
      });
    }
  }

  async _install() {
    if (!this.installPrompt) return;
    this.installPrompt.prompt();
    await this.installPrompt.userChoice.catch(() => null);
    this.installPrompt = null;
    $('#menu-install').hidden = true;
  }
}

function cbnPercent(doc) {
  let total = 0, ok = 0;
  for (let i = 0; i < doc.target.length; i++) {
    if (doc.target[i] < 0) continue;
    total++;
    if (doc.painted[i] === doc.target[i]) ok++;
  }
  return total ? Math.floor((ok / total) * 100) : 0;
}

// Primero cargamos el almacenamiento (IndexedDB) y luego arrancamos la app
initStorage().finally(() => { window.pixelArte = new App(); });

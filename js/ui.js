/**
 * Componentes de interfaz reutilizables: diálogos, avisos (toasts) y menús.
 * Se evita usar alert/confirm/prompt nativos para mantener un estilo coherente.
 */

const $ = (sel) => document.querySelector(sel);

/* ---------------- Toasts ---------------- */
export function toast(message, type = '', ms = 2600) {
  const host = $('#toasts');
  const el = document.createElement('div');
  el.className = 'toast ' + type;
  el.textContent = message;
  host.appendChild(el);
  while (host.children.length > 3) host.firstChild.remove();
  setTimeout(() => {
    el.classList.add('out');
    setTimeout(() => el.remove(), 260);
  }, ms);
}

/* ---------------- Diálogo genérico ---------------- */
let dialogResolve = null;

/**
 * Muestra un diálogo modal.
 * @param {object} o
 * @param {string} o.title
 * @param {string|Node} o.body
 * @param {{label:string,value:any,variant?:string,autofocus?:boolean}[]} o.actions
 * @param {Function} [o.onOpen]  recibe el contenedor del cuerpo
 * @param {Function} [o.getValue] calcula el valor al pulsar una acción con value === 'ok'
 * @returns {Promise<any>} valor de la acción pulsada o null si se cancela
 */
export function showDialog({ title, body, actions, onOpen, getValue }) {
  const dlg = $('#app-dialog');
  if (dlg.open) closeDialog(null);
  $('#dialog-title').textContent = title || '';
  const bodyEl = $('#dialog-body');
  bodyEl.innerHTML = '';
  if (typeof body === 'string') bodyEl.innerHTML = body;
  else if (body) bodyEl.appendChild(body);

  const actionsEl = $('#dialog-actions');
  actionsEl.innerHTML = '';
  for (const a of actions || [{ label: 'Aceptar', value: true, variant: 'primary' }]) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'btn' + (a.variant ? ' btn-' + a.variant : '');
    b.textContent = a.label;
    b.addEventListener('click', () => {
      let v = a.value;
      if (v === 'ok' && getValue) {
        v = getValue(bodyEl);
        if (v === undefined) return; // valor inválido: el diálogo sigue abierto
      }
      closeDialog(v);
    });
    actionsEl.appendChild(b);
    if (a.autofocus) setTimeout(() => b.focus(), 30);
  }

  return new Promise((resolve) => {
    dialogResolve = resolve;
    dlg.showModal();
    if (onOpen) onOpen(bodyEl);
  });
}

export function closeDialog(value) {
  const dlg = $('#app-dialog');
  const r = dialogResolve;
  dialogResolve = null;
  if (dlg.open) dlg.close();
  if (r) r(value);
}

// Escape o clic fuera → cancelar
document.addEventListener('DOMContentLoaded', () => {
  const dlg = $('#app-dialog');
  dlg.addEventListener('cancel', (e) => { e.preventDefault(); closeDialog(null); });
  dlg.addEventListener('click', (e) => { if (e.target === dlg) closeDialog(null); });
  // Enter en un input dispara la acción principal
  dlg.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && e.target.tagName === 'INPUT') {
      e.preventDefault();
      const primary = dlg.querySelector('.dialog-actions .btn-primary, .dialog-actions .btn-danger');
      if (primary) primary.click();
    }
  });
});

export function confirmDialog(message, { title = '¿Estás seguro?', ok = 'Aceptar', danger = false } = {}) {
  return showDialog({
    title,
    body: `<p>${escapeHtml(message)}</p>`,
    actions: [
      { label: 'Cancelar', value: false },
      { label: ok, value: true, variant: danger ? 'danger' : 'primary', autofocus: true },
    ],
  }).then((v) => v === true);
}

export function promptDialog(title, value = '', { label = 'Nombre', ok = 'Guardar' } = {}) {
  const wrap = document.createElement('label');
  wrap.className = 'field';
  wrap.innerHTML = `<span>${escapeHtml(label)}</span><input type="text" maxlength="60" />`;
  const input = wrap.querySelector('input');
  input.value = value;
  return showDialog({
    title,
    body: wrap,
    actions: [{ label: 'Cancelar', value: null }, { label: ok, value: 'ok', variant: 'primary' }],
    onOpen: () => setTimeout(() => { input.focus(); input.select(); }, 30),
    getValue: () => {
      const v = input.value.trim();
      if (!v) { input.focus(); return undefined; }
      return v;
    },
  });
}

export function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

/* ---------------- Menús desplegables ---------------- */
export function setupMenu(button, menu) {
  const close = () => { menu.hidden = true; button.setAttribute('aria-expanded', 'false'); };
  button.addEventListener('click', (e) => {
    e.stopPropagation();
    const willOpen = menu.hidden;
    document.querySelectorAll('.menu').forEach((m) => { m.hidden = true; });
    menu.hidden = !willOpen;
    button.setAttribute('aria-expanded', String(willOpen));
  });
  menu.addEventListener('click', (e) => { if (e.target.closest('button')) close(); });
  document.addEventListener('pointerdown', (e) => {
    if (!menu.hidden && !menu.contains(e.target) && !button.contains(e.target)) close();
  });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') close(); });
  return close;
}

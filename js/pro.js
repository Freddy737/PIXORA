/**
 * PIXORA Pro: compra única que desbloquea las funciones avanzadas.
 *
 * - En la app de Android se compra con Google Play (producto "pixora_pro").
 * - En la versión web (tu copia privada) todo está desbloqueado.
 *   Para ver la versión gratis en la web, abre la app con ?free=1.
 * - Los revisores de Google Play desbloquean Pro sin pagar con un código de
 *   acceso. Aquí solo está su huella SHA-256: el código no se guarda en el repo.
 */
import { isNativeApp } from './utils.js';
import { showDialog, promptDialog, closeDialog, toast } from './ui.js';

export const PRO_PRODUCT = 'pixora_pro';
const KEY = 'pxa:pro';
const CODE_KEY = 'pxa:pro-code';
const CODE_HASH = 'dcf79cdaadbcefcda15ba8c3939bacfdbcb5dc62806973c1a575645b5a345563';

/** Límites de la versión gratis */
export const FREE = { canvas: 128, layers: 3, cbnGrid: 64, cbnColors: 24 };

const BENEFITS = [
  'Lienzos de hasta 1024×1024 y capas ilimitadas',
  'Abrir y guardar archivos de Aseprite (.aseprite)',
  'Modos de fusión, capa de referencia y modo indexado',
  'Modo mosaico con exportación de tileset y mapa',
  'Hoja de sprites + JSON para motores de videojuegos',
  'Videos y speed art sin la marca de PIXORA',
  'Color por número de hasta 300 de ancho y 64 colores',
];

const plugin = () => (window.Capacitor && window.Capacitor.Plugins ? window.Capacitor.Plugins.NativePurchases : null);
async function hashCode(code) {
  const clean = code.toUpperCase().replace(/[^A-Z0-9]/g, '');
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(clean));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
const forcedFree = () => /[?&]free=1\b/.test(location.search);

export const Pro = {
  native: false,
  owned: false,
  /** Desbloqueado con código de acceso (aparte de las compras, para que refresh() no lo borre) */
  unlocked: false,
  price: '',
  listeners: new Set(),

  /** ¿Está desbloqueado Pro? */
  get active() {
    if (forcedFree()) return false;
    return !this.native || this.owned || this.unlocked;
  },

  onChange(fn) { this.listeners.add(fn); },

  _set(owned) {
    const was = this.active;
    this.owned = !!owned;
    try { localStorage.setItem(KEY, this.owned ? '1' : '0'); } catch { /* sin almacenamiento */ }
    if (was !== this.active) this.listeners.forEach((fn) => fn(this.active));
  },

  async init() {
    this.native = isNativeApp();
    try { this.owned = localStorage.getItem(KEY) === '1'; } catch { this.owned = false; }
    try { this.unlocked = localStorage.getItem(CODE_KEY) === CODE_HASH; } catch { this.unlocked = false; }
    if (!this.native) return;
    const P = plugin();
    if (!P) return;
    try {
      const { products } = await P.getProducts({ productIdentifiers: [PRO_PRODUCT], productType: 'inapp' });
      if (products && products[0] && products[0].priceString) this.price = products[0].priceString;
    } catch { /* sin conexión: usamos lo guardado */ }
    await this.refresh();
  },

  /** Consulta a Google Play si la compra existe (también detecta reembolsos). */
  async refresh() {
    const P = plugin();
    if (!P) return false;
    try {
      const { purchases } = await P.getPurchases({ productType: 'inapp' });
      const ok = (purchases || []).some((p) => p.productIdentifier === PRO_PRODUCT && (p.purchaseState === undefined || String(p.purchaseState) === '1'));
      this._set(ok);
      return ok;
    } catch {
      return this.owned;
    }
  },

  async buy() {
    const P = plugin();
    if (!P) { toast('Las compras solo funcionan en la app de Google Play', 'error'); return false; }
    try {
      await P.purchaseProduct({ productIdentifier: PRO_PRODUCT, productType: 'inapp' });
      const ok = await this.refresh();
      if (ok) toast('¡Gracias! PIXORA Pro está desbloqueado 🎉', 'ok', 4000);
      return ok;
    } catch (e) {
      const msg = String((e && e.message) || e || '');
      if (/cancel/i.test(msg)) return false;
      if (/already|owned|7\b/i.test(msg)) return this.restore();
      toast('No se pudo completar la compra: ' + msg, 'error', 4000);
      return false;
    }
  },

  async restore() {
    const P = plugin();
    if (!P) return false;
    try { await P.restorePurchases(); } catch { /* seguimos con la consulta */ }
    const ok = await this.refresh();
    toast(ok ? 'Compra restaurada: PIXORA Pro activo' : 'No encontramos una compra de PIXORA Pro en esta cuenta de Google', ok ? 'ok' : 'error', 4000);
    return ok;
  },

  /** Pide el código de acceso y desbloquea Pro en este dispositivo si es correcto. */
  async redeem() {
    const code = await promptDialog('Código de acceso', '', { label: 'Código', ok: 'Desbloquear' });
    if (!code) return false;
    if (await hashCode(code) !== CODE_HASH) { toast('Ese código no es válido', 'error', 4000); return false; }
    const was = this.active;
    this.unlocked = true;
    try { localStorage.setItem(CODE_KEY, CODE_HASH); } catch { /* sin almacenamiento */ }
    if (was !== this.active) this.listeners.forEach((fn) => fn(this.active));
    toast('PIXORA Pro está desbloqueado en este dispositivo', 'ok', 4000);
    return true;
  },

  /**
   * Devuelve true si Pro está activo. Si no, muestra la pantalla de Pro.
   * @param {string} what  qué intentaba usar la persona
   */
  require(what) {
    if (this.active) return true;
    this.showPaywall(what);
    return false;
  },

  async showPaywall(what = '') {
    const body = document.createElement('div');
    body.className = 'paywall';
    body.innerHTML = `
      ${what ? `<p class="pw-what"><b>${what.replace(/</g, '&lt;')}</b> es una función de PIXORA Pro.</p>` : ''}
      <div class="pw-hero"><span class="pw-badge">PRO</span><span>Un solo pago, para siempre. Sin suscripciones.</span></div>
      <ul class="pw-list">${BENEFITS.map((b) => `<li>${b}</li>`).join('')}</ul>
      <p class="small muted">Tus dibujos de la versión gratis se conservan. La compra se recupera con «Restaurar» en cualquier celular con tu cuenta de Google.</p>
      ${this.native ? '<button type="button" class="pw-code">Tengo un código de acceso</button>' : ''}`;
    const codeBtn = body.querySelector('.pw-code');
    if (codeBtn) codeBtn.addEventListener('click', () => closeDialog('code'));
    const res = await showDialog({
      title: 'PIXORA Pro',
      body,
      actions: [
        { label: 'Ahora no', value: null },
        { label: 'Restaurar', value: 'restore' },
        { label: this.price ? `Comprar Pro · ${this.price}` : 'Comprar Pro', value: 'buy', variant: 'primary' },
      ],
    });
    if (res === 'buy') return this.buy();
    if (res === 'restore') return this.restore();
    if (res === 'code') return this.redeem();
    return false;
  },
};

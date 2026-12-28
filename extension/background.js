/* ==========================================================================
   UrbRivCol Collector — fond
   - Reçoit les cartes lues sur urban-rivals.com
   - Stocke l'import en attente
   - Transmet l'import à l'onglet UrbRivCol (ou l'ouvre)
   ========================================================================== */

(() => {
  'use strict';

  const api = globalThis.browser || globalThis.chrome;
  const PENDING_KEY = 'pendingImport';
  const APP_URL = 'https://ohmeo.github.io/UrbRivCol/';
  const APP_MATCH = 'https://ohmeo.github.io/UrbRivCol/*';

  async function findAppTab() {
    try {
      const tabs = await api.tabs.query({ url: APP_MATCH });
      return tabs.find((tab) => typeof tab.url === 'string' && tab.url.startsWith(APP_URL)) || null;
    } catch (_) {
      return null;
    }
  }

  async function sendImport(payload) {
    if (!payload || typeof payload !== 'object' || typeof payload.id !== 'string' || !Array.isArray(payload.cards)) {
      return { ok: false, applied: false, message: 'Données de l\'extension invalides.' };
    }

    await api.storage.local.set({ [PENDING_KEY]: payload });

    const tab = await findAppTab();
    if (tab) {
      try {
        const res = await api.tabs.sendMessage(tab.id, { type: 'urbrivcol:apply-pending' });
        if (res && res.applied) {
          return { ok: true, applied: true, message: res.message || 'Cartes appliquées dans l\'application.' };
        }
      } catch (_) {
        /* L'onglet existe mais n'est pas encore prêt : il lira l'import à son chargement. */
      }
      try {
        await api.tabs.update(tab.id, { active: true });
      } catch (_) {
        /* Onglet introuvable : l'import reste en attente. */
      }
      return { ok: true, applied: false, message: 'Cartes envoyées. L\'application les applique dans son onglet.' };
    }

    await api.tabs.create({ url: APP_URL });
    return { ok: true, applied: false, message: 'L\'application s\'ouvre et applique les cartes.' };
  }

  api.runtime.onMessage.addListener((message) => {
    if (!message || typeof message !== 'object') return undefined;

    if (message.type === 'urbrivcol:send') {
      return sendImport(message.payload);
    }

    if (message.type === 'urbrivcol:get-pending') {
      return api.storage.local.get(PENDING_KEY).then((data) => data[PENDING_KEY] || null);
    }

    if (message.type === 'urbrivcol:clear-pending') {
      return api.storage.local.get(PENDING_KEY).then((data) => {
        const pending = data[PENDING_KEY];
        if (!pending || pending.id === message.id) {
          return api.storage.local.remove(PENDING_KEY).then(() => ({ ok: true }));
        }
        return { ok: false };
      });
    }

    return undefined;
  });
})();

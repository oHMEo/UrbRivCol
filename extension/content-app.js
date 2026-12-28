/* ==========================================================================
   UrbRivCol Collector — pont dans l'application
   - Récupère l'import en attente auprès du fond
   - Transmet les cartes à app.js (stockage local + événement)
   - Attend le résultat, puis efface l'import en attente
   ========================================================================== */

(() => {
  'use strict';

  const api = globalThis.browser || globalThis.chrome;
  const PAYLOAD_KEY = 'ur-extension-import-payload';
  const RESULT_KEY = 'ur-extension-import-result';
  const READY_FLAG = 'urbExtensionReady';
  const EVENT_READY = 'ur-extension-import-ready';
  const EVENT_DONE = 'ur-extension-import-done';
  const RESULT_TIMEOUT_MS = 30000;

  let applying = false;

  function sleep(ms) {
    return new Promise((resolve) => window.setTimeout(resolve, ms));
  }

  async function waitForAppReady(timeoutMs = 10000) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      if (document.documentElement.dataset[READY_FLAG] === '1') return true;
      await sleep(100);
    }
    return false;
  }

  function deliver(payload) {
    return new Promise((resolve, reject) => {
      try {
        window.localStorage.removeItem(RESULT_KEY);
        window.localStorage.setItem(PAYLOAD_KEY, JSON.stringify(payload));
      } catch (_) {
        reject(new Error('stockage local indisponible'));
        return;
      }

      let done = false;
      let pollTimer = null;
      let timeoutTimer = null;

      const cleanup = () => {
        window.removeEventListener(EVENT_DONE, onDone);
        if (pollTimer) window.clearInterval(pollTimer);
        if (timeoutTimer) window.clearTimeout(timeoutTimer);
      };

      const finish = (result) => {
        if (done) return;
        done = true;
        cleanup();
        resolve(result);
      };

      const readResult = () => {
        let raw = null;
        try {
          raw = window.localStorage.getItem(RESULT_KEY);
        } catch (_) {
          return null;
        }
        if (!raw) return null;
        try {
          const result = JSON.parse(raw);
          if (result && result.id === payload.id) return result;
        } catch (_) {
          /* résultat en cours d'écriture */
        }
        return null;
      };

      const onDone = () => {
        const result = readResult();
        if (result) finish(result);
      };

      window.addEventListener(EVENT_DONE, onDone);
      pollTimer = window.setInterval(() => {
        const result = readResult();
        if (result) finish(result);
      }, 100);
      timeoutTimer = window.setTimeout(() => {
        const result = readResult();
        if (result) finish(result);
        else finish({ ok: false, id: payload.id, message: "L'application n'a pas répondu à temps." });
      }, RESULT_TIMEOUT_MS);

      window.dispatchEvent(new Event(EVENT_READY));
    });
  }

  async function applyPending() {
    if (applying) {
      return { applied: false, busy: true, message: 'Une importation est déjà en cours.' };
    }
    applying = true;
    try {
      const pending = await api.runtime.sendMessage({ type: 'urbrivcol:get-pending' });
      if (!pending || !pending.id) {
        return { applied: false, message: 'Aucune carte en attente.' };
      }

      const ready = await waitForAppReady();
      if (!ready) {
        return { applied: false, message: "L'application n'est pas prête." };
      }

      const result = await deliver(pending);
      if (result && result.ok) {
        try {
          await api.runtime.sendMessage({ type: 'urbrivcol:clear-pending', id: pending.id });
        } catch (_) {
          /* L'import sera effacé au prochain envoi. */
        }
      }
      return {
        applied: !!(result && result.ok),
        message: result && result.message ? result.message : 'Importation terminée.',
        result: result || null,
      };
    } catch (error) {
      return { applied: false, message: `Échec de l'importation : ${error.message}` };
    } finally {
      applying = false;
    }
  }

  api.runtime.onMessage.addListener((message) => {
    if (message && message.type === 'urbrivcol:apply-pending') {
      return applyPending();
    }
    return undefined;
  });

  if (document.documentElement.dataset[READY_FLAG] === '1') {
    applyPending();
  } else {
    window.addEventListener('ur-extension-ready', () => { applyPending(); }, { once: true });
  }
})();

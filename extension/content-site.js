/* ==========================================================================
   UrbRivCol Collector — page collection Urban Rivals
   - Lit les cartes de la page (même structure que app.js : li.ur-card-container ou tableau PRO)
   - Affiche un panneau avec les trois actions d'envoi
   - Envoie les cartes à l'application par le script de fond
   ========================================================================== */

(() => {
  'use strict';

  const api = globalThis.browser || globalThis.chrome;
  const PANEL_ID = 'urbrivcol-extension-panel';
  const HOST_ID = 'urbrivcol-extension-host';

  let pageCards = [];
  let readTotal = 0;
  let readIgnored = 0;
  let lastSignature = '';
  let busy = false;
  let readTimer = null;
  let ui = null;

  /* ---------- Lecture des cartes (même logique que app.js) ---------- */

  function norm(value) {
    return String(value ?? '').replace(/\s+/g, ' ').trim().toLowerCase();
  }

  function textOf(el) {
    return el ? String(el.textContent || '').replace(/\s+/g, ' ').trim() : '';
  }

  function safeUrl(url) {
    if (typeof url !== 'string') return '';
    const value = url.trim();
    return /^https?:\/\//i.test(value) ? value : '';
  }

  function parsePrice(raw) {
    if (raw == null) return null;
    let text = String(raw)
      .replace(/[\u00a0\u202f]/g, ' ')
      .replace(/clintz/gi, '')
      .trim();
    if (!text) return null;
    text = text.replace(/\s+/g, '');
    const match = text.match(/^(\d[\d.,]*)([kmb])?$/i);
    if (!match) return null;

    let num = match[1];
    const suffix = (match[2] || '').toLowerCase();
    let multiplier = 1;
    if (suffix === 'k') multiplier = 1e3;
    else if (suffix === 'm') multiplier = 1e6;
    else if (suffix === 'b') multiplier = 1e9;

    const separators = (num.match(/[.,]/g) || []).length;
    if (separators > 1) {
      if (/^\d{1,3}([.,]\d{3})+$/.test(num)) num = num.replace(/[.,]/g, '');
      else return null;
    } else if (separators === 1) {
      const parts = num.split(/[.,]/);
      if (multiplier === 1 && parts[1].length === 3) num = parts[0] + parts[1];
      else num = `${parts[0]}.${parts[1]}`;
    }

    const value = Number(num) * multiplier;
    return Number.isFinite(value) ? Math.round(value) : null;
  }

  function clanFromUrl(url) {
    if (!url) return '';
    let file = String(url);
    try {
      file = decodeURIComponent(file);
    } catch (_) {
      /* on garde l'URL brute */
    }
    file = file.split('?')[0].split('#')[0].split('/').pop() || '';
    const base = file
      .replace(/\.[a-z0-9]+$/i, '')
      .replace(/[_\-]\d+$/, '')
      .replace(/[_\-]+/g, ' ')
      .trim();
    if (!base) return '';
    return base.toLowerCase().replace(/(^|\s)\S/g, (ch) => ch.toUpperCase());
  }

  function classifyTourney(file, alt) {
    if (file.includes('tourney-ban-maxed')) return 'interdite_max';
    if (file === 'icon-tourney-ban.png' || file.includes('tourney-ban.png')) return 'bannie';
    if (!file.includes('tourney') && alt.includes('tournoi')) {
      if (alt.includes('max')) return 'interdite_max';
      if (alt.includes('banni')) return 'bannie';
    }
    return null;
  }

  function classifyEfc(file, alt) {
    if (file.includes('efc-ban-staff')) return 'bannie_staff';
    if (file.includes('efc-ban-vote')) return 'bannie_vote';
    if (file.includes('efc-ban-maxed')) return 'interdite_max';
    if (file.includes('efc-bonus-low')) return 'bonus_reduit';
    if (!file.includes('efc') && (alt.includes('efc') || alt.includes('fight club'))) {
      if (alt.includes('staff')) return 'bannie_staff';
      if (alt.includes('vote')) return 'bannie_vote';
      if (alt.includes('max')) return 'interdite_max';
      if (alt.includes('inférieur') || alt.includes('reduit') || alt.includes('réduit')) return 'bonus_reduit';
    }
    return null;
  }

  function banStatusFromImages(images) {
    let statutTournoi = 'autorisee';
    let statutEfc = 'autorisee';
    Array.from(images || []).forEach((img) => {
      const src = String(img.getAttribute('src') || '');
      const alt = String(img.getAttribute('alt') || '').toLowerCase();
      const file = (src.split('?')[0].split('#')[0].split('/').pop() || '').toLowerCase();

      const tourneyHit = classifyTourney(file, alt);
      if (tourneyHit === 'bannie') statutTournoi = 'bannie';
      else if (tourneyHit === 'interdite_max' && statutTournoi !== 'bannie') statutTournoi = 'interdite_max';

      const efcHit = classifyEfc(file, alt);
      if (efcHit === 'bannie_staff') statutEfc = 'bannie_staff';
      else if (efcHit === 'bannie_vote' && statutEfc !== 'bannie_staff') statutEfc = 'bannie_vote';
      else if (efcHit === 'interdite_max' && !['bannie_staff', 'bannie_vote'].includes(statutEfc)) statutEfc = 'interdite_max';
      else if (efcHit === 'bonus_reduit' && statutEfc === 'autorisee') statutEfc = 'bonus_reduit';
    });
    return { statutTournoi, statutEfc };
  }

  function parseCard(node) {
    const root = node.querySelector('.ur-card') || (node.classList && node.classList.contains('ur-card') ? node : null);
    if (!root) return null;

    const clanImg = root.querySelector('img.card-clan');
    const clanAlt = clanImg ? String(clanImg.getAttribute('alt') || '').replace(/\s+/g, ' ').trim() : '';
    const imageClan = clanImg ? safeUrl(clanImg.getAttribute('src')) || null : null;
    const clan = clanAlt || clanFromUrl(imageClan);
    if (!clan) return null;

    const nom = textOf(root.querySelector('.card-name'));
    if (!nom) return null;

    let niveau = 0;
    const starsBox = root.querySelector('.card-stars') || root.querySelector('.card-progress');
    if (starsBox) niveau = starsBox.querySelectorAll('i.fa-star.text-yellow').length;
    if (!niveau) {
      const dataLevel = Number.parseInt(root.getAttribute('data-level'), 10);
      if (Number.isFinite(dataLevel)) niveau = dataLevel;
    }
    if (!niveau && starsBox) niveau = starsBox.querySelectorAll('i.fa-star').length;
    niveau = Math.min(5, Math.max(1, niveau || 1));

    const priceEl = root.querySelector('.card-data-container p') || root.querySelector('.card-data-container');
    const prixMarket = parsePrice(textOf(priceEl));

    const puissance = Number.parseInt(textOf(root.querySelector('.card-power')), 10);
    const degats = Number.parseInt(textOf(root.querySelector('.card-damage')), 10);

    const abilitySpans = root.querySelectorAll('.card-ability span');
    let pouvoir = '';
    if (abilitySpans.length) {
      pouvoir = Array.from(abilitySpans).map((s) => textOf(s)).filter(Boolean).join(' ');
    }
    if (!pouvoir) pouvoir = textOf(root.querySelector('.card-ability'));

    const bonus = textOf(root.querySelector('.card-bonus'));

    let quantite = 0;
    const copiesEl = root.querySelector('.card-copies') || node.querySelector('.card-copies');
    if (copiesEl) {
      const exact = Number.parseInt(copiesEl.getAttribute('data-exact'), 10);
      if (Number.isFinite(exact)) {
        quantite = Math.max(0, exact);
      } else {
        const digits = textOf(copiesEl).replace(/\D/g, '');
        quantite = digits ? Number.parseInt(digits, 10) : 0;
      }
    } else if ((node.classList && node.classList.contains('is-missing')) || root.classList.contains('grayscale')) {
      quantite = 0;
    }

    const { statutTournoi, statutEfc } = banStatusFromImages(root.querySelectorAll('.card-bans img'));

    const picture = root.querySelector('img.card-picture');

    return {
      clan,
      nom,
      niveau,
      prixMarket,
      quantite,
      puissance: Number.isFinite(puissance) ? puissance : 0,
      degats: Number.isFinite(degats) ? degats : 0,
      pouvoir,
      bonus,
      statutTournoi,
      statutEfc,
      image: picture ? safeUrl(picture.getAttribute('src')) || null : null,
      imageClan,
    };
  }

  function proColumns(table) {
    const cols = {};
    if (table) {
      Array.from(table.querySelectorAll('thead th')).forEach((th, index) => {
        const sorter = th.querySelector('[data-sortby]');
        if (sorter) cols[sorter.getAttribute('data-sortby')] = index;
      });
    }
    const defaults = {
      quantity: 1, clan_name: 2, rarity: 3, name: 4, level: 5, state: 6,
      power: 7, damage: 8, ability: 9, bonus: 10, activeBoosterItems: 11,
      tourney_ban: 12, efc_ban: 13,
    };
    Object.keys(defaults).forEach((key) => {
      if (!Number.isInteger(cols[key])) cols[key] = defaults[key];
    });
    return cols;
  }

  function proCell(row, cols, key) {
    const index = cols[key];
    return Number.isInteger(index) && row.cells && row.cells[index] ? row.cells[index] : null;
  }

  function parseProRow(row, cols) {
    const clanCell = proCell(row, cols, 'clan_name');
    const clanImg = clanCell ? clanCell.querySelector('img') : null;
    const clanAlt = clanImg ? String(clanImg.getAttribute('alt') || '').replace(/\s+/g, ' ').trim() : '';
    const imageClan = clanImg ? safeUrl(clanImg.getAttribute('src')) || null : null;
    const clan = clanAlt || clanFromUrl(imageClan);
    if (!clan) return null;

    const nameCell = proCell(row, cols, 'name');
    const nameLink = nameCell ? (nameCell.querySelector('a.text-character') || nameCell.querySelector('a[data-character-id]')) : null;
    let nom = textOf(nameLink) || textOf(nameCell);
    if (!nom && nameCell) {
      const nameImg = nameCell.querySelector('img[alt]');
      nom = nameImg ? String(nameImg.getAttribute('alt') || '').replace(/\s+picture\s+hd\s*$/i, '').trim() : '';
    }
    if (!nom) return null;

    const levelCell = proCell(row, cols, 'level');
    let niveau = 0;
    if (levelCell) niveau = levelCell.querySelectorAll('i.fa-star.text-yellow').length;
    if (!niveau && nameLink) {
      const dataLevel = Number.parseInt(nameLink.getAttribute('data-character-level'), 10);
      if (Number.isFinite(dataLevel)) niveau = dataLevel;
    }
    if (!niveau) {
      const deckBtn = row.querySelector('[data-level]');
      const dataLevel = deckBtn ? Number.parseInt(deckBtn.getAttribute('data-level'), 10) : NaN;
      if (Number.isFinite(dataLevel)) niveau = dataLevel;
    }
    if (!niveau && levelCell) niveau = levelCell.querySelectorAll('i.fa-star').length;
    niveau = Math.min(5, Math.max(1, niveau || 1));

    const qtyCell = proCell(row, cols, 'quantity');
    let quantite = 0;
    if (qtyCell) {
      const digits = textOf(qtyCell).replace(/\D/g, '');
      quantite = digits ? Number.parseInt(digits, 10) : 0;
    }

    const puissance = Number.parseInt(textOf(proCell(row, cols, 'power')), 10);
    const degats = Number.parseInt(textOf(proCell(row, cols, 'damage')), 10);
    const pouvoir = textOf(proCell(row, cols, 'ability'));
    const bonus = textOf(proCell(row, cols, 'bonus'));

    const banImgs = [];
    ['tourney_ban', 'efc_ban'].forEach((key) => {
      const cell = proCell(row, cols, key);
      if (cell) banImgs.push(...Array.from(cell.querySelectorAll('img')));
    });
    const { statutTournoi, statutEfc } = banStatusFromImages(banImgs);

    return {
      clan,
      nom,
      niveau,
      prixMarket: null,
      quantite,
      puissance: Number.isFinite(puissance) ? puissance : 0,
      degats: Number.isFinite(degats) ? degats : 0,
      pouvoir,
      bonus,
      statutTournoi,
      statutEfc,
      image: null,
      imageClan,
    };
  }

  function findProRows(root) {
    const collect = (selector) => {
      const rows = [];
      Array.from(root.querySelectorAll(selector)).forEach((table) => {
        const cols = proColumns(table);
        Array.from(table.querySelectorAll('tr')).forEach((row) => {
          const isCardRow = row.classList.contains('accordion-header')
            || row.querySelector('button.js-pro-add-deck, button[data-id][data-level]');
          if (!isCardRow) return;
          if (!row.querySelector('a.text-character, a[data-character-id]')) return;
          rows.push({ row, cols });
        });
      });
      return rows;
    };
    let rows = collect('table#accordion-pro, table.js-collection-list, table.accordion');
    if (!rows.length) rows = collect('table');
    return rows;
  }

  function cardKey(card) {
    return `${norm(card.clan)}|${norm(card.nom)}|${Number(card.niveau) || 0}`;
  }

  function readPageCards() {
    const map = new Map();
    let total = 0;
    let ignored = 0;

    // Mode Cartes : li.ur-card-container
    const nodes = Array.from(document.querySelectorAll('li.ur-card-container'));
    total += nodes.length;
    nodes.forEach((node) => {
      try {
        const card = parseCard(node);
        if (card) map.set(cardKey(card), card);
        else ignored += 1;
      } catch (_) {
        ignored += 1;
      }
    });

    // Mode PRO : tableau de collection
    const rows = findProRows(document);
    total += rows.length;
    rows.forEach(({ row, cols }) => {
      try {
        const card = parseProRow(row, cols);
        if (card) map.set(cardKey(card), card);
        else ignored += 1;
      } catch (_) {
        ignored += 1;
      }
    });

    return { cards: Array.from(map.values()), total, ignored };
  }

  /* ---------- Panneau ---------- */

  function buildPanel() {
    if (document.getElementById(HOST_ID)) return;

    const host = document.createElement('div');
    host.id = HOST_ID;
    const shadow = host.attachShadow({ mode: 'open' });
    shadow.innerHTML = `
      <style>
        :host { all: initial; }
        .box {
          position: fixed; right: 16px; bottom: 16px; z-index: 2147483647;
          width: 320px; max-width: calc(100vw - 32px);
          background: #141a24; color: #e8eef8;
          border: 1px solid #33405a; border-radius: 12px;
          box-shadow: 0 10px 30px rgba(0, 0, 0, .45);
          font: 13px/1.4 system-ui, -apple-system, "Segoe UI", sans-serif;
          overflow: hidden;
        }
        .head {
          display: flex; align-items: center; justify-content: space-between;
          padding: 10px 12px; background: #1c2534; border-bottom: 1px solid #33405a;
        }
        .title { font-weight: 700; font-size: 14px; }
        .toggle {
          background: transparent; border: 0; color: #9fb0c9; cursor: pointer;
          font-size: 16px; line-height: 1; padding: 2px 6px;
        }
        .body { padding: 10px 12px 12px; }
        .summary { margin: 0 0 8px; font-weight: 600; }
        .detail { margin: 0 0 8px; color: #9fb0c9; font-size: 12px; }
        .actions { display: flex; flex-direction: column; gap: 6px; }
        button.action {
          width: 100%; padding: 8px 10px; border-radius: 8px; cursor: pointer;
          border: 1px solid #3c4d6b; background: #243149; color: #e8eef8;
          font: inherit; font-weight: 600; text-align: left;
        }
        button.action:hover:not(:disabled) { background: #2e3f5c; }
        button.action.danger { border-color: #7a3b3b; background: #3a2024; }
        button.action.danger:hover:not(:disabled) { background: #4b282d; }
        button.action:disabled { opacity: .45; cursor: not-allowed; }
        .hint { margin: 8px 0 0; color: #8a9bb5; font-size: 11px; }
        .status { margin: 8px 0 0; font-size: 12px; min-height: 16px; color: #a9d5ff; }
        .status.error { color: #ff9a9a; }
        .status.ok { color: #a8e6a3; }
      </style>
      <div class="box">
        <div class="head">
          <span class="title">UrbRivCol</span>
          <button type="button" class="toggle" aria-label="Réduire le panneau">–</button>
        </div>
        <div class="body">
          <p class="summary">Lecture de la page…</p>
          <p class="detail"></p>
          <div class="actions">
            <button type="button" class="action" data-mode="catalogue">Ajouter les cartes lues au catalogue</button>
            <button type="button" class="action" data-mode="ajouter">Ajouter les cartes lues à la collection possédée</button>
            <button type="button" class="action danger" data-mode="remplacer">Remplacer la collection possédée par les cartes lues</button>
          </div>
          <p class="hint">L'envoi se fait vers l'application UrbRivCol. Ensuite, enregistrez collection.json dans l'application.</p>
          <p class="status" role="status" aria-live="polite"></p>
        </div>
      </div>`;

    (document.body || document.documentElement).appendChild(host);

    const box = shadow.querySelector('.box');
    const body = shadow.querySelector('.body');
    const toggle = shadow.querySelector('.toggle');
    toggle.addEventListener('click', () => {
      body.hidden = !body.hidden;
      toggle.textContent = body.hidden ? '+' : '–';
      toggle.setAttribute('aria-label', body.hidden ? 'Ouvrir le panneau' : 'Réduire le panneau');
      box.style.width = body.hidden ? '160px' : '';
    });

    shadow.querySelectorAll('button.action').forEach((btn) => {
      btn.addEventListener('click', () => sendCards(btn.getAttribute('data-mode')));
    });

    ui = {
      host,
      shadow,
      summary: shadow.querySelector('.summary'),
      detail: shadow.querySelector('.detail'),
      status: shadow.querySelector('.status'),
      buttons: Array.from(shadow.querySelectorAll('button.action')),
    };
  }

  function setStatus(message, type = '') {
    if (!ui) return;
    ui.status.textContent = message || '';
    ui.status.className = `status${type ? ` ${type}` : ''}`;
  }

  function updatePanel() {
    if (!ui) return;
    const owned = pageCards.filter((card) => card.quantite > 0).length;
    if (!readTotal) {
      ui.summary.textContent = 'Aucune carte détectée sur cette page.';
    } else {
      ui.summary.textContent = `${readTotal} carte${readTotal > 1 ? 's' : ''} lue${readTotal > 1 ? 's' : ''} · ${owned} possédée${owned > 1 ? 's' : ''}`;
    }
    const parts = [];
    if (readIgnored) parts.push(`${readIgnored} ignorée${readIgnored > 1 ? 's' : ''}`);
    if (location && location.href) {
      const hasFilter = /[?&](group|clan|id_clan|page)=/i.test(location.search || '');
      if (hasFilter) parts.push('page filtrée : vérifiez qu\'elle contient toute la collection');
    }
    ui.detail.textContent = parts.join(' · ');
    ui.buttons.forEach((btn) => { btn.disabled = busy || !pageCards.length; });
  }

  function refreshRead() {
    const parsed = readPageCards();
    pageCards = parsed.cards;
    readTotal = parsed.total;
    readIgnored = parsed.ignored;
    const signature = `${readTotal}|${readIgnored}|${pageCards.length}|${pageCards.filter((c) => c.quantite > 0).length}`;
    if (signature !== lastSignature) {
      lastSignature = signature;
      if (!busy) setStatus('');
    }
    updatePanel();
  }

  function scheduleRead() {
    window.clearTimeout(readTimer);
    readTimer = window.setTimeout(refreshRead, 300);
  }

  function makeId() {
    if (globalThis.crypto && typeof globalThis.crypto.randomUUID === 'function') {
      return globalThis.crypto.randomUUID();
    }
    return `urbrivcol-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  }

  async function sendCards(mode) {
    if (busy) return;
    if (!pageCards.length) {
      setStatus('Aucune carte à envoyer.', 'error');
      return;
    }
    const owned = pageCards.filter((card) => card.quantite > 0).length;

    if (mode === 'remplacer') {
      const question = `Remplacer toutes les quantités possédées par celles de ces ${pageCards.length} cartes lues ?\n\n`
        + `Les cartes non lues seront remises à zéro. Cartes possédées lues : ${owned}.`;
      if (!window.confirm(question)) return;
    }

    busy = true;
    updatePanel();
    setStatus('Envoi vers UrbRivCol…', '');

    const payload = {
      id: makeId(),
      mode,
      cards: pageCards,
      readAt: new Date().toISOString(),
      pageUrl: location.href,
    };

    try {
      const response = await api.runtime.sendMessage({ type: 'urbrivcol:send', payload });
      if (!response || !response.ok) {
        setStatus(response && response.message ? response.message : 'Envoi impossible.', 'error');
      } else if (response.applied) {
        setStatus(response.message || 'Cartes appliquées dans l\'application.', 'ok');
      } else {
        setStatus(response.message || 'Cartes envoyées à l\'application.', 'ok');
      }
    } catch (error) {
      setStatus(`Envoi impossible : ${error.message}`, 'error');
    } finally {
      busy = false;
      updatePanel();
    }
  }

  /* ---------- Démarrage ---------- */

  function start() {
    buildPanel();
    refreshRead();
    if (readTotal && !ui.status.textContent) {
      setStatus('Cartes lues. Choisissez une action.', '');
    }

    const observer = new MutationObserver(() => {
      scheduleRead();
    });
    observer.observe(document.body || document.documentElement, { childList: true, subtree: true });

    window.addEventListener('pageshow', scheduleRead);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', start, { once: true });
  } else {
    start();
  }
})();

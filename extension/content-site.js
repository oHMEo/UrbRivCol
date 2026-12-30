/* ==========================================================================
   UrbRivCol Collector — page collection Urban Rivals
   - Lit les cartes de la page (li.ur-card-container ou tableau PRO)
   - En mode PRO, ouvre automatiquement toutes les lignes (autres variantes)
   - Panneau avec quatre actions : ajout de la page au catalogue, scan de toutes
     les pages vers le catalogue, mise à jour des prix du catalogue, scan de
     toutes les pages avec remplacement de la collection de cartes possédées
   - Envoie les cartes à l'application par le script de fond
   ========================================================================== */

(() => {
  'use strict';

  const api = globalThis.browser || globalThis.chrome;
  const HOST_ID = 'urbrivcol-extension-host';
  const FILTER_PARAMS = ['group', 'rarity', 'clan', 'id_clan', 'level', 'state', 'kind', 'artist', 'boosted', 'playable', 'q', 'page'];

  let pageCards = [];
  let readTotal = 0;
  let readIgnored = 0;
  let lastSignature = '';
  let busy = false;
  let readTimer = null;
  let ui = null;
  const triedHeaders = new WeakSet();
  const PRO_PRICE_NOTE = 'Prix du marché non mis à jour (mode PRO).';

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

  function sleep(ms) {
    return new Promise((resolve) => window.setTimeout(resolve, ms));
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

    const state = String(root.getAttribute('data-state') || '').trim().toLowerCase();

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

    // Prix du marché : seulement pour l'édition standard. Les éditions
    // spéciales (Prismatic, Savage, etc.) ont leur propre prix.
    const priceEl = root.querySelector('.card-data-container p') || root.querySelector('.card-data-container');
    const prixMarket = state === '' ? parsePrice(textOf(priceEl)) : null;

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
      state,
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

  function proTables() {
    const list = Array.from(document.querySelectorAll('table#accordion-pro, table.js-collection-list, table.accordion'));
    if (list.length) return list;
    return Array.from(document.querySelectorAll('table')).filter((table) => (
      table.querySelector('tr.accordion-header, button.js-pro-add-deck')
    ));
  }

  function findProRows(root) {
    const rows = [];
    const tables = root === document ? proTables() : Array.from(root.querySelectorAll('table'));
    tables.forEach((table) => {
      const cols = proColumns(table);
      Array.from(table.querySelectorAll('tr')).forEach((row) => {
        // Ligne de carte : en-tête de personnage ou ligne de variante.
        if (!row.cells || row.cells.length < 8) return;
        if (!row.querySelector('a.text-character, a[data-character-id]')) return;
        rows.push({ row, cols });
      });
    });
    return rows;
  }

  /**
   * Mode affiché d'après la vue visible : le site garde en mémoire la vue
   * masquée (d-none) quand on change de mode sans recharger la page.
   */
  function isProMode() {
    const proView = document.querySelector('.js-pro-view');
    const cardsView = document.querySelector('.js-cards-view');
    if (proView && cardsView) {
      return !proView.classList.contains('d-none') && cardsView.classList.contains('d-none');
    }
    if (proView) return !proView.classList.contains('d-none');
    if (cardsView) return cardsView.classList.contains('d-none');
    return findProRows(document).length > 0;
  }

  /* ---------- Mode PRO : ouverture de toutes les lignes ---------- */

  function proHeaders() {
    const headers = [];
    proTables().forEach((table) => {
      Array.from(table.querySelectorAll('tr.accordion-header, tr[id^="accordion-pro-header-"]')).forEach((header) => {
        if (!headers.includes(header)) headers.push(header);
      });
    });
    return headers;
  }

  function headerBody(header) {
    return header.closest('tbody') || header.parentElement;
  }

  /**
   * Ouvre toutes les lignes du tableau PRO.
   * Un clic sur un en-tête demande au site de construire les autres variantes.
   * Le site ne garde qu'une ligne ouverte à la fois : on réaffiche ensuite
   * toutes les lignes de variantes.
   */
  function ensureProRowsExpanded() {
    if (!isProMode()) return;
    const headers = proHeaders();
    if (!headers.length) return;

    headers.forEach((header) => {
      const tbody = headerBody(header);
      if (!tbody) return;
      if (tbody.querySelector('tr.accordion-collapse')) return;
      if (triedHeaders.has(header)) return;
      triedHeaders.add(header);
      header.click();
    });

    headers.forEach((header) => {
      const tbody = headerBody(header);
      if (!tbody) return;
      const variants = Array.from(tbody.querySelectorAll('tr.accordion-collapse'));
      if (!variants.length) return;
      variants.forEach((row) => row.classList.add('show'));
      header.classList.add('ur-pro-open');
      const caret = header.querySelector('.fa-caret-up');
      if (caret) caret.classList.add('fa-rotate-180');
    });
  }

  /* ---------- Pagination ---------- */

  function isFilteredPage() {
    try {
      const params = new URLSearchParams(location.search || '');
      return FILTER_PARAMS.some((name) => params.has(name) && params.get(name) !== '');
    } catch (_) {
      return false;
    }
  }

  function cardsPagination() {
    const cardsView = document.querySelector('.js-cards-view');
    if (cardsView) {
      const inView = Array.from(cardsView.querySelectorAll('.pagination, .ur-pagination'))
        .find((el) => el.querySelector('[data-page]'));
      if (inView) return inView;
    }
    return Array.from(document.querySelectorAll('.ur-pagination, .pagination'))
      .find((el) => !el.closest('.js-pro-view') && el.querySelector('[data-page]')) || null;
  }

  function paginationContainer() {
    const pro = document.querySelector('.js-collectionpro-pagination-container');
    const cardsPag = cardsPagination();

    // Choix selon le mode affiché : tableau PRO ou cartes.
    if (isProMode()) {
      if (pro && pro.querySelector('[data-page]')) return pro;
      return cardsPag;
    }
    if (cardsPag) return cardsPag;
    if (pro && pro.querySelector('[data-page]')) return pro;
    return null;
  }

  function totalPagesCount() {
    const container = paginationContainer();
    if (!container) return 0;
    let max = -1;
    container.querySelectorAll('[data-page]').forEach((el) => {
      const n = Number.parseInt(el.getAttribute('data-page'), 10);
      if (Number.isFinite(n) && n > max) max = n;
    });
    // Le site affiche « / N » à côté de la liste des pages : source fiable.
    let fromText = 0;
    const totalEl = container.querySelector('.ur-pagination-total');
    if (totalEl) {
      const match = textOf(totalEl).match(/(\d+)/);
      if (match) fromText = Number.parseInt(match[1], 10);
    }
    return Math.max(fromText, max >= 0 ? max + 1 : 0);
  }

  function currentPageNumber() {
    const container = paginationContainer();
    if (!container) return 0;
    const active = container.querySelector('button.active[data-page], button.is-active[data-page], button.current[data-page], .ur-pagination-page.active[data-page], [aria-current="page"][data-page], li.active [data-page]');
    if (active) {
      const n = Number.parseInt(active.getAttribute('data-page'), 10);
      if (Number.isFinite(n)) return n;
    }
    const select = container.querySelector('select');
    if (select && select.selectedIndex >= 0) {
      const option = select.options[select.selectedIndex];
      const n = option ? Number.parseInt(option.getAttribute('data-page'), 10) : NaN;
      if (Number.isFinite(n)) return n;
    }
    return 0;
  }

  /**
   * Le composant de pagination du site place la flèche précédente en premier
   * et la flèche suivante en dernier. Une flèche absente est un span désactivé.
   */
  function prevStepControl(container) {
    const steps = Array.from(container.querySelectorAll('.ur-pagination-step'));
    if (!steps.length) return null;
    const first = steps[0];
    if (first.tagName !== 'BUTTON' || !first.hasAttribute('data-page')) return null;
    if (steps.length > 1) return first;
    return Number.parseInt(first.getAttribute('data-page'), 10) < currentPageNumber() ? first : null;
  }

  function nextStepControl(container) {
    const steps = Array.from(container.querySelectorAll('.ur-pagination-step'));
    if (!steps.length) return null;
    const last = steps[steps.length - 1];
    if (last.tagName !== 'BUTTON' || !last.hasAttribute('data-page')) return null;
    if (steps.length > 1) return last;
    return Number.parseInt(last.getAttribute('data-page'), 10) > currentPageNumber() ? last : null;
  }

  function pageSignature() {
    if (isProMode()) {
      const scope = document.querySelector('.js-pro-view') || document;
      return findProRows(scope)
        .map(({ row, cols }) => `${textOf(proCell(row, cols, 'name'))}:${textOf(proCell(row, cols, 'clan_name'))}`)
        .join('|');
    }
    const scope = document.querySelector('.js-cards-view') || document;
    return Array.from(scope.querySelectorAll('li.ur-card-container'))
      .map((node) => {
        const root = node.querySelector('.ur-card') || node;
        const clanImg = root.querySelector('img.card-clan');
        const clan = clanImg ? String(clanImg.getAttribute('alt') || '') : '';
        return `${textOf(root.querySelector('.card-name'))}:${clan}`;
      })
      .join('|');
  }

  async function waitForPageChange(expected, previousSignature, timeoutMs = 1200) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      if (expected !== null && expected !== undefined) {
        const container = paginationContainer();
        if (container && currentPageNumber() === expected) return true;
      }
      if (previousSignature && pageSignature() !== previousSignature) return true;
      await sleep(50);
    }
    return false;
  }

  function selectOptionFor(container, target) {
    const select = container.querySelector('select');
    if (!select) return null;
    const option = Array.from(select.options).find((opt) => Number.parseInt(opt.getAttribute('data-page'), 10) === target);
    return option ? { select, option } : null;
  }

  function pageButtonFor(container, target) {
    return Array.from(container.querySelectorAll('button[data-page], a[data-page]'))
      .find((el) => Number.parseInt(el.getAttribute('data-page'), 10) === target) || null;
  }

  async function chooseOption(container, target, previousSignature) {
    const hit = selectOptionFor(container, target);
    if (!hit) return false;
    hit.select.value = hit.option.value;
    hit.option.selected = true;
    hit.select.dispatchEvent(new Event('change', { bubbles: true }));
    return waitForPageChange(target, previousSignature);
  }

  async function clickButtonFor(container, target, previousSignature) {
    const button = pageButtonFor(container, target);
    if (!button) return false;
    button.click();
    return waitForPageChange(target, previousSignature);
  }

  /**
   * Va à la page cible (index 0-based) par saut direct si la page est dans
   * la liste ou les boutons, sinon par la flèche précédente ou suivante.
   */
  async function navigateToPage(target, previousSignature) {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      let container = paginationContainer();
      if (!container) return false;
      const before = currentPageNumber();
      if (before === target) return true;

      // Flèche suivante ou précédente : cas normal du scan séquentiel.
      let step = null;
      if (target === before + 1) step = nextStepControl(container);
      else if (target === before - 1) step = prevStepControl(container);
      if (step) {
        step.click();
        if (await waitForPageChange(target, previousSignature, 800)) return true;
      }

      container = paginationContainer();
      if (container && await chooseOption(container, target, previousSignature)) return true;

      container = paginationContainer();
      if (container && await clickButtonFor(container, target, previousSignature)) return true;

      await sleep(150);
    }
    return false;
  }

  /**
   * Va à la première page : saut direct si la page 0 est accessible,
   * sinon clics sur la flèche précédente jusqu'à la première page.
   */
  async function goToFirstPage() {
    let container = paginationContainer();
    if (!container) return;
    if (currentPageNumber() !== 0 || prevStepControl(container)) {
      if (await chooseOption(container, 0, null)) {
        container = paginationContainer();
        if (container && !prevStepControl(container)) return;
      }
      container = paginationContainer();
      if (container && await clickButtonFor(container, 0, null)) {
        container = paginationContainer();
        if (container && !prevStepControl(container)) return;
      }
    }
    for (let i = 0; i < 600; i += 1) {
      container = paginationContainer();
      if (!container) return;
      const prev = prevStepControl(container);
      if (!prev) return;
      prev.click();
      await waitForPageChange(0, null, 800);
    }
  }

  /**
   * Revient à une page déjà lue (index 0-based) : saut direct si possible,
   * sinon retour à la première page puis avancée.
   */
  async function goToPageIndex(target, signatures) {
    const expected = signatures[target];
    if (expected !== undefined && pageSignature() === expected) return;
    const container = paginationContainer();
    if (container && currentPageNumber() === target) return;

    if (await navigateToPage(target, pageSignature())) {
      if (expected === undefined || pageSignature() === expected) return;
    }
    await goToFirstPage();
    await sleep(60);
    for (let i = 0; i < target; i += 1) {
      const moved = await navigateToPage(i + 1, pageSignature());
      if (!moved) break;
    }
  }

  /* ---------- Lecture d'une page ---------- */

  function cardKey(card) {
    return `${norm(card.clan)}|${norm(card.nom)}|${Number(card.niveau) || 0}`;
  }

  /**
   * Ajoute une carte à un index Clan + Nom + Niveau.
   * Le site affiche plusieurs éditions pour la même carte (standard,
   * Prismatic, Savage...) : on garde les données de l'édition standard et
   * on additionne les exemplaires possédés.
   */
  function putCard(map, card) {
    const key = cardKey(card);
    const prev = map.get(key);
    if (!prev) {
      map.set(key, card);
      return;
    }
    if ((prev.state || '') === (card.state || '')) {
      map.set(key, card);
      return;
    }
    const keepStandard = !card.state && prev.state;
    const keep = keepStandard ? card : prev;
    const other = keep === card ? prev : card;
    const quantite = Math.max(0, (Number(keep.quantite) || 0) + (Number(other.quantite) || 0));
    map.set(key, { ...keep, quantite });
  }

  /**
   * Lit seulement l'identité et le prix d'une carte (édition standard).
   * La mise à jour des prix n'a pas besoin des autres champs.
   */
  function parseCardPrice(node) {
    const root = node.querySelector('.ur-card') || (node.classList && node.classList.contains('ur-card') ? node : null);
    if (!root) return null;

    const state = String(root.getAttribute('data-state') || '').trim().toLowerCase();
    if (state !== '') return null;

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
    return { clan, nom, niveau, state: '', prixMarket };
  }

  function putPrice(map, card) {
    const key = cardKey(card);
    const prev = map.get(key);
    if (!prev) {
      map.set(key, card);
      return;
    }
    if (prev.prixMarket == null && card.prixMarket != null) map.set(key, card);
  }

  function readCurrentPagePrices() {
    const scope = document.querySelector('.js-cards-view') || document;
    const nodes = Array.from(scope.querySelectorAll('li.ur-card-container'));
    const map = new Map();
    let ignored = 0;
    nodes.forEach((node) => {
      try {
        const root = node.querySelector('.ur-card') || (node.classList && node.classList.contains('ur-card') ? node : null);
        if (root) {
          const state = String(root.getAttribute('data-state') || '').trim().toLowerCase();
          if (state !== '') return;
        }
        const card = parseCardPrice(node);
        if (card) putPrice(map, card);
        else ignored += 1;
      } catch (_) {
        ignored += 1;
      }
    });
    return { cards: Array.from(map.values()), total: nodes.length, ignored };
  }

  function readPageCards() {
    const map = new Map();
    let total = 0;
    let ignored = 0;

    if (isProMode()) {
      // Mode PRO : tableau de collection (en-têtes et variantes)
      const scope = document.querySelector('.js-pro-view') || document;
      const rows = findProRows(scope);
      total = rows.length;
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

    // Mode Cartes : li.ur-card-container de la vue Cartes uniquement
    const scope = document.querySelector('.js-cards-view') || document;
    const nodes = Array.from(scope.querySelectorAll('li.ur-card-container'));
    total = nodes.length;
    nodes.forEach((node) => {
      try {
        const card = parseCard(node);
        if (card) putCard(map, card);
        else ignored += 1;
      } catch (_) {
        ignored += 1;
      }
    });

    return { cards: Array.from(map.values()), total, ignored };
  }

  function readCurrentPage() {
    if (isProMode()) ensureProRowsExpanded();
    return readPageCards();
  }

  /**
   * Lit toutes les pages l'une après l'autre en partant de la première.
   * La navigation passe par les flèches quand la page cible n'est pas
   * directement accessible (liste de pages limitée aux sauts).
   */
  async function scanAllPages(onProgress, readPage = readCurrentPage, put = putCard) {
    const total = totalPagesCount();
    const startPage = currentPageNumber();
    const startSignature = pageSignature();
    const signatures = {};
    const map = new Map();
    let ignored = 0;
    let pages = 0;
    let startIndex = -1;

    await goToFirstPage();
    await sleep(60);

    for (let index = 0; index < 1000; index += 1) {
      if (total > 0 && index >= total) break;
      const signature = pageSignature();
      signatures[index] = signature;
      if (startIndex < 0 && (index === startPage || signature === startSignature)) startIndex = index;
      if (onProgress) onProgress(index + 1, total || index + 1);

      const parsed = readPage();
      parsed.cards.forEach((card) => put(map, card));
      ignored += parsed.ignored;
      pages += 1;
      await sleep(10);

      if (total > 0 && index + 1 >= total) break;
      let moved = await navigateToPage(index + 1, signature);
      if (!moved) {
        const container = paginationContainer();
        const next = container ? nextStepControl(container) : null;
        if (next) {
          next.click();
          moved = await waitForPageChange(index + 1, signature, 2500);
        }
      }
      if (!moved) break;
    }

    if (startIndex < 0) startIndex = Math.min(Math.max(startPage, 0), Math.max(pages - 1, 0));
    if (Object.keys(signatures).length) {
      const expected = signatures[startIndex];
      if (expected === undefined || pageSignature() !== expected) {
        await goToPageIndex(startIndex, signatures);
        await sleep(80);
      }
    }

    if (total > 0 && pages < total) {
      throw new Error(`Scan incomplet : ${pages} page${pages > 1 ? 's' : ''} lue${pages > 1 ? 's' : ''} sur ${total}.`);
    }

    return { cards: Array.from(map.values()), pages, ignored };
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
            <button type="button" class="action" data-action="catalogue">Ajouter la page affichée au catalogue</button>
            <button type="button" class="action" data-action="scan-catalogue">Scanner toutes les pages et mettre à jour le catalogue</button>
            <button type="button" class="action" data-action="prix">Mettre à jour les prix du catalogue</button>
            <button type="button" class="action danger" data-action="scan">Scanner toutes les pages et remplacer la collection possédée</button>
          </div>
          <p class="hint">Le catalogue ne change pas les quantités possédées. Le scan du catalogue ajoute les cartes lues et met à jour leurs informations. La mise à jour des prix lit seulement le prix du marché et ne change rien d'autre. Le scan de la collection remplace toutes les quantités possédées. Ensuite, enregistrez collection.json dans l'application.</p>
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
      btn.addEventListener('click', () => {
        const action = btn.getAttribute('data-action');
        if (action === 'scan') scanAndReplace();
        else if (action === 'scan-catalogue') scanAndUpdateCatalogue();
        else if (action === 'prix') scanAndUpdatePrices();
        else addPageToCatalogue();
      });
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
    if (isProMode()) parts.push('mode PRO : les prix du marché ne sont pas mis à jour');
    if (isFilteredPage()) parts.push('page filtrée : le scan ne lit que les cartes affichées');
    ui.detail.textContent = parts.join(' · ');
    ui.buttons.forEach((btn) => {
      const isPrice = btn.getAttribute('data-action') === 'prix';
      btn.disabled = busy || !pageCards.length || (isPrice && isProMode());
    });
  }

  function refreshRead() {
    if (busy) return;
    const parsed = readCurrentPage();
    pageCards = parsed.cards;
    readTotal = parsed.total;
    readIgnored = parsed.ignored;
    const signature = `${readTotal}|${readIgnored}|${pageCards.length}|${pageCards.filter((c) => c.quantite > 0).length}`;
    if (signature !== lastSignature) {
      lastSignature = signature;
      setStatus('');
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

  function withNote(message, note) {
    if (!note || /prix/i.test(message)) return message;
    return `${message} ${note}`;
  }

  async function sendPayload(mode, cards, note = '') {
    setStatus(`Envoi de ${cards.length} cartes vers UrbRivCol…`, '');
    const payload = {
      id: makeId(),
      mode,
      cards,
      readAt: new Date().toISOString(),
      pageUrl: location.href,
    };

    try {
      const response = await api.runtime.sendMessage({ type: 'urbrivcol:send', payload });
      if (!response || !response.ok) {
        setStatus(response && response.message ? response.message : 'Envoi impossible.', 'error');
      } else if (response.applied) {
        setStatus(withNote(response.message || "Cartes appliquées dans l'application.", note), 'ok');
      } else {
        setStatus(withNote(response.message || "Cartes envoyées à l'application.", note), 'ok');
      }
    } catch (error) {
      setStatus(`Envoi impossible : ${error.message}`, 'error');
    }
  }

  async function addPageToCatalogue() {
    if (busy) return;
    const proMode = isProMode();
    const parsed = readCurrentPage();
    pageCards = parsed.cards;
    readTotal = parsed.total;
    readIgnored = parsed.ignored;
    if (!pageCards.length) {
      setStatus('Aucune carte à envoyer.', 'error');
      updatePanel();
      return;
    }

    busy = true;
    updatePanel();
    try {
      await sendPayload('catalogue', pageCards, proMode ? PRO_PRICE_NOTE : '');
    } finally {
      busy = false;
      refreshRead();
    }
  }

  async function scanAndUpdateCatalogue() {
    if (busy) return;
    const proMode = isProMode();
    busy = true;
    updatePanel();

    try {
      const scan = await scanAllPages((current, total) => {
        setStatus(`Lecture page ${current}/${total}…`, '');
      });
      const cards = scan.cards;
      if (!cards.length) {
        setStatus('Aucune carte détectée pendant le scan.', 'error');
        return;
      }

      await sendPayload('catalogue', cards, proMode ? PRO_PRICE_NOTE : '');
    } catch (error) {
      setStatus(`Scan impossible : ${error.message}`, 'error');
    } finally {
      busy = false;
      refreshRead();
    }
  }

  async function scanAndUpdatePrices() {
    if (busy) return;
    if (isProMode()) {
      setStatus('Mise à jour des prix impossible : le mode PRO n\'affiche pas les prix.', 'error');
      return;
    }
    busy = true;
    updatePanel();

    try {
      const scan = await scanAllPages(
        (current, total) => {
          setStatus(`Lecture des prix page ${current}/${total}…`, '');
        },
        readCurrentPagePrices,
        putPrice
      );
      const cards = scan.cards.filter((card) => card.prixMarket !== null && card.prixMarket !== undefined);
      if (!cards.length) {
        setStatus('Aucun prix lu pendant le scan.', 'error');
        return;
      }

      await sendPayload('prix', cards, '');
    } catch (error) {
      setStatus(`Scan impossible : ${error.message}`, 'error');
    } finally {
      busy = false;
      refreshRead();
    }
  }

  async function scanAndReplace() {
    if (busy) return;
    const proMode = isProMode();
    busy = true;
    updatePanel();

    try {
      const scan = await scanAllPages((current, total) => {
        setStatus(`Lecture page ${current}/${total}…`, '');
      });
      const cards = scan.cards;
      if (!cards.length) {
        setStatus('Aucune carte détectée pendant le scan.', 'error');
        return;
      }

      const owned = cards.filter((card) => card.quantite > 0).length;
      const lines = [
        `Remplacer toute la collection possédée par les ${cards.length} cartes lues sur ${scan.pages} page${scan.pages > 1 ? 's' : ''} ?`,
        '',
        `Cartes possédées lues : ${owned}.`,
        'Les cartes non lues seront remises à zéro.',
      ];
      if (isFilteredPage()) {
        lines.push("Attention : un filtre de la page est actif. Les cartes hors du filtre seront remises à zéro.");
      }
      if (!window.confirm(lines.join('\n'))) {
        setStatus('Scan annulé. Aucune donnée modifiée.', '');
        return;
      }

      await sendPayload('remplacer', cards, proMode ? PRO_PRICE_NOTE : '');
    } catch (error) {
      setStatus(`Scan impossible : ${error.message}`, 'error');
    } finally {
      busy = false;
      refreshRead();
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

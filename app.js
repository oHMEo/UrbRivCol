/* ==========================================================================
   Urban Rivals — Gestion de collection
   - Lecture des fichiers HTML exportés : mode Cartes (.ur-card-container) et mode PRO (tableau)
   - Mode 1 : catalogue maître (upsert sur la clé Clan + Nom + Niveau)
   - Mode 2 : collection du joueur (mise à jour des quantités possédées)
   - Sauvegarde dans collection.json (+ copie locale dans le navigateur)
   ========================================================================== */

(() => {
  'use strict';

  /* ---------- Constantes ---------- */

  const STORAGE_KEY = 'ur-collection-v1';
  const VIEW_KEY = 'ur-view-mode';
  const EXTENSION_PAYLOAD_KEY = 'ur-extension-import-payload';
  const EXTENSION_RESULT_KEY = 'ur-extension-import-result';
  const EXTENSION_LAST_KEY = 'ur-extension-last-import';

  // Supabase : l'URL et la clé publique sont visibles dans le code client.
  // La sécurité des données vient des règles RLS de la table.
  const SUPABASE_URL = 'https://akcrohjjdejyfcaccuaa.supabase.co';
  const SUPABASE_PUBLIC_KEY = 'sb_publishable_3NTZjnj4gx-mniUdFvu5EQ_4TkFMqb1';
  const SUPABASE_TABLE = 'collections';

  const VALID_TOURNEY = ['autorisee', 'bannie', 'interdite_max'];
  const VALID_EFC = ['autorisee', 'bannie_staff', 'bannie_vote', 'interdite_max', 'bonus_reduit'];

  const TOURNEY = {
    autorisee: { label: 'Autorisée', cls: 'badge-ok', title: 'Autorisée en Tournoi' },
    bannie: { label: 'Bannie', cls: 'badge-danger', title: 'Bannie par le staff du Tournoi' },
    interdite_max: { label: 'Interdite max', cls: 'badge-warn', title: 'Évolution maximale interdite par le staff du Tournoi' },
  };

  const EFC = {
    autorisee: { label: 'Autorisée', cls: 'badge-ok', title: 'Autorisée en EFC' },
    bannie_staff: { label: 'Bannie staff', cls: 'badge-danger', title: "Bannie par le staff de l'EFC" },
    bannie_vote: { label: 'Bannie vote', cls: 'badge-danger', title: 'Bannie par le vote des joueurs' },
    interdite_max: { label: 'Interdite max', cls: 'badge-warn', title: 'Évolution maximale interdite en EFC' },
    bonus_reduit: { label: 'Bonus réduit', cls: 'badge-info', title: 'Bonus de points réduit en EFC' },
  };

  const EFC_RANK = { autorisee: 0, bonus_reduit: 1, interdite_max: 2, bannie_vote: 3, bannie_staff: 4 };
  const TOURNEY_RANK = { autorisee: 0, interdite_max: 1, bannie: 2 };

  // Champs de tri disponibles : tout champ de la base (valeurs textuelles, numériques ou statuts).
  const SORT_FIELDS = {
    clan: { type: 'text', get: (card) => card.clan },
    nom: { type: 'text', numeric: true, get: (card) => card.nom },
    niveau: { type: 'number', get: (card) => card.niveau },
    puissance: { type: 'number', get: (card) => card.puissance },
    degats: { type: 'number', get: (card) => card.degats },
    prixMarket: { type: 'price', get: (card) => card.prixMarket },
    statutTournoi: { type: 'rank', get: (card) => TOURNEY_RANK[effectiveStatus(card, 'statutTournoi')] ?? 0 },
    statutEfc: { type: 'rank', get: (card) => EFC_RANK[effectiveStatus(card, 'statutEfc')] ?? 0 },
  };

  // Curseurs à bornes : Niveau fixe 1–5 ; Puissance et Dégâts suivent les valeurs du catalogue.
  const RANGE_CONFIG = {
    niveau: { field: 'niveau', floor: 1, ceiling: 5, fixed: true },
    puissance: { field: 'puissance', floor: 1, ceiling: 10 },
    degats: { field: 'degats', floor: 1, ceiling: 10 },
  };

  /* ---------- État de l'application ---------- */

  const state = {
    cards: [],
    view: 'table',
    mode: 'master',
    inventoryStrategy: 'set',
    dirty: false,
    user: null,
    authReady: false,
    supabaseLoadedFor: null,
    fileHandle: null,
    pendingFiles: [],
    filters: {
      search: '',
      clans: new Set(),
      collection: 'all',
      tourney: 'all',
      efc: 'all',
      maxLevelOnly: false,
    },
    ranges: {
      niveau: { min: 1, max: 5 },
      puissance: { min: 1, max: 10 },
      degats: { min: 1, max: 10 },
    },
    sort: {
      field: 'clan',
      dir: 'asc',
    },
  };

  const $ = (id) => document.getElementById(id);

  let els = null;
  let toastTimer = null;
  let supabaseClient = null;
  let supabaseSaveTimer = null;
  let supabaseSaving = false;
  let supabasePendingSave = false;

  /* ---------- Utilitaires génériques ---------- */

  const nfInt = new Intl.NumberFormat('fr-FR', { maximumFractionDigits: 0 });
  const nfDec = new Intl.NumberFormat('fr-FR', { maximumFractionDigits: 2 });
  const nfPct = new Intl.NumberFormat('fr-FR', { maximumFractionDigits: 1 });

  // Collators réutilisés : localeCompare(locale, options) en recrée un à chaque appel.
  const collatorText = new Intl.Collator('fr', { sensitivity: 'base' });
  const collatorNum = new Intl.Collator('fr', { sensitivity: 'base', numeric: true });

  function esc(value) {
    return String(value ?? '').replace(/[&<>"']/g, (ch) => ({
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      '"': '&quot;',
      "'": '&#39;',
    }[ch]));
  }

  function norm(value) {
    return String(value ?? '').replace(/\s+/g, ' ').trim().toLowerCase();
  }

  function loose(value) {
    return norm(value).normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  }

  function cardKey(clan, nom, niveau) {
    return `${norm(clan)}|${norm(nom)}|${Number(niveau) || 0}`;
  }

  // Caches par carte : clé de personnage, texte de recherche et niveaux max par personnage.
  const charKeyCache = new WeakMap();
  const haystackCache = new WeakMap();
  let maxLevelsCache = null;

  function characterKey(card) {
    let key = charKeyCache.get(card);
    if (key === undefined) {
      key = `${loose(card.clan)}|${loose(card.nom)}`;
      charKeyCache.set(card, key);
    }
    return key;
  }

  function searchHaystack(card) {
    let text = haystackCache.get(card);
    if (text === undefined) {
      text = loose(`${card.nom} ${card.clan} ${card.pouvoir} ${card.bonus}`);
      haystackCache.set(card, text);
    }
    return text;
  }

  function formatInt(value) {
    return nfInt.format(Math.round(Number(value) || 0));
  }

  function formatClintz(value) {
    if (value == null || !Number.isFinite(Number(value))) return '—';
    const n = Number(value);
    const abs = Math.abs(n);
    if (abs >= 1e9) return `${nfDec.format(n / 1e9)} Md`;
    if (abs >= 1e6) return `${nfDec.format(n / 1e6)} M`;
    if (abs >= 1e3) return `${nfDec.format(n / 1e3)} K`;
    return nfInt.format(n);
  }

  function formatPct(value) {
    return `${nfPct.format(value)} %`;
  }

  function plural(count, singular, pluralForm) {
    return `${formatInt(count)} ${count > 1 ? (pluralForm || `${singular}s`) : singular}`;
  }

  function safeUrl(url) {
    if (typeof url !== 'string') return '';
    const value = url.trim();
    return /^https?:\/\//i.test(value) ? value : '';
  }

  /* ---------- Analyse HTML (DOMParser) ---------- */

  function textOf(el) {
    return el ? String(el.textContent || '').replace(/\s+/g, ' ').trim() : '';
  }

  /**
   * Convertit un prix texte ("1.7M", "199K", "1 700 000") en Clintz.
   * Retourne null si le prix est absent ou illisible.
   */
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
      if (/^\d{1,3}([.,]\d{3})+$/.test(num)) num = num.replace(/[.,]/g, ''); // 1.700.000
      else return null;
    } else if (separators === 1) {
      const parts = num.split(/[.,]/);
      if (multiplier === 1 && parts[1].length === 3) num = parts[0] + parts[1]; // 1.700 -> 1700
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

  /**
   * Calcule les statuts Tournoi et EFC depuis les icônes de restriction.
   */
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
      if (efcHit && EFC_RANK[efcHit] > EFC_RANK[statutEfc]) statutEfc = efcHit;
    });
    return { statutTournoi, statutEfc };
  }

  /**
   * Extrait une carte depuis un nœud <li class="ur-card-container">.
   * Retourne null si la carte est inexploitable (clan ou nom absent).
   */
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

    // Niveau : étoiles jaunes en priorité, sinon data-level, sinon étoiles affichées.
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

    // Pouvoir
    const abilitySpans = root.querySelectorAll('.card-ability span');
    let pouvoir = '';
    if (abilitySpans.length) {
      pouvoir = Array.from(abilitySpans).map((s) => textOf(s)).filter(Boolean).join(' ');
    }
    if (!pouvoir) pouvoir = textOf(root.querySelector('.card-ability'));

    const bonus = textOf(root.querySelector('.card-bonus'));

    // Quantité possédée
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

    // Restrictions de compétition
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

  /**
   * Associe chaque colonne utile du tableau PRO à son index.
   * Les en-têtes data-sortby donnent l'index ; l'ordre par défaut sert de repli.
   */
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

  /**
   * Extrait une carte depuis une ligne du tableau « PRO ».
   * Retourne null si la ligne est inexploitable (clan ou nom absent).
   */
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

    // Niveau : étoiles jaunes, sinon attribut data-level, sinon étoiles affichées.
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

    // Quantité possédée (colonne Qté, par exemple « x1 »)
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

    // Restrictions de compétition : colonnes TQ et EFC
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

  /**
   * Trouve les lignes du tableau « PRO » (tableau de collection).
   */
  function findProRows(root) {
    const collect = (selector) => {
      const rows = [];
      Array.from(root.querySelectorAll(selector)).forEach((table) => {
        const cols = proColumns(table);
        Array.from(table.querySelectorAll('tr')).forEach((row) => {
          // Ligne de carte : en-tête de personnage ou ligne de variante.
          if (!row.cells || row.cells.length < 8) return;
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

  /**
   * Ajoute une carte lue à un index Clan + Nom + Niveau.
   * Plusieurs éditions (standard, Prismatic, Savage...) partagent la même clé :
   * on garde les données de l'édition standard et on additionne les quantités.
   */
  function putParsedCard(map, card) {
    const key = cardKey(card.clan, card.nom, card.niveau);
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
   * Lit un document HTML et retourne les cartes détectées.
   * Deux modes sont acceptés : li.ur-card-container (Cartes) et tableau PRO.
   */
  function parseHtmlCards(html) {
    const doc = new DOMParser().parseFromString(String(html || ''), 'text/html');
    const cards = [];
    let ignored = 0;

    let nodes = Array.from(doc.querySelectorAll('li.ur-card-container'));
    if (!nodes.length) nodes = Array.from(doc.querySelectorAll('.ur-card-container'));

    if (nodes.length) {
      const map = new Map();
      nodes.forEach((node) => {
        try {
          const card = parseCard(node);
          if (card) putParsedCard(map, card);
          else ignored += 1;
        } catch (_) {
          ignored += 1;
        }
      });
      return { cards: Array.from(map.values()), total: nodes.length, ignored };
    }

    const rows = findProRows(doc);
    rows.forEach(({ row, cols }) => {
      try {
        const card = parseProRow(row, cols);
        if (card) cards.push(card);
        else ignored += 1;
      } catch (_) {
        ignored += 1;
      }
    });
    return { cards, total: rows.length, ignored };
  }

  /* ---------- Modèle de données ---------- */

  function normalizeCard(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const clan = String(raw.clan ?? '').replace(/\s+/g, ' ').trim();
    const nom = String(raw.nom ?? '').replace(/\s+/g, ' ').trim();
    if (!clan || !nom) return null;

    let niveau = Number.parseInt(raw.niveau, 10);
    if (!Number.isFinite(niveau)) return null;
    niveau = Math.min(5, Math.max(1, niveau));

    let prix = raw.prixMarket;
    if (prix === null || prix === undefined || prix === '') prix = null;
    else {
      prix = Number(prix);
      if (!Number.isFinite(prix)) prix = null;
    }

    const intOr = (value, fallback) => {
      const parsed = Number.parseInt(value, 10);
      return Number.isFinite(parsed) ? parsed : fallback;
    };

    return {
      clan,
      nom,
      niveau,
      prixMarket: prix === null ? null : Math.max(0, Math.round(prix)),
      quantite: Math.max(0, intOr(raw.quantite, 0)),
      puissance: Math.max(0, intOr(raw.puissance, 0)),
      degats: Math.max(0, intOr(raw.degats, 0)),
      pouvoir: typeof raw.pouvoir === 'string' ? raw.pouvoir.replace(/\s+/g, ' ').trim() : '',
      bonus: typeof raw.bonus === 'string' ? raw.bonus.replace(/\s+/g, ' ').trim() : '',
      statutTournoi: VALID_TOURNEY.includes(raw.statutTournoi) ? raw.statutTournoi : 'autorisee',
      statutEfc: VALID_EFC.includes(raw.statutEfc) ? raw.statutEfc : 'autorisee',
      image: safeUrl(raw.image) || null,
      imageClan: safeUrl(raw.imageClan) || null,
    };
  }

  function compareDefault(a, b) {
    const clanCmp = collatorText.compare(a.clan, b.clan);
    if (clanCmp) return clanCmp;
    const nameCmp = collatorNum.compare(a.nom, b.nom);
    if (nameCmp) return nameCmp;
    return a.niveau - b.niveau;
  }

  function sortCards() {
    state.cards.sort(compareDefault);
  }

  function compareForSort(a, b, field, dir) {
    const cfg = SORT_FIELDS[field];
    if (!cfg) return compareDefault(a, b);
    const sign = dir === 'desc' ? -1 : 1;
    const va = cfg.get(a);
    const vb = cfg.get(b);

    if (cfg.type === 'price') {
      // Les cartes non cotées restent en fin de liste, quel que soit l'ordre.
      const na = va == null || !Number.isFinite(Number(va));
      const nb = vb == null || !Number.isFinite(Number(vb));
      if (na && nb) return compareDefault(a, b);
      if (na) return 1;
      if (nb) return -1;
    }

    let cmp = 0;
    if (cfg.type === 'text') {
      cmp = (cfg.numeric ? collatorNum : collatorText).compare(String(va ?? ''), String(vb ?? ''));
    } else {
      cmp = Number(va) - Number(vb);
    }
    if (cmp) return sign * cmp;
    return compareDefault(a, b);
  }

  // Ordre trié mis en cache par (champ, ordre) : le tri n'est recalculé qu'au changement de tri
  // ou de données. Un sous-ensemble filtré est ensuite extrait de cet ordre en O(n).
  const sortedOrderCache = new Map();

  function sortedOrder(field, dir) {
    const key = `${field}|${dir}`;
    let order = sortedOrderCache.get(key);
    if (!order) {
      order = state.cards.slice().sort((a, b) => compareForSort(a, b, field, dir));
      sortedOrderCache.set(key, order);
    }
    return order;
  }

  function sortForDisplay(cards) {
    const { field, dir } = state.sort;
    const order = sortedOrder(field, dir);
    if (cards.length === order.length) return order.slice();
    const subset = new Set(cards);
    const out = [];
    for (let i = 0; i < order.length; i += 1) {
      if (subset.has(order[i])) out.push(order[i]);
    }
    return out;
  }

  function setCards(list) {
    const map = new Map();
    (Array.isArray(list) ? list : []).forEach((raw) => {
      const card = normalizeCard(raw);
      if (!card) return;
      map.set(cardKey(card.clan, card.nom, card.niveau), card);
    });
    state.cards = Array.from(map.values());
    maxLevelsCache = null;
    sortedOrderCache.clear();
    sortCards();
  }

  function buildIndex() {
    const index = new Map();
    state.cards.forEach((card) => index.set(cardKey(card.clan, card.nom, card.niveau), card));
    return index;
  }

  /**
   * Applique un lot de cartes sur la base, selon le mode choisi.
   * - master    : upsert des caractéristiques, quantité inchangée (0 à la création).
   * - inventaire: quantités définies (set) ou incrémentées (add) ; carte orpheline créée.
   */
  function applyImport(mode, strategy, cards) {
    const index = buildIndex();
    const result = {
      lues: cards.length,
      creees: 0,
      misesAJour: 0,
      quantitesModifiees: 0,
      cartesAjoutees: 0,
      exemplairesAjoutes: 0,
    };

    cards.forEach((card) => {
      const key = cardKey(card.clan, card.nom, card.niveau);
      const existing = index.get(key);

      if (mode === 'master') {
        if (existing) {
          // Le tableau PRO ne contient pas le prix du marché : on garde l'ancien prix.
          if (card.prixMarket !== null && card.prixMarket !== undefined) existing.prixMarket = card.prixMarket;
          existing.puissance = card.puissance;
          existing.degats = card.degats;
          existing.pouvoir = card.pouvoir;
          existing.bonus = card.bonus;
          existing.statutTournoi = card.statutTournoi;
          existing.statutEfc = card.statutEfc;
          if (card.image) existing.image = card.image;
          if (card.imageClan) existing.imageClan = card.imageClan;
          haystackCache.delete(existing);
          result.misesAJour += 1;
        } else {
          const fresh = { ...card, quantite: 0 };
          state.cards.push(fresh);
          index.set(key, fresh);
          result.creees += 1;
        }
        return;
      }

      // Mode inventaire
      if (existing) {
        // Le prix du marché lu en mode Cartes remplace l'ancien prix.
        if (card.prixMarket !== null && card.prixMarket !== undefined) existing.prixMarket = card.prixMarket;
        const before = existing.quantite;
        const after = strategy === 'set' ? Math.max(0, card.quantite) : before + Math.max(0, card.quantite);
        if (after !== before) result.quantitesModifiees += 1;
        if (after > before) {
          result.cartesAjoutees += 1;
          result.exemplairesAjoutes += after - before;
        }
        existing.quantite = after;
        result.misesAJour += 1;
      } else {
        const fresh = { ...card, quantite: Math.max(0, card.quantite) };
        state.cards.push(fresh);
        index.set(key, fresh);
        result.creees += 1;
        if (fresh.quantite > 0) {
          result.cartesAjoutees += 1;
          result.exemplairesAjoutes += fresh.quantite;
        }
      }
    });

    maxLevelsCache = null;
    sortedOrderCache.clear();
    return result;
  }

  /* ---------- Sérialisation / sauvegarde ---------- */

  function serialize() {
    return {
      version: 1,
      updatedAt: new Date().toISOString(),
      cards: state.cards.map((card) => ({
        clan: card.clan,
        nom: card.nom,
        niveau: card.niveau,
        prixMarket: card.prixMarket,
        quantite: card.quantite,
        puissance: card.puissance,
        degats: card.degats,
        pouvoir: card.pouvoir,
        bonus: card.bonus,
        statutTournoi: card.statutTournoi,
        statutEfc: card.statutEfc,
        image: card.image || null,
        imageClan: card.imageClan || null,
      })),
    };
  }

  function persistLocal() {
    try {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify({ cards: state.cards, dirty: state.dirty }));
    } catch (_) {
      /* stockage local indisponible ou plein : la sauvegarde fichier reste possible */
    }
  }

  function readLocal() {
    try {
      const raw = window.localStorage.getItem(STORAGE_KEY);
      if (!raw) return null;
      const data = JSON.parse(raw);
      if (!data || !Array.isArray(data.cards)) return null;
      return data;
    } catch (_) {
      return null;
    }
  }

  function updateStatus() {
    if (!els || !els.status) return;
    if (state.dirty) {
      els.status.dataset.state = 'dirty';
      els.statusText.textContent = 'Modifications non enregistrées';
    } else {
      els.status.dataset.state = 'clean';
      els.statusText.textContent = 'À jour avec collection.json';
    }
  }

  function setDirty(value) {
    state.dirty = !!value;
    persistLocal();
    updateStatus();
    if (state.dirty) scheduleSupabaseSave();
  }

  function downloadTextFile(filename, text, type = 'application/json') {
    const blob = new Blob([text], { type });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1500);
  }

  async function saveCollection() {
    const text = `${JSON.stringify(serialize(), null, 2)}\n`;

    if (typeof window.showSaveFilePicker === 'function') {
      try {
        if (!state.fileHandle) {
          state.fileHandle = await window.showSaveFilePicker({
            suggestedName: 'collection.json',
            types: [{ description: 'Sauvegarde JSON', accept: { 'application/json': ['.json'] } }],
          });
        }
        const writable = await state.fileHandle.createWritable();
        await writable.write(text);
        await writable.close();
        setDirty(false);
        toast('Collection enregistrée dans collection.json.', 'success');
        return;
      } catch (error) {
        if (error && error.name === 'AbortError') return;
        state.fileHandle = null;
      }
    }

    downloadTextFile('collection.json', text);
    toast('collection.json téléchargé. Remplacez le collection.json du projet par ce fichier.', 'success', 5500);
  }

  /* ---------- Compte Supabase ---------- */

  function getSupabase() {
    if (supabaseClient) return supabaseClient;
    const lib = window.supabase;
    if (!lib || typeof lib.createClient !== 'function') return null;
    try {
      supabaseClient = lib.createClient(SUPABASE_URL, SUPABASE_PUBLIC_KEY);
    } catch (_) {
      return null;
    }
    return supabaseClient;
  }

  function appRedirectUrl() {
    if (!/^https?:$/.test(window.location.protocol)) return undefined;
    return `${window.location.origin}${window.location.pathname}`;
  }

  function setAccountStatus(message, type = '') {
    if (!els || !els.accountStatus) return;
    els.accountStatus.textContent = message;
    els.accountStatus.className = `account-status${type ? ` ${type}` : ''}`;
  }

  function showAccountView() {
    if (!els || !els.accountForm) return;
    const signedIn = !!state.user;
    els.accountForm.hidden = signedIn || !state.authReady;
    els.accountUser.hidden = !signedIn;
    if (signedIn) els.accountEmailLabel.textContent = state.user.email || 'Compte connecté';
  }

  function authErrorMessage(error) {
    const raw = error && error.message ? error.message : 'Erreur inconnue';
    if (/Invalid login credentials/i.test(raw)) return 'Email ou mot de passe incorrect.';
    if (/Email not confirmed/i.test(raw)) return "Confirme d'abord ton email avec le lien reçu.";
    if (/User already registered/i.test(raw)) return 'Un compte existe déjà avec cet email.';
    if (/Password should be at least/i.test(raw)) return 'Le mot de passe doit contenir au moins 6 caractères.';
    if (/For security purposes/i.test(raw)) return 'Trop de tentatives. Attends un peu avant de réessayer.';
    return raw;
  }

  async function saveToSupabaseNow() {
    const client = getSupabase();
    if (!client || !state.user) return false;
    if (supabaseSaving) {
      supabasePendingSave = true;
      return false;
    }
    supabaseSaving = true;
    window.clearTimeout(supabaseSaveTimer);
    setAccountStatus('Enregistrement dans Supabase…');
    const data = serialize();
    const { error } = await client
      .from(SUPABASE_TABLE)
      .upsert({ user_id: state.user.id, data, updated_at: new Date().toISOString() }, { onConflict: 'user_id' });
    supabaseSaving = false;
    if (error) {
      setAccountStatus(`Enregistrement Supabase impossible : ${error.message}`, 'error');
      return false;
    }
    const time = new Date().toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' });
    setAccountStatus(`Base enregistrée dans Supabase à ${time}.`, 'ok');
    if (supabasePendingSave) {
      supabasePendingSave = false;
      supabaseSaveTimer = window.setTimeout(() => { saveToSupabaseNow(); }, 600);
    }
    return true;
  }

  function scheduleSupabaseSave() {
    if (!state.user || !getSupabase()) return;
    window.clearTimeout(supabaseSaveTimer);
    setAccountStatus('Modifications à enregistrer dans Supabase…');
    supabaseSaveTimer = window.setTimeout(() => { saveToSupabaseNow(); }, 1200);
  }

  async function loadSupabaseCollection(user) {
    const client = getSupabase();
    if (!client || !user) return false;
    setAccountStatus('Lecture de la collection dans Supabase…');
    const { data, error } = await client
      .from(SUPABASE_TABLE)
      .select('data, updated_at')
      .eq('user_id', user.id)
      .maybeSingle();
    if (error) {
      setAccountStatus(`Lecture Supabase impossible : ${error.message}`, 'error');
      return false;
    }
    if (!data || !data.data || !Array.isArray(data.data.cards)) {
      setAccountStatus('Aucune collection dans Supabase. Envoi de la collection actuelle…');
      await saveToSupabaseNow();
      return true;
    }
    setCards(data.data.cards);
    persistLocal();
    state.dirty = false;
    updateStatus();
    refreshClanOptions();
    render();
    const when = data.updated_at ? new Date(data.updated_at).toLocaleString('fr-FR') : '';
    setAccountStatus(when ? `Collection chargée depuis Supabase (${when}).` : 'Collection chargée depuis Supabase.', 'ok');
    toast(`Collection Supabase chargée : ${plural(state.cards.length, 'carte')}.`, 'success');
    return true;
  }

  async function handleAuthSession(session) {
    const user = session && session.user ? session.user : null;
    const previousId = state.user ? state.user.id : null;
    state.user = user;
    state.authReady = true;
    showAccountView();
    if (user && state.supabaseLoadedFor === user.id) return;
    if (!user) {
      state.supabaseLoadedFor = null;
      setAccountStatus(previousId
        ? 'Déconnecté. Les données restent dans ce navigateur et collection.json.'
        : 'Non connecté : les données restent dans ce navigateur et collection.json.');
      return;
    }
    state.supabaseLoadedFor = user.id;
    await loadSupabaseCollection(user);
  }

  function initSupabase() {
    const client = getSupabase();
    if (!client) {
      state.authReady = false;
      showAccountView();
      setAccountStatus("Supabase indisponible : le script n'a pas pu être chargé.", 'error');
      return;
    }
    client.auth.onAuthStateChange((event, session) => {
      if (event === 'INITIAL_SESSION') return;
      window.setTimeout(() => { handleAuthSession(session); }, 0);
    });
    client.auth.getSession().then(({ data, error }) => {
      if (error) {
        state.authReady = true;
        showAccountView();
        setAccountStatus(`Session Supabase illisible : ${error.message}`, 'error');
        return;
      }
      handleAuthSession(data && data.session ? data.session : null);
    }, (error) => {
      state.authReady = true;
      showAccountView();
      setAccountStatus(`Session Supabase illisible : ${error.message}`, 'error');
    });
  }

  async function signInWithEmail() {
    const client = getSupabase();
    if (!client) {
      setAccountStatus('Supabase indisponible.', 'error');
      return;
    }
    const email = els.accountEmail.value.trim();
    const password = els.accountPassword.value;
    if (!email || !password) {
      setAccountStatus('Entre ton email et ton mot de passe.', 'error');
      return;
    }
    setAccountStatus('Connexion…');
    const { data, error } = await client.auth.signInWithPassword({ email, password });
    if (error) {
      setAccountStatus(authErrorMessage(error), 'error');
      return;
    }
    els.accountPassword.value = '';
    await handleAuthSession(data && data.session ? data.session : null);
  }

  async function signUpWithEmail() {
    const client = getSupabase();
    if (!client) {
      setAccountStatus('Supabase indisponible.', 'error');
      return;
    }
    const email = els.accountEmail.value.trim();
    const password = els.accountPassword.value;
    if (!email || !password) {
      setAccountStatus('Entre un email et un mot de passe.', 'error');
      return;
    }
    if (password.length < 6) {
      setAccountStatus('Le mot de passe doit contenir au moins 6 caractères.', 'error');
      return;
    }
    setAccountStatus('Création du compte…');
    const { data, error } = await client.auth.signUp({
      email,
      password,
      options: { emailRedirectTo: appRedirectUrl() },
    });
    if (error) {
      setAccountStatus(authErrorMessage(error), 'error');
      return;
    }
    els.accountPassword.value = '';
    if (data && data.session) {
      await handleAuthSession(data.session);
    } else {
      setAccountStatus('Compte créé. Vérifie ton email, puis connecte-toi.', 'ok');
    }
  }

  async function signInWithGoogle() {
    const client = getSupabase();
    if (!client) {
      setAccountStatus('Supabase indisponible.', 'error');
      return;
    }
    setAccountStatus('Redirection vers Google…');
    const { error } = await client.auth.signInWithOAuth({
      provider: 'google',
      options: { redirectTo: appRedirectUrl() },
    });
    if (error) setAccountStatus(authErrorMessage(error), 'error');
  }

  async function signOutSupabase() {
    const client = getSupabase();
    if (!client) return;
    await client.auth.signOut();
    await handleAuthSession(null);
  }

  function csvCell(value) {
    const text = value == null ? '' : String(value);
    return /[;"\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
  }

  // Exporte en CSV les cartes affichées (résultat de la recherche, des filtres et du tri).
  function exportCsv() {
    const cards = sortForDisplay(getFilteredCards());
    if (!cards.length) {
      toast('Aucune carte à exporter.', 'error');
      return;
    }

    const headers = [
      'Clan', 'Nom', 'Niveau', 'Puissance', 'Dégâts', 'Prix marché (Clintz)', 'Quantité',
      'Pouvoir', 'Bonus', 'Statut Tournoi', 'Statut EFC',
    ];
    const lines = [headers.join(';')];
    cards.forEach((card) => {
      lines.push([
        card.clan,
        card.nom,
        card.niveau,
        card.puissance,
        card.degats,
        card.prixMarket == null ? '' : card.prixMarket,
        card.quantite,
        card.pouvoir,
        card.bonus,
        (TOURNEY[effectiveStatus(card, 'statutTournoi')] || TOURNEY.autorisee).label,
        (EFC[effectiveStatus(card, 'statutEfc')] || EFC.autorisee).label,
      ].map(csvCell).join(';'));
    });

    // BOM UTF-8 et point-virgule : ouverture directe dans Excel français.
    const text = `\uFEFF${lines.join('\r\n')}\r\n`;
    downloadTextFile('resultats-recherche.csv', text, 'text/csv;charset=utf-8');
    toast(`${plural(cards.length, 'carte exportée', 'cartes exportées')} dans resultats-recherche.csv.`, 'success');
  }

  function resetQuantities() {
    const owned = state.cards.filter((card) => card.quantite > 0).length;
    if (!owned) {
      toast('Aucune quantité possédée à remettre à zéro.', 'info');
      return;
    }
    const question = `Remettre à zéro les quantités de ${plural(owned, 'carte possédée', 'cartes possédées')} ?`;
    if (!window.confirm(question)) return;
    state.cards.forEach((card) => { card.quantite = 0; });
    setDirty(true);
    render();
    toast('Toutes les quantités possédées ont été remises à zéro.', 'success');
  }

  /* ---------- Import depuis l'extension Firefox ---------- */

  function extensionQuantityMap() {
    const map = new Map();
    state.cards.forEach((card) => map.set(cardKey(card.clan, card.nom, card.niveau), card.quantite));
    return map;
  }

  function readLastExtensionImport() {
    try {
      const raw = window.localStorage.getItem(EXTENSION_LAST_KEY);
      if (!raw) return null;
      const data = JSON.parse(raw);
      return data && data.id && data.result ? data : null;
    } catch (_) {
      return null;
    }
  }

  function publishExtensionResult(result) {
    try {
      window.localStorage.setItem(EXTENSION_RESULT_KEY, JSON.stringify(result));
    } catch (_) {
      /* le pont de l'extension relit aussi l'évènement */
    }
    window.dispatchEvent(new Event('ur-extension-import-done'));
  }

  /**
   * Applique les cartes envoyées par l'extension.
   * - catalogue : upsert des caractéristiques, quantités inchangées, prix du marché gardé si non lu.
   * - prix      : met à jour seulement le prix du marché des cartes déjà au catalogue.
   * - ajouter   : ajoute les quantités lues aux quantités possédées, met à jour le prix si lu.
   * - remplacer : remet toutes les quantités à zéro, puis applique les quantités lues et le prix si lu.
   */
  function applyExtensionPayload(payload) {
    const mode = payload.mode;
    if (!['catalogue', 'prix', 'ajouter', 'remplacer'].includes(mode)) {
      throw new Error('mode d\'import inconnu');
    }

    const unique = new Map();
    payload.cards.forEach((raw) => {
      const card = normalizeCard(raw);
      if (card) unique.set(cardKey(card.clan, card.nom, card.niveau), card);
    });
    const cards = Array.from(unique.values());
    if (!cards.length) throw new Error('aucune carte lisible');
    const prixLus = cards.filter((card) => card.prixMarket !== null && card.prixMarket !== undefined).length;

    if (mode === 'prix') {
      const index = buildIndex();
      let prixMisAJour = 0;
      cards.forEach((card) => {
        if (card.prixMarket === null || card.prixMarket === undefined) return;
        const existing = index.get(cardKey(card.clan, card.nom, card.niveau));
        if (!existing) return;
        if (existing.prixMarket !== card.prixMarket) {
          existing.prixMarket = card.prixMarket;
          prixMisAJour += 1;
        }
      });
      sortCards();
      const changed = prixMisAJour > 0;
      if (changed) setDirty(true);
      render();
      let message = `Extension : ${plural(prixLus, 'prix lu', 'prix lus')}. Catalogue : ${plural(prixMisAJour, 'prix mis à jour', 'prix mis à jour')}.`;
      if (!prixLus) message += ' Prix du marché non mis à jour (aucun prix lu).';
      toast(message, changed ? 'success' : 'info', 9000);
      return {
        id: payload.id,
        ok: true,
        mode,
        message,
        stats: {
          lues: cards.length,
          prixLus,
          prixMisAJour,
        },
      };
    }

    const before = extensionQuantityMap();
    const beforeKeys = new Set(before.keys());
    let creees = 0;
    let misesAJour = 0;
    let quantitesModifiees = 0;
    let cartesAjoutees = 0;
    let cartesRetirees = 0;
    let exemplairesAjoutes = 0;

    if (mode === 'catalogue') {
      const result = applyImport('master', 'set', cards);
      creees = result.creees;
      misesAJour = result.misesAJour;
    } else {
      if (mode === 'remplacer') {
        state.cards.forEach((card) => { card.quantite = 0; });
      }
      applyImport('inventaire', mode === 'ajouter' ? 'add' : 'set', cards);
      state.cards.forEach((card) => {
        if (!beforeKeys.has(cardKey(card.clan, card.nom, card.niveau))) creees += 1;
      });
      const after = extensionQuantityMap();
      const keys = new Set([...before.keys(), ...after.keys()]);
      keys.forEach((key) => {
        const b = before.get(key) || 0;
        const a = after.get(key) || 0;
        if (a === b) return;
        quantitesModifiees += 1;
        if (a > b) {
          if (b === 0) cartesAjoutees += 1;
          exemplairesAjoutes += a - b;
        } else if (a === 0) {
          cartesRetirees += 1;
        }
      });
    }

    sortCards();
    refreshClanOptions();
    const changed = mode === 'catalogue'
      ? creees + misesAJour > 0
      : quantitesModifiees > 0 || creees > 0;
    if (changed) setDirty(true);
    render();

    const lues = plural(cards.length, 'carte lue', 'cartes lues');
    let message;
    if (mode === 'catalogue') {
      message = `Extension : ${lues}. Catalogue : ${plural(creees, 'carte créée', 'cartes créées')}, ${plural(misesAJour, 'carte mise à jour', 'cartes mises à jour')}.`;
    } else if (mode === 'ajouter') {
      message = quantitesModifiees
        ? `Extension : ${lues}. Collection possédée : ${plural(cartesAjoutees, 'carte ajoutée', 'cartes ajoutées')} (+${formatInt(exemplairesAjoutes)} ${exemplairesAjoutes > 1 ? 'exemplaires' : 'exemplaire'}), ${plural(quantitesModifiees, 'quantité modifiée', 'quantités modifiées')}.`
        : `Extension : ${lues}. Aucune quantité possédée modifiée.`;
    } else {
      const ownedAfter = state.cards.filter((card) => card.quantite > 0).length;
      message = `Extension : ${lues}. Collection possédée remplacée : ${plural(ownedAfter, 'carte possédée', 'cartes possédées')}, ${plural(cartesAjoutees, 'carte ajoutée', 'cartes ajoutées')}, ${plural(cartesRetirees, 'carte retirée', 'cartes retirées')}.`;
    }
    if (!prixLus && (mode === 'catalogue' || mode === 'remplacer')) {
      message += ' Prix du marché non mis à jour (aucun prix lu).';
    }
    toast(message, changed ? 'success' : 'info', 9000);

    return {
      id: payload.id,
      ok: true,
      mode,
      message,
      stats: {
        lues: cards.length,
        creees,
        misesAJour,
        quantitesModifiees,
        cartesAjoutees,
        cartesRetirees,
        exemplairesAjoutes,
        prixLus,
      },
    };
  }

  function handleExtensionImport() {
    let raw = null;
    try {
      raw = window.localStorage.getItem(EXTENSION_PAYLOAD_KEY);
      window.localStorage.removeItem(EXTENSION_PAYLOAD_KEY);
    } catch (_) {
      /* stockage local indisponible */
    }
    if (!raw) return;

    let payload = null;
    try {
      payload = JSON.parse(raw);
    } catch (_) {
      publishExtensionResult({ id: null, ok: false, message: "Données de l'extension illisibles.", stats: null });
      return;
    }

    const id = payload && typeof payload.id === 'string' ? payload.id : null;
    if (!id || !Array.isArray(payload.cards)) {
      publishExtensionResult({ id, ok: false, message: "Données de l'extension incomplètes.", stats: null });
      return;
    }

    const previous = readLastExtensionImport();
    if (previous && previous.id === id) {
      publishExtensionResult(previous.result);
      return;
    }

    try {
      const result = applyExtensionPayload(payload);
      try {
        window.localStorage.setItem(EXTENSION_LAST_KEY, JSON.stringify({ id, result }));
      } catch (_) {
        /* l'idempotence reste assurée pour la session en cours */
      }
      publishExtensionResult(result);
    } catch (error) {
      publishExtensionResult({
        id,
        ok: false,
        message: `Import de l'extension impossible : ${error.message}`,
        stats: null,
      });
    }
  }

  async function reloadFromServer(initial = false) {
    try {
      const response = await window.fetch('collection.json', { cache: 'no-store' });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const data = await response.json();
      if (!data || !Array.isArray(data.cards)) throw new Error('liste « cards » absente');

      state.fileHandle = null;
      setCards(data.cards);
      state.dirty = false;
      try {
        window.localStorage.removeItem(STORAGE_KEY);
      } catch (_) {
        /* ignoré */
      }
      updateStatus();
      refreshClanOptions();
      render();
      if (!initial) toast(`collection.json rechargé : ${plural(state.cards.length, 'carte')}.`, 'success');
      return true;
    } catch (error) {
      if (initial) {
        setCards([]);
        state.dirty = false;
        if (els && els.status) {
          els.status.dataset.state = 'error';
          els.statusText.textContent = 'collection.json non chargé';
        }
        refreshClanOptions();
        render();
        toast("Impossible de charger collection.json. Servez le dossier via un serveur local ou utilisez « Ouvrir une sauvegarde .json ».", 'error', 6500);
      } else {
        toast(`Impossible de charger collection.json : ${error.message}`, 'error', 5000);
      }
      return false;
    }
  }

  async function openBackup() {
    const file = els.backupInput.files && els.backupInput.files[0];
    els.backupInput.value = '';
    if (!file) return;
    try {
      const data = JSON.parse(await file.text());
      if (!data || !Array.isArray(data.cards)) throw new Error('liste « cards » introuvable');
      state.fileHandle = null;
      setCards(data.cards);
      refreshClanOptions();
      setDirty(true);
      render();
      toast(`Sauvegarde « ${file.name} » chargée : ${plural(state.cards.length, 'carte')}.`, 'success');
    } catch (error) {
      toast(`Fichier de sauvegarde invalide : ${error.message}`, 'error', 5000);
    }
  }

  /* ---------- Interface : notifications, filtres, rendu ---------- */

  function toast(message, type = 'info', duration = 3800) {
    if (!els || !els.toast) return;
    els.toast.textContent = message;
    els.toast.className = `toast show ${type}`;
    window.clearTimeout(toastTimer);
    toastTimer = window.setTimeout(() => {
      els.toast.className = 'toast';
    }, duration);
  }

  function closeClanPanel() {
    if (!els || !els.clanPanel || els.clanPanel.hidden) return;
    els.clanPanel.hidden = true;
    els.clanBtn.setAttribute('aria-expanded', 'false');
  }

  function updateClanLabel() {
    const selected = Array.from(state.filters.clans);
    if (!selected.length) {
      els.clanBtnLabel.textContent = 'Tous les clans';
      els.clanBtn.title = 'Tous les clans';
    } else if (selected.length === 1) {
      els.clanBtnLabel.textContent = selected[0];
      els.clanBtn.title = selected[0];
    } else {
      els.clanBtnLabel.textContent = `${selected.length} clans sélectionnés`;
      els.clanBtn.title = selected.join(', ');
    }
  }

  function refreshClanOptions() {
    if (!els || !els.clanOptions) return;
    const counts = new Map();
    state.cards.forEach((card) => counts.set(card.clan, (counts.get(card.clan) || 0) + 1));
    const clans = Array.from(counts.keys()).sort(collatorText.compare);

    Array.from(state.filters.clans).forEach((clan) => {
      if (!counts.has(clan)) state.filters.clans.delete(clan);
    });

    if (!clans.length) {
      els.clanOptions.innerHTML = '<p class="ms-empty">Aucun clan disponible</p>';
    } else {
      els.clanOptions.innerHTML = clans.map((clan) => `
        <label class="ms-option">
          <input type="checkbox" value="${esc(clan)}"${state.filters.clans.has(clan) ? ' checked' : ''}>
          <span class="ms-name">${esc(clan)}</span>
          <span class="ms-count">${formatInt(counts.get(clan))}</span>
        </label>`).join('');
    }
    updateClanLabel();
    refreshRanges();
  }

  function rangeEls(key) {
    return {
      field: $(`range-${key}`),
      min: $(`range-${key}-min`),
      max: $(`range-${key}-max`),
      minValue: $(`range-${key}-min-value`),
      maxValue: $(`range-${key}-max-value`),
    };
  }

  // Échelle du curseur : 1–5 pour le Niveau ; valeurs observées pour Puissance et Dégâts.
  function rangeScale(key) {
    const cfg = RANGE_CONFIG[key];
    if (cfg.fixed) return { min: cfg.floor, max: cfg.ceiling };
    const values = state.cards.map((card) => Number(card[cfg.field]) || 0);
    if (!values.length) return { min: cfg.floor, max: cfg.ceiling };
    const min = Math.min(...values);
    const max = Math.max(...values);
    if (min === max) return { min: cfg.floor, max: cfg.ceiling };
    return { min, max };
  }

  function updateRangeUi(key) {
    const rEls = rangeEls(key);
    if (!rEls.min || !rEls.max) return;
    const scaleMin = Number(rEls.min.min);
    const scaleMax = Number(rEls.max.max);
    const range = state.ranges[key];
    rEls.min.value = String(range.min);
    rEls.max.value = String(range.max);
    rEls.minValue.textContent = formatInt(range.min);
    rEls.maxValue.textContent = formatInt(range.max);
    const span = scaleMax - scaleMin;
    const from = span > 0 ? (range.min - scaleMin) / span : 0;
    const to = span > 0 ? (range.max - scaleMin) / span : 1;
    if (rEls.field) {
      rEls.field.style.setProperty('--from', from.toFixed(4));
      rEls.field.style.setProperty('--to', to.toFixed(4));
    }
  }

  function refreshRanges() {
    Object.keys(RANGE_CONFIG).forEach((key) => {
      const rEls = rangeEls(key);
      if (!rEls.min || !rEls.max) return;
      const oldMin = Number(rEls.min.min);
      const oldMax = Number(rEls.max.max);
      const scale = rangeScale(key);
      const range = state.ranges[key];
      const wasFull = range.min <= oldMin && range.max >= oldMax;
      if (wasFull) {
        range.min = scale.min;
        range.max = scale.max;
      } else {
        range.min = Math.min(Math.max(range.min, scale.min), scale.max);
        range.max = Math.min(Math.max(range.max, scale.min), scale.max);
      }
      rEls.min.min = String(scale.min);
      rEls.min.max = String(scale.max);
      rEls.max.min = String(scale.min);
      rEls.max.max = String(scale.max);
      updateRangeUi(key);
    });
  }

  function resetRanges() {
    Object.keys(RANGE_CONFIG).forEach((key) => {
      const rEls = rangeEls(key);
      if (!rEls.min || !rEls.max) return;
      state.ranges[key].min = Number(rEls.min.min);
      state.ranges[key].max = Number(rEls.max.max);
      updateRangeUi(key);
    });
  }

  function resetFilters() {
    state.filters.search = '';
    state.filters.clans.clear();
    state.filters.collection = 'all';
    state.filters.tourney = 'all';
    state.filters.efc = 'all';
    state.filters.maxLevelOnly = false;

    els.searchInput.value = '';
    els.collectionFilter.value = 'all';
    els.tourneyFilter.value = 'all';
    els.efcFilter.value = 'all';
    els.maxLevelFilter.checked = false;
    resetRanges();
    els.clanOptions.querySelectorAll('input[type="checkbox"]').forEach((cb) => { cb.checked = false; });
    updateClanLabel();
    render();
  }

  function getFilteredCards() {
    const filters = state.filters;
    const ranges = state.ranges;
    const search = loose(filters.search);

    const searchTokens = search ? search.split(' ').filter(Boolean) : [];
    const maxMap = maxLevelsMap();
    const checkMaxLevel = filters.maxLevelOnly;

    return state.cards.filter((card) => {
      if (searchTokens.length) {
        const haystack = searchHaystack(card);
        if (!searchTokens.every((token) => haystack.includes(token))) return false;
      }
      if (filters.clans.size && !filters.clans.has(card.clan)) return false;
      if (filters.collection === 'owned' && card.quantite < 1) return false;
      if (filters.collection === 'missing' && card.quantite !== 0) return false;
      if (filters.collection === 'dupe' && card.quantite < 2) return false;
      if (filters.tourney !== 'all' && effectiveStatus(card, 'statutTournoi') !== filters.tourney) return false;
      if (filters.efc !== 'all' && effectiveStatus(card, 'statutEfc') !== filters.efc) return false;
      if (checkMaxLevel) {
        const maxLevel = maxMap.get(characterKey(card)) || card.niveau;
        if (card.niveau < maxLevel) return false;
      }
      if (Number(card.niveau) < ranges.niveau.min || Number(card.niveau) > ranges.niveau.max) return false;
      if (Number(card.puissance) < ranges.puissance.min || Number(card.puissance) > ranges.puissance.max) return false;
      if (Number(card.degats) < ranges.degats.min || Number(card.degats) > ranges.degats.max) return false;
      return true;
    });
  }

  function maxLevelsMap() {
    if (!maxLevelsCache) {
      const map = new Map();
      state.cards.forEach((card) => {
        const key = characterKey(card);
        const level = Number(card.niveau) || 0;
        if (!(map.get(key) >= level)) map.set(key, level);
      });
      maxLevelsCache = map;
    }
    return maxLevelsCache;
  }

  function maxLevelOf(card) {
    return maxLevelsMap().get(characterKey(card)) || card.niveau;
  }

  // « Interdite max » ne s'applique qu'à la carte au niveau le plus haut du personnage.
  // Aux niveaux inférieurs, la carte est autorisée.
  function effectiveStatus(card, field) {
    const value = card[field];
    if (value === 'interdite_max' && card.niveau < maxLevelOf(card)) return 'autorisee';
    return value;
  }

  function starsHtml(card, maxLevel) {
    const max = Math.max(maxLevel || card.niveau, card.niveau, 1);
    let out = '';
    for (let i = 1; i <= max; i += 1) {
      out += `<span class="star${i <= card.niveau ? ' on' : ''}" aria-hidden="true">★</span>`;
    }
    return `<span class="stars" title="Niveau ${card.niveau} / ${max}" aria-label="Niveau ${card.niveau} sur ${max}">${out}</span>`;
  }

  function badgeHtml(map, value) {
    const info = map[value] || map.autorisee;
    return `<span class="badge ${info.cls}" title="${esc(info.title)}">${esc(info.label)}</span>`;
  }

  function qtyHtml(q) {
    if (q <= 0) return '<span class="qty qty-missing" title="Carte manquante">Manquante</span>';
    if (q === 1) return '<span class="qty qty-owned" title="1 exemplaire possédé">×1</span>';
    const title = `${formatInt(q)} exemplaires possédés (en double)`;
    return `<span class="qty qty-dupe" title="${esc(title)}">×${formatInt(q)}</span>`;
  }

  function mediaHtml(card) {
    const pic = safeUrl(card.image);
    return pic
      ? `<img src="${esc(pic)}" alt="" loading="lazy" referrerpolicy="no-referrer">`
      : '<span>UR</span>';
  }

  function clanHtml(card) {
    const clanPic = safeUrl(card.imageClan);
    const icon = clanPic
      ? `<img class="clan-icon" src="${esc(clanPic)}" alt="" loading="lazy" referrerpolicy="no-referrer">`
      : '';
    return `${icon}<span>${esc(card.clan)}</span>`;
  }

  function priceHtml(card) {
    if (card.prixMarket == null) return '<span class="price price-none">Non coté</span>';
    const title = `${formatInt(card.prixMarket)} Clintz`;
    return `<span class="price" title="${esc(title)}">${esc(formatClintz(card.prixMarket))} <small>Clintz</small></span>`;
  }

  function statsHtml(card) {
    return `<div class="stats-cell">
      <span class="stat" title="Puissance">PUI <b>${esc(card.puissance)}</b></span>
      <span class="stat" title="Dégâts">DÉG <b>${esc(card.degats)}</b></span>
    </div>`;
  }

  // Retire le mot de tête (« Pouvoir … », « Bonus … ») : l'étiquette le porte déjà.
  function abilityText(text, word) {
    const clean = String(text || '').trim();
    if (!clean) return '—';
    return clean.replace(new RegExp(`^${word}\\s+`, 'i'), '');
  }

  // Pouvoir et bonus ont la même présentation : une étiquette + le texte.
  function abilitiesHtml(card) {
    return `<div class="abilities">
      <div class="ability-line">
        <span class="ability-tag">Pouvoir</span>
        <span class="ability-text">${esc(abilityText(card.pouvoir, 'pouvoir'))}</span>
      </div>
      <div class="ability-line">
        <span class="ability-tag">Bonus</span>
        <span class="ability-text">${esc(abilityText(card.bonus, 'bonus'))}</span>
      </div>
    </div>`;
  }

  function renderRows(cards, maxMap) {
    return cards.map((card) => {
      const maxLevel = maxMap.get(characterKey(card)) || card.niveau;
      return `<tr>
        <td>
          <div class="card-cell">
            <div class="thumb${safeUrl(card.image) ? '' : ' thumb-empty'}">${mediaHtml(card)}</div>
            <div class="clan-cell">${clanHtml(card)}</div>
          </div>
        </td>
        <td>
          <div class="name-cell">
            <span class="char-name">${esc(card.nom)}</span>
            ${starsHtml(card, maxLevel)}
          </div>
        </td>
        <td>${statsHtml(card)}</td>
        <td>${priceHtml(card)}</td>
        <td>${qtyHtml(card.quantite)}</td>
        <td>${badgeHtml(TOURNEY, effectiveStatus(card, 'statutTournoi'))}</td>
        <td>${badgeHtml(EFC, effectiveStatus(card, 'statutEfc'))}</td>
        <td>${abilitiesHtml(card)}</td>
      </tr>`;
    }).join('');
  }

  function gridFieldHtml(label, valueHtml) {
    return `<div class="tile-field"><dt>${label}</dt><dd>${valueHtml}</dd></div>`;
  }

  // Vue grille : une carte par tuile, avec le détail présenté en champs étiquetés.
  function renderGrid(cards, maxMap) {
    return cards.map((card) => {
      const maxLevel = maxMap.get(characterKey(card)) || card.niveau;
      return `<article class="tile${card.quantite <= 0 ? ' tile-missing' : ''}">
        <div class="tile-head">
          <div class="thumb${safeUrl(card.image) ? '' : ' thumb-empty'}">${mediaHtml(card)}</div>
          <span class="clan-cell">${clanHtml(card)}</span>
        </div>
        <dl class="tile-fields">
          ${gridFieldHtml('Personnage', `<div class="name-cell"><span class="char-name">${esc(card.nom)}</span>${starsHtml(card, maxLevel)}</div>`)}
          ${gridFieldHtml('PUI / DÉG', statsHtml(card))}
          ${gridFieldHtml('Prix', priceHtml(card))}
          ${gridFieldHtml('Quantité', qtyHtml(card.quantite))}
          ${gridFieldHtml('Tournoi', badgeHtml(TOURNEY, effectiveStatus(card, 'statutTournoi')))}
          ${gridFieldHtml('EFC', badgeHtml(EFC, effectiveStatus(card, 'statutEfc')))}
          ${gridFieldHtml('Pouvoir &amp; Bonus', abilitiesHtml(card))}
        </dl>
      </article>`;
    }).join('');
  }

  function renderKpis() {
    const total = state.cards.length;
    let owned = 0;
    let copies = 0;
    let value = 0;
    const allChars = new Set();
    const ownedChars = new Set();
    state.cards.forEach((card) => {
      const key = characterKey(card);
      allChars.add(key);
      copies += card.quantite;
      value += (card.prixMarket || 0) * card.quantite;
      if (card.quantite >= 1) {
        owned += 1;
        ownedChars.add(key);
      }
    });
    const pct = total ? (owned / total) * 100 : 0;
    // Personnages distincts : une carte possédée suffit, le niveau ne compte pas.
    const totalChars = allChars.size;
    const ownedCharCount = ownedChars.size;
    const charPct = totalChars ? (ownedCharCount / totalChars) * 100 : 0;

    els.kpiTotal.textContent = formatInt(total);
    els.kpiCompletion.textContent = formatPct(pct);
    els.kpiCompletionSub.textContent = `${formatInt(owned)} / ${formatInt(total)} cartes possédées`;
    els.kpiProgress.style.width = `${Math.max(0, Math.min(100, pct))}%`;
    els.kpiCharSub.textContent = `${formatInt(ownedCharCount)} / ${formatInt(totalChars)} personnages possédés · ${formatPct(charPct)}`;
    els.kpiCharProgress.style.width = `${Math.max(0, Math.min(100, charPct))}%`;
    els.kpiValue.innerHTML = `${esc(formatClintz(value))} <small>Clintz</small>`;
    els.kpiValueSub.textContent = `${formatInt(value)} Clintz · ${plural(copies, 'exemplaire possédé', 'exemplaires possédés')}`;
  }

  // Rendu par lots : avec une grosse base, seules les premières cartes sont créées dans la page.
  // Le bouton « Afficher plus de cartes » ajoute le lot suivant.
  const RENDER_CHUNK = 100;
  const rendered = { cards: [], shown: 0 };

  function updateShowMore() {
    if (!els.showMoreBtn) return;
    const remaining = rendered.cards.length - rendered.shown;
    if (remaining > 0) {
      els.showMoreBtn.hidden = false;
      els.showMoreBtn.textContent = `Afficher plus de cartes (${plural(remaining, 'restante', 'restantes')})`;
    } else {
      els.showMoreBtn.hidden = true;
    }
  }

  function clearRendered() {
    rendered.cards = [];
    rendered.shown = 0;
    els.cardsBody.innerHTML = '';
    els.gridView.innerHTML = '';
    updateShowMore();
  }

  function renderFirstChunk() {
    const slice = rendered.cards.slice(0, rendered.shown);
    const maxMap = maxLevelsMap();
    if (state.view === 'grid') els.gridView.innerHTML = renderGrid(slice, maxMap);
    else els.cardsBody.innerHTML = renderRows(slice, maxMap);
    updateShowMore();
  }

  function showMoreCards() {
    const next = rendered.cards.slice(rendered.shown, rendered.shown + RENDER_CHUNK);
    if (!next.length) return;
    rendered.shown += next.length;
    const maxMap = maxLevelsMap();
    if (state.view === 'grid') els.gridView.insertAdjacentHTML('beforeend', renderGrid(next, maxMap));
    else els.cardsBody.insertAdjacentHTML('beforeend', renderRows(next, maxMap));
    updateShowMore();
  }

  function render() {
    if (!els) return;
    renderKpis();

    const cards = sortForDisplay(getFilteredCards());
    const total = state.cards.length;

    els.resultCount.textContent = total
      ? `${plural(cards.length, 'carte affichée', 'cartes affichées')} sur ${formatInt(total)}`
      : '';
    els.viewTableBtn.setAttribute('aria-pressed', String(state.view === 'table'));
    els.viewGridBtn.setAttribute('aria-pressed', String(state.view === 'grid'));

    if (!total) {
      els.tableView.hidden = true;
      els.gridView.hidden = true;
      clearRendered();
      els.emptyTitle.textContent = 'Aucune carte enregistrée';
      els.emptyText.textContent = "Importez un fichier HTML en mode « Catalogue maître » pour créer le catalogue, ou ouvrez une sauvegarde collection.json.";
      els.emptyState.hidden = false;
      return;
    }

    if (!cards.length) {
      els.tableView.hidden = true;
      els.gridView.hidden = true;
      clearRendered();
      els.emptyTitle.textContent = 'Aucun résultat';
      els.emptyText.textContent = 'Aucune carte ne correspond aux filtres sélectionnés.';
      els.emptyState.hidden = false;
      return;
    }

    els.emptyState.hidden = true;
    els.tableView.hidden = state.view === 'grid';
    els.gridView.hidden = state.view !== 'grid';
    rendered.cards = cards;
    rendered.shown = Math.min(cards.length, RENDER_CHUNK);
    renderFirstChunk();
  }

  function setView(view) {
    state.view = view === 'grid' ? 'grid' : 'table';
    try {
      window.localStorage.setItem(VIEW_KEY, state.view);
    } catch (_) {
      /* ignoré */
    }
    render();
  }

  /* ---------- Import de fichiers HTML ---------- */

  function addPendingFiles(files) {
    const incoming = Array.from(files || []);
    incoming.forEach((file) => {
      const duplicate = state.pendingFiles.some((p) => p.name === file.name && p.size === file.size && p.lastModified === file.lastModified);
      if (!duplicate) state.pendingFiles.push(file);
    });
    renderPendingFiles();
  }

  function renderPendingFiles() {
    if (!els || !els.pending) return;
    if (!state.pendingFiles.length) {
      els.pending.hidden = true;
      els.pending.innerHTML = '';
      return;
    }
    els.pending.hidden = false;
    els.pending.innerHTML = state.pendingFiles.map((file, index) => `
      <span class="file-chip">
        <span>${esc(file.name)}</span>
        <button type="button" data-remove="${index}" aria-label="Retirer ${esc(file.name)}" title="Retirer">×</button>
      </span>`).join('');
  }

  function renderReport(report) {
    const totals = report.totals;
    const items = report.files.map((file) => {
      const parts = [`${formatInt(file.total)} ${file.total > 1 ? 'cartes lues' : 'carte lue'}`];
      if (file.ignorees) parts.push(plural(file.ignorees, 'ignorée', 'ignorées'));
      if (file.creees) parts.push(plural(file.creees, 'créée', 'créées'));
      if (file.misesAJour) parts.push(plural(file.misesAJour, 'mise à jour', 'mises à jour'));
      if (report.mode === 'inventaire' && file.quantitesModifiees) {
        parts.push(plural(file.quantitesModifiees, 'quantité modifiée', 'quantités modifiées'));
      }
      return `<li><strong>${esc(file.name)}</strong> : ${esc(parts.join(' · '))}</li>`;
    }).join('');

    const chips = [];
    chips.push(`<span class="report-chip chip-created">${plural(totals.creees, 'nouvelle carte créée', 'nouvelles cartes créées')}</span>`);
    chips.push(`<span class="report-chip chip-updated">${plural(totals.misesAJour, 'carte mise à jour', 'cartes mises à jour')}</span>`);
    if (report.mode === 'inventaire') {
      const copies = totals.exemplairesAjoutes
        ? ` (+${formatInt(totals.exemplairesAjoutes)} ${totals.exemplairesAjoutes > 1 ? 'exemplaires' : 'exemplaire'})`
        : '';
      chips.push(`<span class="report-chip chip-added">${plural(totals.cartesAjoutees, 'carte ajoutée à la collection', 'cartes ajoutées à la collection')}${copies}</span>`);
    }

    const errors = report.errors.length
      ? `<ul class="report-errors" role="alert">${report.errors.map((message) => `<li>${esc(message)}</li>`).join('')}</ul>`
      : '';

    els.report.innerHTML = `
      <h3>Rapport d'importation — ${report.mode === 'master' ? 'Catalogue maître' : 'Collection du joueur'}</h3>
      ${items ? `<ul class="report-files">${items}</ul>` : ''}
      ${report.files.length ? `<div class="report-summary">${chips.join('')}</div>` : ''}
      ${errors}`;
    els.report.hidden = false;
  }

  async function runImport() {
    if (!state.pendingFiles.length) {
      toast('Sélectionnez au moins un fichier HTML à importer.', 'error');
      return;
    }

    const files = state.pendingFiles.slice();
    const mode = state.mode;
    const strategy = state.inventoryStrategy;

    els.importBtn.disabled = true;
    els.importBtn.textContent = 'Analyse en cours…';

    const report = {
      mode,
      strategy,
      files: [],
      errors: [],
      totals: {
        lues: 0,
        creees: 0,
        misesAJour: 0,
        quantitesModifiees: 0,
        cartesAjoutees: 0,
        exemplairesAjoutes: 0,
      },
    };
    let changed = false;

    try {
      for (const file of files) {
        let html;
        try {
          html = await file.text();
        } catch (_) {
          report.errors.push(`« ${file.name} » : lecture impossible.`);
          continue;
        }

        let parsed;
        try {
          parsed = parseHtmlCards(html);
        } catch (_) {
          parsed = { cards: [], total: 0, ignored: 0 };
        }

        if (!parsed.total) {
          report.errors.push(`« ${file.name} » : Aucune carte détectée dans le fichier HTML.`);
          continue;
        }

        const result = applyImport(mode, strategy, parsed.cards);
        report.files.push({ name: file.name, total: parsed.total, ignorees: parsed.ignored, ...result });
        Object.keys(report.totals).forEach((key) => {
          report.totals[key] += result[key] || 0;
        });
        if (result.creees + result.misesAJour > 0) changed = true;
      }
    } finally {
      els.importBtn.disabled = false;
      els.importBtn.textContent = 'Analyser et importer';
    }

    state.pendingFiles = [];
    renderPendingFiles();

    if (changed) {
      sortCards();
      refreshClanOptions();
      setDirty(true);
      render();
    }

    renderReport(report);

    const totals = report.totals;
    if (report.files.length && !report.errors.length) {
      const summary = mode === 'master'
        ? `${plural(totals.misesAJour, 'carte mise à jour', 'cartes mises à jour')}, ${plural(totals.creees, 'nouvelle carte créée', 'nouvelles cartes créées')}`
        : `${plural(totals.cartesAjoutees, 'carte ajoutée à la collection', 'cartes ajoutées à la collection')}, ${plural(totals.creees, 'nouvelle carte créée', 'nouvelles cartes créées')}`;
      toast(`Import terminé : ${summary}.`, 'success', 5000);
    } else if (report.files.length && report.errors.length) {
      toast('Import partiel : certains fichiers ont été rejetés.', 'error', 5000);
    } else {
      toast('Aucune carte importée. Vérifiez les fichiers HTML.', 'error', 5000);
    }
  }

  /* ---------- Liaison des évènements ---------- */

  function bindEvents() {
    // Panneaux pliables (repliés par défaut dans le HTML)
    document.querySelectorAll('[data-panel-toggle]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const body = document.getElementById(btn.getAttribute('aria-controls'));
        if (!body) return;
        const willOpen = body.hidden;
        body.hidden = !willOpen;
        btn.setAttribute('aria-expanded', String(willOpen));
      });
    });

    // Mode d'injection
    document.querySelectorAll('input[name="import-mode"]').forEach((input) => {
      input.addEventListener('change', () => {
        if (!input.checked) return;
        state.mode = input.value;
        els.inventoryOptions.hidden = state.mode !== 'inventaire';
      });
    });
    document.querySelectorAll('input[name="inventory-strategy"]').forEach((input) => {
      input.addEventListener('change', () => {
        if (input.checked) state.inventoryStrategy = input.value;
      });
    });

    // Fichiers HTML : le clic est géré nativement par le <label for="html-input">.
    // Ici on ajoute le clavier et le glisser-déposer.
    els.dropzone.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        els.htmlInput.click();
      }
    });
    els.htmlInput.addEventListener('change', () => {
      addPendingFiles(els.htmlInput.files);
      els.htmlInput.value = '';
    });
    ['dragenter', 'dragover'].forEach((name) => {
      els.dropzone.addEventListener(name, (event) => {
        event.preventDefault();
        event.stopPropagation();
        els.dropzone.classList.add('is-dragover');
      });
    });
    ['dragleave', 'dragend'].forEach((name) => {
      els.dropzone.addEventListener(name, (event) => {
        event.preventDefault();
        els.dropzone.classList.remove('is-dragover');
      });
    });
    els.dropzone.addEventListener('drop', (event) => {
      event.preventDefault();
      event.stopPropagation();
      els.dropzone.classList.remove('is-dragover');
      if (event.dataTransfer && event.dataTransfer.files) addPendingFiles(event.dataTransfer.files);
    });
    ['dragover', 'drop'].forEach((name) => {
      window.addEventListener(name, (event) => event.preventDefault());
    });
    els.pending.addEventListener('click', (event) => {
      const btn = event.target.closest('button[data-remove]');
      if (!btn) return;
      const index = Number(btn.dataset.remove);
      if (Number.isInteger(index)) {
        state.pendingFiles.splice(index, 1);
        renderPendingFiles();
      }
    });
    els.importBtn.addEventListener('click', runImport);

    // Compte Supabase
    if (els.accountForm) {
      els.accountForm.addEventListener('submit', (event) => {
        event.preventDefault();
        signInWithEmail();
      });
      els.accountSignupBtn.addEventListener('click', signUpWithEmail);
      els.accountGoogleBtn.addEventListener('click', signInWithGoogle);
      els.accountSaveBtn.addEventListener('click', () => { saveToSupabaseNow(); });
      els.accountLogoutBtn.addEventListener('click', signOutSupabase);
    }

    // Sauvegarde
    els.saveBtn.addEventListener('click', saveCollection);
    // Le clic sur le <label for="backup-input"> est géré nativement par le navigateur.
    els.openBackupBtn.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        els.backupInput.click();
      }
    });
    els.backupInput.addEventListener('change', openBackup);
    els.reloadBtn.addEventListener('click', () => reloadFromServer(false));
    els.exportCsvBtn.addEventListener('click', exportCsv);
    els.resetQtyBtn.addEventListener('click', resetQuantities);
    if (els.showMoreBtn) els.showMoreBtn.addEventListener('click', showMoreCards);

    // Filtres simples
    els.searchInput.addEventListener('input', () => {
      state.filters.search = els.searchInput.value;
      render();
    });
    els.collectionFilter.addEventListener('change', () => {
      state.filters.collection = els.collectionFilter.value;
      render();
    });
    els.tourneyFilter.addEventListener('change', () => {
      state.filters.tourney = els.tourneyFilter.value;
      render();
    });
    els.efcFilter.addEventListener('change', () => {
      state.filters.efc = els.efcFilter.value;
      render();
    });
    els.maxLevelFilter.addEventListener('change', () => {
      state.filters.maxLevelOnly = els.maxLevelFilter.checked;
      render();
    });
    els.resetFiltersBtn.addEventListener('click', resetFilters);

    // Tri des cartes affichées
    els.sortField.addEventListener('change', () => {
      state.sort.field = SORT_FIELDS[els.sortField.value] ? els.sortField.value : 'clan';
      render();
    });
    els.sortDir.addEventListener('change', () => {
      state.sort.dir = els.sortDir.value === 'desc' ? 'desc' : 'asc';
      render();
    });

    // Curseurs à bornes (Niveau, Puissance, Dégâts) : un curseur pousse l'autre s'il le dépasse.
    Object.keys(RANGE_CONFIG).forEach((key) => {
      const rEls = rangeEls(key);
      if (!rEls.min || !rEls.max) return;
      const handle = (which) => () => {
        let min = Number(rEls.min.value);
        let max = Number(rEls.max.value);
        if (min > max) {
          if (which === 'min') max = min;
          else min = max;
        }
        state.ranges[key].min = min;
        state.ranges[key].max = max;
        updateRangeUi(key);
        render();
      };
      rEls.min.addEventListener('input', handle('min'));
      rEls.max.addEventListener('input', handle('max'));
    });

    // Multiselect des clans
    els.clanBtn.addEventListener('click', (event) => {
      event.stopPropagation();
      const willOpen = els.clanPanel.hidden;
      els.clanPanel.hidden = !willOpen;
      els.clanBtn.setAttribute('aria-expanded', String(willOpen));
    });
    els.clanPanel.addEventListener('click', (event) => {
      event.stopPropagation();
      const actionBtn = event.target.closest('button[data-action]');
      if (!actionBtn) return;
      const checkAll = actionBtn.dataset.action === 'all';
      els.clanOptions.querySelectorAll('input[type="checkbox"]').forEach((cb) => {
        cb.checked = checkAll;
        if (checkAll) state.filters.clans.add(cb.value);
        else state.filters.clans.delete(cb.value);
      });
      updateClanLabel();
      render();
    });
    els.clanOptions.addEventListener('change', (event) => {
      const cb = event.target.closest('input[type="checkbox"]');
      if (!cb) return;
      if (cb.checked) state.filters.clans.add(cb.value);
      else state.filters.clans.delete(cb.value);
      updateClanLabel();
      render();
    });
    document.addEventListener('click', closeClanPanel);
    document.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') closeClanPanel();
    });

    // Changement de vue
    els.viewTableBtn.addEventListener('click', () => setView('table'));
    els.viewGridBtn.addEventListener('click', () => setView('grid'));

    // Images distantes indisponibles
    [els.cardsBody, els.gridView].forEach((container) => {
      container.addEventListener('error', (event) => {
        if (event.target && event.target.tagName === 'IMG') event.target.classList.add('img-error');
      }, true);
    });

    // Aide de sauvegarde selon les capacités du navigateur
    els.saveHint.textContent = typeof window.showSaveFilePicker === 'function'
      ? "« Enregistrer » écrit directement dans le fichier collection.json que vous choisissez. Les modifications sont aussi conservées dans ce navigateur."
      : "Votre navigateur ne permet pas d'écrire un fichier local : « Enregistrer » télécharge collection.json, à replacer dans le projet. Les modifications sont aussi conservées dans ce navigateur.";
  }

  /* ---------- Démarrage ---------- */

  async function initData() {
    const local = readLocal();
    if (local) {
      setCards(local.cards);
      state.dirty = !!local.dirty;
      updateStatus();
    } else {
      await reloadFromServer(true);
    }
    refreshClanOptions();
    render();
  }

  function init() {
    els = {
      status: $('save-status'),
      statusText: $('save-status-text'),
      accountStatus: $('account-status'),
      accountForm: $('account-form'),
      accountEmail: $('account-email'),
      accountPassword: $('account-password'),
      accountLoginBtn: $('account-login-btn'),
      accountSignupBtn: $('account-signup-btn'),
      accountGoogleBtn: $('account-google-btn'),
      accountUser: $('account-user'),
      accountEmailLabel: $('account-email-label'),
      accountSaveBtn: $('account-save-btn'),
      accountLogoutBtn: $('account-logout-btn'),
      kpiTotal: $('kpi-total'),
      kpiCompletion: $('kpi-completion'),
      kpiCompletionSub: $('kpi-completion-sub'),
      kpiProgress: $('kpi-progress-bar'),
      kpiCharSub: $('kpi-char-sub'),
      kpiCharProgress: $('kpi-char-progress-bar'),
      kpiValue: $('kpi-value'),
      kpiValueSub: $('kpi-value-sub'),
      dropzone: $('dropzone'),
      htmlInput: $('html-input'),
      pending: $('pending-files'),
      importBtn: $('import-btn'),
      report: $('import-report'),
      inventoryOptions: $('inventory-options'),
      saveBtn: $('save-btn'),
      openBackupBtn: $('open-backup-btn'),
      reloadBtn: $('reload-btn'),
      exportCsvBtn: $('export-csv-btn'),
      resetQtyBtn: $('reset-qty-btn'),
      showMoreBtn: $('show-more-btn'),
      backupInput: $('backup-input'),
      saveHint: $('save-hint'),
      searchInput: $('search-input'),
      clanFilter: $('clan-filter'),
      clanBtn: $('clan-btn'),
      clanBtnLabel: $('clan-btn-label'),
      clanPanel: $('clan-panel'),
      clanOptions: $('clan-options'),
      collectionFilter: $('collection-filter'),
      tourneyFilter: $('tourney-filter'),
      efcFilter: $('efc-filter'),
      maxLevelFilter: $('max-level-filter'),
      resetFiltersBtn: $('reset-filters-btn'),
      sortField: $('sort-field'),
      sortDir: $('sort-dir'),
      resultCount: $('result-count'),
      viewTableBtn: $('view-table-btn'),
      viewGridBtn: $('view-grid-btn'),
      tableView: $('table-view'),
      gridView: $('grid-view'),
      cardsBody: $('cards-body'),
      emptyState: $('empty-state'),
      emptyTitle: $('empty-title'),
      emptyText: $('empty-text'),
      toast: $('toast'),
    };

    try {
      state.view = window.localStorage.getItem(VIEW_KEY) === 'grid' ? 'grid' : 'table';
    } catch (_) {
      state.view = 'table';
    }

    bindEvents();
    render();
    window.addEventListener('ur-extension-import-ready', handleExtensionImport);
    const markExtensionReady = () => {
      document.documentElement.dataset.urbExtensionReady = '1';
      window.dispatchEvent(new Event('ur-extension-ready'));
    };
    const startSupabase = () => { markExtensionReady(); initSupabase(); };
    initData().then(startSupabase, startSupabase);
  }

  init();
})();

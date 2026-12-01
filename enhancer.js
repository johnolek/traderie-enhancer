// ==UserScript==
// @name         Traderie: filter and sort by what sellers ask for
// @namespace    traderie-ask-filters
// @version      1.3.2
// @description  Adds asking-price search, per-unit rates, rune-value filtering, seller collapsing, duplicate removal and auto "Load More" to Traderie Diablo 2 Resurrected product pages, plus a summary of completed trades on the Recent Trades tab and rune-to-rune trade routes built from it.
// @match        https://traderie.com/diablo2resurrected/*
// @run-at       document-idle
// @grant        none
// ==/UserScript==

(function () {
  'use strict';
  if (window.__tdxAskFilters) return;
  window.__tdxAskFilters = true;

  /* ------------------------------------------------------------------ *
   * Settings
   * ------------------------------------------------------------------ */
  const STORE_KEY = 'tdx:askFilters:v1';
  const KEY_PRESET = 'x random minor | x key of destruction';
  const MINUTE = 60 * 1000, HOUR = 60 * MINUTE, DAY = 24 * HOUR;
  const AGES = [
    ['2h', '2 hours', 2 * HOUR],
    ['6h', '6 hours', 6 * HOUR],
    ['1d', '1 day', DAY],
    ['2d', '2 days', 2 * DAY],
    ['3d', '3 days', 3 * DAY],
    ['1w', '1 week', 7 * DAY],
  ];
  const AGE_MS = Object.fromEntries(AGES.map(([k, , ms]) => [k, ms]));
  const AUTO_CLICK_DELAY = 1000;   // pause between automatic "Load More" clicks
  const AUTO_WAIT = 15000;         // how long to wait for a click to add trades
  const AUTO_MAX_CLICKS = 200;     // safety stop

  const RUNE_STORE_KEY = 'tdx:runeRates:v1';
  const RUNE_RATE_MAX_AGE = 3 * DAY;
  // lowest to highest
  const RUNES = ['El', 'Eld', 'Tir', 'Nef', 'Eth', 'Ith', 'Tal', 'Ral', 'Ort', 'Thul', 'Amn', 'Sol', 'Shael', 'Dol', 'Hel', 'Io', 'Lum',
    'Ko', 'Fal', 'Lem', 'Pul', 'Um', 'Mal', 'Ist', 'Gul', 'Vex', 'Ohm', 'Lo', 'Sur', 'Ber', 'Jah', 'Cham', 'Zod'];
  const RUNE_KEYS = RUNES.map((name) => name.toLowerCase());

  const DEFAULTS = {
    search: '',          // terms separated by | or , (any term may match)
    hrv: 'off',          // 'off' | 'any' | a number as a string
    sort: 'site',        // 'site' | 'rate'
    minReviews: '',
    maxAge: 'any',       // 'any' | a key of AGE_MS
    hideMakeOffer: true,
    hideDupes: true,
    collapse: true,
    autoUntil: '3d',
    ratesOpen: true,
    amountModes: {},     // per product page: 'bundle' | 'each' (absent = auto)
    recentWindow: '3d',  // Recent Trades tab: how far back to fetch and summarise
    recentSearch: '',    // Recent Trades tab: same syntax as search
  };

  // Product categories whose listings are single pieces of gear, so "5 x" means five in stock at
  // the listed price each. Runes, gems and misc stack, so "5 x" there is one bundle for the price.
  const EACH_CATEGORIES = new Set(['uniques', 'runewords', 'sets', 'base', 'crafted', 'charms', 'services']);

  let state = loadState();
  const expanded = new Set();      // sellers whose extra listings are shown
  const auto = { running: false, status: '' };

  function loadState() {
    try {
      const saved = JSON.parse(localStorage.getItem(STORE_KEY) || '{}');
      return Object.assign({}, DEFAULTS, saved && typeof saved === 'object' ? saved : {});
    } catch (e) {
      return Object.assign({}, DEFAULTS);
    }
  }
  function saveState() {
    try { localStorage.setItem(STORE_KEY, JSON.stringify(state)); } catch (e) { /* storage full or blocked */ }
  }

  /* ------------------------------------------------------------------ *
   * Small helpers
   * ------------------------------------------------------------------ */
  const norm = (s) => String(s || '').replace(/ /g, ' ').replace(/\s+/g, ' ').trim();
  const num = (s) => parseFloat(String(s).replace(/,/g, ''));
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  function fmt(n) {
    if (!isFinite(n)) return '?';
    const a = Math.abs(n);
    const d = a >= 100 ? 0 : a >= 10 ? 1 : a >= 1 ? 2 : a >= 0.1 ? 3 : 4;
    return String(parseFloat(n.toFixed(d)));
  }

  function ownText(el) {
    let t = '';
    for (const n of el.childNodes) if (n.nodeType === 3) t += n.nodeValue;
    return norm(t);
  }

  function h(tag, attrs, ...kids) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v == null || v === false) continue;
      if (k === 'class') el.className = v;
      else if (k === 'text') el.textContent = v;
      else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
      else el.setAttribute(k, v === true ? '' : v);
    }
    for (const kid of kids.flat()) {
      if (kid == null) continue;
      el.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
    }
    return el;
  }

  const MONTH_RE = /\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\b/;

  // "August 31, 2026", "Aug 31", "2026-08-31" -> milliseconds since then (null if unreadable)
  function parseAbsoluteAge(t) {
    const hasYear = /\b(19|20)\d{2}\b/.test(t);
    const hasMonth = MONTH_RE.test(t);
    if (!hasYear && !hasMonth) return null;
    const now = Date.now();
    let ts = Date.parse(hasYear ? t : `${t}, ${new Date().getFullYear()}`);
    if (!isFinite(ts)) return null;
    if (!hasYear && ts > now + DAY) {
      const d = new Date(ts);
      d.setFullYear(d.getFullYear() - 1);
      ts = d.getTime();
    }
    return Math.max(0, now - ts);
  }

  // "2 minutes ago", "an hour ago", "3d ago", "August 31, 2026" -> milliseconds (null if unreadable)
  function parseAge(text) {
    const t = norm(text).toLowerCase();
    if (!t) return null;
    const absolute = parseAbsoluteAge(t);
    if (absolute != null) return absolute;
    if (/just now|few seconds|moments? ago/.test(t)) return 0;
    if (/yesterday/.test(t)) return DAY;
    const m = t.match(/(?:^|[^a-z0-9])(\d+|an?)\s*(mo|[smhdwy])[a-z]*\b/);
    if (!m) return null;
    const n = /^an?$/.test(m[1]) ? 1 : parseInt(m[1], 10);
    const unit = {
      s: 1000, m: MINUTE, h: HOUR, d: DAY, w: 7 * DAY, mo: 30 * DAY, y: 365 * DAY,
    }[m[2]];
    return n * unit;
  }

  function median(sorted) {
    const n = sorted.length;
    if (!n) return NaN;
    return n % 2 ? sorted[(n - 1) / 2] : (sorted[n / 2 - 1] + sorted[n / 2]) / 2;
  }

  // "x jah | x ber" -> ['x jah', 'x ber']
  const searchTerms = (text) => String(text).toLowerCase().split(/[|,]/).map(norm).filter(Boolean);
  const optionMatches = (option, terms) => terms.some((term) => option.text.includes(term));

  const shortName = (name) => norm(name).replace(/\s+rune$/i, '') || name;

  // asked quantity per one unit of the listed item, as readable text
  function rateText(r, unit, item) {
    if (!(r > 0)) return '';
    if (item) {
      return r <= 1 ? `${fmt(1 / r)} ${unit} per ${item}` : `${fmt(r)} ${item} per ${unit}`;
    }
    return r <= 1 ? `1 for ${fmt(1 / r)} ${unit}` : `${fmt(r)} for 1 ${unit}`;
  }

  /* ------------------------------------------------------------------ *
   * Reading a listing card
   * ------------------------------------------------------------------ */
  function parseRow(el, index) {
    const row = { el, index, id: el.id };

    // what is being sold: "10  x Ist Rune"
    const nameEl = el.querySelector('a.listing-name, .listing-name');
    const title = nameEl ? ownText(nameEl) : '';
    const tm = title.match(/^([\d,.]+)\s*x\s+(.+)$/i);
    row.amount = tm && num(tm[1]) > 0 ? num(tm[1]) : 1;
    row.name = tm ? tm[2] : title;
    row.detail = nameEl ? norm(nameEl.textContent).toLowerCase() : '';
    row.stock = !!nameEl && [...nameEl.querySelectorAll('.tooltiptext')].some((t) => /stock listing/i.test(t.textContent));
    row.hasStats = !!(nameEl && nameEl.querySelector('.listing-num-properties'));

    // seller and review count
    const sc = el.querySelector('.listing-seller-container');
    let seller = '';
    if (sc) {
      const hidden = sc.querySelector('span[style*="visibility"]');
      if (hidden) seller = norm(hidden.textContent);
      if (!seller) {
        const img = sc.querySelector('img[alt$=" profile"]');
        if (img) seller = img.alt.replace(/ profile$/, '');
      }
      const reviews = norm(sc.textContent).match(/\(([\d,]+)\)/g);
      row.reviews = reviews ? num(reviews[reviews.length - 1].slice(1, -1)) : 0;
    } else {
      row.reviews = 0;
    }
    row.seller = seller;
    row.sellerKey = seller ? seller.toLowerCase() : `#${row.id || index}`;

    // what the seller asks for: OR-separated options, each one or more items
    const options = [];
    let cur = null;
    for (const line of el.querySelectorAll('.price-line')) {
      const a = line.querySelector('a');
      const raw = a ? ownText(a) : '';
      const isOr = [...line.children].some((c) => /^or$/i.test(norm(c.textContent)));
      if (raw) {
        const m = raw.match(/^([\d,.]+)\s*x\s+(.+)$/i);
        const propsEl = line.querySelector('.listing-num-properties');
        const item = {
          qty: m && num(m[1]) > 0 ? num(m[1]) : 1,
          name: m ? m[2] : raw,
          props: propsEl ? norm(propsEl.textContent) : '',
        };
        if (!cur) { cur = { items: [], lines: [] }; options.push(cur); }
        cur.items.push(item);
        cur.lines.push(line);
      }
      if (isOr) cur = null;
    }

    // "High Rune Value: 3 or 0.9" -> one value per option, in order
    const vEl = el.querySelector('.listing-value');
    const vText = vEl ? norm(vEl.textContent) : '';
    const values = vText.includes(':')
      ? vText.slice(vText.indexOf(':') + 1).split(/\bor\b/i).map(num)
      : [];
    const aligned = values.length === options.length;
    options.forEach((o, i) => {
      const v = aligned ? values[i] : NaN;
      o.value = isFinite(v) ? v : 0;
      o.qty = o.items.reduce((s, it) => s + it.qty, 0);
      o.text = o.items
        .map((it) => `${fmt(it.qty)} x ${it.name}${it.props ? ' ' + it.props : ''}`)
        .join(' + ')
        .toLowerCase();
    });
    row.options = options;
    row.makeOffer = options.length === 0;

    const dateEl = el.querySelector('.listing-date-compact-slider, [class*="listing-date"]');
    row.ageText = dateEl ? norm(dateEl.textContent) : '';
    row.age = parseAge(row.ageText);

    row.sig = [row.sellerKey, row.detail || `${row.amount} x ${row.name}`.toLowerCase(), options.map((o) => o.text).join(' || ')].join('|');
    return row;
  }

  // priced options first (cheapest), then unpriced ones (fewest items asked)
  function cmpOption(a, b) {
    const ap = a.value > 0, bp = b.value > 0;
    if (ap !== bp) return ap ? -1 : 1;
    if (ap && a.value !== b.value) return a.value - b.value;
    return a.qty - b.qty;
  }

  function cmpRate(a, b) {
    const ap = a.best.value > 0, bp = b.best.value > 0;
    if (ap !== bp) return ap ? -1 : 1;
    const av = (ap ? a.best.value : a.best.qty) / a.div;
    const bv = (bp ? b.best.value : b.best.qty) / b.div;
    return av - bv || a.index - b.index;
  }

  /* ------------------------------------------------------------------ *
   * Panel
   * ------------------------------------------------------------------ */
  let panel = null;
  const ui = {};

  function injectStyle() {
    if (document.getElementById('tdx-style')) return;
    const css = `
.tdx-hide{display:none!important}
.tdx-flex{display:flex!important;flex-wrap:wrap!important}
.tdx-contents{display:contents!important}
.tdx-full{flex:0 0 100%!important;max-width:100%!important}
.tdx-panel{--tdx-bg:#fff;--tdx-fg:#222;--tdx-line:rgba(128,128,128,.4);--tdx-accent:#2e9d5b;
  box-sizing:border-box;width:100%;margin:10px 0 14px;padding:10px 12px;border:1px solid var(--tdx-line);
  border-radius:8px;color:var(--tdx-fg);font-size:13px;line-height:1.4;text-align:left}
.tdx-panel *{box-sizing:border-box}
.tdx-line{display:flex;flex-wrap:wrap;align-items:center;gap:6px 12px;margin-bottom:8px}
.tdx-line:last-child{margin-bottom:0}
.tdx-head{justify-content:space-between;font-weight:700}
.tdx-panel label{display:inline-flex;align-items:center;gap:5px;margin:0;font-weight:400;white-space:nowrap;cursor:pointer}
.tdx-panel input[type=text],.tdx-panel input[type=number],.tdx-panel select{height:28px;padding:2px 6px;
  border:1px solid var(--tdx-line);border-radius:5px;background:var(--tdx-bg);color:var(--tdx-fg);font:inherit;margin:0;width:auto}
.tdx-panel input[type=text]{flex:1 1 220px;min-width:160px}
.tdx-panel input[type=number]{width:80px}
.tdx-panel input[type=checkbox]{width:auto;height:auto;margin:0}
.tdx-panel button{height:28px;padding:0 10px;border:1px solid var(--tdx-line);border-radius:5px;background:rgba(128,128,128,.14);
  color:var(--tdx-fg);font:inherit;cursor:pointer;width:auto;min-width:0;margin:0;white-space:nowrap}
.tdx-panel button:hover:not(:disabled){background:rgba(128,128,128,.28)}
.tdx-panel button:disabled{opacity:.45;cursor:default}
.tdx-panel button.tdx-on{border-color:var(--tdx-accent);box-shadow:inset 0 0 0 1px var(--tdx-accent)}
.tdx-muted{opacity:.75}
.tdx-rates summary{cursor:pointer;font-weight:700}
.tdx-rates-scroll{max-height:230px;overflow:auto;margin-top:6px;border:1px solid var(--tdx-line);border-radius:5px}
.tdx-rates table{width:100%;border-collapse:collapse;font-size:12px;margin:0}
.tdx-rates th,.tdx-rates td{padding:3px 8px;text-align:left;border-bottom:1px solid var(--tdx-line);white-space:nowrap}
.tdx-rates th{position:sticky;top:0;background:var(--tdx-bg)}
.tdx-rates td.tdx-num,.tdx-rates th.tdx-num{text-align:right}
.tdx-rates tbody tr{cursor:pointer}
.tdx-rates tbody tr:hover{background:rgba(128,128,128,.18)}
.tdx-rates tbody tr.tdx-active{background:rgba(46,157,91,.25)}
.tdx-extra{display:flex;flex-wrap:wrap;align-items:center;gap:4px 8px;margin-top:4px;font-size:12px;max-width:100%;min-width:0}
.tdx-badge{padding:1px 7px;border-radius:10px;border:1px solid #2e9d5b;font-weight:700;max-width:100%;overflow-wrap:anywhere}
.tdx-badge:empty{display:none}
.tdx-more{padding:1px 7px;border-radius:10px;border:1px solid rgba(128,128,128,.6);background:rgba(128,128,128,.15);
  color:inherit;font:inherit;font-size:12px;cursor:pointer;max-width:100%;overflow-wrap:anywhere;text-align:left;width:auto;height:auto;min-width:0;margin:0}
.tdx-more:hover{background:rgba(128,128,128,.35)}
.price-line[data-tdx-opt=best]{box-shadow:-3px 0 0 #2e9d5b;padding-left:4px}
.price-line[data-tdx-opt=dim]{opacity:.4}
.listing-row.tdx-member>*{box-shadow:inset 3px 0 0 rgba(128,128,128,.7)}
/* 240px is the height assumed for a card that has never been drawn */
.listing-row{content-visibility:auto;contain-intrinsic-size:auto 240px}
.tdx-static tbody tr{cursor:default}
.tdx-static tbody tr:hover{background:none}
.tdx-static td.tdx-wrap{white-space:normal;min-width:180px}
.tdx-recent .tdx-rates{margin-bottom:8px}
.tdx-recent h4{margin:0 0 4px;font-size:13px;font-weight:700}
.tdx-routes{margin-top:8px}
.tdx-routes-note{margin-top:6px;font-size:12px}
.tdx-panel a{color:inherit;text-decoration:underline}
`;
    document.head.append(h('style', { id: 'tdx-style', text: css }));
  }

  const pageSlug = () => (location.pathname.match(/\/product\/([^/]+)/) || [])[1] || '';
  function currentAmountMode() {
    const m = state.amountModes && state.amountModes[pageSlug()];
    return m === 'bundle' || m === 'each' ? m : 'auto';
  }
  function setAmountMode(mode) {
    const modes = Object.assign({}, state.amountModes);
    if (mode === 'auto') delete modes[pageSlug()]; else modes[pageSlug()] = mode;
    setState({ amountModes: modes });
  }

  function setState(patch) {
    Object.assign(state, patch);
    saveState();
    syncControls();
    apply(true);
  }

  function resetAll() {
    state = Object.assign({}, DEFAULTS, { amountModes: {} });
    expanded.clear();
    try { localStorage.removeItem(STORE_KEY); } catch (e) { /* ignore */ }
    syncControls();
    apply(true);
  }

  let searchTimer = 0;
  function buildPanel() {
    const ageOptions = (withAny) => [
      withAny ? h('option', { value: 'any', text: 'Any' }) : null,
      ...AGES.map(([k, label]) => h('option', { value: k, text: label })),
    ];

    ui.search = h('input', {
      type: 'text',
      placeholder: 'Asking for… e.g. "x jah" — separate alternatives with |',
      title: 'Keeps trades where one of the asked options contains this text. Use | or , between alternatives.',
      oninput: () => {
        clearTimeout(searchTimer);
        searchTimer = setTimeout(() => {
          state.search = ui.search.value;
          saveState();
          syncControls(true);
          apply(true);
        }, 150);
      },
    });
    ui.preset = h('button', {
      type: 'button',
      text: 'Keys: random minor / destruction',
      title: `Search for: ${KEY_PRESET}`,
      onclick: () => setState({ search: norm(state.search) === KEY_PRESET ? '' : KEY_PRESET }),
    });
    ui.clearSearch = h('button', { type: 'button', text: 'Clear text', onclick: () => setState({ search: '' }) });

    ui.hrv = h('select', {
      title: 'Only trades priced in high runes, sorted cheapest per unit first',
      onchange: () => setState(ui.hrv.value === 'off' ? { hrv: 'off' } : { hrv: ui.hrv.value, sort: 'rate' }),
    });
    ui.sort = h('select', { onchange: () => setState({ sort: ui.sort.value }) },
      h('option', { value: 'site', text: 'Site order' }),
      h('option', { value: 'rate', text: 'Best rate first' }));
    ui.minReviews = h('input', {
      type: 'number', min: '0', step: '1', placeholder: 'any',
      oninput: () => setState({ minReviews: ui.minReviews.value }),
    });
    ui.maxAge = h('select', { onchange: () => setState({ maxAge: ui.maxAge.value }) }, ageOptions(true));
    ui.amount = h('select', { onchange: () => setAmountMode(ui.amount.value) },
      h('option', { value: 'auto', text: 'Auto' }),
      h('option', { value: 'bundle', text: 'One bundle for the price' }),
      h('option', { value: 'each', text: 'Stock, priced each' }));

    const check = (key, label, title) => {
      const box = h('input', { type: 'checkbox', onchange: () => setState({ [key]: box.checked }) });
      ui[key] = box;
      return h('label', { title }, box, label);
    };

    ui.loadMore = h('button', { type: 'button', text: 'Load more', onclick: () => clickLoadMore() });
    ui.oldest = h('span', {});
    ui.autoUntil = h('select', { onchange: () => setState({ autoUntil: ui.autoUntil.value }) }, ageOptions(false));
    ui.autoBtn = h('button', { type: 'button', onclick: () => (auto.running ? stopAuto('Stopped') : startAuto()) });
    ui.autoStatus = h('span', { class: 'tdx-muted' });

    ui.count = h('span', {});
    ui.ratesBody = h('tbody', {});
    ui.ratesTitle = h('summary', {});
    ui.ratesHead = h('tr', {});
    ui.rates = h('details', {
      class: 'tdx-rates',
      ontoggle: () => {
        if (state.ratesOpen !== ui.rates.open) { state.ratesOpen = ui.rates.open; saveState(); }
      },
    }, ui.ratesTitle, h('div', { class: 'tdx-rates-scroll' }, h('table', {}, h('thead', {}, ui.ratesHead), ui.ratesBody)));

    panel = h('div', { class: 'tdx-panel' },
      h('div', { class: 'tdx-line tdx-head' },
        h('span', { text: 'Asking-price filters' }),
        h('button', {
          type: 'button', text: 'Reset all',
          title: 'Restore every option here to its default and forget the saved settings',
          onclick: resetAll,
        })),
      h('div', { class: 'tdx-line' }, ui.search, ui.preset, ui.clearSearch),
      h('div', { class: 'tdx-line' },
        h('label', {}, 'High Rune Value', ui.hrv),
        h('label', {}, 'Sort', ui.sort),
        h('label', { title: 'Hide sellers with fewer reviews than this' }, 'Min reviews', ui.minReviews),
        h('label', { title: 'Hide trades posted longer ago than this' }, 'Max age', ui.maxAge),
        h('label', {
          title: 'How to read "8 x Item". Auto: priced each for Stock Listings, items with rolled stats and gear pages; one bundle for runes, gems and misc. Saved separately for each item page.',
        }, 'Amount "N x" means', ui.amount)),
      h('div', { class: 'tdx-line' },
        check('hideMakeOffer', 'Hide make-offer-only listings', 'Hide listings that name no asking price'),
        check('hideDupes', 'Remove duplicates', 'Hide repeat listings from the same seller with the same amount and asking price'),
        check('collapse', 'One listing per seller', 'Show each seller\'s best matching listing; the rest sit behind a "+N more" button')),
      h('div', { class: 'tdx-line' },
        ui.loadMore, ui.oldest,
        h('label', {}, 'Auto-load until oldest is', ui.autoUntil),
        ui.autoBtn, ui.autoStatus),
      h('div', { class: 'tdx-line' }, ui.count),
      ui.rates);
    syncControls();
  }

  function syncControls(keepSearch) {
    syncRecent();
    if (!panel) return;
    if (!keepSearch && ui.search.value !== state.search) ui.search.value = state.search;
    ui.preset.classList.toggle('tdx-on', norm(state.search) === KEY_PRESET);
    ui.clearSearch.disabled = !state.search;
    ui.hrv.value = state.hrv;
    ui.sort.value = state.sort;
    if (ui.minReviews.value !== String(state.minReviews)) ui.minReviews.value = state.minReviews;
    ui.maxAge.value = state.maxAge;
    ui.amount.value = currentAmountMode();
    ui.autoUntil.value = state.autoUntil;
    ui.hideMakeOffer.checked = !!state.hideMakeOffer;
    ui.hideDupes.checked = !!state.hideDupes;
    ui.collapse.checked = !!state.collapse;
    ui.rates.open = !!state.ratesOpen;
    ui.autoBtn.textContent = auto.running ? 'Stop' : 'Start auto-load';
    ui.autoBtn.classList.toggle('tdx-on', auto.running);
    ui.autoStatus.textContent = auto.status;
  }

  // match the site's light or dark theme so inputs and dropdowns stay readable
  function syncTheme(box) {
    const panel = box;
    try {
      const host = panel.parentElement;
      const fg = getComputedStyle(host).color;
      let bg = '';
      for (let el = host; el && el.nodeType === 1; el = el.parentElement) {
        const c = getComputedStyle(el).backgroundColor;
        if (c && c !== 'transparent' && !/rgba\(\s*\d+,\s*\d+,\s*\d+,\s*0\s*\)/.test(c)) { bg = c; break; }
      }
      if (!bg) bg = 'rgb(255, 255, 255)';
      const rgb = (bg.match(/[\d.]+/g) || [255, 255, 255]).map(Number);
      const lum = (0.299 * rgb[0] + 0.587 * rgb[1] + 0.114 * rgb[2]) / 255;
      panel.style.setProperty('--tdx-bg', bg);
      if (fg) panel.style.setProperty('--tdx-fg', fg);
      panel.style.colorScheme = lum < 0.5 ? 'dark' : 'light';
    } catch (e) { /* keep defaults */ }
  }

  /* ------------------------------------------------------------------ *
   * Finding the page pieces
   * ------------------------------------------------------------------ */
  function findContext() {
    if (!/\/product\//.test(location.pathname)) return null;
    if (/\/(buying|recent|wiki|recipes)\/?$/.test(location.pathname)) return null;
    const bar = document.querySelector('#listings .listings-action-bar') || document.querySelector('.listings-action-bar');
    if (!bar || !document.getElementById('listings-apply-filters-btn')) return null;
    const root = document.getElementById('listings') || bar.parentElement;
    return { bar, root };
  }

  // the Recent Trades tab (completed trades; only visible when signed in)
  function findRecentContext() {
    if (!/\/product\/[^/]+\/recent\/?$/.test(location.pathname)) return null;
    const root = document.getElementById('listing-offers') || document.querySelector('.product-listings .offers');
    if (!root) return null;
    const bar = root.querySelector('.listing-filters-container');
    const table = root.querySelector('.offer-table');
    if (!bar && !table) return null;
    return { root, bar, table };
  }

  // whichever list is on screen: asking listings or completed trades
  function activeScope() {
    const recent = findRecentContext();
    if (recent) return { mode: 'recent', root: recent.root, rowSel: '.offer-row' };
    const ctx = findContext();
    return ctx ? { mode: 'listings', root: ctx.root, rowSel: '.listing-row' } : null;
  }

  function findLoadMore(root) {
    const scope = root || document;
    return [...scope.querySelectorAll('.see-all-btn-bar button, button[aria-label]')]
      .find((b) => /^\s*load more\s*$/i.test(b.getAttribute('aria-label') || b.textContent)) || null;
  }

  function mountPanel(ctx) {
    injectStyle();
    if (!panel) buildPanel();
    if (!panel.isConnected || panel.previousElementSibling !== ctx.bar) {
      ctx.bar.insertAdjacentElement('afterend', panel);
    }
  }

  // sorting uses CSS order, so every card has to sit in one flex container
  function ensureLayout(rowEls) {
    const parents = [...new Set(rowEls.map((r) => r.parentElement))].filter(Boolean);
    if (parents.length <= 1) {
      parents.forEach((p) => p.classList.add('tdx-flex'));
      return;
    }
    const gp = parents[0].parentElement;
    if (!gp || !parents.every((p) => p.parentElement === gp)) {
      parents.forEach((p) => p.classList.add('tdx-flex'));
      return;
    }
    gp.classList.add('tdx-flex');
    let passed = 0;
    for (const child of gp.children) {
      if (parents.includes(child)) {
        child.classList.add('tdx-contents');
        passed++;
      } else {
        child.classList.add('tdx-full');
        child.style.order = passed >= parents.length ? '9999999' : '';
      }
    }
  }

  /* ------------------------------------------------------------------ *
   * The main pass: read every card, decide what shows, in which order
   * ------------------------------------------------------------------ */
  let lastSig = '';
  let lastHrvSig = '';
  let unit = 'unit';
  let pageUnit = '';

  let lastPage = '';

  function apply(force) {
    const recent = findRecentContext();
    const ctx = recent ? null : findContext();
    const mode = recent ? 'recent' : ctx ? 'listings' : '';
    const page = mode + '|' + location.pathname;
    if (page !== lastPage) {        // moved to another tab or item: drop anything in flight
      lastPage = page;
      lastSig = '';
      auto.running = false;
      auto.status = '';
      syncControls();
    }
    if (mode !== 'listings' && panel && panel.isConnected) panel.remove();
    if (mode !== 'recent' && recentPanel && recentPanel.isConnected) recentPanel.remove();
    if (!mode) return;
    if (recent) { applyRecent(recent, force); return; }
    mountPanel(ctx);

    const rowEls = [...ctx.root.querySelectorAll('.listing-row')];
    const ids = location.pathname + '|' + rowEls.map((r) => r.id).join(',');
    const fresh = rowEls.every((r) => r._tdxSeen);
    if (!force && fresh && ids === lastSig) return;
    lastSig = ids;
    rowEls.forEach((r) => { r._tdxSeen = true; });

    syncTheme(panel);
    ensureLayout(rowEls);

    const rows = rowEls.map(parseRow);
    const h1 = document.querySelector('.product-name h1');
    pageUnit = h1 && norm(h1.textContent) ? shortName(h1.textContent) : '';
    unit = pageUnit || 'unit';

    const terms = searchTerms(state.search);
    const hrvOn = state.hrv !== 'off';
    const hrvExact = hrvOn && state.hrv !== 'any' ? parseFloat(state.hrv) : null;
    const minReviews = parseInt(state.minReviews, 10) || 0;
    const maxAge = AGE_MS[state.maxAge] || Infinity;
    const stats = { total: rows.length, dupes: 0, offers: 0, filtered: 0, collapsed: 0, shown: 0, each: 0 };

    readAmounts(rows);

    // 1. duplicates: same seller, same amount, same asking options (first one stays)
    const seen = new Set();
    for (const row of rows) {
      row.dupe = false;
      if (!state.hideDupes) continue;
      if (seen.has(row.sig)) { row.dupe = true; stats.dupes++; } else seen.add(row.sig);
    }

    // 2. filters
    const pool = [];      // everything that passes the seller and age filters
    const visible = [];
    for (const row of rows) {
      row.show = false;
      row.cands = [];
      row.best = null;
      if (row.dupe) continue;
      const tooOld = isFinite(maxAge) && (row.age != null ? row.age > maxAge : !!row.ageText);
      if (row.reviews < minReviews || tooOld) { stats.filtered++; continue; }
      if (row.makeOffer) {
        if (state.hideMakeOffer) { stats.offers++; continue; }
        if (terms.length || hrvOn) { stats.filtered++; continue; }
        row.show = true;
        visible.push(row);
        continue;
      }
      pool.push(row);
      let cands = row.options;
      if (terms.length) cands = cands.filter((o) => optionMatches(o, terms));
      if (hrvOn) {
        cands = cands.filter((o) => o.value > 0 && (hrvExact == null || Math.abs(o.value - hrvExact) < 1e-9));
      }
      if (!cands.length) { stats.filtered++; continue; }
      row.cands = cands;
      row.best = cands.slice().sort(cmpOption)[0];
      row.show = true;
      if (row.each) stats.each++;
      visible.push(row);
    }

    // 3. order
    if (state.sort === 'rate') {
      visible.sort((a, b) => {
        if (!a.best || !b.best) return (a.best ? 0 : 1) - (b.best ? 0 : 1) || a.index - b.index;
        return cmpRate(a, b);
      });
    }

    // 4. one listing per seller (the first in the current order stays)
    const ordered = [];
    const groups = new Map();
    for (const row of visible) {
      row.rep = false; row.member = false; row.more = 0;
      if (!state.collapse) { ordered.push(row); continue; }
      const g = groups.get(row.sellerKey);
      if (!g) { groups.set(row.sellerKey, [row]); row.rep = true; } else g.push(row);
    }
    if (state.collapse) {
      for (const g of groups.values()) {
        const [rep, ...rest] = g;
        rep.more = rest.length;
        ordered.push(rep);
        if (expanded.has(rep.sellerKey)) {
          rest.forEach((r) => { r.member = true; ordered.push(r); });
        } else {
          rest.forEach((r) => { r.show = false; });
          stats.collapsed += rest.length;
        }
      }
    }
    stats.shown = ordered.length;

    // 5. write the result onto the cards
    ordered.forEach((row, i) => { row.order = i + 1; });
    const filtering = terms.length > 0 || hrvOn;
    for (const row of rows) decorate(row, filtering);

    // 6. panel readouts
    renderHrvOptions(pool);
    renderRates(pool);
    renderCount(stats);
    renderLoad(ctx, rows);
    renderRoutes(panel);
  }

  // decide for each row whether "N x" is one bundle for the price or stock priced each
  function readAmounts(rows) {
    const typeLink = document.querySelector('.product-type a[href*="/products/"]');
    const category = typeLink ? (typeLink.getAttribute('href').match(/\/products\/([^/?#]+)/) || [])[1] || '' : '';
    const amountMode = currentAmountMode();
    for (const box of [ui.amount, ui.rAmount]) if (box && box.value !== amountMode) box.value = amountMode;
    for (const row of rows) {
      row.each = row.amount > 1 && (amountMode === 'each'
        || (amountMode === 'auto' && (row.stock || row.hasStats || EACH_CATEGORIES.has(category))));
      row.div = row.each ? 1 : row.amount;
    }
  }

  function decorate(row, filtering) {
    const el = row.el;
    el.classList.toggle('tdx-hide', !row.show);
    el.classList.toggle('tdx-member', !!(row.show && row.member));
    el.style.order = row.show ? String(row.order) : '';

    for (const o of row.options) {
      let mark = '';
      if (row.show && row.options.length > 1) {
        if (o === row.best) mark = 'best';
        else if (filtering && !row.cands.includes(o)) mark = 'dim';
      }
      for (const line of o.lines) {
        if (mark) line.setAttribute('data-tdx-opt', mark);
        else line.removeAttribute('data-tdx-opt');
      }
    }

    let extra = el._tdxExtra;
    if (!extra || !extra.wrap.isConnected) {
      if (!row.show) return;
      const badge = h('span', { class: 'tdx-badge' });
      const more = h('button', { type: 'button', class: 'tdx-more' });
      more.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        const key = more.dataset.seller;
        if (expanded.has(key)) expanded.delete(key); else expanded.add(key);
        apply(true);
      });
      const wrap = h('div', { class: 'tdx-extra' }, badge, more);
      const anchor = el.querySelector('.listing-value');
      if (anchor) anchor.insertAdjacentElement('afterend', wrap);
      else (el.firstElementChild || el).append(wrap);
      extra = el._tdxExtra = { wrap, badge, more };
    }

    let text = '';
    const o = row.best;
    if (o) {
      const parts = [];
      const per = pageUnit || shortName(row.name) || 'unit';
      if (row.each) {
        if (o.value > 0) parts.push(`${fmt(o.value)} HR each`);
        if (o.items.length === 1) {
          if (o.items[0].qty !== 1 || !(o.value > 0)) parts.push(`${fmt(o.qty)} ${shortName(o.items[0].name)} each`);
        } else if (!(o.value > 0)) {
          parts.push(`${fmt(o.qty)} items each`);
        }
        parts.push(`${fmt(row.amount)} in stock`);
      } else {
        if (o.value > 0) parts.push(row.amount === 1 ? `${fmt(o.value)} HR` : `${fmt(o.value / row.amount)} HR per ${per}`);
        if (o.items.length === 1) {
          if (row.amount !== 1 || o.items[0].qty !== 1) {
            parts.push(rateText(o.qty / row.amount, per, shortName(o.items[0].name)));
          }
        } else if (!(o.value > 0)) {
          parts.push(`${fmt(o.qty / row.amount)} items per ${per}`);
        }
      }
      text = parts.join(' · ');
    }
    extra.badge.textContent = text;

    const showMore = row.rep && row.more > 0;
    extra.more.classList.toggle('tdx-hide', !showMore);
    if (showMore) {
      extra.more.dataset.seller = row.sellerKey;
      extra.more.textContent = expanded.has(row.sellerKey)
        ? `Hide ${row.more} more from ${row.seller}`
        : `+${row.more} more from ${row.seller}`;
    }
  }

  function renderHrvOptions(pool) {
    const counts = new Map();
    for (const row of pool) {
      for (const o of row.options) if (o.value > 0) counts.set(o.value, (counts.get(o.value) || 0) + 1);
    }
    const exact = state.hrv !== 'off' && state.hrv !== 'any' ? parseFloat(state.hrv) : null;
    if (exact != null && isFinite(exact) && !counts.has(exact)) counts.set(exact, 0);
    const values = [...counts.keys()].sort((a, b) => a - b);
    const sig = values.map((v) => `${v}:${counts.get(v)}`).join(',') + '|' + state.hrv;
    if (sig === lastHrvSig && ui.hrv.options.length) return;
    lastHrvSig = sig;
    ui.hrv.replaceChildren(
      h('option', { value: 'off', text: 'Off' }),
      h('option', { value: 'any', text: 'Any above 0' }),
      ...values.map((v) => h('option', { value: String(v), text: `${v}  (${counts.get(v)})` })));
    ui.hrv.value = state.hrv;
  }

  // going rates: for each single asked item, what the loaded trades charge per unit
  function renderRates(pool) {
    const byItem = new Map();
    for (const row of pool) {
      for (const o of row.options) {
        if (o.items.length !== 1) continue;
        const name = norm(o.items[0].name);
        const key = name.toLowerCase();
        let g = byItem.get(key);
        if (!g) { g = { name, rates: [], hr: [] }; byItem.set(key, g); }
        g.rates.push(o.qty / row.div);
        if (o.value > 0) g.hr.push(o.value / row.div);
      }
    }
    const groups = [...byItem.entries()].sort((a, b) => b[1].rates.length - a[1].rates.length || a[1].name.localeCompare(b[1].name));
    const active = norm(state.search).toLowerCase();

    ui.ratesTitle.textContent = `Going rates across loaded trades (${groups.length} asked items) — click a row to filter`;
    ui.ratesHead.replaceChildren(
      h('th', { text: 'Asking for' }),
      h('th', { class: 'tdx-num', text: 'Listings' }),
      h('th', { text: 'Best', title: `Fewest asked per ${unit}` }),
      h('th', { text: 'Median' }),
      h('th', { class: 'tdx-num', text: `Best HR per ${unit}` }));
    ui.ratesBody.replaceChildren(...groups.map(([key, g]) => {
      g.rates.sort((a, b) => a - b);
      g.hr.sort((a, b) => a - b);
      const term = `x ${key}`;
      return h('tr', {
          class: active === term ? 'tdx-active' : '',
          title: active === term ? 'Click to clear this filter' : `Show only trades asking for ${g.name}`,
          onclick: () => setState({ search: active === term ? '' : term }),
        },
        h('td', { text: g.name }),
        h('td', { class: 'tdx-num', text: String(g.rates.length) }),
        h('td', { text: rateText(g.rates[0], unit) }),
        h('td', { text: rateText(median(g.rates), unit) }),
        h('td', { class: 'tdx-num', text: g.hr.length ? fmt(g.hr[0]) : '–' }));
    }));
  }

  function renderCount(s) {
    const parts = [`Showing ${s.shown} of ${s.total} loaded trades`];
    if (s.dupes) parts.push(`${s.dupes} duplicate${s.dupes === 1 ? '' : 's'} removed`);
    if (s.collapsed) parts.push(`${s.collapsed} folded into their seller`);
    if (s.offers) parts.push(`${s.offers} make-offer hidden`);
    if (s.filtered) parts.push(`${s.filtered} filtered out`);
    if (s.each) parts.push(`${s.each} read as stock priced each`);
    ui.count.textContent = parts.join(' · ');
  }

  function oldestRow(rows) {
    let oldest = null;
    for (const row of rows) if (row.age != null && (!oldest || row.age > oldest.age)) oldest = row;
    return oldest;
  }

  function renderLoad(ctx, rows) {
    const oldest = oldestRow(rows);
    const n = rows.length;
    ui.oldest.textContent = oldest
      ? `Oldest loaded: ${oldest.ageText} · ${n} trade${n === 1 ? '' : 's'}`
      : `${n} trade${n === 1 ? '' : 's'} loaded`;
    const hasBtn = !!findLoadMore(ctx.root);
    ui.loadMore.disabled = !hasBtn || auto.running;
    ui.autoBtn.disabled = !hasBtn && !auto.running;
    if (!hasBtn && !auto.running && !auto.status) {
      const bar = ctx.root.querySelector('.see-all-btn-bar');
      const needsLogin = !!(bar && /log ?in/i.test(bar.textContent));
      ui.autoStatus.textContent = needsLogin ? 'Log in to Traderie to load more' : n ? 'Nothing more to load' : '';
    }
  }

  /* ------------------------------------------------------------------ *
   * Recent Trades tab: summarise what completed trades actually paid
   * ------------------------------------------------------------------ */
  let recentPanel = null;

  let recentSearchTimer = 0;
  function buildRecentPanel() {
    ui.rSearch = h('input', {
      type: 'text',
      placeholder: 'Paid with… e.g. "x ist" — separate alternatives with |',
      title: 'Keeps trades where one of the asked options contains this text. Use | or , between alternatives. The summary below still counts every trade.',
      oninput: () => {
        clearTimeout(recentSearchTimer);
        recentSearchTimer = setTimeout(() => {
          state.recentSearch = ui.rSearch.value;
          saveState();
          syncRecent(true);
          apply(true);
        }, 150);
      },
    });
    ui.rClearSearch = h('button', { type: 'button', text: 'Clear text', onclick: () => setState({ recentSearch: '' }) });
    ui.rWindow = h('select', { onchange: () => setState({ recentWindow: ui.rWindow.value }) },
      AGES.map(([k, label]) => h('option', { value: k, text: label })));
    ui.rFetch = h('button', {
      type: 'button',
      title: 'Keeps pressing "Load More" until the loaded trades reach back this far',
      onclick: () => (auto.running ? stopAuto('Stopped') : startAuto('recentWindow')),
    });
    ui.rMore = h('button', { type: 'button', text: 'Load more', onclick: () => clickLoadMore() });
    ui.rStatus = h('span', { class: 'tdx-muted' });
    ui.rAmount = h('select', { onchange: () => setAmountMode(ui.rAmount.value) },
      h('option', { value: 'auto', text: 'Auto' }),
      h('option', { value: 'bundle', text: 'One bundle for the price' }),
      h('option', { value: 'each', text: 'Stock, priced each' }));
    ui.rCount = h('span', {});
    ui.rNote = h('span', { class: 'tdx-muted' });
    ui.rHead = h('tr', {});
    ui.rBody = h('tbody', {});
    ui.rOtherTitle = h('summary', {});
    ui.rOtherBody = h('tbody', {});
    ui.rOther = h('details', { class: 'tdx-rates tdx-static' }, ui.rOtherTitle,
      h('div', { class: 'tdx-rates-scroll' }, h('table', {},
        h('thead', {}, h('tr', {},
          h('th', { text: 'Asked for' }),
          h('th', { class: 'tdx-num', text: 'Trades' }),
          h('th', { text: 'Latest' }))),
        ui.rOtherBody)));

    recentPanel = h('div', { class: 'tdx-panel tdx-recent' },
      h('div', { class: 'tdx-line tdx-head' },
        h('span', { text: 'Recent trades summary' }),
        h('button', {
          type: 'button', text: 'Reset all',
          title: 'Restore every option of this script to its default and forget the saved settings',
          onclick: resetAll,
        })),
      h('div', { class: 'tdx-line' }, ui.rSearch, ui.rClearSearch),
      h('div', { class: 'tdx-line' },
        h('label', {}, 'Summarise the last', ui.rWindow),
        ui.rFetch, ui.rMore, ui.rStatus),
      h('div', { class: 'tdx-line' },
        h('label', {
          title: 'How to read "8 x Item". Auto: priced each for Stock Listings, items with rolled stats and gear pages; one bundle for runes, gems and misc. Saved separately for each item page.',
        }, 'Amount "N x" means', ui.rAmount)),
      h('div', { class: 'tdx-line' }, ui.rCount),
      h('div', { class: 'tdx-line' }, ui.rNote),
      h('div', { class: 'tdx-rates tdx-static' },
        h('div', { class: 'tdx-rates-scroll', style: 'max-height:340px' }, h('table', {}, h('thead', {}, ui.rHead), ui.rBody))),
      ui.rOther);
    syncRecent();
  }

  function syncRecent(keepSearch) {
    if (!recentPanel) return;
    if (!keepSearch && ui.rSearch.value !== state.recentSearch) ui.rSearch.value = state.recentSearch;
    ui.rClearSearch.disabled = !state.recentSearch;
    ui.rWindow.value = state.recentWindow;
    ui.rAmount.value = currentAmountMode();
    ui.rFetch.textContent = auto.running ? 'Stop' : 'Fetch trades';
    ui.rFetch.classList.toggle('tdx-on', auto.running);
    ui.rStatus.textContent = auto.status;
  }

  // 0.0769 -> "1/13", 0.889 -> "0.889", 13 -> "13"
  function compactRate(r) {
    if (r < 1 && r > 0) {
      const inv = 1 / r;
      if (Math.abs(inv - Math.round(inv)) < 0.01 * inv) return `1/${Math.round(inv)}`;
    }
    return fmt(r);
  }
  const rangeText = (lo, hi) => (Math.abs(hi - lo) < 1e-9 ? compactRate(lo) : `${compactRate(lo)} – ${compactRate(hi)}`);

  function applyRecent(ctx, force) {
    injectStyle();
    if (!recentPanel) buildRecentPanel();
    const anchor = ctx.bar || null;
    if (!recentPanel.isConnected || (anchor && recentPanel.previousElementSibling !== anchor)) {
      if (anchor) anchor.insertAdjacentElement('afterend', recentPanel); else ctx.root.prepend(recentPanel);
    }

    const offerId = (el) => { const info = el.querySelector('.offer-info'); return (info && info.id) || ''; };
    const rowEls = [...ctx.root.querySelectorAll('.offer-row')];
    const ids = location.pathname + '|' + rowEls.map(offerId).join(',');
    const fresh = rowEls.every((r) => r._tdxSeen);
    if (!force && fresh && ids === lastSig) return;
    lastSig = ids;
    rowEls.forEach((r) => { r._tdxSeen = true; });
    syncTheme(recentPanel);

    // read every trade once (the page can repeat an offer after loading more)
    const seen = new Set();
    const rows = [];
    rowEls.forEach((el, i) => {
      const id = offerId(el);
      if (id && seen.has(id)) return;
      seen.add(id);
      rows.push(parseRow(el, i));
    });
    readAmounts(rows);

    const terms = searchTerms(state.recentSearch);
    for (const row of rows) {
      const matches = !terms.length || row.options.some((option) => optionMatches(option, terms));
      row.el.classList.toggle('tdx-hide', !matches);
    }
    const shown = rows.filter((row) => !row.el.classList.contains('tdx-hide')).length;

    const rune = pageRune();
    const rates = runeRates(rows, rune);
    if (rune && rows.length) saveRuneRates(rune, rates);

    const h1 = document.querySelector('.product-name h1');
    pageUnit = h1 && norm(h1.textContent) ? shortName(h1.textContent) : '';
    if (!pageUnit && rows.length) {            // no page heading: use the most common traded name
      const names = new Map();
      for (const r of rows) names.set(r.name, (names.get(r.name) || 0) + 1);
      pageUnit = shortName([...names.entries()].sort((a, b) => b[1] - a[1])[0][0]);
    }
    unit = pageUnit || 'unit';

    const windowMs = AGE_MS[state.recentWindow] || 3 * DAY;
    const label = (AGES.find(([k]) => k === state.recentWindow) || AGES[4])[1];
    const oldest = oldestRow(rows);
    // ages are coarse ("2 days ago"), so "inside the window" means strictly newer than it
    const inWindow = rows.filter((r) => r.age != null && r.age < windowMs);

    const items = new Map();       // paid item -> { exact trades, appearances in either/or trades }
    const others = new Map();      // either/or and multi-item trades, grouped by what was asked
    const item = (name) => {
      const key = norm(name).toLowerCase();
      let g = items.get(key);
      if (!g) { g = { name: norm(name), rates: [], alt: [], latest: null }; items.set(key, g); }
      return g;
    };
    const newer = (a, b) => (!a || (b.age != null && b.age < a.age) ? b : a);
    let exact = 0;
    for (const row of inWindow) {
      if (!row.options.length) continue;
      const single = row.options.length === 1 && row.options[0].items.length === 1;
      if (single) {
        const o = row.options[0];
        const g = item(o.items[0].name);
        g.rates.push(o.qty / row.div);
        g.latest = newer(g.latest, row);
        exact++;
        continue;
      }
      for (const o of row.options) {
        if (o.items.length === 1 && row.options.length > 1) item(o.items[0].name).alt.push(o.qty / row.div);
      }
      const asked = row.options
        .map((o) => o.items.map((it) => `${fmt(it.qty)} ${shortName(it.name)}`).join(' + '))
        .sort()                     // "1 Jah OR 1 Zod" and "1 Zod OR 1 Jah" are the same trade
        .join('  OR  ');
      const text = row.div !== 1 ? `${asked}   (for ${fmt(row.div)} ${unit})` : asked;
      let g = others.get(text);
      if (!g) { g = { text, n: 0, latest: null }; others.set(text, g); }
      g.n++;
      g.latest = newer(g.latest, row);
    }

    // table 1: trades paid with one item
    const groups = [...items.values()].sort((a, b) => b.rates.length - a.rates.length || b.alt.length - a.alt.length || a.name.localeCompare(b.name));
    ui.rHead.replaceChildren(
      h('th', { text: 'Paid with' }),
      h('th', { class: 'tdx-num', text: 'Trades' }),
      h('th', { text: 'Typical', title: 'The median trade' }),
      h('th', { text: `Paid per ${unit}`, title: 'Lowest to highest' }),
      h('th', {
        text: 'Price × trades',
        title: `Each price paid per ${unit} and how many trades used it. A standing listing bought several times in one go shows the total paid against one ${unit}, so an isolated high price is usually a multi-unit trade.`,
      }),
      h('th', { text: 'Latest' }),
      h('th', {
        text: 'In either/or trades',
        title: 'Trades whose price was "A or B or C": the page does not show which one was paid, so these are counted separately',
      }));
    ui.rBody.replaceChildren(...groups.map((g) => {
      g.rates.sort((a, b) => a - b);
      g.alt.sort((a, b) => a - b);
      const n = g.rates.length;
      const tally = new Map();
      for (const r of g.rates) { const k = compactRate(r); tally.set(k, (tally.get(k) || 0) + 1); }
      const parts = [...tally.entries()].sort((a, b) => b[1] - a[1]);
      const breakdown = parts.slice(0, 6).map(([k, c]) => `${k} ×${c}`).join(' · ') + (parts.length > 6 ? ` · +${parts.length - 6} more` : '');
      return h('tr', {},
        h('td', { text: g.name }),
        h('td', { class: 'tdx-num', text: n ? String(n) : '–' }),
        h('td', { text: n ? rateText(median(g.rates), unit) : '–' }),
        h('td', { text: n ? rangeText(g.rates[0], g.rates[n - 1]) : '–' }),
        h('td', { class: 'tdx-wrap', text: n ? breakdown : '–' }),
        h('td', { text: g.latest ? g.latest.ageText : '–' }),
        h('td', { text: g.alt.length ? `${g.alt.length}  (${rangeText(g.alt[0], g.alt[g.alt.length - 1])})` : '–' }));
    }));
    if (!groups.length) {
      ui.rBody.replaceChildren(h('tr', {}, h('td', { colspan: '7', text: rows.length ? `No trades inside the last ${label}.` : 'No trades loaded yet.' })));
    }

    // table 2: everything where the price paid is not a single known item
    const otherRows = [...others.values()].sort((a, b) => b.n - a.n || a.text.localeCompare(b.text));
    const otherCount = otherRows.reduce((sum, g) => sum + g.n, 0);
    ui.rOtherTitle.textContent = `Either/or and multi-item trades (${otherCount})`;
    ui.rOther.classList.toggle('tdx-hide', !otherCount);
    ui.rOtherBody.replaceChildren(...otherRows.map((g) => h('tr', {},
      h('td', { class: 'tdx-wrap', text: g.text }),
      h('td', { class: 'tdx-num', text: String(g.n) }),
      h('td', { text: g.latest ? g.latest.ageText : '–' }))));

    // readouts
    const n = rows.length;
    const parts = [`${n} trade${n === 1 ? '' : 's'} loaded${oldest ? `, oldest ${oldest.ageText}` : ''}`];
    if (terms.length) parts.unshift(`Showing ${shown} of ${n}`);
    if (n) {
      const span = Math.max(Math.min(windowMs, oldest ? oldest.age : windowMs), 6 * HOUR) / DAY;
      const perDay = inWindow.length / span;
      parts.push(`${inWindow.length} in the last ${label} (about ${perDay >= 10 ? Math.round(perDay) : fmt(perDay)} a day)`);
      parts.push(`${exact} paid with a single item, ${otherCount} either/or or multi-item`);
      const saved = Object.keys(rates).length;
      if (rune) parts.push(`Saved ${saved} rune rate${saved === 1 ? '' : 's'} for ${runeName(rune)}`);
    }
    ui.rCount.textContent = parts.join(' · ');

    const hasBtn = !!findLoadMore(ctx.root);
    const reached = !!oldest && oldest.age >= windowMs;
    ui.rMore.disabled = !hasBtn || auto.running;
    ui.rFetch.disabled = !auto.running && (!hasBtn || reached);
    ui.rNote.textContent = !n ? ''
      : reached ? `Covers the full ${label}.`
        : hasBtn ? `Loaded trades only go back ${oldest ? oldest.ageText.replace(/\s*ago$/, '') : 'a short way'} — press "Fetch trades" to load the full ${label}.`
          : `This is all the history Traderie shows for this item.`;
    ui.rNote.parentElement.classList.toggle('tdx-hide', !ui.rNote.textContent);
    renderRoutes(recentPanel);
  }

  /* ------------------------------------------------------------------ *
   * Rune routes: what one rune turns into, directly or through one other rune
   * ------------------------------------------------------------------ */
  // "Ber Rune" -> "ber" ('' for anything that is not a rune)
  function runeKey(name) {
    const key = shortName(name).toLowerCase();
    return / rune$/i.test(norm(name)) && RUNE_KEYS.includes(key) ? key : '';
  }
  const runeName = (key) => RUNES[RUNE_KEYS.indexOf(key)];
  const pageRune = () => runeKey(pageSlug().replace(/-/g, ' '));
  // location.search carries the platform, mode and ladder filters
  const recentHref = (key) => `/diablo2resurrected/product/${key}-rune/recent${location.search}`;

  // median completed price in each other rune, per one of this page's rune
  function runeRates(rows, rune) {
    const paid = new Map();
    for (const row of rows) {
      if (row.age == null || row.age >= RUNE_RATE_MAX_AGE) continue;
      // an either/or trade does not show which option was paid
      if (row.options.length !== 1) continue;
      const option = row.options[0];
      if (option.items.length !== 1) continue;
      const key = runeKey(option.items[0].name);
      if (!key || key === rune) continue;
      if (!paid.has(key)) paid.set(key, []);
      paid.get(key).push(option.qty / row.div);
    }
    const rates = {};
    for (const [key, perUnit] of paid) {
      perUnit.sort((a, b) => a - b);
      rates[key] = { perUnit: median(perUnit), trades: perUnit.length };
    }
    return rates;
  }

  function loadRuneRecords() {
    try {
      const saved = JSON.parse(localStorage.getItem(RUNE_STORE_KEY) || '{}');
      return saved && typeof saved === 'object' ? saved : {};
    } catch (e) {
      return {};
    }
  }

  function saveRuneRates(rune, rates) {
    const records = loadRuneRecords();
    records[rune] = { savedAtMs: Date.now(), rates };
    try { localStorage.setItem(RUNE_STORE_KEY, JSON.stringify(records)); } catch (e) { /* storage full or blocked */ }
  }

  const runeRecordAge = (record) => Date.now() - record.savedAtMs;

  function freshRuneRecords(records) {
    const fresh = {};
    for (const key of Object.keys(records)) {
      if (runeRecordAge(records[key]) <= RUNE_RATE_MAX_AGE) fresh[key] = records[key];
    }
    return fresh;
  }

  // how many `to` runes one `from` rune trades for: { rate, trades }, or null when no page has the pair
  function exchange(records, from, to) {
    const sold = records[from] && records[from].rates[to];
    const bought = records[to] && records[to].rates[from];
    const fromPage = sold ? { rate: sold.perUnit, trades: sold.trades } : null;
    const toPage = bought ? { rate: 1 / bought.perUnit, trades: bought.trades } : null;
    if (!fromPage || !toPage) return fromPage || toPage;
    return fromPage.trades >= toPage.trades ? fromPage : toPage;
  }

  // the rune to trade through that ends with the most `to`: { stop, first, total }, or null
  function bestStop(records, from, to) {
    let best = null;
    for (const stop of RUNE_KEYS) {
      if (stop === from || stop === to) continue;
      const first = exchange(records, from, stop);
      const second = exchange(records, stop, to);
      if (!first || !second) continue;
      const total = first.rate * second.rate;
      if (!best || total > best.total) best = { stop, first, total };
    }
    return best;
  }

  function buildRoutes() {
    ui.routesTitle = h('summary', {});
    ui.routesBody = h('tbody', {});
    ui.routesLinks = h('div', { class: 'tdx-routes-note' });
    ui.routes = h('details', { class: 'tdx-rates tdx-static tdx-routes', open: true }, ui.routesTitle,
      h('div', { class: 'tdx-rates-scroll' }, h('table', {},
        h('thead', {}, h('tr', {},
          h('th', { text: 'End with' }),
          h('th', { text: 'Direct', title: 'Median completed trade, and how many trades it comes from' }),
          h('th', { text: 'Best route', title: 'Trading through one other rune, shown when it beats the direct trade' }),
          h('th', { class: 'tdx-num', text: 'Gain', title: 'How much more the best route ends with than the direct trade' }))),
        ui.routesBody)),
      ui.routesLinks);
  }

  // "12.5 Ist → 1 Jah → 24 Mal": each rate is how many of the next rune one of the previous buys
  function chainText(runes, rates) {
    const quantities = [1];
    for (const rate of rates) quantities.push(quantities[quantities.length - 1] * rate);
    // the scarcest rune counts as 1 because nobody can trade for 0.08 of a Jah
    const smallest = Math.min(...quantities);
    return runes.map((key, i) => `${fmt(quantities[i] / smallest)} ${runeName(key)}`).join(' → ');
  }

  function routeRow(records, from, to) {
    const direct = exchange(records, from, to);
    const route = bestStop(records, from, to);
    if (!direct && !route) return null;
    const better = !!route && (!direct || route.total > direct.rate + 1e-9);
    const gainPercent = better && direct ? (route.total / direct.rate - 1) * 100 : 0;
    const directText = direct
      ? `${chainText([from, to], [direct.rate])} · ${direct.trades} trade${direct.trades === 1 ? '' : 's'}`
      : '–';
    const routeText = better
      ? chainText([from, route.stop, to], [route.first.rate, route.total / route.first.rate])
      : '–';
    return h('tr', {},
      h('td', {}, h('a', { href: recentHref(to), text: runeName(to), title: `Recent trades for ${runeName(to)}` })),
      h('td', { text: directText }),
      h('td', { text: routeText }),
      h('td', { class: 'tdx-num', text: gainPercent > 0 ? `+${fmt(gainPercent)}%` : '–' }));
  }

  // every rune's Recent Trades tab, marked with how old its saved rates are
  function runeLinks(records) {
    return RUNE_KEYS.slice().reverse().map((key) => {
      const record = records[key];
      let mark = '';
      if (record) {
        const age = runeRecordAge(record);
        mark = age <= RUNE_RATE_MAX_AGE ? ' ✓' : ` (${Math.floor(age / DAY)} days old)`;
      }
      return h('a', { href: recentHref(key), class: record ? '' : 'tdx-muted', text: `${runeName(key)}${mark}` });
    });
  }

  function renderRoutes(host) {
    if (!ui.routes) buildRoutes();
    const from = pageRune();
    if (!from) { ui.routes.remove(); return; }
    if (ui.routes.parentElement !== host) host.append(ui.routes);

    const records = loadRuneRecords();
    const fresh = freshRuneRecords(records);
    const targets = RUNE_KEYS.filter((key) => key !== from).reverse();
    const trs = targets.map((to) => routeRow(fresh, from, to)).filter(Boolean);
    ui.routesTitle.textContent = `Rune routes from ${runeName(from)}`;
    ui.routesBody.replaceChildren(...trs);
    if (!trs.length) {
      ui.routesBody.replaceChildren(h('tr', {}, h('td', { colspan: '4', text: 'No saved rates yet. Open a rune\'s Recent Trades tab to save its rates.' })));
    }

    const days = Math.round(RUNE_RATE_MAX_AGE / DAY);
    ui.routesLinks.replaceChildren(`Recent Trades (✓ saved in the last ${days} days): `);
    runeLinks(records).forEach((link, i) => ui.routesLinks.append(i ? ' · ' : '', link));
  }

  /* ------------------------------------------------------------------ *
   * Load More
   * ------------------------------------------------------------------ */
  function clickLoadMore() {
    const sc = activeScope();
    const btn = sc && findLoadMore(sc.root);
    if (!btn) return false;
    btn.click();
    return true;
  }

  const countRows = () => {
    const sc = activeScope();
    return sc ? sc.root.querySelectorAll(sc.rowSel).length : 0;
  };

  function currentOldestAge() {
    const sc = activeScope();
    if (!sc) return null;
    let max = null;
    for (const el of sc.root.querySelectorAll(`${sc.rowSel} .listing-date-compact-slider, ${sc.rowSel} [class*="listing-date"]`)) {
      const age = parseAge(el.textContent);
      if (age != null && (max == null || age > max)) max = age;
    }
    return max;
  }

  async function waitFor(test, timeout) {
    const end = Date.now() + timeout;
    while (Date.now() < end) {
      if (!auto.running) return false;
      if (test()) return true;
      await sleep(200);
    }
    return test();
  }

  function stopAuto(status) {
    auto.running = false;
    auto.status = status || '';
    syncControls();
    apply(true);
  }

  async function startAuto(untilKey) {
    if (auto.running) return;
    const until = state[untilKey || 'autoUntil'];
    const target = AGE_MS[until] || 3 * DAY;
    const label = (AGES.find(([k]) => k === until) || AGES[4])[1];
    auto.running = true;
    auto.status = 'Loading…';
    syncControls();
    apply(true);

    let clicks = 0, stalls = 0;
    while (auto.running) {
      const oldest = currentOldestAge();
      if (oldest != null && oldest >= target) { stopAuto(`Reached ${label}`); return; }
      if (clicks >= AUTO_MAX_CLICKS) { stopAuto(`Stopped after ${clicks} loads`); return; }

      const ready = await waitFor(() => { const c = activeScope(); return !!(c && findLoadMore(c.root)); }, 4000);
      if (!auto.running) return;
      if (!ready) { stopAuto('Nothing more to load'); return; }

      const before = countRows();
      clickLoadMore();
      clicks++;
      const grew = await waitFor(() => countRows() > before, AUTO_WAIT);
      if (!auto.running) return;
      if (!grew) {
        stalls++;
        if (stalls >= 2) { stopAuto('No new trades arrived, stopped'); return; }
      } else {
        stalls = 0;
      }
      auto.status = `Loading… ${countRows()} trades`;
      syncControls();
      await sleep(AUTO_CLICK_DELAY);
    }
  }

  /* ------------------------------------------------------------------ *
   * Keep up with the page (it re-renders and navigates without reloading)
   * ------------------------------------------------------------------ */
  const isMine = (node) => {
    const el = node.nodeType === 1 ? node : node.parentElement;
    return !!(el && el.closest && el.closest('.tdx-panel, .tdx-extra, #tdx-style'));
  };

  let timer = 0;
  const schedule = () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      try { apply(false); } catch (e) { console.error('[traderie ask filters]', e); }
    }, 200);
  };

  new MutationObserver((mutations) => {
    for (const m of mutations) {
      if (isMine(m.target)) continue;
      const added = [...m.addedNodes], removed = [...m.removedNodes];
      const mineOnly = added.every(isMine) && removed.length === 0 && added.length > 0;
      if (mineOnly) continue;
      schedule();
      return;
    }
  }).observe(document.body, { childList: true, subtree: true });

  schedule();
})();

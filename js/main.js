// main.js — connects the input panel to the AWV engine and draws the results.
//
//   form inputs -> readForm() -> runForecast()   -> sample-path table   (instant)
//                            \-> Web Worker      -> Monte Carlo charts  (after a short pause)

import * as AWV from './awv.js';
import * as PWE2 from './pwe2.js';
import { FREQUENCIES, PREMIUM_TERM_YEARS, summarise, validateInvestment } from './awv.js';
import { makeTrialShocks } from './rng.js';
import { drawAll, clearAll, drawDepletion } from './charts.js';
import { buildCells, renderSensitivity, renderLegend } from './sensitivity.js';
import { buildWithdrawalCells, depletionSeries, RISK_THRESHOLD } from './withdrawal.js';

const FUND_CODES = ['F1', 'F2', 'F3', 'F4'];
const $ = (id) => document.getElementById(id);

let plan; // the selected product's plan file (data/awv_plan.json or data/pwe2_plan.json)

// The products on offer. 'years' is the allowed range for the premium payment years slider.
const PRODUCTS = {
  awv: {
    file: 'data/awv_plan.json', name: 'AIA Wealth Venture (AWV)', short: 'AIA Wealth Venture (AWV)',
    years: { min: 1, max: 8 }, defaults: { premium: 10000, premiumYears: 8 },
    blurb: 'Eight-year premium term, with welcome, investment and performance bonuses.',
  },
  pwe2: {
    file: 'data/pwe2_plan.json', name: 'AIA Platinum Wealth Elite 2.0 (PWE2)', short: 'AIA Platinum Wealth Elite 2.0 (PWE2)',
    years: { min: 5, max: 10 }, defaults: { premium: 50000, premiumYears: 5 },
    blurb: 'Regular premium for 5 to 10 years, or a single premium. Premium charge up front, no bonuses, insured amount from $500,000.',
  },
};
let product = 'awv';
const runForecast = (pl, inputs) => (pl.engine === 'pwe2' ? PWE2.runForecast : AWV.runForecast)(pl, inputs);
let fundStats = null; // data/fund_stats.json: return and volatility history for many funds (optional)

// Starting values: these mirror the notebook (cells 2, 4, 13).
const DEFAULTS = {
  age: 57, gender: 'Male',
  product: 'awv', smoker: '0', premiumType: 'Regular', insuredAmount: 500000, tpdRider: false,
  premium: 10000, frequency: 'Annual',
  premiumYears: 8, endAge: 100, reinvestYears: 10,
  wdDivOn: true, wdAdhocYear: 11, wdAdhocAmt: 20000, wdRegRate: 4, wdRegStart: 11,
  'F1-name': 'Fund 1', 'F2-name': 'Fund 2', 'F3-name': 'Fund 3', 'F4-name': 'Fund 4',
  'F1-weight': 100, 'F2-weight': 0, 'F3-weight': 0, 'F4-weight': 0,
  'F1-pick': '', 'F2-pick': '', 'F3-pick': '', 'F4-pick': '', 'F1-win': '5Y', 'F2-win': '5Y', 'F3-win': '5Y', 'F4-win': '5Y',
  'F1-fmc': 0, 'F2-fmc': 0, 'F3-fmc': 0, 'F4-fmc': 0,
  'F1-nav': 1, 'F1-mu': 5, 'F1-sigma': 10, 'F1-divy': 0,
  'F2-nav': 1, 'F2-mu': 5, 'F2-sigma': 10, 'F2-divy': 0,
  'F3-nav': 1, 'F3-mu': 5, 'F3-sigma': 10, 'F3-divy': 0,
  'F4-nav': 1, 'F4-mu': 5, 'F4-sigma': 10, 'F4-divy': 0,
  distribution: 'normal', trials: 10000, seed: 42,
};

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------
const money = (n, d = 2) =>
  '$' + n.toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });
const num = (el, fallback) => {
  const v = parseFloat(el.value);
  return Number.isFinite(v) ? v : fallback;
};
const clamp = (v, lo, hi) => Math.min(Math.max(v, lo), hi);

// Form field id -> short key used to save/restore a scenario in the page address.
const URL_KEYS = {
  product: 'prod', tpdRider: 'tpd', smoker: 'smk', premiumType: 'ptype', insuredAmount: 'ia',
  age: 'age', gender: 'sex', premium: 'prem', frequency: 'freq', premiumYears: 'py',
  endAge: 'end', reinvestYears: 'ry',
  wdDivOn: 'wdv', wdDivEnd: 'wde', wdAdhocOn: 'wao', wdAdhocYear: 'way', wdAdhocAmt: 'waa',
  wdRegOn: 'wro', wdRegRate: 'wrr', wdRegStart: 'wrs', wdRegEnd: 'wre',
  distribution: 'dist', trials: 'n', seed: 'seed',
};
const ASSUMPTION_KEYS = FUND_CODES.flatMap((c) => ['name', 'weight', 'mu', 'sigma', 'divy', 'nav', 'fmc', 'pick', 'win'].map((k) => `${c}-${k}`));

// ---------------------------------------------------------------------------
// Form <-> defaults <-> URL
// ---------------------------------------------------------------------------
function setField(id, value) {
  const el = $(id);
  if (el.type === 'checkbox') el.checked = !!value;
  else el.value = value;
}

// Put every fund back to its placeholder values (names and weights are left alone).
function resetFundAssumptions() {
  for (const code of FUND_CODES) {
    for (const k of ['nav', 'mu', 'sigma', 'divy', 'fmc']) setField(`${code}-${k}`, DEFAULTS[`${code}-${k}`]);
    setField(`${code}-pick`, '');
    showStatsHint(code);
  }
}

// ---------------------------------------------------------------------------
// Fund list (data/fund_stats.json): pick a fund and a history window to fill return and volatility
// ---------------------------------------------------------------------------
const STAT_WINDOWS = [['1Y', '1 year'], ['3Y', '3 years'], ['5Y', '5 years'], ['10Y', '10 years'], ['SI', 'Since inception']];
const prettyFund = (key) => (key === 'AIA_S' ? 'AIA S (Money Market Fund)' : key.replace(/_/g, ' '));

function buildStatsPickers() {
  for (const code of FUND_CODES) {
    $(`${code}-stats-row`).hidden = !fundStats;
    if (!fundStats) continue;
    $(`${code}-pick`).innerHTML =
      '<option value="">Type my own</option>' +
      Object.keys(fundStats).map((k) => `<option value="${k}">${prettyFund(k)}</option>`).join('');
    $(`${code}-win`).innerHTML = STAT_WINDOWS.map(([k, label]) => `<option value="${k}">${label}</option>`).join('');
  }
}

// Greys out windows the chosen fund has no history for, and shows where the numbers come from.
function showStatsHint(code) {
  const s = fundStats && fundStats[$(`${code}-pick`).value];
  for (const o of $(`${code}-win`).options) o.disabled = !!s && !s[o.value];
  $(`${code}-statshint`).textContent = s
    ? `${prettyFund($(`${code}-pick`).value)}: history since ${s.start}, data to ${s.as_of}. Fund-list returns are already after the fund's own charges, so leave the management charge at 0%. NAV, dividend % and weight are not in the list.`
    : '';
}

function applyStats(code, { fillName }) {
  const key = $(`${code}-pick`).value;
  const s = fundStats && fundStats[key];
  showStatsHint(code);
  if (!s) return;
  let win = $(`${code}-win`).value;
  if (!s[win]) { // this fund has no history for that window: use the longest one available
    win = ['10Y', '5Y', '3Y', 'SI', '1Y'].find((w) => s[w] && w !== win) || 'SI';
    $(`${code}-win`).value = win;
  }
  setField(`${code}-mu`, +(s[win].ann_return * 100).toFixed(2));
  setField(`${code}-sigma`, +(s[win].ann_vol * 100).toFixed(2));
  if (fillName) setField(`${code}-name`, prettyFund(key).slice(0, 30));
}

function loadFromUrl() {
  const q = new URLSearchParams(location.search);
  for (const [id, key] of Object.entries(URL_KEYS)) {
    if (!q.has(key)) continue;
    if ($(id).type === 'checkbox') $(id).checked = q.get(key) === '1';
    else $(id).value = q.get(key);
  }
}
function loadAssumptionsFromUrl() {
  const q = new URLSearchParams(location.search);
  for (const id of ASSUMPTION_KEYS) if (q.has(id)) $(id).value = q.get(id);
}
function saveToUrl() {
  const q = new URLSearchParams();
  for (const [id, key] of Object.entries(URL_KEYS)) q.set(key, $(id).type === 'checkbox' ? ($(id).checked ? '1' : '0') : $(id).value);
  for (const id of ASSUMPTION_KEYS) q.set(id, $(id).value);
  try { history.replaceState(null, '', '?' + q.toString()); } catch { /* ignore (e.g. file://) */ }
}

// ---------------------------------------------------------------------------
// Read the form into a plain object
// ---------------------------------------------------------------------------
function readForm() {
  // The user picks the age to calculate until; the number of policy years follows from it.
  const entryAge = clamp(Math.round(num($('age'), DEFAULTS.age)), 0, 99);
  const endAge = clamp(Math.round(num($('endAge'), DEFAULTS.endAge)), entryAge, 100);
  const projectionYears = endAge - entryAge + 1;
  const funds = {};
  for (const code of FUND_CODES) {
    funds[code] = {
      name: $(`${code}-name`).value.trim() || DEFAULTS[`${code}-name`],
      weight: clamp(num($(`${code}-weight`), 0), 0, 100) / 100,
      mu: num($(`${code}-mu`), 0) / 100,
      sigma: Math.max(num($(`${code}-sigma`), 0), 0) / 100,
      dividendYield: Math.max(num($(`${code}-divy`), 0), 0) / 100,
      fmc: Math.max(num($(`${code}-fmc`), 0), 0) / 100,
      price: num($(`${code}-nav`), 0) > 0 ? num($(`${code}-nav`), 0) : 1,
    };
  }

  // Withdrawal settings: dividends, a one-off dollar amount and a regular % withdrawal can be combined.
  const optYear = (id) => {
    const v = parseFloat($(id).value);
    return Number.isFinite(v) && v >= 1 ? Math.round(v) : null;
  };
  const reinvestSlider = clamp(Math.round(num($('reinvestYears'), 0)), 0, projectionYears);
  const withdrawals = {};
  if ($('wdDivOn').checked) {
    const until = optYear('wdDivEnd');
    if (until !== null) withdrawals.dividendsUntil = until;
  }
  if ($('wdAdhocOn').checked) {
    withdrawals.oneOff = {
      year: clamp(optYear('wdAdhocYear') ?? DEFAULTS.wdAdhocYear, 1, projectionYears),
      amount: Math.max(num($('wdAdhocAmt'), 0), 0),
    };
  }
  if ($('wdRegOn').checked) {
    withdrawals.regular = {
      startYear: clamp(optYear('wdRegStart') ?? DEFAULTS.wdRegStart, 1, projectionYears),
      endYear: optYear('wdRegEnd'),
      rate: clamp(num($('wdRegRate'), 0), 0, 100) / 100,
    };
  }
  // With "pay out dividends" unticked, dividends are always reinvested.
  const yearsToReinvest = $('wdDivOn').checked ? reinvestSlider : projectionYears;

  return {
    withdrawals,
    reinvestSlider,
    client: {
      entryAge,
      gender: $('gender').value,
      smoker: $('smoker').value === '1',
    },
    investment: {
      annualPremium: Math.max(num($('premium'), 0), 0),
      paymentFrequency: $('frequency').value,
      premiumPaymentYears: clamp(Math.round(num($('premiumYears'), 8)), PRODUCTS[product].years.min, PRODUCTS[product].years.max),
      premiumType: product === 'pwe2' ? $('premiumType').value : 'Regular',
      insuredAmount: Math.max(num($('insuredAmount'), DEFAULTS.insuredAmount), 0),
      tpdRider: product === 'pwe2' && $('tpdRider').checked,
      projectionYears,
      yearsToReinvest,
    },
    funds,
    distribution: $('distribution').value,
    seed: Math.max(Math.round(num($('seed'), DEFAULTS.seed)), 0),
    nTrials: clamp(Math.round(num($('trials'), DEFAULTS.trials)), 100, 100000),
  };
}

// ---------------------------------------------------------------------------
// Summary cards, table, messages
// ---------------------------------------------------------------------------
let lastRows = null;  // the sample path
let lastSim = null;   // the latest finished Monte Carlo (or null while running)

function renderCards() {
  if (!lastRows) { $('cards').innerHTML = ''; return; }
  const premiums = summarise(lastRows).premiumsPaid;
  const age = lastRows[lastRows.length - 1].age;
  const pending = '…';
  const sim = lastSim;
  const cards = [
    { k: `Median value at age ${age}`, v: sim ? money(sim.tavMed.at(-1), 0) : pending },
    { k: '5th percentile (bad case)', v: sim ? money(sim.tavP5.at(-1), 0) : pending },
    { k: '95th percentile (good case)', v: sim ? money(sim.tavP95.at(-1), 0) : pending },
    { k: 'Premiums paid', v: money(premiums, 0) },
  ];
  // Totals over the whole projection: the median trial, with the 5th-95th range underneath.
  const total = (k, arr) => ({
    k, v: sim ? money(arr[1], 0) : pending,
    s: sim ? `5th–95th: ${money(arr[0], 0)} – ${money(arr[2], 0)}` : '',
  });
  cards.push(
    total('Total dividends received (paid out + reinvested)', sim && sim.dividendsTotal),
    total('Total fees & charges', sim && sim.feesTotal),
    ...(plan.labels && plan.labels.noBonuses ? [] : [total('Total bonuses (benefits) received', sim && sim.bonusesTotal)]),
  );
  if (sim && sim.trialsNeedingTopup > 0) {
    const pct = (100 * sim.trialsNeedingTopup) / sim.n;
    cards.push({
      k: 'Trials where the policy would lapse (top-up needed)',
      v: `${pct < 1 ? pct.toFixed(2) : pct.toFixed(1)}%`, warn: true,
    });
  }
  $('cards').innerHTML = cards
    .map((c) => `<div class="card${c.warn ? ' warn' : ''}"><div class="k">${c.k}</div><div class="v">${c.v}</div>${c.s ? `<div class="s">${c.s}</div>` : ''}</div>`)
    .join('');
}

function renderTable(rows, inputs) {
  const active = FUND_CODES.filter((c) => inputs.funds[c].weight > 0);
  const m = (fn) => (r) => money(fn(r));

  const pw = plan.engine === 'pwe2';
  const cols = [
    ['Year', (r) => r.policyYear, 'txt'],
    ['Age', (r) => r.age, 'txt'],
    ...active.map((c) => [`${inputs.funds[c].name} NAV (start)`, m((r) => r.navBeg[c])]),
    ['Value (start)', m((r) => r.totalTavBeg)],
    ...(pw
      ? [
        ['Premium', m((r) => r.contribution)],
        ['Premium charge', m((r) => r.premiumCharge)],
        ['Invested (premium − charge)', m((r) => r.contributionAftBonuses)],
      ]
      : [
        ['Welcome bonus', m((r) => r.welcomeBonus)],
        ['Investment bonus', m((r) => r.investmentBonus)],
        ['Performance bonus', m((r) => r.performanceBonus)],
        ['Contribution + bonuses', m((r) => r.contributionAftBonuses)],
      ]),
    ['Dividends earned', m((r) => r.dividends)],
    ['Dividend use', (r) => r.decision, 'txt'],
    ['Withdrawal', m((r) => r.withdrawal)],
    ['Withdrawal charge', m((r) => r.partialWithdrawalCharge)],
    [pw ? 'Admin charge' : 'Supplementary charge', m((r) => r.supplementaryCharge)],
    [pw ? 'Insurance risk charge' : 'Benefit charge', m((r) => r.benefitCharge)],
    ...(pw && inputs.investment.tpdRider ? [['of which TPD rider', m((r) => r.tpdCharge)]] : []),
    ['Total fees & charges', m((r) => r.totalFees)],
    ...(pw ? [['No Lapse Privilege', (r) => (r.noLapseActive ? 'In force' : 'Not in force'), 'txt']] : []),
    ['Top-up required', m((r) => r.topupRequired)],
    ...active.map((c) => [`${inputs.funds[c].name} units (end)`, (r) => r.unitsEnd[c].toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })]),
    ...active.map((c) => [`${inputs.funds[c].name} value (end)`, m((r) => r.tavEnd[c])]),
    ['Total value (end)', m((r) => r.totalTavEnd)],
  ];

  const head = '<thead><tr>' + cols.map((c) => `<th>${c[0]}</th>`).join('') + '</tr></thead>';
  const body =
    '<tbody>' +
    rows
      .map((r) => {
        const cls = [r.fundSufficient ? '' : 'topup', r.decision === 'Withdraw' ? 'withdraw' : ''].join(' ').trim();
        return `<tr class="${cls}">` + cols.map((c) => `<td${c[2] ? ` class="${c[2]}"` : ''}>${c[1](r)}</td>`).join('') + '</tr>';
      })
      .join('') +
    '</tbody>';
  $('forecast').innerHTML = head + body;
}

function setMsg(id, text, kind) {
  const el = $(id);
  el.textContent = text || '';
  el.className = 'msg' + (kind ? ' ' + kind : '');
}

// ---------------------------------------------------------------------------
// Monte Carlo: runs in a Web Worker so the page never freezes
// ---------------------------------------------------------------------------
const chartEls = {
  hist: $('chart-hist'), tav: $('chart-tav'), surrender: $('chart-surrender'),
  fees: $('chart-fees'), breakdown: $('chart-breakdown'), cumulative: $('chart-cumulative'),
};
let worker = null;
let simTimer = null;

function stopWorker() {
  clearTimeout(simTimer);
  if (worker) { worker.terminate(); worker = null; }
}

function setStatus(text, { progress = null, isError = false } = {}) {
  const box = $('sim-status');
  box.hidden = !text;
  box.classList.toggle('error-text', isError);
  $('sim-text').textContent = text || '';
  $('sim-progress').hidden = progress === null;
  if (progress !== null) $('sim-progress').value = progress;
}

function startSimulation(inputs) {
  stopWorker();
  const t0 = performance.now();
  setStatus(`Running ${inputs.nTrials.toLocaleString()} trials…`, { progress: 0 });

  try {
    worker = new Worker(new URL('./worker.js', import.meta.url), { type: 'module' });
  } catch (e) {
    setStatus('This browser could not start the background simulation.', { isError: true });
    return;
  }
  const mine = worker; // ignore messages from a worker we have since replaced
  worker.onmessage = (event) => {
    if (worker !== mine) return;
    const msg = event.data;
    if (msg.type === 'progress') {
      setStatus(`Running ${inputs.nTrials.toLocaleString()} trials… ${Math.round(msg.fraction * 100)}%`, { progress: msg.fraction });
    } else if (msg.type === 'done') {
      lastSim = msg.result;
      lastSim.labels = plan.labels || null;
      $('charts').classList.remove('stale');
      const plotlyOk = typeof Plotly !== 'undefined';
      const extras = chartExtras();
      if (plotlyOk) drawAll(chartEls, lastSim, extras);
      updateSurrenderNote(lastSim, extras);
      updateCumulativeNote(lastSim);
      renderCards();
      const secs = ((performance.now() - t0) / 1000).toFixed(1);
      setStatus(
        `${lastSim.n.toLocaleString()} trials in ${secs} s` +
          (plotlyOk ? '' : ' · charts unavailable: js/plotly.min.js did not load'),
        { isError: !plotlyOk }
      );
      mine.terminate();
      worker = null;
    } else if (msg.type === 'error') {
      setStatus('Simulation failed: ' + msg.message, { isError: true });
    }
  };
  worker.onerror = (e) => {
    if (worker !== mine) return;
    setStatus('Simulation failed to start. If you opened the page from your computer, use the GitHub Pages address instead.', { isError: true });
  };

  const { seed, nTrials, ...forecastInputs } = inputs;
  worker.postMessage({
    plan, inputs: forecastInputs, nTrials, seed, fundCodes: FUND_CODES,
  });
}

// ---------------------------------------------------------------------------
// Sensitivity analysis: one simulation for every (return, volatility) pair in the grid
// ---------------------------------------------------------------------------
let lastInputs = null;  // the inputs behind lastRows (null when the inputs are invalid)
let sensGrid = null;    // finished results, or null
let sensWorkers = [];   // running background workers (empty when idle)
let sensRunKey = null;  // sensKeyOf() of the inputs the current run was started with

// Everything that changes the grid EXCEPT each fund's return and volatility (the grid replaces those).
function sensKeyOf(inputs) {
  const funds = {};
  for (const [code, f] of Object.entries(inputs.funds)) funds[code] = { weight: f.weight, dividendYield: f.dividendYield, price: f.price, fmc: f.fmc };
  return JSON.stringify({
    client: inputs.client, investment: inputs.investment, funds, withdrawals: inputs.withdrawals,
    distribution: inputs.distribution, seed: inputs.seed,
  });
}

function setSensStatus(text, { progress = null, isError = false } = {}) {
  const box = $('sens-status');
  box.hidden = !text;
  box.classList.toggle('error-text', isError);
  $('sens-text').textContent = text || '';
  $('sens-progress').hidden = progress === null;
  if (progress !== null) $('sens-progress').value = progress;
}

function stopSensitivity() {
  sensWorkers.forEach((w) => w.terminate());
  sensWorkers = [];
  $('sens-run').disabled = !lastInputs;
}

// Redraw the table from stored results (no re-simulation: changing the metric or age is instant).
function renderSens() {
  const has = !!sensGrid;
  $('sens-empty').hidden = has;
  $('sens-legend').hidden = !has;
  $('sens-age').disabled = !has;
  if (!has) {
    $('sens-table').innerHTML = '';
    $('sens-note').textContent = '';
    $('sens-age').innerHTML = '';
    $('sens-stale').hidden = true;
    $('sens-wrap').classList.remove('stale');
    return;
  }

  // "At age" choices: every 5th age, plus the final age. Keep the user's choice if still available.
  const ages = sensGrid.ages;
  const last = ages[ages.length - 1];
  const choices = ages.filter((a) => a % 5 === 0 || a === last);
  const select = $('sens-age');
  const previous = Number(select.value);
  select.innerHTML = choices.map((a) => `<option value="${a}">${a}</option>`).join('');
  select.value = String(choices.includes(previous) ? previous : last);

  const metric = $('sens-metric').value;
  renderSensitivity($('sens-table'), sensGrid, { metric, yearIndex: ages.indexOf(Number(select.value)) });
  renderLegend($('sens-legend'), metric);
  $('sens-note').textContent =
    `Each cell is ${sensGrid.n.toLocaleString()} trials (seed ${sensGrid.seed}). Return is the annual price return before ` +
    'dividends, and return and volatility are applied to every fund in your mix. Colours compare the value with the ' +
    'premiums paid in by that age. Hover or tap a cell for the exact figure.';
}

// Grey the table out when the inputs no longer match the ones it was calculated with.
function checkSensStale() {
  const stale = !!sensGrid && !!lastInputs && sensGrid.key !== sensKeyOf(lastInputs);
  $('sens-wrap').classList.toggle('stale', stale);
  $('sens-stale').hidden = !stale;
}

function startSensitivity() {
  if (!lastInputs || !lastRows) return;
  stopSensitivity();
  const inputs = lastInputs;
  sensRunKey = sensKeyOf(inputs);
  const nTrials = Number($('sens-trials').value);
  const cells = buildCells();
  const workerCount = Math.max(1, Math.min(4, navigator.hardwareConcurrency || 2, cells.length));
  const { seed, nTrials: _mainTrials, ...forecastInputs } = inputs;
  const results = {};
  const t0 = performance.now();
  $('sens-run').disabled = true;
  setSensStatus(`Running ${cells.length} simulations of ${nTrials.toLocaleString()} trials…`, { progress: 0 });

  const fail = (message) => {
    stopSensitivity();
    setSensStatus(message, { isError: true });
  };

  for (let i = 0; i < workerCount; i++) {
    let w;
    try {
      w = new Worker(new URL('./worker.js', import.meta.url), { type: 'module' });
    } catch (e) {
      fail('This browser could not start background workers.');
      return;
    }
    sensWorkers.push(w);
    w.onmessage = (event) => {
      if (!sensWorkers.includes(w)) return; // from a run we have since cancelled
      const msg = event.data;
      if (msg.type === 'cell') {
        results[msg.key] = msg.result;
        const done = Object.keys(results).length;
        setSensStatus(`Running ${cells.length} simulations of ${nTrials.toLocaleString()} trials… ${done}/${cells.length}`, { progress: done / cells.length });
        if (done === cells.length) {
          let paid = 0;
          sensGrid = {
            cells: results, n: nTrials, seed, key: sensKeyOf(inputs),
            ages: lastRows.map((r) => r.age),
            cumPremiums: lastRows.map((r) => (paid += r.contribution)),
          };
          stopSensitivity();
          setSensStatus(`${cells.length} simulations × ${nTrials.toLocaleString()} trials in ${((performance.now() - t0) / 1000).toFixed(1)} s`);
          renderSens();
          checkSensStale();
        }
      } else if (msg.type === 'error') {
        fail('Sensitivity analysis failed: ' + msg.message);
      }
    };
    w.onerror = () => fail('Sensitivity analysis failed to start. If you opened the page from your computer, use the GitHub Pages address instead.');
    w.postMessage({
      type: 'cells', plan, inputs: forecastInputs, nTrials, seed, fundCodes: FUND_CODES,
      cells: cells.filter((_, j) => j % workerCount === i),
    });
  }
}

// ---------------------------------------------------------------------------
// Run a list of grid cells (see worker.js) across a few background workers.
// Returns a handle: handle.stop() cancels everything.
// ---------------------------------------------------------------------------
function runCellJobs({ cells, inputs, nTrials, seed, onCell, onDone, onFail }) {
  const workers = [];
  const handle = { stop() { workers.forEach((w) => w.terminate()); workers.length = 0; } };
  const count = Math.max(1, Math.min(4, navigator.hardwareConcurrency || 2, cells.length));
  let received = 0;
  for (let i = 0; i < count; i++) {
    let w;
    try {
      w = new Worker(new URL('./worker.js', import.meta.url), { type: 'module' });
    } catch (e) {
      handle.stop();
      onFail('This browser could not start background workers.');
      return handle;
    }
    workers.push(w);
    w.onmessage = (event) => {
      if (!workers.includes(w)) return; // from a run we have since cancelled
      const msg = event.data;
      if (msg.type === 'cell') {
        received++;
        onCell(msg.key, msg.result, received);
        if (received === cells.length) { handle.stop(); onDone(); }
      } else if (msg.type === 'error') {
        handle.stop();
        onFail('Failed: ' + msg.message);
      }
    };
    w.onerror = () => {
      if (!workers.includes(w)) return;
      handle.stop();
      onFail('Failed to start. If you opened the page from your computer, use the GitHub Pages address instead.');
    };
    w.postMessage({
      type: 'cells', plan, inputs, nTrials, seed, fundCodes: FUND_CODES,
      cells: cells.filter((_, j) => j % count === i),
    });
  }
  return handle;
}

// ---------------------------------------------------------------------------
// Withdrawal analysis: probability of account depletion at different withdrawal rates
// ---------------------------------------------------------------------------
let depGrid = null;   // finished results, or null
let depRun = null;    // handle of the running analysis, or null when idle
let depRunKey = null; // depKeyOf() of the inputs the running analysis started with

// Everything that changes this analysis (unlike the sensitivity table, fund returns DO matter here).
function depKeyOf(inputs) {
  return JSON.stringify({
    client: inputs.client, investment: inputs.investment, funds: inputs.funds,
    withdrawals: { ...inputs.withdrawals, regular: inputs.withdrawals.regular ? { ...inputs.withdrawals.regular, rate: 0 } : null },
    distribution: inputs.distribution, seed: inputs.seed,
  });
}
// The chart varies the regular withdrawal rate. It starts in the year you chose for the regular
// withdrawal, or else the year after the "reinvest dividends through year N" setting.
const depStartYear = (inputs) =>
  inputs.withdrawals.regular ? inputs.withdrawals.regular.startYear : inputs.reinvestSlider + 1;
const depPossible = (inputs) => depStartYear(inputs) <= inputs.investment.projectionYears;

function setDepStatus(text, { progress = null, isError = false } = {}) {
  const box = $('dep-status');
  box.hidden = !text;
  box.classList.toggle('error-text', isError);
  $('dep-text').textContent = text || '';
  $('dep-progress').hidden = progress === null;
  if (progress !== null) $('dep-progress').value = progress;
}

function stopDepletion() {
  if (depRun) depRun.stop();
  depRun = null;
  $('dep-run').disabled = !(lastInputs && depPossible(lastInputs));
}

function renderDepletion() {
  const el = $('chart-depletion');
  const has = !!depGrid;
  $('dep-empty').hidden = has;
  if (!has) {
    if (typeof Plotly !== 'undefined') { try { Plotly.purge(el); } catch { /* never drawn */ } }
    el.innerHTML = '';
    $('dep-note').textContent = '';
    $('dep-stale').hidden = true;
    $('dep-wrap').classList.remove('stale');
    return;
  }
  const data = depletionSeries(depGrid);
  if (typeof Plotly !== 'undefined') {
    drawDepletion(el, data, { startAge: depGrid.startAge, n: depGrid.n, threshold: RISK_THRESHOLD });
  }
  const pct = (x) => `${Math.round(x * 100)}%`;
  const verdict =
    data.sustainable === null
      ? `Even with no withdrawals, more than ${pct(RISK_THRESHOLD)} of trials run out of money by age ${data.finalAge}.`
      : `The highest rate here with at most a ${pct(RISK_THRESHOLD)} chance of depletion by age ${data.finalAge} is ${pct(data.sustainable)}` +
        (data.sustainable === data.rates[data.rates.length - 1] ? ' (the top of the range).' : '.');
  $('dep-note').textContent =
    `Regular withdrawals start at age ${depGrid.startAge}: each year you withdraw the rate × the account value on that day, as a fixed dollar ` +
    `amount with no inflation increase. Your other withdrawal settings still apply. Depleted = the account can no longer pay the withdrawal and ` +
    `charges, or a withdrawal would leave less than the policy's $10,000 minimum. Each point is ${depGrid.n.toLocaleString()} trials (seed ${depGrid.seed}), using your current fund assumptions. ${verdict}`;
}

function checkDepStale() {
  const stale = !!depGrid && !!lastInputs && depGrid.key !== depKeyOf(lastInputs);
  $('dep-wrap').classList.toggle('stale', stale);
  $('dep-stale').hidden = !stale;
}

function refreshDepInfo(inputs) {
  if (depPossible(inputs)) {
    const startYear = depStartYear(inputs);
    $('dep-info').textContent =
      `Regular withdrawals would start at age ${inputs.client.entryAge + startYear - 1} (policy year ${startYear}), ` +
      (inputs.withdrawals.regular
        ? 'the start year you chose under Withdrawals.'
        : `the year after your "Reinvest dividends through year ${inputs.reinvestSlider}" setting.`) +
      ' Your other withdrawal settings (dividends, one-off) still apply.';
  } else {
    $('dep-info').textContent =
      'There is no withdrawal period in this projection. Pick an earlier start year, or lower "Reinvest dividends through year" below the end age.';
  }
  $('dep-run').disabled = !!depRun || !depPossible(inputs);
}

function startDepletion() {
  if (!lastInputs || !lastRows || !depPossible(lastInputs)) return;
  stopDepletion();
  const inputs = lastInputs;
  const key = depKeyOf(inputs);
  depRunKey = key;
  const startYear = depStartYear(inputs);
  const nTrials = Number($('dep-trials').value);
  const cells = buildWithdrawalCells(startYear);
  const { seed, nTrials: _mainTrials, ...forecastInputs } = inputs;
  const results = {};
  const ages = lastRows.map((r) => r.age);
  const t0 = performance.now();
  $('dep-run').disabled = true;
  setDepStatus(`Running ${cells.length} simulations of ${nTrials.toLocaleString()} trials…`, { progress: 0 });

  depRun = runCellJobs({
    cells, inputs: forecastInputs, nTrials, seed,
    onCell: (cellKey, result, done) => {
      results[cellKey] = result;
      setDepStatus(`Running ${cells.length} simulations of ${nTrials.toLocaleString()} trials… ${done}/${cells.length}`, { progress: done / cells.length });
    },
    onDone: () => {
      depGrid = { cells: results, n: nTrials, seed, key, ages, startAge: inputs.client.entryAge + startYear - 1 };
      depRun = null;
      setDepStatus(`${cells.length} simulations × ${nTrials.toLocaleString()} trials in ${((performance.now() - t0) / 1000).toFixed(1)} s`);
      renderDepletion();
      checkDepStale();
      refreshDepInfo(lastInputs || inputs);
    },
    onFail: (message) => {
      depRun = null;
      setDepStatus('Withdrawal analysis. ' + message, { isError: true });
      refreshDepInfo(lastInputs || inputs);
    },
  });
}

// ---------------------------------------------------------------------------
// Surrender-value chart helpers
// ---------------------------------------------------------------------------
// Cumulative premiums and the full-surrender charge factor for each policy year.
function chartExtras() {
  let paid = 0;
  return {
    cumPremiums: lastRows.map((r) => (paid += r.contribution)),
  };
}

function updateCumulativeNote(sim) {
  if (plan.labels && plan.labels.noBonuses) { $('cumulative-note').textContent = `${plan.name} has no bonuses, so this chart shows fees and charges only. They include the premium charge taken from each premium.`; return; }
  const i = sim.cumBonusMed.findIndex((b, k) => b > 0 && b >= sim.cumFeeMed[k]);
  $('cumulative-note').textContent = i < 0
    ? 'Median cumulative bonuses stay below median cumulative fees & charges for the whole projection.'
    : `Median cumulative bonuses first reach cumulative fees & charges at age ${sim.ages[i]} (policy year ${i + 1}).`;
}

function updateSurrenderNote(sim, extras) {
  const surrender = sim.surrMed;
  const firstAge = (series) => {
    const i = series.findIndex((v, k) => extras.cumPremiums[k] > 0 && v >= extras.cumPremiums[k]);
    return i < 0 ? 'never within the projection' : `age ${sim.ages[i]}`;
  };
  if (plan.engine === 'pwe2') {
    const t = plan.fullSurrenderCharge[lastInputs && lastInputs.investment.premiumType === 'Single' ? 'single' : 'regular'];
    $('surrender-note').textContent =
      `Surrender value = account value − full-surrender charge × premium-unit value (reinvested dividends carry no surrender charge). The charge is ${Math.round(t[0] * 100)}% in year 1, falling to ${Math.round(t[4] * 100)}% in year 5, and 0% from year 6. ` +
      `Median account value first reaches the premiums paid at ${firstAge(sim.tavMed)}; median surrender value at ${firstAge(surrender)}.`;
    return;
  }
  const pct = (y) => `${Math.round((plan.fullSurrenderCharge[String(y)] ?? 0) * 100)}%`;
  $('surrender-note').textContent =
    `Surrender value = account value − full-surrender charge × regular-premium value (reinvested dividends carry no surrender charge). The charge is ${pct(1)} in year 1, falling to ${pct(10)} in year 10, ` +
    `and 0% from year 11. Median account value first reaches the premiums paid at ${firstAge(sim.tavMed)}; median surrender value at ${firstAge(surrender)}.`;
}

// ---------------------------------------------------------------------------
// Main update: runs on every input change
// ---------------------------------------------------------------------------
function update() {
  const inputs = readForm();
  const { investment } = inputs;

  // Slider labels and limits
  $('reinvestYears').max = investment.projectionYears;
  $('premiumYears-out').textContent = investment.premiumPaymentYears;
  $('endAge').min = inputs.client.entryAge;
  $('endAge-out').textContent = `${inputs.client.entryAge + investment.projectionYears - 1} (${investment.projectionYears} year${investment.projectionYears === 1 ? '' : 's'})`;
  $('reinvestYears-out').textContent = inputs.reinvestSlider;
  for (const [on, box] of [['wdDivOn', 'wdDiv-fields'], ['wdAdhocOn', 'wdAdhoc-fields'], ['wdRegOn', 'wdReg-fields']]) {
    $(box).hidden = !$(on).checked;
  }
  $('reinvestYears').disabled = !$('wdDivOn').checked;
  $('wdDiv-hint').textContent = `Dividends are reinvested through year ${inputs.reinvestSlider} (set under Investment), then paid out as income.`;
  for (const id of ['wdDivEnd', 'wdAdhocYear', 'wdRegStart', 'wdRegEnd']) $(id).max = investment.projectionYears;
  for (const c of FUND_CODES) {
    $(`fund-${c}`).style.opacity = inputs.funds[c].weight > 0 ? 1 : 0.55;
    const f = inputs.funds[c];
    const r = (x) => +(x * 100).toFixed(2);
    $(`${c}-growth`).textContent = `NAV growth = ${r(f.mu)}% return − ${r(f.fmc)}% charge = ${r(f.mu - f.fmc)}% a year`;
  }
  const weightSum = FUND_CODES.reduce((s, c) => s + inputs.funds[c].weight, 0);
  const weightsOk = Math.abs(weightSum - 1) < 1e-6;
  setMsg('weight-total', `Fund weights add up to ${+(weightSum * 100).toFixed(2)}%${weightsOk ? '.' : ', but must add up to 100%.'}`, weightsOk ? 'good' : 'bad');

  // Premium validation (replaces AWV_validate_investment)
  const pw = plan.engine === 'pwe2';
  const single = pw && investment.premiumType === 'Single';
  $('premium-label').textContent = single ? 'Single premium ($)' : pw ? 'Annual premium ($)' : 'Annual premium ($)';
  $('premiumYears-label').hidden = single;
  $('premiumYears').min = PRODUCTS[product].years.min;
  $('premiumYears').max = PRODUCTS[product].years.max;
  const check = pw
    ? PWE2.validateInvestment(plan, inputs.client, investment)
    : validateInvestment(plan, investment.paymentFrequency, investment.annualPremium);
  setMsg('premium-msg', check.message, check.ok ? 'good' : 'bad');
  setMsg(
    'years-msg',
    !pw && investment.premiumPaymentYears < PREMIUM_TERM_YEARS
      ? `AWV has an 8-year premium term. Paying for fewer years would put a real policy on premium holiday, which this page does not model. The investment and performance bonuses need all premiums paid, so they are switched off here.`
      : '',
    'warn'
  );
  const err = $('error');
  const problem = !check.ok
    ? (pw ? check.message : check.message + ' Increase the premium or choose a more frequent plan.')
    : !weightsOk
      ? `The fund weights add up to ${+(weightSum * 100).toFixed(2)}%. They must add up to 100%.`
      : null;
  if (problem) {
    stopWorker();
    err.textContent = problem;
    err.hidden = false;
    lastRows = null; lastSim = null; lastInputs = null;
    sensGrid = null;
    stopSensitivity();
    setSensStatus('');
    renderSens();
    depGrid = null;
    stopDepletion();
    setDepStatus('');
    renderDepletion();
    $('dep-info').textContent = '';
    $('surrender-note').textContent = '';
    $('cumulative-note').textContent = '';
    $('cards').innerHTML = '';
    $('forecast').innerHTML = '';
    clearAll(chartEls);
    setStatus('');
    saveToUrl();
    return;
  }
  err.hidden = true;

  // Sample path = trial 1 of the simulation (first draw from the seeded stream). Instant.
  const shocks = makeTrialShocks(FUND_CODES, investment.projectionYears, inputs.seed, inputs.distribution, FUND_CODES.filter((c) => inputs.funds[c].weight > 0))();
  lastRows = runForecast(plan, { ...inputs, shocks });
  lastSim = null; // old simulation no longer matches these inputs
  lastInputs = inputs;
  // Cancel a running analysis only if the inputs really changed. (Clicking Run right after typing
  // fires a 'change' event with identical inputs, which must not cancel the run just started.)
  if (sensWorkers.length && sensKeyOf(inputs) !== sensRunKey) {
    stopSensitivity();
    setSensStatus('Inputs changed, so the sensitivity run was cancelled. Press Run to start it again.');
  }
  $('sens-run').disabled = false;
  checkSensStale();
  // Same rule for the withdrawal analysis: cancel only if its inputs really changed.
  if (depRun && depKeyOf(inputs) !== depRunKey) {
    stopDepletion();
    setDepStatus('Inputs changed, so the withdrawal analysis was cancelled. Press Run to start it again.');
  }
  refreshDepInfo(inputs);
  checkDepStale();
  renderCards();
  renderTable(lastRows, inputs);
  saveToUrl();

  // Charts: grey out the old ones and restart the simulation after a short pause,
  // so dragging a slider doesn't launch a run for every tick.
  stopWorker();
  $('charts').classList.add('stale');
  setStatus('Updating simulation…');
  simTimer = setTimeout(() => startSimulation(inputs), 350);
}


// Run at most once per animation frame so dragging a slider stays smooth.
let queued = false;
function scheduleUpdate() {
  if (queued) return;
  queued = true;
  requestAnimationFrame(() => { queued = false; update(); });
}

// Show only the inputs that belong to the selected product, and rename the page heading.
function applyProductUI() {
  document.querySelectorAll('[data-product]').forEach((el) => {
    el.hidden = !el.dataset.product.split(' ').includes(product);
  });
  $('product-sub').textContent = PRODUCTS[product].short;
  $('product-msg').textContent = PRODUCTS[product].blurb;
  $('premiumYears').min = PRODUCTS[product].years.min;
  $('premiumYears').max = PRODUCTS[product].years.max;
}

// ---------------------------------------------------------------------------
// Start-up
// ---------------------------------------------------------------------------
async function init() {
  try {
    const wanted = new URLSearchParams(location.search).get('prod');
    if (wanted && PRODUCTS[wanted]) product = wanted;
    $('product').value = product;
    plan = await fetch(PRODUCTS[product].file).then((r) => r.json());
    fundStats = await fetch('data/fund_stats.json').then((r) => (r.ok ? r.json() : null)).catch(() => null);
  } catch (e) {
    const err = $('error');
    err.hidden = false;
    err.textContent =
      'Could not load data files. If you opened index.html directly from your computer, ' +
      'browsers block that. Use the GitHub Pages address or a local web server instead.';
    return;
  }
  if (typeof Plotly === 'undefined') {
    const err = $('error');
    err.hidden = false;
    err.textContent = 'The chart library (Plotly) did not load, so charts will be missing. Check your internet connection.';
  }

  $('frequency').innerHTML = FREQUENCIES.map((f) => `<option>${f}</option>`).join('');
  buildStatsPickers();
  for (const [id, v] of Object.entries(DEFAULTS)) setField(id, v);
  $('product').value = product;
  if (product !== 'awv') for (const [k, v] of Object.entries(PRODUCTS[product].defaults)) setField(k, v);
  loadFromUrl();                // scenario saved in the page address (if any)
  $('product').value = product;
  applyProductUI();
  loadAssumptionsFromUrl();     // saved edits from the page address
  for (const code of FUND_CODES) showStatsHint(code);

  document.querySelectorAll('.panel input, .panel select').forEach((el) => {
    el.addEventListener('input', scheduleUpdate);
    el.addEventListener('change', scheduleUpdate);
  });
  // Changing the history window refills the return/volatility boxes.
  for (const code of FUND_CODES) {
    $(`${code}-pick`).addEventListener('change', () => { applyStats(code, { fillName: true }); scheduleUpdate(); });
    $(`${code}-win`).addEventListener('change', () => { applyStats(code, { fillName: false }); scheduleUpdate(); });
  }
  // Switching product loads its plan file and puts that product's starting premium and term in place.
  $('product').addEventListener('change', async () => {
    const next = $('product').value;
    if (next === product) return;
    try {
      const nextPlan = await fetch(PRODUCTS[next].file).then((r) => r.json());
      stopWorker();
      product = next;
      plan = nextPlan;
      for (const [k, v] of Object.entries(PRODUCTS[next].defaults)) setField(k, v);
      applyProductUI();
      sensGrid = null; depGrid = null;
      scheduleUpdate();
    } catch (e) {
      $('product').value = product;
      const err = $('error');
      err.hidden = false;
      err.textContent = 'Could not load that product\'s data file (' + PRODUCTS[next].file + '). Check it has been uploaded.';
    }
  });
  $('reset-assumptions').addEventListener('click', () => {
    resetFundAssumptions();
    scheduleUpdate();
  });
  $('new-path').addEventListener('click', () => {
    $('seed').value = Math.floor(Math.random() * 1_000_000);
    scheduleUpdate();
  });

  // Sensitivity table controls (they live outside the input panel)
  $('sens-run').addEventListener('click', startSensitivity);
  $('sens-metric').addEventListener('change', renderSens);
  $('sens-age').addEventListener('change', renderSens);
  renderSens();
  $('dep-run').addEventListener('click', startDepletion);
  renderDepletion();

  // Redraw charts when the device switches between light and dark mode.
  window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
    if (lastSim && lastRows && typeof Plotly !== 'undefined') drawAll(chartEls, lastSim, chartExtras());
    if (depGrid) renderDepletion();
  });

  update();
}

init();

// montecarlo.js — run the forecast many times with different random paths, then
// summarise across trials (notebook cell 19: run_monte_carlo).
// Pure logic, no DOM, so it runs both in the Web Worker and in tests.

import { runForecast as runAwv } from './awv.js';
import { runForecast as runPwe2 } from './pwe2.js';

// The plan file says which engine runs it (plans without an 'engine' field are AWV).
const engineFor = (plan) => (plan.engine === 'pwe2' ? runPwe2 : runAwv);

// Percentile of an already-sorted array, using linear interpolation between
// neighbours (the same method as numpy.percentile). p is 0..100.
export function percentileSorted(sorted, p) {
  const n = sorted.length;
  if (n === 1) return sorted[0];
  const idx = (p / 100) * (n - 1);
  const lo = Math.floor(idx);
  const hi = Math.min(lo + 1, n - 1);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (idx - lo);
}

// inputs      = same object runForecast takes, but without `shocks`
// nextShocks  = function returning a fresh { fundCode: [shock per year] } each call
// onProgress  = optional callback(fraction 0..1)
export function runMonteCarlo(plan, inputs, nTrials, nextShocks, onProgress) {
  const years = inputs.investment.projectionYears;
  const runForecast = engineFor(plan);

  // One typed array per policy year, holding that year's value for every trial.
  // (Year-major, so we can sort one year at a time.)
  const mk = () => Array.from({ length: years }, () => new Float64Array(nTrials));
  const tav = mk(), fee = mk(), supp = mk(), ben = mk(), surr = mk(), prem = mk();
  // Newer arrays use 32-bit numbers to save memory (plenty of precision for dollar amounts).
  const mk32 = () => Array.from({ length: years }, () => new Float32Array(nTrials));
  const perf = mk32(), cumFee = mk32(), cumBonus = mk32();
  const totalDividends = new Float64Array(nTrials);
  // Welcome and investment bonuses depend only on the premium, not on returns, so every trial
  // has the same ones; the performance bonus is the part that varies.
  let fixedBonus = null;
  // Surrender value = account value - full-surrender charge x regular-premium value (reinvested dividends carry no charge).
  const surrFactor = plan.engine === 'pwe2' ? null : Array.from({ length: years }, (_, y) => plan.fullSurrenderCharge[String(y + 1)] ?? 0);
  let trialsNeedingTopup = 0;
  const firstTopupInYear = new Array(years).fill(0); // trials whose FIRST top-up falls in year y

  const progressEvery = Math.max(1, Math.floor(nTrials / 50));
  for (let i = 0; i < nTrials; i++) {
    const rows = runForecast(plan, { ...inputs, shocks: nextShocks() });
    if (fixedBonus === null) fixedBonus = rows.map((r) => [r.welcomeBonus, r.investmentBonus]);
    let firstTopup = -1, runFee = 0, runBonus = 0, runDiv = 0;
    for (let y = 0; y < years; y++) {
      const r = rows[y];
      runFee += r.totalFees;
      runBonus += r.welcomeBonus + r.investmentBonus + r.performanceBonus;
      runDiv += r.dividends;
      perf[y][i] = r.performanceBonus;
      cumFee[y][i] = runFee;
      cumBonus[y][i] = runBonus;
      tav[y][i] = r.totalTavEnd;
      fee[y][i] = r.totalFees;
      supp[y][i] = r.supplementaryCharge;
      ben[y][i] = r.benefitCharge;
      prem[y][i] = r.premiumCharge ?? 0;
      // PWE2 rows carry their own surrender charge; AWV uses its factor table.
      surr[y][i] = r.totalTavEnd - (r.surrenderCharge !== undefined ? r.surrenderCharge : surrFactor[y] * r.regularValue);
      // An event = the account can't pay its charges (a top-up would be needed) or a withdrawal would
      // leave less than the $10,000 minimum.
      if ((!r.fundSufficient || r.withdrawalBlocked) && firstTopup < 0) firstTopup = y;
    }
    totalDividends[i] = runDiv;
    if (firstTopup >= 0) { trialsNeedingTopup++; firstTopupInYear[firstTopup]++; }
    if (onProgress && (i + 1) % progressEvery === 0) onProgress((i + 1) / nTrials);
  }

  const finalTavs = Float64Array.from(tav[years - 1]); // keep a copy: sorting below reorders it

  // Per-year percentiles across all trials (sorting each year's array in place).
  const stat = (arrs, ps) => {
    const out = ps.map(() => new Array(years));
    for (let y = 0; y < years; y++) {
      arrs[y].sort();
      ps.forEach((p, k) => { out[k][y] = percentileSorted(arrs[y], p); });
    }
    return out;
  };
  const [tavP5, tavMed, tavP95] = stat(tav, [5, 50, 95]);
  const [feeP5, feeMed, feeP95] = stat(fee, [5, 50, 95]);
  const [suppMed] = stat(supp, [50]);
  const [benMed] = stat(ben, [50]);
  const [premMed] = stat(prem, [50]);
  const [surrMed] = stat(surr, [50]);
  const [perfMed] = stat(perf, [50]);
  const [cumFeeP5, cumFeeMed, cumFeeP95] = stat(cumFee, [5, 50, 95]);
  const [cumBonusP5, cumBonusMed, cumBonusP95] = stat(cumBonus, [5, 50, 95]);
  const welcomeMed = fixedBonus.map((b) => b[0]);
  const investMed = fixedBonus.map((b) => b[1]);
  const bonusMed = perfMed.map((v, y) => v + welcomeMed[y] + investMed[y]); // median of (fixed + varying) = fixed + median
  totalDividends.sort();
  const divTotals = [5, 50, 95].map((p) => percentileSorted(totalDividends, p));

  // Running total: how many trials have needed a top-up by the end of each policy year.
  const topupCumulative = [];
  firstTopupInYear.reduce((run, n) => { topupCumulative.push(run + n); return run + n; }, 0);

  const ages = Array.from({ length: years }, (_, t) => inputs.client.entryAge + t);
  return {
    n: nTrials, ages, finalTavs, trialsNeedingTopup, topupCumulative,
    tavP5, tavMed, tavP95, feeP5, feeMed, feeP95, suppMed, benMed, premMed, surrMed,
    perfMed, welcomeMed, investMed, bonusMed,
    cumFeeP5, cumFeeMed, cumFeeP95, cumBonusP5, cumBonusMed, cumBonusP95,
    // Totals over the whole projection, per trial: [5th, median, 95th]
    dividendsTotal: divTotals,
    feesTotal: [cumFeeP5, cumFeeMed, cumFeeP95].map((a) => a[years - 1]),
    bonusesTotal: [cumBonusP5, cumBonusMed, cumBonusP95].map((a) => a[years - 1]),
  };
}

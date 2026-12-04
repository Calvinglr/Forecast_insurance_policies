// worker.js — runs simulations in a background thread so the page (and its sliders)
// stays responsive. main.js sends one message to start a job and this file replies.
//
// Two kinds of job:
//   (default)         one big Monte Carlo for the charts  -> progress messages, then 'done'
//   type: 'cells'     a list of grid cells                 -> one 'cell' message each, then 'cells-done'
//                     (a cell can set mu + sigma for the sensitivity table, and/or
//                      withdrawalRate + startYear for the depletion chart)

import { runMonteCarlo } from './montecarlo.js';
import { makeTrialShocks } from './rng.js';

self.onmessage = (event) => {
  try {
    if (event.data.type === 'cells') runCells(event.data);
    else runMain(event.data);
  } catch (error) {
    self.postMessage({ type: 'error', message: String(error && error.message ? error.message : error) });
  }
};

// Funds that actually hold money (weight above zero); the others need no random draws.
const activeOf = (inputs) => Object.keys(inputs.funds).filter((c) => inputs.funds[c].weight > 0);

function runMain({ plan, inputs, nTrials, seed, fundCodes }) {
  const nextShocks = makeTrialShocks(fundCodes, inputs.investment.projectionYears, seed, inputs.distribution, activeOf(inputs));
  const result = runMonteCarlo(plan, inputs, nTrials, nextShocks, (fraction) =>
    self.postMessage({ type: 'progress', fraction })
  );
  // Hand the big array over without copying it.
  self.postMessage({ type: 'done', result }, [result.finalTavs.buffer]);
}

// Each cell changes one assumption:
//   mu + sigma           -> every fund in your mix earns this return with this volatility
//   withdrawalRate       -> regular withdrawal of rate x account value, from startYear
// Every cell restarts the same seeded stream, so cells differ only because of the assumption.
function runCells({ plan, inputs, nTrials, seed, fundCodes, cells }) {
  const years = inputs.investment.projectionYears;
  for (const cell of cells) {
    let cellInputs = inputs;
    if (cell.mu !== undefined) {
      const funds = {};
      for (const [code, f] of Object.entries(inputs.funds)) {
        funds[code] = f.weight > 0 ? { ...f, mu: cell.mu, sigma: cell.sigma } : f;
      }
      cellInputs = { ...cellInputs, funds };
    }
    if (cell.withdrawalRate !== undefined) {
      // Only the regular withdrawal changes; the user's dividend and one-off settings still apply.
      const wd = inputs.withdrawals || {};
      cellInputs = {
        ...cellInputs,
        withdrawals: { ...wd, regular: { startYear: cell.startYear, endYear: wd.regular ? wd.regular.endYear : null, rate: cell.withdrawalRate } },
      };
    }
    const nextShocks = makeTrialShocks(fundCodes, years, seed, inputs.distribution, activeOf(inputs));
    const r = runMonteCarlo(plan, cellInputs, nTrials, nextShocks);
    self.postMessage({
      type: 'cell',
      key: cell.key,
      result: { tavP5: r.tavP5, tavMed: r.tavMed, tavP95: r.tavP95, topupCumulative: r.topupCumulative },
    });
  }
  self.postMessage({ type: 'cells-done' });
}

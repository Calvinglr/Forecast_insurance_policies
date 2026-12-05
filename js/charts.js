// charts.js — the four Plotly charts (notebook cells 23, 25, 27, 28).
// `Plotly` is a global, loaded by the <script> tag in index.html.
// Colours come from the CSS variables in style.css so the charts follow light/dark mode.

const BLUE = 'rgb(31,119,180)';
const BLUE_FILL = 'rgba(31,119,180,0.22)';
const RED = 'rgb(214,39,40)';
const RED_FILL = 'rgba(214,39,40,0.22)';
const ORANGE = 'rgb(255,127,14)';
const GREEN = 'rgb(44,160,44)';
const PURPLE = 'rgb(148,103,189)';
const TEAL = 'rgb(23,190,207)';

const cssVar = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();
// The hover toolbar covers the title on phones, so hide it on narrow screens.
const config = () => ({ responsive: true, displaylogo: false, displayModeBar: window.innerWidth > 700 });

// Shared look for every chart.
function baseLayout(title, xTitle, yTitle) {
  const text = cssVar('--text');
  const grid = cssVar('--line');
  return {
    title: { text: title, font: { size: 15, color: text }, x: 0.02, xanchor: 'left' },
    paper_bgcolor: 'rgba(0,0,0,0)',
    plot_bgcolor: 'rgba(0,0,0,0)',
    font: { color: text, size: 12 },
    margin: { l: 64, r: 20, t: 54, b: 56 },
    height: 380,
    xaxis: { title: { text: xTitle }, gridcolor: grid, zerolinecolor: grid },
    yaxis: { title: { text: yTitle }, gridcolor: grid, zerolinecolor: grid, tickformat: '$.3~s', hoverformat: '$,.0f' },
    legend: { orientation: 'h', y: -0.22 },
    // Black text on a white box, so hover details read the same in light and dark mode.
    hoverlabel: { bgcolor: '#ffffff', bordercolor: '#9aa3af', font: { color: '#000000', size: 12 } },
  };
}

// Hover header "Age 57 (Policy Year 1)": the x axis becomes categories named that way. Plotly would
// show tick text in the hover header at the labelled ticks, so the axis's own labels are switched
// off and the plain ages (about ten of them) are drawn as annotations instead.
function useAgeLabels(layout, ages) {
  const labels = ages.map((a, i) => `Age ${a} (Policy Year ${i + 1})`);
  const step = Math.max(1, Math.ceil(ages.length / 10));
  layout.xaxis.type = 'category';
  layout.xaxis.categoryorder = 'array';
  layout.xaxis.categoryarray = labels;
  layout.xaxis.showticklabels = false;
  layout.xaxis.title = { ...layout.xaxis.title, standoff: 26 };
  layout.annotations = (layout.annotations || []).concat(
    labels.flatMap((label, i) => (i % step ? [] : [{
      xref: 'x', x: label, yref: 'paper', y: 0, yanchor: 'top', yshift: -5, showarrow: false,
      text: String(ages[i]), font: { size: 12, color: cssVar('--text') },
    }]))
  );
  return labels;
}

// 1. Histogram of the final value, with lines at the 5th / median / 95th percentile.
export function drawHistogram(el, res) {
  const last = res.ages[res.ages.length - 1];
  const marks = [
    ['5th', res.tavP5.at(-1), 'dash'],
    ['Median', res.tavMed.at(-1), 'solid'],
    ['95th', res.tavP95.at(-1), 'dash'],
  ];
  const layout = baseLayout(
    `Final value at age ${last}: ${res.n.toLocaleString()} trials`,
    'Total account value', 'Trials'
  );
  layout.xaxis.tickformat = '$.3~s';
  layout.xaxis.hoverformat = '$,.0f';
  layout.xaxis.nticks = 6;
  layout.yaxis.tickformat = ',d';
  layout.showlegend = false;
  layout.bargap = 0.03;
  layout.shapes = marks.map(([, x, dash]) => ({
    type: 'line', x0: x, x1: x, yref: 'paper', y0: 0, y1: 1,
    line: { color: cssVar('--text'), width: 1.5, dash },
  }));
  layout.annotations = marks.map(([label, x], i) => ({
    x, yref: 'paper', y: 1, yanchor: 'bottom', showarrow: false,
    text: `${label} $${(x / 1e6).toFixed(2)}M`, font: { size: 11 },
    yshift: i === 1 ? 16 : 0,
    xanchor: i === 0 ? 'right' : i === 2 ? 'left' : 'center',
  }));
  layout.margin.t = 84;
  Plotly.react(el, [{
    type: 'histogram', x: res.finalTavs, nbinsx: 40, marker: { color: BLUE },
    hovertemplate: 'Value %{x}<br>Trials %{y}<extra></extra>',
  }], layout, config());
}

// A median line with a shaded 5th-95th percentile band (used for value and fees).
function drawBand(el, { ages, p5, med, p95, color, fill, title, yTitle, medName, label, extra = [] }) {
  const layout = baseLayout(title, 'Age', yTitle);
  layout.hovermode = 'x unified';
  const labels = useAgeLabels(layout, ages);
  Plotly.react(el, [
    {
      type: 'scatter', mode: 'lines', x: labels.concat([...labels].reverse()), y: p95.concat([...p5].reverse()),
      fill: 'toself', fillcolor: fill, line: { color: 'rgba(0,0,0,0)' },
      hoverinfo: 'skip', name: '5th–95th percentile',
    },
    {
      type: 'scatter', mode: 'lines', x: labels, y: med, name: medName,
      line: { color, width: 2.5 },
      customdata: ages.map((_, i) => [p5[i], p95[i]]),
      hovertemplate:
        `5th: $%{customdata[0]:,.0f}<br>${label}: $%{y:,.0f}<br>95th: $%{customdata[1]:,.0f}<extra></extra>`,
    },
    ...extra.map((t) => ({ type: 'scatter', mode: 'lines', x: labels, ...t })),
  ], layout, config());
}

// 2. Total account value over time.
export function drawValueBand(el, res) {
  drawBand(el, {
    ages: res.ages, p5: res.tavP5, med: res.tavMed, p95: res.tavP95,
    color: BLUE, fill: BLUE_FILL, medName: 'Median', label: 'Median',
    title: 'Total account value over time',
    yTitle: 'Total account value',
  });
}

// 3. Total fees and charges per policy year, against the bonuses (benefits) received that year.
export function drawFeeBand(el, res) {
  const noBonuses = !!(res.labels && res.labels.noBonuses);
  drawBand(el, {
    ages: res.ages, p5: res.feeP5, med: res.feeMed, p95: res.feeP95,
    color: RED, fill: RED_FILL, medName: 'Median fees', label: 'Median fees',
    title: noBonuses ? 'Fees & charges per policy year' : 'Fees & charges vs bonuses per policy year',
    yTitle: 'Per policy year',
    extra: noBonuses ? [] : [{
      y: res.bonusMed, name: 'Median bonuses received',
      line: { color: GREEN, width: 2.5, dash: 'dash' },
      hovertemplate: 'Median bonuses: $%{y:,.0f}<extra></extra>',
    }],
  });
}

// 4. Median fee and bonus components, by age.
export function drawFeeBreakdown(el, res) {
  const noBonuses = !!(res.labels && res.labels.noBonuses);
  const layout = baseLayout(
    noBonuses ? 'Median fee breakdown by age' : 'Median fee & bonus breakdown by age', 'Age', 'Median amount per year'
  );
  layout.barmode = 'group';
  layout.bargap = 0.15;
  layout.hovermode = 'x unified';
  const labels = useAgeLabels(layout, res.ages);
  const bar = (y, name, color) => ({
    type: 'bar', x: labels, y, name, marker: { color }, hovertemplate: '$%{y:,.0f}',
  });
  const L = res.labels || {};
  const traces = [];
  if (L.prem) traces.push(bar(res.premMed, L.prem, PURPLE));
  traces.push(bar(res.suppMed, L.supp || 'Supplementary charge', ORANGE));
  traces.push(bar(res.benMed, L.ben || 'Benefit charge', RED));
  if (!L.noBonuses) {
    traces.push(bar(res.welcomeMed, 'Welcome bonus', GREEN));
    traces.push(bar(res.investMed, 'Investment bonus', PURPLE));
    traces.push(bar(res.perfMed, 'Performance bonus', TEAL));
  }
  Plotly.react(el, traces, layout, config());
}

// Cumulative fees & charges against cumulative bonuses (benefits), median across trials.
export function drawCumulative(el, res) {
  const layout = baseLayout((res.labels && res.labels.noBonuses) ? 'Cumulative fees & charges' : 'Cumulative fees & charges vs bonuses', 'Age', 'Cumulative amount');
  layout.hovermode = 'x unified';
  const labels = useAgeLabels(layout, res.ages);
  const line = (med, p5, p95, name, color, dash) => ({
    type: 'scatter', mode: 'lines', x: labels, y: med, name,
    line: { color, width: 2.5, dash },
    customdata: res.ages.map((_, i) => [p5[i], p95[i]]),
    hovertemplate: `${name}: $%{y:,.0f} (5th $%{customdata[0]:,.0f}, 95th $%{customdata[1]:,.0f})<extra></extra>`,
  });
  const traces = [line(res.cumFeeMed, res.cumFeeP5, res.cumFeeP95, 'Cumulative fees & charges (median)', RED, 'solid')];
  if (!(res.labels && res.labels.noBonuses)) {
    traces.push(line(res.cumBonusMed, res.cumBonusP5, res.cumBonusP95, 'Cumulative bonuses (median)', GREEN, 'dash'));
  }
  Plotly.react(el, traces, layout, config());
}

// Premiums paid vs account value vs surrender value, over age.
// extras = { cumPremiums: [...] } with one entry per policy year.
// res.surrMed is the median surrender value: account value minus the full-surrender charge on the
// regular-premium part of it (reinvested dividends carry no surrender charge).
export function drawSurrender(el, res, extras) {
  const { ages } = res;
  const surrMed = res.surrMed;
  const layout = baseLayout('Premiums paid vs account value vs surrender value', 'Age', 'Value');
  layout.hovermode = 'x unified';
  const labels = useAgeLabels(layout, ages);
  Plotly.react(el, [
    {
      type: 'scatter', mode: 'lines', x: labels.concat([...labels].reverse()), y: res.tavP95.concat([...res.tavP5].reverse()),
      fill: 'toself', fillcolor: BLUE_FILL, line: { color: 'rgba(0,0,0,0)' },
      hoverinfo: 'skip', name: 'Account value 5th–95th percentile',
    },
    {
      type: 'scatter', mode: 'lines', x: labels, y: res.tavMed, name: 'Account value (median)',
      line: { color: BLUE, width: 2.5 },
      customdata: ages.map((_, i) => [res.tavP5[i], res.tavP95[i]]),
      hovertemplate: 'Account value: $%{y:,.0f} (5th $%{customdata[0]:,.0f}, 95th $%{customdata[1]:,.0f})<extra></extra>',
    },
    {
      type: 'scatter', mode: 'lines', x: labels, y: surrMed, name: 'Surrender value (median)',
      line: { color: GREEN, width: 2.5, dash: 'dash' },
      hovertemplate: 'Surrender value: $%{y:,.0f}<extra></extra>',
    },
    {
      type: 'scatter', mode: 'lines', x: labels, y: extras.cumPremiums, name: 'Cumulative premiums paid',
      line: { color: ORANGE, width: 2.5, shape: 'hv' },
      hovertemplate: 'Premiums paid: $%{y:,.0f}<extra></extra>',
    },
  ], layout, config());
}

// Probability of depletion by withdrawal rate. data comes from withdrawal.js depletionSeries().
export function drawDepletion(el, data, { startAge, n, threshold }) {
  const colours = [BLUE, ORANGE, GREEN, RED];
  const layout = baseLayout(
    'Probability of account depletion by withdrawal rate',
    `Annual withdrawal rate (% of account value at age ${startAge})`, 'Probability of depletion'
  );
  layout.hovermode = 'x unified';
  layout.xaxis.type = 'category';
  layout.yaxis.tickformat = '.0%';
  layout.yaxis.hoverformat = '.1%';
  layout.yaxis.range = [0, 1.02];
  layout.shapes = [{
    type: 'line', xref: 'paper', x0: 0, x1: 1, y0: threshold, y1: threshold,
    line: { color: cssVar('--muted'), width: 1.2, dash: 'dot' },
  }];
  layout.annotations = [{
    xref: 'paper', x: 1, xanchor: 'right', y: threshold, yanchor: 'bottom', showarrow: false,
    text: `${Math.round(threshold * 100)}% risk`, font: { size: 11, color: cssVar('--muted') },
  }];
  const labels = data.rates.map((r) => `${Math.round(r * 100)}%`);
  Plotly.react(el, data.series.map((s, i) => ({
    type: 'scatter', mode: 'lines+markers', x: labels, y: s.probs, name: `By age ${s.age}`,
    line: { color: colours[i % colours.length], width: 2.5 }, marker: { size: 6 },
    hovertemplate: `By age ${s.age}: %{y:.1%}<extra></extra>`,
  })), layout, config());
}

export function drawAll(els, res, extras) {
  drawHistogram(els.hist, res);
  drawValueBand(els.tav, res);
  if (extras) drawSurrender(els.surrender, res, extras);
  drawFeeBand(els.fees, res);
  drawFeeBreakdown(els.breakdown, res);
  if (els.cumulative) drawCumulative(els.cumulative, res);
}

export function clearAll(els) {
  for (const el of Object.values(els)) {
    try { Plotly.purge(el); } catch { /* chart was never drawn */ }
    el.innerHTML = '';
  }
}

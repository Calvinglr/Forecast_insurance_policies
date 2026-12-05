// awv.js — AIA Wealth Venture (AWV): fee/bonus rules and the year-by-year forecast.
// A line-by-line port of notebook cells 9 and 17. No DOM code lives here, so it can
// be tested on its own. The plan rules themselves live in data/awv_plan.json.

// ---------------------------------------------------------------------------
// Bonus and charge rules (notebook cell 9)
// ---------------------------------------------------------------------------

export const PREMIUM_TERM_YEARS = 8;           // AWV has a fixed 8-year premium term
export const MIN_VALUE_AFTER_WITHDRAWAL = 10000; // product summary 6.4
const PAYMENTS_PER_YEAR = { Annual: 1, 'Semi-Annual': 2, Quarterly: 4, Monthly: 12 };
export const FREQUENCIES = Object.keys(PAYMENTS_PER_YEAR);

export function withdrawOrReinvest(policyYear, yearsToReinvest) {
  return policyYear <= yearsToReinvest ? 'Reinvest' : 'Withdraw';
}

// Rate for the n-th regular premium received. Returns 0 outside the schedule.
// (Rate only — multiply by the annual premium to get a dollar amount.)
export function welcomeBonusRate(plan, frequency, premiumNumber, annualisedPremium) {
  const schedule = plan.welcomeBonus.schedule[frequency] || [];
  for (let tier = 0; tier < schedule.length; tier++) {
    const [lo, hi] = schedule[tier];
    if (premiumNumber >= lo && premiumNumber <= hi) {
      for (const band of plan.welcomeBonus.rates[tier]) {
        const inBand =
          band.hi === null
            ? annualisedPremium >= band.lo
            : annualisedPremium >= band.lo && annualisedPremium <= band.hi;
        if (inBand) return band.rate === null ? 0 : band.rate;
      }
    }
  }
  return 0;
}

export function investmentBonus(plan, policyYear, onPremiumHoliday, annualisedPremium) {
  if (onPremiumHoliday) return 0;
  const rate = plan.investmentBonus.years.includes(policyYear) ? plan.investmentBonus.rate : 0;
  return rate * annualisedPremium;
}

export function performanceBonus(plan, policyYear, onPremiumHoliday, policyValue) {
  if (onPremiumHoliday) return 0;
  const rate = policyYear >= plan.performanceBonus.startYear ? plan.performanceBonus.rate : 0;
  return rate * policyValue;
}

// Monthly supplementary charge for the first N policy years.
export function supplementaryChargeMonthly(plan, policyYear, policyValue) {
  if (policyYear <= plan.supplementaryCharge.years) {
    return (plan.supplementaryCharge.rate / 12) * policyValue;
  }
  return 0;
}

export function sumAtRisk(totalRegularPaid, totalTopups, totalWithdrawals, policyValue) {
  return Math.max(totalRegularPaid + totalTopups - totalWithdrawals - policyValue, 0);
}

// Annual benefit charge per $1,000 sum-at-risk. Age is clamped to the table's range.
export function benefitChargeRate(plan, gender, attainedAge) {
  const table = plan.benefitChargePer1000[gender];
  const ages = Object.keys(table).map(Number);
  const age = Math.min(Math.max(attainedAge, Math.min(...ages)), Math.max(...ages));
  return table[String(age)];
}

export function benefitChargeMonthly(
  plan, gender, attainedAge, totalRegularPaid, totalTopups, totalWithdrawals, policyValue
) {
  const sar = sumAtRisk(totalRegularPaid, totalTopups, totalWithdrawals, policyValue);
  return (benefitChargeRate(plan, gender, attainedAge) / 1000 / 12) * sar;
}

export function partialWithdrawalCharge(plan, policyYear, amountWithdrawn) {
  const factor = plan.partialWithdrawalCharge[String(policyYear)] ?? 0;
  return factor * amountWithdrawn;
}

// Not used by the forecast yet (premium holiday and full surrender aren't modelled
// in the notebook's forecast either) — ported now so they're ready later.
export function premiumHolidayChargeRate(plan, frequency, premiumNumber) {
  const schedule = plan.premiumHolidayCharge.schedule[frequency] || [];
  for (let tier = 0; tier < schedule.length; tier++) {
    const [lo, hi] = schedule[tier];
    if (premiumNumber >= lo && premiumNumber <= hi) return plan.premiumHolidayCharge.rates[tier];
  }
  return 0;
}
export function fullSurrenderCharge(plan, policyYear, policyValue) {
  return (plan.fullSurrenderCharge[String(policyYear)] ?? 0) * policyValue;
}

// Check the premium against the plan's minimum for the chosen frequency.
export function validateInvestment(plan, frequency, annualPremium) {
  const perPayment = annualPremium / PAYMENTS_PER_YEAR[frequency];
  const min = plan.minRegularPremium[frequency];
  if (perPayment < min) {
    return {
      ok: false,
      message: `${frequency} premium of $${perPayment.toLocaleString()} is below the minimum of $${min.toLocaleString()}.`,
    };
  }
  return { ok: true, message: `$${perPayment.toLocaleString()} ${frequency.toLowerCase()} meets the $${min.toLocaleString()} minimum.` };
}

// ---------------------------------------------------------------------------
// The forecast (notebook cell 17: AWV_run_forecast)
// ---------------------------------------------------------------------------
//
// inputs = {
//   client:     { entryAge, gender },                       // gender: 'Male' | 'Female'
//   investment: { annualPremium, paymentFrequency, premiumPaymentYears,
//                 projectionYears, yearsToReinvest },
//   funds: {                                                // one entry per fund
//     AGAIF: { weight, mu, sigma, dividend, price }, ...   // weight 0..1, mu/sigma annual
//   },
//   shocks:       { AGAIF: [z1, z2, ...], ... },            // standard random draws, one per year
//   distribution: 'normal' | 't',
//   withdrawals:  { dividendsUntil?, oneOff?, regular? }     // optional, see runForecast
// }
//
// withdrawals (optional) combines three kinds of withdrawal, each with its own period:
//   dividendsUntil  last policy year in which dividends are paid out (after the reinvestment period)
//   regular         { startYear, endYear?, rate }: from startYear, withdraw a fixed dollar amount each year equal
//                   to rate x the account value at the start of startYear (the "4% rule" idea). While active it
//                   replaces the dividend payout, so dividends are reinvested.
//   oneOff          { year, amount }: a fixed dollar amount in one year, on top of the above.
// Every withdrawal is capped at what the account holds. Leave it out for the notebook's behaviour.
//
// Returns an array with one row per policy year.
export function runForecast(plan, inputs) {
  const { client, investment, funds: fundInputs, shocks, distribution } = inputs;
  const years = investment.projectionYears;
  const frequency = investment.paymentFrequency;
  const annualisedPremium = investment.annualPremium;
  const premiumPaymentYears = investment.premiumPaymentYears;
  const onPremiumHoliday = false; // not modelled in the notebook either
  // withdrawals = { dividendsUntil?, oneOff: {year, amount}?, regular: {startYear, endYear?, rate}? }
  const wd = inputs.withdrawals || {};
  const regular = wd.regular || null;
  const oneOff = wd.oneOff || null;
  const dividendsUntil = wd.dividendsUntil ?? Infinity; // last policy year dividends are paid out
  let fixedWithdrawal = null; // the dollar amount, fixed in the first withdrawal year

  // The investment and performance bonuses are only paid if ALL regular premiums are paid
  // (product summary 4.4 and 4.5). Stopping early would put the policy on premium holiday.
  const allPremiumsPaid = premiumPaymentYears >= PREMIUM_TERM_YEARS;

  // Only funds with a weight above zero take part (same as the notebook).
  const codes = Object.keys(fundInputs).filter((c) => fundInputs[c].weight > 0);
  const weightSum = codes.reduce((s, c) => s + fundInputs[c].weight, 0);
  if (Math.abs(weightSum - 1) > 1e-9) throw new Error(`Fund weights sum to ${weightSum}, not 1.`);

  // Student-t with 3 df, rescaled so its standard deviation is 1 (cell 17: scale_factor).
  const df = 3;
  const tScale = Math.sqrt((df - 2) / df);

  // Two pools of units per fund. "Regular" units come from premiums and bonuses; the supplementary
  // charge, performance bonus and surrender charge apply only to these (the "Regular Premium Policy
  // Value"). "Other" units are reinvested dividends and top-ups, which carry no such charges.
  let nav = {}, reg = {}, oth = {};
  for (const c of codes) {
    nav[c] = fundInputs[c].price;
    reg[c] = 0;
    oth[c] = 0;
  }

  let cumRegularPaid = 0, cumTopup = 0, cumWithdrawals = 0;
  const rows = [];

  for (let t = 0; t < years; t++) {
    const policyYear = t + 1;
    const age = client.entryAge + t;

    const navBeg = { ...nav };
    const regBeg = { ...reg };
    const othBeg = { ...oth };
    const regularValueBeg = codes.reduce((s, c) => s + regBeg[c] * navBeg[c], 0);
    const totalTavBeg = codes.reduce((s, c) => s + (regBeg[c] + othBeg[c]) * navBeg[c], 0);

    // --- contributions and bonuses ---
    const annualContribution = policyYear <= premiumPaymentYears ? annualisedPremium : 0;

    // Welcome bonus = tier rate x annual premium, and only in years a premium is received.
    // The tiers count PAYMENTS (e.g. monthly tier 1 = payments 1-12), so policy year n starts
    // at payment number (n-1) x payments-per-year + 1, which falls in tier n for any frequency.
    // (The original notebook added the bare rate, e.g. 0.03, as if it were dollars, paid it
    // even after premiums stopped, and used the policy year as the payment number.)
    const firstPaymentNumber = (policyYear - 1) * PAYMENTS_PER_YEAR[frequency] + 1;
    const welcomeBonusAmt = annualContribution
      ? welcomeBonusRate(plan, frequency, firstPaymentNumber, annualisedPremium) * annualisedPremium
      : 0;

    const investmentBonusAmt = allPremiumsPaid
      ? investmentBonus(plan, policyYear, onPremiumHoliday, annualisedPremium) : 0;
    // The performance bonus is a % of the Regular Premium Policy Value (not reinvested dividends).
    const performanceBonusAmt = allPremiumsPaid
      ? performanceBonus(plan, policyYear, onPremiumHoliday, regularValueBeg) : 0;
    const contributionAftBonuses =
      annualContribution + welcomeBonusAmt + investmentBonusAmt + performanceBonusAmt;
    cumRegularPaid += annualContribution;

    // --- per-fund subscription, growth and dividends ---
    const regSub = {}, navEnd = {}, regV = {}, othV = {}, cash = {}, tavGD = {};
    for (const c of codes) {
      const f = fundInputs[c];
      regSub[c] = contributionAftBonuses ? (contributionAftBonuses * f.weight) / navBeg[c] : 0;
      const regUnits = regBeg[c] + regSub[c];

      const z = shocks[c][t];
      // NAV growth = gross return (mean + volatility x shock) minus the annual fund management charge.
      const gross = distribution === 'normal' ? f.mu + f.sigma * z : z * (f.sigma * tScale) + f.mu;
      const ret = gross - (f.fmc ?? 0);
      navEnd[c] = navBeg[c] * (1 + ret);

      regV[c] = regUnits * navEnd[c];
      othV[c] = othBeg[c] * navEnd[c];
      // Dividend % is a yield on the NAV at the start of the year; it is paid on every unit held.
      cash[c] = (regUnits + othBeg[c]) * f.dividendYield * navBeg[c];
      tavGD[c] = regV[c] + othV[c] + cash[c];
    }

    // --- withdraw or reinvest dividends ---
    // Three withdrawals can be combined, each with its own period:
    //  - dividends paid out as income (after the reinvestment period, up to dividendsUntil)
    //  - a regular yearly withdrawal: rate x account value on the first day of its start year, a fixed
    //    dollar amount every year after that. While it is active it replaces the dividend payout.
    //  - a one-off dollar amount in a single year, on top of the above.
    const dividendsPaid =
      withdrawOrReinvest(policyYear, investment.yearsToReinvest) === 'Withdraw' && policyYear <= dividendsUntil;
    const totalDiv = codes.reduce((s, c) => s + cash[c], 0);
    let withdrawal = dividendsPaid ? totalDiv : 0;
    const regularActive = !!regular && policyYear >= regular.startYear && policyYear <= (regular.endYear ?? Infinity);
    const oneOffActive = !!oneOff && policyYear === oneOff.year;
    const planActive = regularActive || oneOffActive;
    if (regularActive) {
      if (fixedWithdrawal === null) fixedWithdrawal = regular.rate * totalTavBeg;
      withdrawal = fixedWithdrawal;
    }
    if (oneOffActive) withdrawal += oneOff.amount;
    if (planActive) {
      const available = Math.max(codes.reduce((s, c) => s + tavGD[c], 0), 0);
      withdrawal = Math.min(withdrawal, available);
    }
    const decision = withdrawal > 0 ? 'Withdraw' : 'Reinvest';
    const monthlyIncome = withdrawal / 12;
    cumWithdrawals += withdrawal;

    // Where the withdrawal comes from: this year's dividends first, then reinvested-dividend units,
    // then regular units. Only regular units carry the partial withdrawal charge (summary 8.4).
    const regAfter = {}, othAfter = {};
    let withdrawnFromRegular = 0;
    for (const c of codes) {
      const w = fundInputs[c].weight;
      const wc = withdrawal * w;
      const fromCash = Math.min(wc, cash[c]);
      const fromOth = Math.min(wc - fromCash, othV[c]);
      const fromReg = wc - fromCash - fromOth;
      withdrawnFromRegular += fromReg;
      othAfter[c] = othV[c] - fromOth + (cash[c] - fromCash); // dividends not paid out are reinvested
      regAfter[c] = regV[c] - fromReg;
    }
    const pwCharge = withdrawnFromRegular ? partialWithdrawalCharge(plan, policyYear, withdrawnFromRegular) : 0;
    for (const c of codes) regAfter[c] -= pwCharge * fundInputs[c].weight; // charge cancels regular units

    // --- charges, computed on policy value then split by weight ---
    const tavBeforeFees = codes.reduce((s, c) => s + regAfter[c] + othAfter[c], 0);
    const regularBeforeFees = codes.reduce((s, c) => s + regAfter[c], 0);
    const suppCharge = supplementaryChargeMonthly(plan, policyYear, regularBeforeFees) * 12;
    const benCharge =
      benefitChargeMonthly(plan, client.gender, age, cumRegularPaid, cumTopup, cumWithdrawals, tavBeforeFees) * 12;
    const totalFees = suppCharge + benCharge;

    const fundSufficient = tavBeforeFees >= totalFees;
    const topupRequired = fundSufficient ? 0 : totalFees - tavBeforeFees;
    cumTopup += topupRequired;

    // Product summary 6.4: after a withdrawal at least $10,000 must remain in the policy.
    const withdrawalBlocked = planActive && withdrawal > 0 && tavBeforeFees < MIN_VALUE_AFTER_WITHDRAWAL;

    const regEnd = {}, othEnd = {};
    for (const c of codes) {
      const w = fundInputs[c].weight;
      const feesF = totalFees * w;
      const topupF = topupRequired * w;
      const poolTotal = regAfter[c] + othAfter[c];
      const regShare = poolTotal > 0 ? regAfter[c] / poolTotal : 1; // fees come off both pools pro rata
      const regValue = Math.max(0, regAfter[c] - feesF * regShare);
      const othValue = Math.max(0, othAfter[c] - feesF * (1 - regShare) + topupF); // top-ups join the other pool
      regEnd[c] = navEnd[c] > 0 ? regValue / navEnd[c] : 0; // units
      oth[c] = navEnd[c] > 0 ? othValue / navEnd[c] : 0;
      regAfter[c] = regValue; othAfter[c] = othValue; // reuse as year-end values
    }

    const totalTavEnd = codes.reduce((s, c) => s + regAfter[c] + othAfter[c], 0);
    const regularValueEnd = codes.reduce((s, c) => s + regAfter[c], 0);

    rows.push({
      policyYear, age,
      navBeg, totalTavBeg,
      welcomeBonus: welcomeBonusAmt,
      investmentBonus: investmentBonusAmt,
      performanceBonus: performanceBonusAmt,
      contribution: annualContribution,
      contributionAftBonuses,
      decision, withdrawal, monthlyIncome,
      partialWithdrawalCharge: pwCharge,
      supplementaryCharge: suppCharge,
      benefitCharge: benCharge,
      totalFees,
      dividends: totalDiv, // all dividends credited this year (paid out or reinvested)
      fundSufficient, topupRequired, withdrawalBlocked,
      regularValue: regularValueEnd,
      unitsEnd: Object.fromEntries(codes.map((c) => [c, regEnd[c] + oth[c]])),
      tavEnd: Object.fromEntries(codes.map((c) => [c, regAfter[c] + othAfter[c]])),
      totalTavEnd,
    });

    nav = navEnd;
    reg = regEnd;
    // oth was updated in place above
  }
  return rows;
}

// Headline numbers for the summary cards.
export function summarise(rows) {
  const last = rows[rows.length - 1];
  const sum = (key) => rows.reduce((s, r) => s + r[key], 0);
  return {
    finalAge: last.age,
    finalTav: last.totalTavEnd,
    premiumsPaid: sum('contribution'),
    withdrawals: sum('withdrawal'),
    fees: sum('totalFees'),
    dividends: sum('dividends'),
    bonuses: sum('welcomeBonus') + sum('investmentBonus') + sum('performanceBonus'),
    topups: sum('topupRequired'),
    firstTopupYear: (rows.find((r) => !r.fundSufficient) || {}).policyYear ?? null,
  };
}

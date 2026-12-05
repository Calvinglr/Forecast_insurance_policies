// pwe2.js — AIA Platinum Wealth Elite 2.0 (PWE2): fee rules and the year-by-year forecast.
// Same inputs and the same row fields as awv.js, so the Monte Carlo, charts and table can run either plan.
// The plan's numbers live in data/pwe2_plan.json (from the Jul 2025 product summary).

import { summarise } from './awv.js';
export { summarise };

export const MIN_VALUE_AFTER_WITHDRAWAL = 10000; // summary 7.5: at least $10,000 must remain

const tableValue = (arr, policyYear) => arr[Math.min(Math.max(policyYear, 1), arr.length) - 1];

// Premium charge on a regular premium, by how many premium years have been paid (summary 6.1).
export function premiumChargeRate(plan, policyYear) {
  return tableValue(plan.premiumCharge.regular, policyYear);
}

// Annual administration charge rate, set by the entry age (summary 6.5). Ages above the table use the last band.
export function adminChargeRate(plan, entryAge) {
  const bands = plan.adminCharge.bands;
  for (const [lo, hi, rate] of bands) if (entryAge >= lo && entryAge <= hi) return rate;
  return bands[bands.length - 1][2];
}

// Insurance risk charge per $1,000 of sum at risk (annual rate), from the contract's schedule (ages 0-123).
export function ircRatePer1000(plan, gender, smoker, attainedAge) {
  const table = plan.ircPer1000[`${gender}|${smoker ? 'Smoker' : 'NonSmoker'}`];
  return table[Math.min(Math.max(attainedAge, 0), table.length - 1)];
}

// TPD rider charge per $1,000 of sum at risk (annual rate); the rider ends at age 70, so no charge from then.
export function tpdRatePer1000(plan, gender, smoker, attainedAge) {
  if (attainedAge >= plan.tpdEndAge) return 0;
  const table = plan.tpdPer1000[`${gender}|${smoker ? 'Smoker' : 'NonSmoker'}`];
  return table[Math.min(Math.max(attainedAge, 0), table.length - 1)];
}

export function validateInvestment(plan, client, investment) {
  const single = investment.premiumType === 'Single';
  const maxAge = plan.maxEntryAge[single ? 'Single' : 'Regular'];
  if (client.entryAge > maxAge) {
    return { ok: false, message: `The ${single ? 'single' : 'regular'} premium option is available up to entry age ${maxAge}.` };
  }
  if (!(investment.annualPremium > 0)) {
    return { ok: false, message: 'Enter a premium above $0.' };
  }
  if (investment.insuredAmount < plan.minInsuredAmount) {
    return {
      ok: false,
      message: `Insured amount of $${investment.insuredAmount.toLocaleString()} is below the minimum of $${plan.minInsuredAmount.toLocaleString()}.`,
    };
  }
  return {
    ok: true,
    message: `Insured amount $${investment.insuredAmount.toLocaleString()} meets the $${plan.minInsuredAmount.toLocaleString()} minimum.`,
  };
}

// inputs = {
//   client:     { entryAge, gender, smoker },                  // smoker: true | false
//   investment: { annualPremium, premiumType: 'Regular' | 'Single', premiumPaymentYears, insuredAmount, tpdRider,
//                 projectionYears, yearsToReinvest },
//   funds, shocks, distribution, withdrawals                    // exactly as in awv.js
// }
// For a single premium, annualPremium is the one-off amount, paid in year 1.
export function runForecast(plan, inputs) {
  const { client, investment, funds: fundInputs, shocks, distribution } = inputs;
  const years = investment.projectionYears;
  const single = investment.premiumType === 'Single';
  const premium = investment.annualPremium;
  const premiumTerm = single ? 1 : investment.premiumPaymentYears;
  const insuredAmount = investment.insuredAmount;
  const typeKey = single ? 'single' : 'regular';

  const wd = inputs.withdrawals || {};
  const regular = wd.regular || null;
  const oneOff = wd.oneOff || null;
  const dividendsUntil = wd.dividendsUntil ?? Infinity;
  let fixedWithdrawal = null;

  const codes = Object.keys(fundInputs).filter((c) => fundInputs[c].weight > 0);
  const weightSum = codes.reduce((s, c) => s + fundInputs[c].weight, 0);
  if (Math.abs(weightSum - 1) > 1e-9) throw new Error(`Fund weights sum to ${weightSum}, not 1.`);

  const df = 3;
  const tScale = Math.sqrt((df - 2) / df);

  // Two pools of units per fund: "regular" = units bought with premiums (these carry the surrender and
  // withdrawal charges); "other" = reinvested dividends and top-ups (no such charges).
  let nav = {}, reg = {}, oth = {};
  for (const c of codes) { nav[c] = fundInputs[c].price; reg[c] = 0; oth[c] = 0; }

  const adminAnnual = adminChargeRate(plan, client.entryAge) * insuredAmount; // fixed from the issue date
  let currentInsured = insuredAmount;  // reduced by withdrawals that are not income withdrawals
  let noLapseBroken = false;           // a withdrawal outside the Income Withdrawal Privilege ends the No Lapse Privilege
  const rows = [];

  for (let t = 0; t < years; t++) {
    const policyYear = t + 1;
    const age = client.entryAge + t;

    const navBeg = { ...nav };
    const regBeg = { ...reg };
    const othBeg = { ...oth };
    const totalTavBeg = codes.reduce((s, c) => s + (regBeg[c] + othBeg[c]) * navBeg[c], 0);

    // --- premium, premium charge, units bought ---
    const contribution = policyYear <= premiumTerm ? premium : 0;
    const premiumChargeAmt = contribution
      ? (single ? plan.premiumCharge.single : premiumChargeRate(plan, policyYear)) * contribution
      : 0;
    const netContribution = contribution - premiumChargeAmt;

    const regSub = {}, navEnd = {}, regV = {}, othV = {}, cash = {}, tavGD = {};
    for (const c of codes) {
      const f = fundInputs[c];
      regSub[c] = netContribution ? (netContribution * f.weight) / navBeg[c] : 0;
      const regUnits = regBeg[c] + regSub[c];

      const z = shocks[c][t];
      const gross = distribution === 'normal' ? f.mu + f.sigma * z : z * (f.sigma * tScale) + f.mu;
      const ret = gross - (f.fmc ?? 0);
      navEnd[c] = navBeg[c] * (1 + ret);

      regV[c] = regUnits * navEnd[c];
      othV[c] = othBeg[c] * navEnd[c];
      cash[c] = (regUnits + othBeg[c]) * f.dividendYield * navBeg[c];
      tavGD[c] = regV[c] + othV[c] + cash[c];
    }

    // --- withdrawals (same rules as awv.js) ---
    const dividendsPaid = policyYear > investment.yearsToReinvest && policyYear <= dividendsUntil;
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

    // Source: this year's dividends first, then reinvested-dividend units, then premium units.
    const regAfter = {}, othAfter = {};
    let withdrawnFromRegular = 0, unitsSold = 0;
    for (const c of codes) {
      const wc = withdrawal * fundInputs[c].weight;
      const fromCash = Math.min(wc, cash[c]);
      const fromOth = Math.min(wc - fromCash, othV[c]);
      const fromReg = wc - fromCash - fromOth;
      withdrawnFromRegular += fromReg;
      unitsSold += fromOth + fromReg;
      othAfter[c] = othV[c] - fromOth + (cash[c] - fromCash);
      regAfter[c] = regV[c] - fromReg;
    }
    const pwCharge = withdrawnFromRegular
      ? tableValue(plan.partialWithdrawalCharge[typeKey], policyYear) * withdrawnFromRegular
      : 0;
    for (const c of codes) regAfter[c] -= pwCharge * fundInputs[c].weight;

    // Income Withdrawal Privilege (summary 8.3): from year 6, up to 5% of the account value at the start of the
    // year can be taken without reducing the insured amount or ending the No Lapse Privilege.
    const iwpLimit = policyYear >= plan.incomeWithdrawal.startYear ? plan.incomeWithdrawal.rate * totalTavBeg : 0;
    const outsideIwp = Math.max(unitsSold - iwpLimit, 0);
    if (outsideIwp > 0.005) {
      noLapseBroken = true;
      currentInsured = Math.max(currentInsured - outsideIwp, 0);
    }

    // --- charges ---
    const tavBeforeFees = codes.reduce((s, c) => s + regAfter[c] + othAfter[c], 0);
    const adminCharge = policyYear <= plan.adminCharge.years ? adminAnnual : 0;
    const freeLegacyCover = policyYear <= plan.freeLegacyYears;
    const sumAtRisk = Math.max(currentInsured - tavBeforeFees, 0);
    const ircMonths = plan.ircRateBasis === 'monthly' ? 12 : 1;
    const basicIrc = freeLegacyCover
      ? 0
      : (ircRatePer1000(plan, client.gender, client.smoker, age) / 1000) * sumAtRisk * ircMonths;
    // TPD rider (optional): its charge is added on top of the basic IRC, on the same sum at risk.
    const tpdCharge = investment.tpdRider
      ? (tpdRatePer1000(plan, client.gender, client.smoker, age) / 1000) * sumAtRisk * ircMonths
      : 0;
    const ircCharge = basicIrc + tpdCharge;
    const deducted = adminCharge + ircCharge; // taken from units; the premium charge was taken up front
    const totalFees = deducted + premiumChargeAmt;

    // No Lapse Privilege (8.2): in the first 15 years the policy stays in force even if the value cannot pay the charges.
    const noLapseActive = !noLapseBroken && policyYear <= plan.noLapse.years;
    const canPay = tavBeforeFees >= deducted;
    const fundSufficient = canPay || noLapseActive;
    const topupRequired = fundSufficient ? 0 : deducted - tavBeforeFees;

    const withdrawalBlocked = planActive && withdrawal > 0 && tavBeforeFees < MIN_VALUE_AFTER_WITHDRAWAL;

    const regEnd = {}, othEnd = {};
    for (const c of codes) {
      const w = fundInputs[c].weight;
      const feesF = deducted * w;
      const topupF = topupRequired * w;
      const poolTotal = regAfter[c] + othAfter[c];
      const regShare = poolTotal > 0 ? regAfter[c] / poolTotal : 1;
      const regValue = Math.max(0, regAfter[c] - feesF * regShare);
      const othValue = Math.max(0, othAfter[c] - feesF * (1 - regShare) + topupF);
      regEnd[c] = navEnd[c] > 0 ? regValue / navEnd[c] : 0;
      oth[c] = navEnd[c] > 0 ? othValue / navEnd[c] : 0;
      regAfter[c] = regValue; othAfter[c] = othValue;
    }

    const totalTavEnd = codes.reduce((s, c) => s + regAfter[c] + othAfter[c], 0);
    const regularValueEnd = codes.reduce((s, c) => s + regAfter[c], 0);
    const surrenderCharge = tableValue(plan.fullSurrenderCharge[typeKey], policyYear) * regularValueEnd;

    rows.push({
      policyYear, age,
      navBeg, totalTavBeg,
      welcomeBonus: 0, investmentBonus: 0, performanceBonus: 0,
      contribution,
      contributionAftBonuses: netContribution,
      premiumCharge: premiumChargeAmt,
      decision, withdrawal, monthlyIncome,
      partialWithdrawalCharge: pwCharge,
      supplementaryCharge: adminCharge,   // shown as "Admin charge"
      benefitCharge: ircCharge,           // shown as "Insurance risk charge" (basic IRC + TPD rider)
      tpdCharge,
      totalFees,
      dividends: totalDiv,
      fundSufficient, topupRequired, withdrawalBlocked,
      noLapseActive, canPayCharges: canPay, currentInsured,
      regularValue: regularValueEnd,
      surrenderCharge,
      unitsEnd: Object.fromEntries(codes.map((c) => [c, regEnd[c] + oth[c]])),
      tavEnd: Object.fromEntries(codes.map((c) => [c, regAfter[c] + othAfter[c]])),
      totalTavEnd,
    });

    nav = navEnd;
    reg = regEnd;
  }
  return rows;
}

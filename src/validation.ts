
function normSpec(s?: string): string {
  if (!s) return "";
  const clean = String(s).trim().toLowerCase();
  if (/^[+-]?\d+(\.\d+)?$/.test(clean)) return "total=" + clean;
  return clean;
}

import {
  BetSelectionInput,
  BonusBreakdown,
  SportKey,
  SportyBetFixture,
  ValidatedSelection,
} from "./types.js";

const BONUS_MIN_ODDS = 1.2;

const BONUS_TABLE: Record<number, number> = {
  3: 3,
  4: 5,
  5: 10,
  6: 15,
  7: 20,
  8: 25,
  9: 30,
  10: 35,
  11: 40,
  12: 45,
  13: 50,
  14: 55,
  15: 60,
  20: 100,
  25: 150,
  30: 250,
  35: 500,
  40: 1000,
};

export function calculateSportyBonus(oddsList: number[]): BonusBreakdown {
  const rawCombinedOdds = Number(oddsList.reduce((acc, o) => acc * o, 1).toFixed(2));
  const qualifyingLegs = oddsList.filter((o) => o >= BONUS_MIN_ODDS).length;

  let estimatedBonusPercent = 0;
  if (qualifyingLegs >= 3) {
    const tiers = Object.keys(BONUS_TABLE)
      .map(Number)
      .sort((a, b) => a - b);
    for (const tier of tiers) {
      if (qualifyingLegs >= tier) {
        estimatedBonusPercent = BONUS_TABLE[tier];
      }
    }
  }

  const effectiveCombinedOddsWithBonus = Number(
    (rawCombinedOdds * (1 + estimatedBonusPercent / 100)).toFixed(2)
  );

  return {
    qualifyingLegs,
    minOddsThreshold: BONUS_MIN_ODDS,
    estimatedBonusPercent,
    rawCombinedOdds,
    effectiveCombinedOddsWithBonus,
    note:
      qualifyingLegs < 3
        ? "Need at least 3 selections with odds >= 1.20 to trigger SportyBet multi-bet bonus."
        : `Estimated ${estimatedBonusPercent}% win bonus based on ${qualifyingLegs} legs >= 1.20 odds (subject to SportyBet terms).`,
  };
}

export function validateSelectionsAgainstLive(
  inputs: BetSelectionInput[],
  fixturesByEventId: Map<string, SportyBetFixture>,
  maxSlippagePercent = 10
): { valid: ValidatedSelection[]; warnings: string[] } {
  const seenEvents = new Set<string>();
  const valid: ValidatedSelection[] = [];
  const warnings: string[] = [];

  for (const sel of inputs) {
    if (seenEvents.has(sel.eventId)) {
      throw new Error(
        `VALIDATION_FAILED: Duplicate event ${sel.eventId}. Standard accumulators cannot combine multiple markets from the same match.`
      );
    }
    seenEvents.add(sel.eventId);

    const fixture = fixturesByEventId.get(sel.eventId);
    if (!fixture) {
      throw new Error(
        `EVENT_NOT_FOUND: Event ${sel.eventId} could not be loaded or is no longer available.`
      );
    }

    if (fixture.startEpochMs <= Date.now()) {
      throw new Error(
        `VALIDATION_FAILED: Match ${fixture.homeTeam} vs ${fixture.awayTeam} has already started.`
      );
    }

    let market = fixture.markets.find(
      (m) =>
        m.marketId === sel.marketId &&
        (sel.specifier !== undefined && sel.specifier !== ""
          ? m.specifier === sel.specifier
          : true)
    );

    if (!market) {
      const fbSel = sel as unknown as Record<string, unknown>;
      const fbOName = String(fbSel.outcomeName ?? fbSel.selection ?? "").toLowerCase().trim();
      const reqSpec = normSpec(sel.specifier);
      if (reqSpec) {
        market = fixture.markets.find((m) =>
          normSpec(m.specifier) === reqSpec &&
          m.outcomes.some((o) => o.isActive && (o.outcomeId === sel.outcomeId || (fbOName && o.outcomeName.toLowerCase().trim() === fbOName)))
        );
      }
      if (!market && fbOName) {
        market = fixture.markets.find((m) =>
          m.outcomes.some((o) => o.isActive && o.outcomeName.toLowerCase().trim() === fbOName)
        );
      }
    }
    if (!market) {
      const selAny = sel as unknown as Record<string, unknown>;
      const reqMName = String(selAny.marketName ?? "").toLowerCase().trim();
      const baseId = String(sel.marketId ?? "").split("_")[0];
      market =
        fixture.markets.find((m) => String(m.marketId).split("_")[0] === baseId && m.outcomes.some((o) => o.isActive && o.outcomeId === sel.outcomeId)) ??
        (reqMName
          ? fixture.markets.find((m) => m.marketName.toLowerCase().includes(reqMName) && m.outcomes.some((o) => o.isActive))
          : undefined) ??
        fixture.markets.find((m) => String(m.marketId).split("_")[0] === baseId && m.outcomes.some((o) => o.isActive));
    }

    if (!market) {
      throw new Error(
        `VALIDATION_FAILED: Market ${sel.marketId} not found on ${fixture.homeTeam} vs ${fixture.awayTeam}.`
      );
    }

    const selAny = sel as unknown as Record<string, unknown>;
    const reqOName = String(selAny.outcomeName ?? selAny.selection ?? "").toLowerCase().trim();
    let outcome = market.outcomes.find((o) => o.outcomeId === sel.outcomeId && o.isActive);
    if (!outcome && reqOName) {
      outcome = market.outcomes.find((o) => o.isActive && o.outcomeName.toLowerCase().trim() === reqOName);
    }
    if (!outcome && sel.expectedOdds && sel.expectedOdds > 0) {
      outcome = market.outcomes.find((o) => o.isActive && Math.abs(o.odds - sel.expectedOdds!) <= 0.03);
    }
    if (!outcome) {
      outcome = market.outcomes.find((o) => o.outcomeId === sel.outcomeId);
    }

    if (!outcome || !outcome.isActive || outcome.odds <= 1.0) {
      throw new Error(
        `VALIDATION_FAILED: Outcome ${sel.outcomeId} is suspended or unavailable on ${fixture.homeTeam} vs ${fixture.awayTeam}.`
      );
    }

    let oddsDeltaPercent: number | undefined;
    if (sel.expectedOdds && sel.expectedOdds > 0) {
      oddsDeltaPercent = Number(
        (((outcome.odds - sel.expectedOdds) / sel.expectedOdds) * 100).toFixed(2)
      );
      if (oddsDeltaPercent < -maxSlippagePercent) {
        throw new Error(
          `ODDS_DRIFT_EXCEEDED: ${fixture.homeTeam} vs ${fixture.awayTeam} dropped from ${sel.expectedOdds} to ${outcome.odds} (${oddsDeltaPercent}%).`
        );
      }
      if (oddsDeltaPercent < 0) {
        warnings.push(
          `${fixture.homeTeam} vs ${fixture.awayTeam}: odds moved from ${sel.expectedOdds} to ${outcome.odds}`
        );
      }
    }

    valid.push({
      eventId: fixture.eventId,
      sport: (sel.sport ?? fixture.sport) as SportKey,
      matchName: `${fixture.homeTeam} vs ${fixture.awayTeam}`,
      marketId: market.marketId,
      marketName: market.marketName,
      specifier: market.specifier,
      outcomeId: outcome.outcomeId,
      outcomeName: outcome.outcomeName,
      liveOdds: outcome.odds,
      qualifiesForBonus: outcome.odds >= BONUS_MIN_ODDS,
      oddsDeltaPercent,
    });
  }

  return { valid, warnings };
}

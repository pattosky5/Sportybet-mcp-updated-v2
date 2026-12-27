import { config, SportyRegion } from "./config.js";
import { SportKey, SportyBetFixture, SportyBetMarket, SportyBetOutcome } from "./types.js";

export function formatWAT(epochMs: number): { isoWAT: string; dateWAT: string; hourWAT: number } {
  const offsetMs = config.tzOffsetMin * 60 * 1000;
  const shifted = new Date(epochMs + offsetMs);
  const iso = shifted.toISOString().replace("Z", "+01:00");
  return {
    isoWAT: iso,
    dateWAT: iso.slice(0, 10),
    hourWAT: shifted.getUTCHours(),
  };
}

export function normalizeSingleEvent(
  ev: any,
  sport: SportKey,
  region: SportyRegion,
  leagueFallback = "Unknown League",
  countryFallback = "International"
): SportyBetFixture {
  const markets: SportyBetMarket[] = (ev.markets ?? []).map((m: any) => ({
    marketId: String(m.id),
    marketName: m.desc ?? `Market ${m.id}`,
    specifier: m.specifier || undefined,
    status: Number(m.status ?? 0),
    outcomes: (m.outcomes ?? []).map(
      (o: any): SportyBetOutcome => ({
        outcomeId: String(o.id),
        outcomeName: o.desc ?? String(o.id),
        odds: parseFloat(o.odds) || 0,
        isActive: Number(o.isActive) === 1,
      })
    ),
  }));

  const startEpochMs = Number(ev.estimateStartTime || Date.now());
  const { isoWAT, dateWAT } = formatWAT(startEpochMs);

  return {
    eventId: String(ev.eventId),
    sport,
    region,
    league: ev.sport?.category?.tournament?.name ?? leagueFallback,
    country: ev.sport?.category?.name ?? countryFallback,
    homeTeam: ev.homeTeamName ?? "Home",
    awayTeam: ev.awayTeamName ?? "Away",
    startTimeWAT: isoWAT,
    startDateWAT: dateWAT,
    startEpochMs,
    matchStatus: String(ev.matchStatus ?? "NotStarted"),
    score: ev.setScore || undefined,
    venue: ev.venue?.name || ev.stadium || ev.venueName || undefined,
    markets,
  };
}

export function normalizeFixtures(
  rawPayload: any,
  sport: SportKey,
  region: SportyRegion
): SportyBetFixture[] {
  const tournaments = rawPayload?.data?.tournaments ?? [];
  const fixtures: SportyBetFixture[] = [];

  for (const tournament of tournaments) {
    const league = tournament.name ?? "Unknown League";
    const country = tournament.categoryName ?? "International";

    for (const ev of tournament.events ?? []) {
      fixtures.push(normalizeSingleEvent(ev, sport, region, league, country));
    }
  }

  return fixtures;
}

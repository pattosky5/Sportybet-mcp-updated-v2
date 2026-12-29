import { getTrueBasketballPace } from "./paceProvider.js";
import { getOddMovementBadge, getMatchImportanceBadge, getBasketballPaceBadge } from "./enrichment.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { FormSplits, SportyBetClient } from "./client.js";
import { config, SportyRegion } from "./config.js";
import { formatWAT } from "./normalizers.js";
import { SportKey } from "./types.js";
import { fetchMatchupStats } from "./stats.js";
import {
  extractEventMarkets,
  sanitizeMarkets,
  scoreMarketWithStats,
  applyQuotasSortAndPage,
  MarketCategory,
} from "./slateEngine.js";

export const ALL_SPORT_KEYS = [
  "football", "basketball", "tennis", "table_tennis", "ice_hockey",
  "handball", "volleyball", "rugby", "baseball", "american_football",
  "cricket", "darts", "mma", "boxing", "efootball",
] as const;

const JUNK_LEAGUE_KEYWORDS = [
  "srl", "simulated reality", "esoccer", "e-soccer", "virtual",
  "ebasketball", "etennis", "u19", "u20", "u21", "u23",
  "youth", "reserve", "friendly", "club friendlies",
];

function isJunkLeague(league: string, includeCups = false): boolean {
  const lower = (league || "").toLowerCase();
  if (JUNK_LEAGUE_KEYWORDS.some((kw) => lower.includes(kw))) return true;
  if (!includeCups && (lower.includes("cup") || lower.includes("trophy") || lower.includes("shield"))) {
    return true;
  }
  return false;
}

function getWatDateStr(epochMs: number): string {
  return new Date(epochMs + 3600 * 1000).toISOString().slice(0, 10);
}

function resolveTargetWatDate(dateWAT?: string): string | null {
  if (!dateWAT) return null;
  const clean = dateWAT.trim().toLowerCase();
  const nowWat = Date.now() + 3600 * 1000;
  if (clean === "today") return new Date(nowWat).toISOString().slice(0, 10);
  if (clean === "tomorrow") return new Date(nowWat + 86400 * 1000).toISOString().slice(0, 10);
  if (/^\d{4}-\d{2}-\d{2}$/.test(clean)) return clean;
  return null;
}

export function registerScannerTools(server: McpServer, client: SportyBetClient) {
  server.tool(
    "sportybet_scan_slate",
    "Scan upcoming pre-match SportyBet fixtures with odds sanity checks, real stats enrichment, sport quotas, expanded markets, filters, transparent scoring, and paging.",
    {
      sports: z
        .array(z.enum(ALL_SPORT_KEYS))
        .min(1)
        .default(["football", "tennis", "basketball"])
        .describe("Exact sport or mix of sports requested."),
      region: z.string().default(config.defaultRegion).describe("SportyBet region code (e.g., ng)"),
      hoursAhead: z.number().min(1).max(720).default(120).describe("Lookahead window in hours from now"),
      minHoursAhead: z.number().min(0).max(719).default(0.25).describe("Min hours before kickoff"),
      dateWAT: z.string().optional().describe("Optional WAT date filter: 'today', 'tomorrow', or 'YYYY-MM-DD'"),
      minOdds: z.number().min(1.02).max(100).default(1.15).describe("Minimum decimal odds filter"),
      maxOdds: z.number().min(1.05).max(500).default(6.00).describe("Maximum decimal odds filter"),
      marketTypes: z
        .array(z.enum(["winner", "spread", "total", "team_total", "double_chance", "tennis_games"]))
        .optional()
        .describe("Optional filter for specific market categories"),
      leagues: z
        .array(z.string())
        .optional()
        .describe("Optional league substring filters (e.g., ['NBA', 'Premier League'])"),
      includeWomens: z.boolean().default(false).describe("Include women's competitions (WNBA, WTA, etc.)"),
      includeCups: z.boolean().default(false).describe("Include domestic cups/trophies"),
      bonusAware: z.boolean().default(true).describe("Score 1.20-1.32 bonus sweet-spot EV"),
      sortBy: z.enum(["score", "kickoff"]).default("score").describe("Sort by composite score or kickoff time"),
      offset: z.number().min(0).default(0).describe("Pagination offset"),
      limit: z.number().min(1).max(250).default(50).describe("Max ranked picks returned per page"),
    },
    async ({
      sports,
      region,
      hoursAhead,
      minHoursAhead,
      dateWAT,
      minOdds,
      maxOdds,
      marketTypes,
      leagues,
      includeWomens,
      includeCups,
      bonusAware,
      sortBy,
      offset,
      limit,
    }) => {
      try {
        const uniqueSports = Array.from(new Set(sports));
        const targetDate = resolveTargetWatDate(dateWAT);
        const effectiveHours = Math.min(targetDate && hoursAhead < 36 ? 36 : hoursAhead, 120);

        const nowMs = Date.now();
        const minStartMs = nowMs + minHoursAhead * 3600 * 1000;
        const maxStartMs = nowMs + effectiveHours * 3600 * 1000;

        const perSportResults = await Promise.all(
          uniqueSports.map(async (sp) => {
            const raw = await client.fetchUpcomingEvents(
              sp as SportKey,
              region as SportyRegion,
              effectiveHours
            );
            return raw.map((f) => ({ ...f, _sport: sp }));
          })
        );

        const allFixtures = perSportResults.flat();
        const leagueFilters = leagues?.map((l) => l.toLowerCase().trim()).filter(Boolean) ?? [];

        const filtered = allFixtures.filter((f) => {
          if (!f.eventId || !f.eventId.startsWith("sr:")) return false;
          const statusNorm = (f.matchStatus || "").toLowerCase().replace(/[\s_-]+/g, "");
          if (statusNorm !== "notstart" && statusNorm !== "notstarted") return false;
          if (f.startEpochMs < minStartMs || f.startEpochMs > maxStartMs) return false;
          if (targetDate && getWatDateStr(f.startEpochMs) !== targetDate) return false;
          if (isJunkLeague(f.league || "", includeCups)) return false;
          if (leagueFilters.length > 0) {
            const lgLow = (f.league || "").toLowerCase();
            if (!leagueFilters.some((lf) => lgLow.includes(lf))) return false;
          }
          return true;
        });

        const perSportCap = Math.max(15, Math.ceil(180 / uniqueSports.length));
        const pool: typeof filtered = [];
        for (const sp of uniqueSports) {
          pool.push(...filtered.filter((f) => f._sport === sp).slice(0, perSportCap));
        }

        const formMap = new Map<string, FormSplits | null>();
        const extStatsMap = new Map<string, Awaited<ReturnType<typeof fetchMatchupStats>>>();
        const BATCH_SIZE = 6;

        const perSportStatsCap = Math.max(24, Math.floor(60 / uniqueSports.length));
        const statsPool = uniqueSports.flatMap((sp) => pool.filter((f) => f._sport === sp).slice(0, perSportStatsCap));
        for (let i = 0; i < statsPool.length; i += BATCH_SIZE) {
          const batch = statsPool.slice(i, i + BATCH_SIZE);
          const [batchSplits, batchExt] = await Promise.all([
            Promise.all(batch.map((f) => client.fetchMatchFormSplits(f.eventId).catch(() => null))),
            Promise.all(
              batch.map((f) =>
                fetchMatchupStats(f._sport, f.homeTeam || "", f.awayTeam || "", f.startEpochMs)
              )
            ),
          ]);
          batch.forEach((f, idx) => {
            formMap.set(f.eventId, batchSplits[idx]);
            extStatsMap.set(f.eventId, batchExt[idx]);
          });
        }

        const rawExtracted = pool.flatMap((f) =>
          extractEventMarkets(
            f,
            f._sport,
            f.league || "Unknown",
            f.country || "",
            formatWAT(f.startEpochMs).isoWAT
          )
        );

        const { clean: sanitizedMarkets, droppedCount } = sanitizeMarkets(rawExtracted);

        const marketPool = sanitizedMarkets.filter((m) => {
          if (!includeWomens && m.isWomens) return false;
          if (m.odds < minOdds || m.odds > maxOdds) return false;
          if (marketTypes && marketTypes.length > 0 && !marketTypes.includes(m.marketType as MarketCategory)) {
            return false;
          }
          return true;
        });

        const bballTotalByEvent = new Map<string, number>();
        const leagueTotalsPool = new Map<string, number[]>();
        const gap = (m: { odds: number; oppositeOdds?: number }) => Math.abs(m.odds - (m.oppositeOdds ?? 99));
        const mainTotals = new Map<string, (typeof rawExtracted)[number]>();
        for (const rm of rawExtracted) {
          if (rm.sport === "basketball" && rm.marketType === "total" && rm.period === "FT" && typeof rm.line === "number" && rm.line > 100) {
            const best = mainTotals.get(rm.eventId);
            if (!best || gap(rm) < gap(best)) mainTotals.set(rm.eventId, rm);
          }
        }
        for (const [eventId, rm] of mainTotals) {
          bballTotalByEvent.set(eventId, rm.line!);
          const arr = leagueTotalsPool.get(rm.league) ?? [];
          arr.push(rm.line!);
          leagueTotalsPool.set(rm.league, arr);
        }

        const truePaceByEvent = new Map<string, number>();
  const bballEvents = new Map<string, { home: string; away: string }>();
  for (const m of marketPool) {
    if (m.sport === "basketball" && m.eventId && !bballEvents.has(m.eventId)) {
      bballEvents.set(m.eventId, { home: m.homeTeam || "", away: m.awayTeam || "" });
    }
  }
  const bballList = [...bballEvents.entries()];
  for (let i = 0; i < bballList.length; i += 4) {
    await Promise.allSettled(
      bballList.slice(i, i + 4).map(async ([eventId, teams]) => {
        const league = marketPool.find((m) => m.eventId === eventId)?.league ?? "";
        const [h, a] = await Promise.all([
          getTrueBasketballPace(teams.home, league),
          getTrueBasketballPace(teams.away, league),
        ]);
        // A match pace needs both teams.
        if (h && a) truePaceByEvent.set(eventId, Number(((h.pace + a.pace) / 2).toFixed(1)));
      })
    );
  }

  const scoredPicks = marketPool.map((m) => {
          const nativeSplits = formMap.get(m.eventId) ?? null;
          const extStats = extStatsMap.get(m.eventId) ?? { injuries: [], completeness: 0 };

          const moveRes = m.marketType === "winner" ? getOddMovementBadge(`${m.eventId}:${m.selection}`, [m.odds]) : null;
          const impRes = getMatchImportanceBadge(m.league, m.sport);
          const paceRes = m.sport === "basketball"
            ? getBasketballPaceBadge(
                m.league,
                [],
                [],
                leagueTotalsPool.get(m.league) ?? [],
                bballTotalByEvent.get(m.eventId),
                truePaceByEvent.get(m.eventId),
                m.selection
              )
            : null;

          let extraBonus = 0;
          extraBonus += (moveRes?.bonusScore ?? 0) + (impRes?.bonusScore ?? 0) + (paceRes?.bonusScore ?? 0);
          if (bonusAware && m.odds >= 1.20 && m.odds <= 1.32) extraBonus += 4;

          return scoreMarketWithStats(m, nativeSplits, extStats, extraBonus, [
            (moveRes?.badge ?? "").replace("Home", m.selection.startsWith("Away") ? "Away" : "Home"),
            impRes?.badge ?? "",
            paceRes?.badge ?? "",
          ]);
        });

        const { totalMatched, items } = applyQuotasSortAndPage(
          scoredPicks,
          uniqueSports,
          sortBy,
          offset,
          limit
        );

        const header =
          `VERIFIED SPORTYBET ${region.toUpperCase()} SLATE [${uniqueSports.join("+")}] ` +
          `(Fixtures: ${filtered.length} | Markets: ${marketPool.length} | Dropped inverted lines: ${droppedCount} | ` +
          `Showing ${items.length} of ${totalMatched}, offset=${offset}, sort=${sortBy}):\n`;

        return {
          content: [
            {
              type: "text",
              text: header + (items.length ? items.map((r) => r.formattedLine).join("\n") : "No matching picks found."),
            },
          ],
        };
      } catch (err: any) {
        return {
          isError: true,
          content: [{ type: "text", text: JSON.stringify({ error: err.message }) }],
        };
      }
    }
  );
}

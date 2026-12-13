import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { SportyBetClient } from "./client.js";
import { config, SportyRegion } from "./config.js";
import { formatWAT } from "./normalizers.js";
import { BetSelectionInput, SportKey, SportyBetFixture } from "./types.js";
import {
  calculateSportyBonus,
  validateSelectionsAgainstLive,
} from "./validation.js";

const RegionSchema = z
  .enum(["ng", "gh", "ke", "zm", "tz"])
  .default(config.defaultRegion)
  .describe("SportyBet country domain (ng, gh, ke, zm, tz)");

const SportSchema = z
  .enum(["football", "basketball", "tennis", "table_tennis", "efootball"])
  .default("football");

function matchesKickoffWindow(hourWAT: number, window?: string): boolean {
  if (!window || window === "all") return true;
  if (window === "morning") return hourWAT >= 6 && hourWAT < 12;
  if (window === "afternoon") return hourWAT >= 12 && hourWAT < 17;
  if (window === "evening") return hourWAT >= 17 && hourWAT < 22;
  if (window === "late_night") return hourWAT >= 22 || hourWAT < 6;
  return true;
}

export function registerTools(server: McpServer, client: SportyBetClient): void {
  // 1. Get Upcoming Fixtures
  server.tool(
    "sportybet_get_fixtures",
    "Fetch upcoming fixtures with optional WAT (Nigeria/UTC+1) date and kickoff time-of-day filtering.",
    {
      sport: SportSchema,
      region: RegionSchema,
      league: z.string().optional().describe("Filter by league name substring"),
      dateWAT: z
        .string()
        .regex(/^\d{4}-\d{2}-\d{2}$/)
        .optional()
        .describe("Filter by local WAT date (YYYY-MM-DD)"),
      kickoffWindow: z
        .enum(["all", "morning", "afternoon", "evening", "late_night"])
        .default("all")
        .describe("Filter by WAT kickoff window"),
      limit: z.number().min(1).max(100).default(25),
    },
    async ({ sport, region, league, dateWAT, kickoffWindow, limit }) => {
      try {
        let fixtures = await client.fetchUpcomingEvents(
          sport as SportKey,
          region as SportyRegion
        );

        if (league) {
          const q = league.toLowerCase();
          fixtures = fixtures.filter((f) => f.league.toLowerCase().includes(q));
        }
        if (dateWAT) {
          fixtures = fixtures.filter((f) => f.startDateWAT === dateWAT);
        }
        if (kickoffWindow !== "all") {
          fixtures = fixtures.filter((f) =>
            matchesKickoffWindow(formatWAT(f.startEpochMs).hourWAT, kickoffWindow)
          );
        }

        const sliced = fixtures.slice(0, limit).map(({ markets, ...rest }) => rest);
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({ count: sliced.length, fixtures: sliced }, null, 2),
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

  // 2. Get Deep Single-Event Markets
  server.tool(
    "sportybet_get_markets",
    "Fetch ALL deep markets (1X2, Over/Under, Corners, Bookings, Handicaps, Half-Time, Player Props) for a single match.",
    {
      eventId: z.string(),
      sport: SportSchema,
      region: RegionSchema,
      marketFilter: z
        .string()
        .optional()
        .describe("Optional substring to filter market names (e.g., 'corner', 'goal', 'handicap')"),
    },
    async ({ eventId, sport, region, marketFilter }) => {
      try {
        const event = await client.fetchEventDetails(
          eventId,
          sport as SportKey,
          region as SportyRegion
        );
        if (marketFilter) {
          const q = marketFilter.toLowerCase();
          event.markets = event.markets.filter((m) =>
            m.marketName.toLowerCase().includes(q)
          );
        }
        return {
          content: [{ type: "text", text: JSON.stringify(event, null, 2) }],
        };
      } catch (err: any) {
        return {
          isError: true,
          content: [{ type: "text", text: JSON.stringify({ error: err.message }) }],
        };
      }
    }
  );

  // 3. Get Live In-Play Events
  server.tool(
    "sportybet_get_live_events",
    "Fetch currently live in-play matches with live scores and active odds.",
    {
      sport: SportSchema,
      region: RegionSchema,
      limit: z.number().min(1).max(50).default(20),
    },
    async ({ sport, region, limit }) => {
      try {
        const live = await client.fetchLiveEvents(sport as SportKey, region as SportyRegion);
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({ count: live.length, events: live.slice(0, limit) }, null, 2),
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

  // 4. Search Fixtures
  server.tool(
    "sportybet_search_fixtures",
    "Search upcoming fixtures by team name, country, or tournament.",
    {
      query: z.string().min(2),
      sport: SportSchema,
      region: RegionSchema,
      limit: z.number().min(1).max(50).default(15),
    },
    async ({ query, sport, region, limit }) => {
      try {
        const fixtures = await client.fetchUpcomingEvents(
          sport as SportKey,
          region as SportyRegion
        );
        const q = query.toLowerCase();
        const matches = fixtures
          .filter(
            (f) =>
              f.homeTeam.toLowerCase().includes(q) ||
              f.awayTeam.toLowerCase().includes(q) ||
              f.league.toLowerCase().includes(q) ||
              f.country.toLowerCase().includes(q)
          )
          .slice(0, limit);
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({ query, count: matches.length, matches }, null, 2),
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

  // 5. Find Value Legs by Odds Range
  server.tool(
    "sportybet_find_value_legs",
    "Filter upcoming events for outcomes matching a per-leg odds range to help build targeted accumulators.",
    {
      sport: SportSchema,
      region: RegionSchema,
      dateWAT: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
      minOdds: z.number().min(1.01).default(1.2),
      maxOdds: z.number().max(50).default(1.75),
      marketId: z.string().default("1").describe("1 = 1X2, 18 = Over/Under, 10 = Double Chance"),
      limit: z.number().min(1).max(30).default(10),
    },
    async ({ sport, region, dateWAT, minOdds, maxOdds, marketId, limit }) => {
      try {
        const fixtures = await client.fetchUpcomingEvents(
          sport as SportKey,
          region as SportyRegion
        );
        const candidates: any[] = [];

        for (const f of fixtures) {
          if (f.startEpochMs <= Date.now()) continue;
          if (dateWAT && f.startDateWAT !== dateWAT) continue;

          const mkt = f.markets.find((m) => m.marketId === marketId);
          if (!mkt) continue;

          for (const out of mkt.outcomes) {
            if (out.isActive && out.odds >= minOdds && out.odds <= maxOdds) {
              candidates.push({
                eventId: f.eventId,
                sport: f.sport,
                match: `${f.homeTeam} vs ${f.awayTeam}`,
                league: f.league,
                startTimeWAT: f.startTimeWAT,
                marketId: mkt.marketId,
                marketName: mkt.marketName,
                specifier: mkt.specifier,
                outcomeId: out.outcomeId,
                outcomeName: out.outcomeName,
                odds: out.odds,
              });
            }
          }
        }

        candidates.sort((a, b) => a.odds - b.odds);
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(
                {
                  disclaimer: "Mathematical filtering only; no outcome is guaranteed.",
                  count: Math.min(candidates.length, limit),
                  candidates: candidates.slice(0, limit),
                },
                null,
                2
              ),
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

  // 6. Combined Odds & SportyBet Multi-Bet Bonus Calculator
  server.tool(
    "sportybet_calculate_combined_odds",
    "Calculate combined accumulator odds and estimated SportyBet multi-bet win bonus percentage.",
    {
      odds: z.array(z.number().min(1.01)).min(1).max(40),
    },
    async ({ odds }) => {
      const breakdown = calculateSportyBonus(odds);
      return {
        content: [{ type: "text", text: JSON.stringify(breakdown, null, 2) }],
      };
    }
  );

  // 7. Cross-Sport Book Bet
  server.tool(
    "sportybet_book_bet",
    "Validate cross-sport selections against live SportyBet deep markets and generate an anonymous, non-staking booking code.",
    {
      region: RegionSchema,
      maxSlippagePercent: z.number().min(0).max(50).default(10),
      selections: z
        .array(
          z.object({
            eventId: z.string(),
            sport: SportSchema.optional(),
            marketId: z.string(),
            outcomeId: z.string(),
            specifier: z.string().optional(),
            expectedOdds: z.number().optional(),
          })
        )
        .min(1)
        .max(40),
    },
    async ({ region, maxSlippagePercent, selections }) => {
      try {
        const uniqueEvents = Array.from(
          new Map(selections.map((s) => [s.eventId, s.sport ?? "football"])).entries()
        );

        const eventResults = await Promise.all(
          uniqueEvents.map(([eventId, sport]) =>
            client.fetchEventDetails(eventId, sport as SportKey, region as SportyRegion)
          )
        );

        const fixtureMap = new Map<string, SportyBetFixture>(
          eventResults.map((ev) => [ev.eventId, ev])
        );

        const { valid, warnings } = validateSelectionsAgainstLive(
          selections as BetSelectionInput[],
          fixtureMap,
          maxSlippagePercent
        );

        const shareData = await client.createShareBookingCode(
          valid.map((v) => ({
            eventId: v.eventId,
            marketId: v.marketId,
            specifier: v.specifier,
            outcomeId: v.outcomeId,
          })),
          region as SportyRegion
        );

        const bonus = calculateSportyBonus(valid.map((v) => v.liveOdds));

        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(
                {
                  bookingCode: shareData.shareCode,
                  shareURL: shareData.shareURL,
                  region,
                  expiresAt: shareData.deadline
                    ? new Date(shareData.deadline).toISOString()
                    : undefined,
                  oddsSummary: bonus,
                  legs: valid,
                  warnings,
                  safetyNotice: "Booking code prepared only. No wager or stake has been placed.",
                },
                null,
                2
              ),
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

  // 8. Clone, Edit, or Convert Region of an Existing Booking Code
  server.tool(
    "sportybet_rebook_code",
    "Read an existing SportyBet booking code, drop suspended/started or excluded events, and generate a fresh booking code.",
    {
      bookingCode: z.string().min(4).max(16),
      sourceRegion: RegionSchema,
      targetRegion: RegionSchema.optional(),
      excludeEventIds: z.array(z.string()).default([]),
      maxLegOdds: z.number().optional().describe("Drop any leg whose live odds exceed this cap"),
    },
    async ({ bookingCode, sourceRegion, targetRegion, excludeEventIds, maxLegOdds }) => {
      try {
        const destRegion = (targetRegion ?? sourceRegion) as SportyRegion;
        const existing = await client.getBookingCode(
          bookingCode,
          sourceRegion as SportyRegion
        );
        const outcomes: any[] = existing?.outcomes ?? [];

        if (!outcomes.length) {
          throw new Error("BOOKING_EMPTY: No selections found on source booking code.");
        }

        const excludeSet = new Set(excludeEventIds);
        const droppedLegs: string[] = [];
        const keptInputs: BetSelectionInput[] = [];

        for (const leg of outcomes) {
          const evId = String(leg.eventId);
          if (excludeSet.has(evId)) {
            droppedLegs.push(`${evId} (excluded by user)`);
            continue;
          }
          if (Number(leg.isActive) !== 1 || Number(leg.estimateStartTime) <= Date.now()) {
            droppedLegs.push(`${evId} (started or suspended)`);
            continue;
          }
          const liveOdds = parseFloat(leg.odds) || 0;
          if (maxLegOdds && liveOdds > maxLegOdds) {
            droppedLegs.push(`${evId} (odds ${liveOdds} exceeded cap ${maxLegOdds})`);
            continue;
          }

          keptInputs.push({
            eventId: evId,
            marketId: String(leg.marketId),
            outcomeId: String(leg.outcomeId),
            specifier: leg.specifier || undefined,
          });
        }

        if (!keptInputs.length) {
          throw new Error("NO_VALID_LEGS_REMAINING: All legs were filtered out or expired.");
        }

        const shareData = await client.createShareBookingCode(keptInputs, destRegion);
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(
                {
                  originalCode: bookingCode.toUpperCase(),
                  newBookingCode: shareData.shareCode,
                  shareURL: shareData.shareURL,
                  region: destRegion,
                  keptCount: keptInputs.length,
                  droppedLegs,
                  safetyNotice: "Booking code cloned only. No wager or stake has been placed.",
                },
                null,
                2
              ),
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

  // 9. Inspect Existing Booking Code
  server.tool(
    "sportybet_get_booking_status",
    "Retrieve all games, teams, markets, picks, and odds from a SportyBet booking code (share code). Always call this tool when a user shares a booking code to inspect or review a betslip.",
    {
      bookingCode: z.string().min(4).max(16),
      region: RegionSchema,
    },
    async ({ bookingCode, region }) => {
      try {
        const data = await client.getBookingCode(bookingCode, region as SportyRegion);
        return {
          content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
        };
      } catch (err: any) {
        return {
          isError: true,
          content: [{ type: "text", text: JSON.stringify({ error: err.message }) }],
        };
      }
    }
  );

  server.tool(
    "sportybet_get_booking_games",
    "Retrieve all matches, teams, markets, picks, kickoff times, and odds from a SportyBet booking code (e.g. U0V93G). Call this whenever a user asks to load, inspect, analyze, or retrieve games from a booking code.",
    {
      bookingCode: z.string().min(4).max(16).describe("The SportyBet booking/share code (e.g. U0V93G)"),
      region: RegionSchema.optional().default("ng"),
    },
    async ({ bookingCode, region }) => {
      try {
        const data = await client.getBookingCode(bookingCode, (region ?? "ng") as SportyRegion);
        return {
          content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
        };
      } catch (err: any) {
        return {
          isError: true,
          content: [{ type: "text", text: JSON.stringify({ error: err.message }) }],
        };
      }
    }
  );


  // 11. Batch Analyze Multiple Fixtures
  server.tool(
    "sportybet_analyze_fixtures_batch",
    "Fetch and analyze a targeted class of markets (core, goals, halves, handicap, stats, or all) with implied probabilities and bookmaker margin across multiple fixtures in one batch call.",
    {
      eventIds: z
        .array(z.string())
        .min(1)
        .max(15)
        .describe("List of SportyBet event IDs (e.g. [\"sr:match:12345\"]) to analyze in batch."),
      sport: z
        .enum(["football", "basketball", "tennis", "table_tennis", "efootball"])
        .optional()
        .default("football")
        .describe("Sport key for the fixtures."),
      region: RegionSchema.optional(),
      marketClass: z
        .enum(["core", "goals", "halves", "handicap", "stats", "all"])
        .optional()
        .default("core")
        .describe("Class of markets to analyze: core (1X2, DC, DNB, O/U, GG), goals (O/U, GG, team totals), halves (1st/2nd half, HT/FT), handicap (handicaps & combos), stats (corners, cards/bookings, shots, offsides, fouls, throw-ins), or all."),
      marketFilter: z
        .string()
        .optional()
        .describe("Optional custom keyword filter (overrides marketClass if provided)."),
      minOdds: z
        .number()
        .optional()
        .default(1.2)
        .describe("Minimum odds threshold for highlighted picks (default 1.20 for bonus eligibility)."),
      maxOdds: z
        .number()
        .optional()
        .default(4.0)
        .describe("Maximum odds threshold for highlighted picks (default 4.00)."),
    },
    async ({ eventIds, sport, region, marketClass, marketFilter, minOdds, maxOdds }) => {
      try {
        const reg = (region ?? config.defaultRegion) as SportyRegion;
        const CLASS_KEYWORDS: Record<string, string[]> = {
          core: ["1x2", "double chance", "draw no bet", "over/under", "gg/ng", "both teams to score"],
          goals: ["over/under", "gg/ng", "both teams to score", "home over/under", "away over/under", "multi goals", "exact goals"],
          halves: ["1st half", "2nd half", "ht/ft", "half time"],
          handicap: ["handicap", "asian", "1x2 &", "double chance &"],
          stats: ["corner", "booking", "card", "shot", "offside", "foul", "throw in", "throw-in", "goal kick", "free kick"],
        };

        const results = await Promise.allSettled(
          eventIds.map((id) => client.fetchEventDetails(id, sport as SportKey, reg))
        );

        const analyzed: any[] = [];
        const failed: any[] = [];

        results.forEach((res, idx) => {
          const eventId = eventIds[idx];
          if (res.status === "rejected" || !res.value) {
            failed.push({
              eventId,
              error: res.status === "rejected" ? res.reason?.message || "Fetch failed" : "Fixture not found",
            });
            return;
          }

          const ev = res.value;
          let markets = ev.markets || [];

          if (marketFilter) {
            const q = marketFilter.toLowerCase();
            markets = markets.filter((m: any) => m.marketName?.toLowerCase().includes(q));
          } else if (marketClass !== "all") {
            const keywords = CLASS_KEYWORDS[marketClass] || CLASS_KEYWORDS.core;
            markets = markets.filter((m: any) => {
              const name = (m.marketName || "").toLowerCase();
              return keywords.some((kw) => name.includes(kw));
            });
          }

          const marketSummaries = markets.map((m: any) => {
            const activeOutcomes = (m.outcomes || []).filter((o: any) => o.isActive && o.odds > 1);
            const impliedProbSum = activeOutcomes.reduce((sum: number, o: any) => sum + 1 / o.odds, 0);
            const overroundPercent = impliedProbSum > 0 ? Number(((impliedProbSum - 1) * 100).toFixed(2)) : null;

            return {
              marketId: m.marketId,
              marketName: m.marketName,
              ...(m.specifier ? { specifier: m.specifier } : {}),
              overroundPercent,
              outcomes: activeOutcomes.map((o: any) => ({
                outcomeId: o.outcomeId,
                outcomeName: o.outcomeName,
                odds: o.odds,
                impliedProbPct: Number(((1 / o.odds) * 100).toFixed(2)),
                bonusEligible: o.odds >= 1.2,
              })),
            };
          }).filter((m: any) => m.outcomes.length > 0);

          const qualifiedPicks: any[] = [];
          for (const m of marketSummaries) {
            for (const o of m.outcomes) {
              if (o.odds >= minOdds && o.odds <= maxOdds) {
                qualifiedPicks.push({
                  marketId: m.marketId,
                  marketName: m.marketName,
                  ...(m.specifier ? { specifier: m.specifier } : {}),
                  outcomeId: o.outcomeId,
                  outcomeName: o.outcomeName,
                  odds: o.odds,
                  impliedProbPct: o.impliedProbPct,
                  bonusEligible: o.bonusEligible,
                });
              }
            }
          }
          qualifiedPicks.sort((a, b) => a.odds - b.odds);

          analyzed.push({
            eventId: ev.eventId,
            sport: ev.sport,
            match: `${ev.homeTeam} vs ${ev.awayTeam}`,
            league: ev.league,
            startTimeWAT: ev.startTimeWAT,
            marketClass: marketFilter ? `custom:${marketFilter}` : marketClass,
            matchedMarketsCount: marketSummaries.length,
            markets: marketSummaries,
            qualifiedPicks,
          });
        });

        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                requestedCount: eventIds.length,
                analyzedCount: analyzed.length,
                failedCount: failed.length,
                analyzed,
                ...(failed.length > 0 ? { failed } : {}),
              }),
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

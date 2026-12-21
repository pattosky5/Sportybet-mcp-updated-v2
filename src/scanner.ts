import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { FormSplits, SportyBetClient } from "./client.js";
import { config, SportyRegion } from "./config.js";
import { formatWAT } from "./normalizers.js";
import { SportKey } from "./types.js";

const JUNK_LEAGUE_KEYWORDS = [
  "srl",
  "simulated reality",
  "esoccer",
  "e-soccer",
  "virtual",
  "ebasketball",
  "etennis",
];

function matchesKickoffWindow(hourWAT: number, window?: string): boolean {
  if (!window || window === "all") return true;
  if (window === "morning") return hourWAT >= 6 && hourWAT < 12;
  if (window === "afternoon") return hourWAT >= 12 && hourWAT < 17;
  if (window === "evening") return hourWAT >= 17 && hourWAT < 22;
  if (window === "late_night") return hourWAT >= 22 || hourWAT < 6;
  return true;
}

function scoreBonusAdjustedEv(odds: number, estProb: number, bonusAware: boolean) {
  const rawEv = estProb * odds - 1;
  const qualifiesBonus = odds >= 1.2;
  const bonusUplift = bonusAware && qualifiesBonus ? 0.06 : 0;
  const bonusEv = estProb * (odds * (1 + bonusUplift)) - 1;

  let bonusTag = "NO_BONUS(<1.20)";
  if (qualifiesBonus) {
    bonusTag =
      odds >= 1.2 && odds <= 1.32 && estProb >= 0.78 ? "BONUS_SWEET_SPOT" : "BONUS_ELIGIBLE";
  }

  return {
    rawEvPct: Number((rawEv * 100).toFixed(2)),
    bonusEvPct: Number((bonusEv * 100).toFixed(2)),
    bonusTag,
  };
}

export function registerScannerTools(server: McpServer, client: SportyBetClient): void {
  server.tool(
    "sportybet_scan_slate",
    "PRIMARY SLATE SCANNER: Fetches live pre-match fixtures directly from SportyBet with guaranteed [SB:sr:match:...] IDs, filters by WAT kickoff window, computes parallel form hit-rates (O1.5 in 5/5, 8/10, Team 0.5), and ranks by >= 1.20 Multi-Bonus EV.",
    {
      sport: z
        .enum(["football", "basketball", "tennis", "table_tennis", "efootball"])
        .default("football"),
      region: z.enum(["ng", "gh", "ke", "zm", "tz"]).default(config.defaultRegion),
      hoursAhead: z.number().min(1).max(72).default(36).describe("Lookahead hours from now (WAT)"),
      dateWAT: z
        .string()
        .regex(/^\d{4}-\d{2}-\d{2}$/)
        .optional()
        .describe("Optional exact WAT date (YYYY-MM-DD)"),
      kickoffWindow: z
        .enum(["all", "morning", "afternoon", "evening", "late_night"])
        .default("all"),
      bonusAware: z
        .boolean()
        .default(true)
        .describe("Prioritize >= 1.20 odds picks that unlock SportyBet accumulator bonus"),
      limit: z.number().min(5).max(80).default(40),
    },
    async ({ sport, region, hoursAhead, dateWAT, kickoffWindow, bonusAware, limit }) => {
      try {
        const fixtures = await client.fetchUpcomingEvents(
          sport as SportKey,
          region as SportyRegion,
          hoursAhead
        );

        const nowMs = Date.now();
        const minStartMs = nowMs + 15 * 60 * 1000;
        const maxStartMs = nowMs + hoursAhead * 60 * 60 * 1000;

        const filtered = fixtures.filter((f) => {
          if (!f.eventId?.startsWith("sr:match:")) return false;
          if (f.matchStatus.toLowerCase() !== "notstarted") return false;
          if (f.startEpochMs < minStartMs || f.startEpochMs > maxStartMs) return false;

          const leagueText = `${f.country} ${f.league}`.toLowerCase();
          if (JUNK_LEAGUE_KEYWORDS.some((kw) => leagueText.includes(kw))) return false;

          if (dateWAT && f.startDateWAT !== dateWAT) return false;
          if (
            kickoffWindow !== "all" &&
            !matchesKickoffWindow(formatWAT(f.startEpochMs).hourWAT, kickoffWindow)
          ) {
            return false;
          }
          return true;
        });

        if (filtered.length === 0) {
          return {
            content: [
              {
                type: "text",
                text: `NO VALID PRE-MATCH FIXTURES FOUND on SportyBet (${region.toUpperCase()}) for ${sport} in the requested WAT window.`,
              },
            ],
          };
        }

        const pool = filtered.slice(0, 50);
        const formList: Array<FormSplits | null> = [];
        const BATCH_SIZE = 10;

        if (sport === "football") {
          for (let i = 0; i < pool.length; i += BATCH_SIZE) {
            const batch = pool.slice(i, i + BATCH_SIZE);
            const batchRes = await Promise.all(
              batch.map((f) => client.fetchMatchFormSplits(f.eventId))
            );
            formList.push(...batchRes);
          }
        }

        const ranked: Array<{ score: number; line: string }> = [];

        for (let i = 0; i < pool.length; i++) {
          const f = pool[i];
          const stats = sport === "football" ? formList[i] : null;

          let o15Odds: number | null = null;
          let dc1xOdds: number | null = null;
          let dcX2Odds: number | null = null;

          for (const m of f.markets || []) {
            if (m.marketId === "18" && m.specifier === "total=1.5") {
              const over = m.outcomes.find((o) => o.isActive && o.outcomeName === "Over");
              if (over) o15Odds = over.odds;
            }
            if (m.marketId === "10") {
              const o1x = m.outcomes.find((o) => o.isActive && o.outcomeName === "1X");
              const ox2 = m.outcomes.find((o) => o.isActive && o.outcomeName === "X2");
              if (o1x) dc1xOdds = o1x.odds;
              if (ox2) dcX2Odds = ox2.odds;
            }
          }

          let score = -20;
          let oddsTag = "";
          let formTag = stats
            ? `O1.5:${stats.combO15Pct}% (H:${stats.hO15}, A:${stats.aO15}) | Team0.5:${stats.combTeam05Pct}% (H:${stats.hScored}, A:${stats.aScored}) | EstGoals:${stats.estTotalGoals}`
            : "Form:VerifyViaMarkets";

          if (o15Odds && stats) {
            const bonus = scoreBonusAdjustedEv(o15Odds, stats.combO15Pct / 100, bonusAware);
            score = bonus.bonusEvPct;
            oddsTag = `O1.5:@${o15Odds} [${bonus.bonusTag} | EV:${bonus.rawEvPct}% | BonusEV:${bonus.bonusEvPct}%]`;
          } else if (o15Odds) {
            oddsTag = `O1.5:@${o15Odds}`;
            score = o15Odds >= 1.2 && o15Odds <= 1.32 ? 2 : 0;
          } else if (dc1xOdds || dcX2Odds) {
            oddsTag = `DC: 1X@${dc1xOdds ?? "-"} / X2@${dcX2Odds ?? "-"}`;
          }

          const line =
            `${f.startTimeWAT} | ${f.country} · ${f.league} | ${f.homeTeam} vs ${f.awayTeam} | ` +
            `[SB:${f.eventId}] | ${oddsTag} | ${formTag}`;
          ranked.push({ score, line });
        }

        ranked.sort((a, b) => b.score - a.score);
        const top = ranked.slice(0, limit);

        return {
          content: [
            {
              type: "text",
              text:
                `VERIFIED SPORTYBET ${region.toUpperCase()} SLATE ` +
                `(Found ${filtered.length} valid fixtures, analyzed ${pool.length}, top ${top.length}):\n` +
                top.map((r) => r.line).join("\n"),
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

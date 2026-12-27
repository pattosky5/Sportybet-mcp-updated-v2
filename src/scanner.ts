import { getOddMovementBadge, getBasketballPaceBadge, getMatchImportanceBadge } from "./enrichment.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { FormSplits, SportyBetClient } from "./client.js";
import { config, SportyRegion } from "./config.js";
import { formatWAT } from "./normalizers.js";
import { SportKey } from "./types.js";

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
  const nowMs = Date.now();
  if (clean === "today") return getWatDateStr(nowMs);
  if (clean === "tomorrow") return getWatDateStr(nowMs + 24 * 3600 * 1000);
  if (/^\d{4}-\d{2}-\d{2}$/.test(clean)) return clean;
  return null;
}

function scoreBonusAdjustedEv(odds: number, estProb: number, bonusAware: boolean) {
  const rawEv = estProb * odds - 1;
  const qualifiesBonus = odds >= 1.2;
  const bonusUplift = bonusAware && qualifiesBonus ? 0.06 : 0;
  const bonusEv = estProb * (odds * (1 + bonusUplift)) - 1;
  let bonusTag = "NO_BONUS(<1.20)";
  if (qualifiesBonus) {
    bonusTag = odds >= 1.2 && odds <= 1.32 && estProb >= 0.78 ? "BONUS_SWEET_SPOT" : "BONUS_ELIGIBLE";
  }
  return {
    rawEvPct: Number((rawEv * 100).toFixed(2)),
    bonusEvPct: Number((bonusEv * 100).toFixed(2)),
    bonusTag,
  };
}

function extractSecondarySummary(sport: string, markets: any[] = []) {
  const tags: string[] = [];
  let o15Odds: number | null = null;

  for (const m of markets) {
    const mid = String(m.marketId || "");
    const spec = String(m.specifier || "");
    const active = (m.outcomes || []).filter((o: any) => o.isActive);
    if (!active.length) continue;

    if (sport === "football" || sport === "efootball") {
      if (mid === "18" && (spec === "total=1.5" || spec === "total=2.5" || spec === "total=3.5")) {
        const line = spec.replace("total=", "");
        const over = active.find((o: any) => o.outcomeName === "Over");
        const under = active.find((o: any) => o.outcomeName === "Under");
        if (line === "1.5" && over) o15Odds = over.odds;
        if (over || under) tags.push(`O/U ${line}: ${over?.odds ?? "-"}/${under?.odds ?? "-"}`);
      } else if (mid === "10") {
        const o1x = active.find((o: any) => o.outcomeName === "1X");
        const ox2 = active.find((o: any) => o.outcomeName === "X2");
        if (o1x || ox2) tags.push(`DC: 1X@${o1x?.odds ?? "-"}/X2@${ox2?.odds ?? "-"}`);
      } else if (mid === "11") {
        const h = active.find((o: any) => o.outcomeName === "1");
        const a = active.find((o: any) => o.outcomeName === "2");
        if (h || a) tags.push(`DNB: 1@${h?.odds ?? "-"}/2@${a?.odds ?? "-"}`);
      } else if (mid === "29") {
        const yes = active.find((o: any) => o.outcomeName === "Yes");
        if (yes) tags.push(`BTTS-Y@${yes.odds}`);
      } else if ((mid === "19" || mid === "20") && spec === "total=0.5") {
        const over = active.find((o: any) => o.outcomeName === "Over");
        if (over) tags.push(`${mid === "19" ? "Home" : "Away"}O0.5@${over.odds}`);
      }
    } else {
      const mName = String(m.marketName || "").toLowerCase();
      if (sport === "basketball" && (mName.includes("overtime") || /\bot\b/.test(mName))) continue;
      if (
        (mName.includes("total") || mName.includes("handicap") || mName.includes("spread") ||
         mName.includes("set") || mName.includes("over/under") || mName.includes("double chance")) &&
        tags.length < 4
      ) {
        const preview = active.slice(0, 2).map((o: any) => `${o.outcomeName}@${o.odds}`).join("/");
        tags.push(`${m.marketName}${spec ? `(${spec})` : ""}: ${preview}`);
      }
    }
  }
  return { o15Odds, marketSummary: tags.slice(0, 5).join(" | ") || "SecondaryMarketsAvailable" };
}

function extractPropsAndProbs(markets: any[]): string {
  if (!Array.isArray(markets) || markets.length === 0) return "";
  const categories = [
    { key: "Corners", patterns: ["corner"] },
    { key: "Cards", patterns: ["card", "booking"] },
    { key: "Fouls", patterns: ["foul"] },
    { key: "ThrowIns", patterns: ["throw-in", "throw in", "throw_in", "throwin"] },
  ];
  const found: string[] = [];
  for (const cat of categories) {
    const matched = markets.filter((m) => {
      const n = String(m.marketName || "").toLowerCase();
      return cat.patterns.some((p) => n.includes(p)) && !n.includes("1st") && !n.includes("2nd") && !n.includes("half") && !n.includes("exact") && !n.includes("1x2") && !n.includes("handicap");
    });
    const target = matched[0] || markets.find((m) => cat.patterns.some((p) => String(m.marketName || "").toLowerCase().includes(p)));
    if (!target || !Array.isArray(target.outcomes)) continue;
    const active = target.outcomes
      .map((o: any) => ({ name: String(o.outcomeName || ""), odds: Number(o.odds) }))
      .filter((o: any) => Number.isFinite(o.odds) && o.odds > 1.01);
    if (active.length === 0) continue;
    const rawSum = active.reduce((acc: number, o: any) => acc + 1 / o.odds, 0);
    const norm = active.length >= 2 && rawSum > 1 ? rawSum : 1;
    const spec = target.specifier ? `(${target.specifier})` : "";
    const parts = active.slice(0, 2).map((o: any) => {
      const imp = (((1 / o.odds) / norm) * 100).toFixed(1);
      return `${o.name}@${o.odds}(Imp:${imp}%)`;
    });
    found.push(`${cat.key}${spec}: ${parts.join("/")}`);
  }
  return found.join(" | ");
}

function buildStatsAndProbsTag(sport: string, stats: any, o15Odds: number | null, leagueMed: number, venue?: string): string {
  const venuePrefix = venue ? `Venue:${venue} | ` : "";
  const chunks: string[] = [];
  if (sport === "football" && stats) {
    const modelProb = Number(stats.combO15Pct || 0);
    let probStr = `ModelO1.5:${modelProb.toFixed(1)}%`;
    if (o15Odds && o15Odds > 1.01) {
      const imp = (1 / o15Odds) * 100;
      const edge = modelProb - imp;
      probStr += ` | ImpO1.5:${imp.toFixed(1)}% | Edge:${edge >= 0 ? "+" : ""}${edge.toFixed(1)}%`;
    }
    const histStr = (stats.hRecentScores?.length || stats.aRecentScores?.length) ? ` | H_Last5:[${(stats.hRecentScores || []).join(",")}] A_Last5:[${(stats.aRecentScores || []).join(",")}]` : "";
    chunks.push(`${venuePrefix}Stats[H01.5:${stats.h015} A01.5:${stats.a015} | VenueSplits(H@H:${stats.hHomeO15 || "N/A"} A@A:${stats.aAwayO15 || "N/A"}) EstG:${stats.estTotalGoals} | ${probStr}${histStr}]`);
  } else if (stats) {
    const hArr: number[] = Array.isArray(stats.hMatchTotals) ? stats.hMatchTotals : [];
    const aArr: number[] = Array.isArray(stats.aMatchTotals) ? stats.aMatchTotals : [];
    if (hArr.length && aArr.length) {
      const hAvg = hArr.reduce((a, b) => a + b, 0) / hArr.length;
      const aAvg = aArr.reduce((a, b) => a + b, 0) / aArr.length;
      const proj = (hAvg + aAvg) / 2;
      const diff = leagueMed > 0 ? proj - leagueMed : 0;
      const vTot = (stats.hHomeAvgTot || stats.aAwayAvgTot) ? ` | VenueAvg(H@H:${stats.hHomeAvgTot ?? "N/A"} A@A:${stats.aAwayAvgTot ?? "N/A"})` : "";
      const histStr = (stats.hRecentScores?.length || stats.aRecentScores?.length) ? ` | H_Last5:[${(stats.hRecentScores || []).join(",")}] A_Last5:[${(stats.aRecentScores || []).join(",")}]` : "";
      chunks.push(`${venuePrefix}Stats[HAvg:${hAvg.toFixed(1)} AAvg:${aAvg.toFixed(1)} ProjTot:${proj.toFixed(1)}${leagueMed > 0 ? `(${diff >= 0 ? "+" : ""}${diff.toFixed(1)} vs Med)` : ""}${vTot}${histStr}]`);
    }
  }
  return chunks.join(" ");
}

export function registerScannerTools(server: McpServer, client: SportyBetClient) {
  server.tool(
    "sportybet_scan_slate",
    "Scan upcoming pre-match SportyBet fixtures strictly for the requested sport or sport mix across all active SportyBet sports, returning native SportyBet IDs, secondary market odds, and form/EV stats.",
    {
      sports: z
        .array(z.enum(ALL_SPORT_KEYS))
        .min(1)
        .default(["football", "tennis", "basketball"])
        .describe("Exact sport or mix of sports requested by the user. Never include unrequested sports."),
      region: z.string().default(config.defaultRegion).describe("SportyBet region code (e.g., ng)"),
      hoursAhead: z.number().min(1).max(720).default(120).describe("Lookahead window in hours from now"),
      dateWAT: z.string().optional().describe("Optional WAT date filter: 'today', 'tomorrow', or 'YYYY-MM-DD'"),
      includeCups: z.boolean().default(false).describe("Include domestic cups/trophies"),
      bonusAware: z.boolean().default(true).describe("Score 1.20-1.32 bonus sweet-spot EV"),
      limit: z.number().min(1).max(250).default(50).describe("Max ranked fixtures returned to avoid token bloat"),
    },
    async ({ sports, region, hoursAhead, dateWAT, includeCups, bonusAware, limit }) => {
      try {
        const uniqueSports = Array.from(new Set(sports));
        const targetDate = resolveTargetWatDate(dateWAT);
        const effectiveHours = Math.min(targetDate && hoursAhead < 36 ? 36 : hoursAhead, 120);

        const nowMs = Date.now();
        const minStartMs = nowMs + 15 * 60 * 1000;
        const maxStartMs = nowMs + effectiveHours * 60 * 60 * 1000;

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

        const filtered = allFixtures.filter((f) => {
          if (!f.eventId || !f.eventId.startsWith("sr:")) return false;
          const statusNorm = (f.matchStatus || "").toLowerCase().replace(/[\s_-]+/g, "");
          if (statusNorm !== "notstarted" && statusNorm !== "notstart") return false;
          if (f.startEpochMs < minStartMs || f.startEpochMs > maxStartMs) return false;
          if (targetDate && getWatDateStr(f.startEpochMs) !== targetDate) return false;
          // all leagues enabled
          return true;
        });

        const perSportCap = Math.max(12, Math.ceil(2000 / uniqueSports.length));
        const pool: typeof filtered = [];
        for (const sp of uniqueSports) {
          pool.push(...filtered.filter((f) => f._sport === sp).slice(0, perSportCap));
        }

        const formMap = new Map<string, FormSplits | null>();
        const footballPool = pool;
        const BATCH_SIZE = 10;

        for (let i = 0; i < footballPool.length; i += BATCH_SIZE) {
          const batch = footballPool.slice(i, i + BATCH_SIZE);
          const batchRes = await Promise.all(
            batch.map((f) => client.fetchMatchFormSplits(f.eventId).catch(() => null))
          );
          batch.forEach((f, idx) => formMap.set(f.eventId, batchRes[idx]));
        }

        
    const leagueTotalsMap = new Map<string, number[]>();
    const getMedian = (arr: number[]) => {
      if (!arr.length) return 0;
      const s = [...arr].sort((a, b) => a - b);
      const m = Math.floor(s.length / 2);
      return s.length % 2 !== 0 ? s[m] : (s[m - 1] + s[m]) / 2;
    };
    for (const f of pool) {
      if (f._sport === "basketball") {
        const st: any = formMap.get(f.eventId);
        if (st?.hMatchTotals?.length >= 3 && st?.aMatchTotals?.length >= 3) {
          const lg = f.league || "Unknown";
          const arr = leagueTotalsMap.get(lg) || [];
          arr.push(getMedian(st.hMatchTotals), getMedian(st.aMatchTotals));
          leagueTotalsMap.set(lg, arr);
        }
      }
    }
    const ranked: Array<{ score: number; line: string }> = [];

        for (const f of pool) {
          const sp = f._sport;
          const stats: any = (sp === "football" || sp === "basketball") ? formMap.get(f.eventId) ?? null : null;
          const { o15Odds, marketSummary } = extractSecondarySummary(sp, f.markets || []);

          let score = 0;
          let evTag = "";

          if (sp === "football" && o15Odds && stats) {
            const bonus = scoreBonusAdjustedEv(o15Odds, stats.combO15Pct / 100, bonusAware);
            score = bonus.bonusEvPct;
            evTag = ` | O1.5@${o15Odds} [${bonus.bonusTag} EV:${bonus.rawEvPct}%]`;
          } else if (o15Odds) {
            score = o15Odds >= 1.2 && o15Odds <= 1.32 ? 2 : 0.5;
          } else if (marketSummary !== "SecondaryMarketsAvailable") {
            score = 1;
          }

          let formTag = stats
            ? `O1.5:${stats.combO15Pct}% (H:${stats.hO15}, A:${stats.aO15}) | Team0.5:${stats.combTeam05Pct}% (H:${stats.hScored}, A:${stats.aScored}) | EstGoals:${stats.estTotalGoals}`
            : "Form:VerifyViaMarkets";

          const watStr = f.startTimeWAT || formatWAT(f.startEpochMs);
          const line =
            `[${sp.toUpperCase()}] ${watStr} | ${f.country} · ${f.league} | ${f.homeTeam} vs ${f.awayTeam} | ` +
            `[SB:${f.eventId}] | ${marketSummary}${evTag} | ${formTag}`;

          const parseRatioPct = (val: unknown): number => {
          const str = String(val ?? "");
          const m = str.match(/(\d+)\s*\/\s*(\d+)/);
          if (m && Number(m[2]) > 0) return Math.round((Number(m[1]) / Number(m[2])) * 100);
          const num = parseFloat(str);
          return Number.isFinite(num) ? num : 0;
        };

        let tierBadge = "";
        if (sp === "football") {
          if (!stats || (stats.hSample ?? 0) < 5 || (stats.aSample ?? 0) < 5) continue;
          const hConcedePct = parseRatioPct(stats.hConceded);
          const aConcedePct = parseRatioPct(stats.aConceded);
          const angles: Array<{ label: string; pct: number }> = [
            { label: "CombO1.5", pct: stats.combO15Pct ?? 0 },
            { label: "CombO2.5", pct: stats.combO25Pct ?? 0 },
            { label: "CombTeamO0.5", pct: stats.combTeam05Pct ?? 0 },
            { label: "HomeO1.5", pct: parseRatioPct(stats.hO15) },
            { label: "AwayO1.5", pct: parseRatioPct(stats.aO15) },
            { label: "HomeO2.5", pct: parseRatioPct(stats.hO25) },
            { label: "AwayO2.5", pct: parseRatioPct(stats.aO25) },
            { label: "HomeTeamO0.5", pct: parseRatioPct(stats.hScored) },
            { label: "AwayTeamO0.5", pct: parseRatioPct(stats.aScored) },
            { label: "HomeCS/Under", pct: stats.hConceded ? 100 - hConcedePct : 0 },
            { label: "AwayCS/Under", pct: stats.aConceded ? 100 - aConcedePct : 0 },
          ].filter((a) => a.pct >= 75).sort((a, b) => b.pct - a.pct);

          if (angles.length === 0) continue;
          const bestPct = angles[0].pct;
          const topAngles = angles.slice(0, 3).map((a) => `${a.label}:${a.pct}%`).join(", ");
          if (bestPct >= 80) {
            tierBadge = `[TIER A | ${topAngles}] `;
            score += 50 + angles.length * 5;
          } else {
            tierBadge = `[TIER B | ${topAngles}] `;
            score += 25 + angles.length * 3;
          }
        } else {
          if (score < 1.5 && marketSummary === "SecondaryMarketsAvailable") continue;
          tierBadge = "[TIER B] ";
        }
        
      const primaryMarket = (f.markets || []).find((m: any) => Array.isArray(m.outcomes) && m.outcomes.length >= 2);
      const currOdds = primaryMarket ? primaryMarket.outcomes.map((o: any) => Number(o.odds)).filter((n: number) => !isNaN(n)) : [];
      const oddMove = getOddMovementBadge(f.eventId, currOdds);
      const imp = getMatchImportanceBadge(f.league || "");
      const pace = sp === "basketball"
        ? getBasketballPaceBadge(f.league || "", stats?.hMatchTotals || [], stats?.aMatchTotals || [], leagueTotalsMap.get(f.league || "") || [])
        : { badge: "", bonusScore: 0 };
      score += oddMove.bonusScore + imp.bonusScore + pace.bonusScore;
      const extraBadges = [oddMove.badge, pace.badge, imp.badge].filter(Boolean).join(" ");
      const medVal = sp === "basketball" ? getMedian(leagueTotalsMap.get(f.league || "") || []) : 0;
      const statsProbTag = buildStatsAndProbsTag(sp, stats, o15Odds, medVal, (f as any).venue);
      const inlineProps = extractPropsAndProbs(f.markets || []);
      const fullLine = `${tierBadge}${extraBadges ? extraBadges + " " : ""}${line}${statsProbTag ? " | " + statsProbTag : ""}${inlineProps ? " | Props[" + inlineProps + "]" : ""}`;
      ranked.push({ score, line: fullLine, eventId: f.eventId, sport: sp, hasProps: Boolean(inlineProps) } as any);
        }

        ranked.sort((a, b) => b.score - a.score);
        const top: any[] = ranked.slice(0, limit);
    const enrichCandidates = top.filter((r) => !r.hasProps && r.sport === "football").slice(0, 20);
    if (enrichCandidates.length > 0) {
      await Promise.all(
        enrichCandidates.map(async (item) => {
          try {
            const fullEvent = await client.fetchEventDetails(item.eventId, item.sport, region as any);
            const propsStr = extractPropsAndProbs((fullEvent as any)?.markets || []);
            if (propsStr) {
              item.line += ` | Props[${propsStr}]`;
            }
          } catch {}
        })
      );
    }

        return {
          content: [
            {
              type: "text",
              text:
                `VERIFIED SPORTYBET ${region.toUpperCase()} SLATE [${uniqueSports.join("+")}] ` +
                `(Found ${filtered.length} valid pre-match fixtures, analyzed ${pool.length}, showing top ${top.length}):\n` +
                (top.length ? top.map((r) => r.line).join("\n") : "No matching pre-match fixtures in window."),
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

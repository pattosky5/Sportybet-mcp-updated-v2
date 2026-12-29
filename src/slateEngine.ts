import { fixPicks } from "./pickPostProcessor.js";
import { TeamMatchupStats } from "./stats.js";

export type MarketCategory =
  | "winner"
  | "spread"
  | "total"
  | "team_total"
  | "double_chance"
  | "tennis_games";

export interface ExtractedMarket {
  eventId: string;
  sport: string;
  league: string;
  country: string;
  isWomens: boolean;
  homeTeam: string;
  awayTeam: string;
  kickoffMs: number;
  kickoffWAT: string;
  marketType: MarketCategory;
  period: string;
  selection: string;
  line?: number;
  odds: number;
  oppositeOdds?: number;
}

export interface RankedSlatePick extends ExtractedMarket {
  noVigProb: number;
  dataCompleteness: number;
  compositeScore: number;
  tier: "Tier A" | "Tier B" | "Tier C";
  reasons: string[];
  formattedLine: string;
}

const WOMENS_REGEX = /\b(women|womens|woman|wnba|wta|femenina|feminine|frauen|ladies)\b/i;

export function detectIsWomens(league: string, home: string, away: string): boolean {
  return WOMENS_REGEX.test(`${league} ${home} ${away}`);
}

export function extractEventMarkets(
  ev: any,
  sport: string,
  league: string,
  country: string,
  kickoffWAT: string
): ExtractedMarket[] {
  const results: ExtractedMarket[] = [];
  const eventId = String(ev.eventId ?? ev.id ?? "");
  const homeTeam = ev.homeTeam ?? ev.homeTeamName ?? "Home";
  const awayTeam = ev.awayTeam ?? ev.awayTeamName ?? "Away";
  const kickoffMs = Number(ev.estimateStartTime ?? ev.startEpochMs ?? 0);
  const isWomens = detectIsWomens(league, homeTeam, awayTeam);

  for (const m of ev.markets ?? []) {
    const mid = String(m.marketId ?? m.id ?? "");
    const spec = String(m.specifier ?? "");
    const desc = String(m.marketName ?? m.desc ?? "").toLowerCase();
    const active = (m.outcomes ?? []).filter(
      (o: any) => (o.isActive === undefined || o.isActive === true || o.isActive === 1) && Number(o.odds) > 1.01
    );
    if (!active.length) continue;

    const lineMatch = spec.match(/(?:total|hcp|games)=([-+]?\d+(?:\.\d+)?)/i);
    const line = lineMatch ? Number(lineMatch[1]) : undefined;
    if (/quarter/.test(desc)) continue;
    // 3-way (European) handicaps are not two-way spreads.
    if (/hcp=\d+:\d+/i.test(spec)) continue;
    const period = mid === "68" || desc.includes("1st half") || desc.includes("1h") ? "1H" : desc.includes("2nd half") ? "2H" : "FT";

    // 1. Winner (1X2 / Moneyline)
    if (mid === "1" || mid === "186" || mid === "219" || desc === "1x2" || desc === "winner") {
      const h = active.find((o: any) => ["1", "Home"].includes(o.outcomeName ?? o.name) || (o.outcomeName ?? o.name) === homeTeam);
      const d = active.find((o: any) => (o.outcomeName ?? o.name) === "X" || (o.outcomeName ?? o.name) === "Draw");
      const a = active.find((o: any) => ["2", "Away"].includes(o.outcomeName ?? o.name) || (o.outcomeName ?? o.name) === awayTeam);
      if (h) {
        results.push({
          eventId, sport, league, country, isWomens, homeTeam, awayTeam, kickoffMs, kickoffWAT,
          marketType: "winner", period: "FT", selection: `Home (${homeTeam})`,
          odds: Number(h.odds), oppositeOdds: !d && a ? Number(a.odds) : undefined,
        });
      }
      if (a) {
        results.push({
          eventId, sport, league, country, isWomens, homeTeam, awayTeam, kickoffMs, kickoffWAT,
          marketType: "winner", period: "FT", selection: `Away (${awayTeam})`,
          odds: Number(a.odds), oppositeOdds: !d && h ? Number(h.odds) : undefined,
        });
      }
    }
    // 2. Double Chance
    else if (mid === "10" || desc.includes("double chance")) {
      for (const code of ["1X", "X2", "12"]) {
        const alias = ({ "1X": "Home or Draw", X2: "Draw or Away", "12": "Home or Away" } as Record<string, string>)[code];
        const hit = active.find((o: any) => [code, alias].includes(o.outcomeName ?? o.name));
        if (hit) {
          results.push({
            eventId, sport, league, country, isWomens, homeTeam, awayTeam, kickoffMs, kickoffWAT,
            marketType: "double_chance", period: "FT", selection: `DC ${code}`, odds: Number(hit.odds),
          });
        }
      }
    }
    // 3. Team Totals
    else if (mid === "19" || mid === "20" || mid === "227" || mid === "228" || desc.includes("home total") || desc.includes("away total")) {
      const over = active.find((o: any) => String((o.outcomeName ?? o.name)).startsWith("Over"));
      const under = active.find((o: any) => String((o.outcomeName ?? o.name)).startsWith("Under"));
      const side = mid === "20" || mid === "228" || desc.includes("away") ? "Away" : "Home";
      if (over && line !== undefined) {
        results.push({
          eventId, sport, league, country, isWomens, homeTeam, awayTeam, kickoffMs, kickoffWAT,
          marketType: "team_total", period, selection: `${side} Over ${line}`,
          line, odds: Number(over.odds), oppositeOdds: under ? Number(under.odds) : undefined,
        });
      }
      if (under && line !== undefined) {
        results.push({
          eventId, sport, league, country, isWomens, homeTeam, awayTeam, kickoffMs, kickoffWAT,
          marketType: "team_total", period, selection: `${side} Under ${line}`,
          line, odds: Number(under.odds), oppositeOdds: over ? Number(over.odds) : undefined,
        });
      }
    }
    // 4. Totals, Half Totals & Tennis Games
    else if (["18", "68", "189", "225", "226", "238"].includes(mid) || desc.includes("total") || desc.includes("games")) {
      const mType: MarketCategory = sport === "tennis" ? "tennis_games" : "total";
      const over = active.find((o: any) => String((o.outcomeName ?? o.name)).startsWith("Over"));
      const under = active.find((o: any) => String((o.outcomeName ?? o.name)).startsWith("Under"));
      const prefix = period === "1H" ? "1H " : (period as string) === "PART" ? `${m.marketName ?? m.desc} ` : "";
      if (over && line !== undefined) {
        results.push({
          eventId, sport, league, country, isWomens, homeTeam, awayTeam, kickoffMs, kickoffWAT,
          marketType: mType, period, selection: `${prefix}Over ${line}`,
          line, odds: Number(over.odds), oppositeOdds: under ? Number(under.odds) : undefined,
        });
      }
      if (under && line !== undefined) {
        results.push({
          eventId, sport, league, country, isWomens, homeTeam, awayTeam, kickoffMs, kickoffWAT,
          marketType: mType, period, selection: `${prefix}Under ${line}`,
          line, odds: Number(under.odds), oppositeOdds: over ? Number(over.odds) : undefined,
        });
      }
    }
    // 5. Spreads / Handicaps
    else if (["16", "187", "223", "237"].includes(mid) || desc.includes("handicap") || desc.includes("spread")) {
      const h = active.find((o: any) => /^(home|1)\b/i.test(String(o.outcomeName ?? o.name)) || String(o.outcomeName ?? o.name).startsWith(homeTeam));
      const a = active.find((o: any) => /^(away|2)\b/i.test(String(o.outcomeName ?? o.name)) || String(o.outcomeName ?? o.name).startsWith(awayTeam));
      const euro = spec.match(/hcp=(\d+):(\d+)/i);
      if (euro) {
        const home = active.find((o: any) => /^(home|1\b)/i.test(String(o.outcomeName ?? o.name)));
        const rest = active.filter((o: any) => o !== home);
        if (home && rest.length === 2) {
          const prefix = period === "FT" ? "" : `${period} `;
          results.push({
            eventId, sport, league, country, isWomens, homeTeam, awayTeam, kickoffMs, kickoffWAT,
            marketType: "spread", period, selection: `${prefix}Home 3-way Handicap (${euro[1]}:${euro[2]})`,
            line: Number(euro[1]) - Number(euro[2]), odds: Number(home.odds),
            oppositeOdds: 1 / rest.reduce((t: number, o: any) => t + 1 / Number(o.odds), 0),
          });
        }
      } else if (h && line !== undefined) {
        const prefix = period === "1H" ? "1H " : "";
        results.push({
          eventId, sport, league, country, isWomens, homeTeam, awayTeam, kickoffMs, kickoffWAT,
          marketType: "spread", period, selection: `${prefix}Home Spread (${line > 0 ? "+" : ""}${line})`,
          line, odds: Number(h.odds), oppositeOdds: a ? Number(a.odds) : undefined,
        });
      }
      if (a && line !== undefined) {
        const prefix = period === "1H" ? "1H " : "";
        const awayLine = line === 0 ? 0 : -line;
        results.push({
          eventId, sport, league, country, isWomens, homeTeam, awayTeam, kickoffMs, kickoffWAT,
          marketType: "spread", period, selection: `${prefix}Away Spread (${awayLine > 0 ? "+" : ""}${awayLine})`,
          line: awayLine, odds: Number(a.odds), oppositeOdds: h ? Number(h.odds) : undefined,
        });
      }
    }
  }
  return results;
}

export function sanitizeMarkets(markets: ExtractedMarket[]): {
  clean: ExtractedMarket[];
  droppedCount: number;
} {
  const grouped = new Map<string, ExtractedMarket[]>();
  const clean: ExtractedMarket[] = [];
  let droppedCount = 0;

  for (const m of markets) {
    if (m.line === undefined) {
      clean.push(m);
      continue;
    }
    const sidePrefix = m.selection.includes("Home")
      ? "HOME"
      : m.selection.includes("Away")
      ? "AWAY"
      : "BOTH";
    const direction = m.selection.includes("Over")
      ? "OVER"
      : m.selection.includes("Under")
      ? "UNDER"
      : "SPREAD";
    const key = `${m.eventId}:${m.marketType}:${m.period}:${sidePrefix}:${direction}`;
    const arr = grouped.get(key) ?? [];
    arr.push(m);
    grouped.set(key, arr);
  }

  for (const [key, lines] of grouped.entries()) {
    if (key.endsWith(":OVER")) {
      lines.sort((a, b) => (a.line ?? 0) - (b.line ?? 0));
    } else if (key.endsWith(":UNDER")) {
      lines.sort((a, b) => (b.line ?? 0) - (a.line ?? 0));
    } else {
      lines.sort((a, b) => (b.line ?? 0) - (a.line ?? 0));
    }

    let maxSeenOdds = 0;
    for (const item of lines) {
      if (item.odds <= maxSeenOdds) {
        droppedCount++;
        continue;
      }
      maxSeenOdds = item.odds;
      clean.push(item);
    }
  }

  return { clean, droppedCount };
}

export function scoreMarketWithStats(
  m: ExtractedMarket,
  nativeSplits: any | null,
  externalStats: TeamMatchupStats,
  extraBonus: number = 0,
  extraBadges: string[] = []
): RankedSlatePick {
  const reasons: string[] = [];

  let noVigProb: number;
  if (m.oppositeOdds && m.oppositeOdds > 1.01) {
    const impA = 1 / m.odds;
    const impB = 1 / m.oppositeOdds;
    noVigProb = impA / (impA + impB);
  } else {
    noVigProb = (1 / m.odds) * 0.94;
  }
  noVigProb = Number(Math.min(Math.max(noVigProb, 0.05), 0.96).toFixed(3));
  reasons.push(`No-Vig Prob: ${(noVigProb * 100).toFixed(1)}% @ ${m.odds.toFixed(2)}`);

  let pillarsAvailable = 0;
  let formRate: number | undefined;
  const backsHome = m.selection.startsWith("Home (") || m.selection === "DC 1X" || m.selection.startsWith("Home Spread");
  const backsAway = m.selection.startsWith("Away (") || m.selection === "DC X2";
  if (externalStats.l10Form !== undefined && m.period === "FT") {
    if (backsHome) formRate = externalStats.l10Form;
    else if (backsAway) formRate = 1 - externalStats.l10Form;
  }
  const goalsOver = m.sport === "football" && m.period === "FT" && m.marketType === "total" && m.selection.startsWith("Over");
  if (goalsOver && nativeSplits) {
    const pct = m.line === 1.5 ? nativeSplits.combO15Pct : m.line === 2.5 ? nativeSplits.combO25Pct : undefined;
    if (typeof pct === "number") formRate = pct / 100;
  }
  if (formRate !== undefined) pillarsAvailable++;
  const h2hEdge: number | undefined = typeof nativeSplits?.h2hEdge === 'number' ? nativeSplits.h2hEdge : externalStats.h2hEdge;
  if (h2hEdge !== undefined) pillarsAvailable++;

  let paceVal: number | undefined = externalStats.pace;
  if (nativeSplits && typeof nativeSplits.estTotalGoals === "number") {
    paceVal = nativeSplits.estTotalGoals;
  }
  if (paceVal !== undefined) pillarsAvailable++;
  const homeRest = nativeSplits?.homeRestDays ?? externalStats.homeRestDays;
  const awayRest = nativeSplits?.awayRestDays ?? externalStats.awayRestDays;
  if (homeRest !== undefined) pillarsAvailable++;

  const completeness = Number((pillarsAvailable / 5).toFixed(2));
  let score = noVigProb * 62;

  if (formRate !== undefined) {
    if (formRate >= 0.72) {
      score += 14;
      reasons.push(`Strong L8/L10 hit rate (${Math.round(formRate * 100)}%)`);
    } else if (formRate >= 0.60) {
      score += 7;
      reasons.push(`Solid L8/L10 form (${Math.round(formRate * 100)}%)`);
    } else if (formRate <= 0.40) {
      score -= 8;
      reasons.push(`Weak L8/L10 form (${Math.round(formRate * 100)}%)`);
    }
  }

  if (paceVal !== undefined && m.selection.includes("Over")) {
    if (m.sport === "basketball" && paceVal >= 226) {
      score += 8;
      reasons.push(`Fast pace (${paceVal} combined PPG)`);
    } else if (m.sport === "football" && paceVal >= 2.8) {
      score += 8;
      reasons.push(`High goal tempo (${paceVal} est. goals)`);
    }
  }

  if (externalStats.injuries.length > 0) {
    score -= Math.min(externalStats.injuries.length * 4, 12);
    reasons.push(`Injuries: ${externalStats.injuries.join(", ")}`);
  }

  if (h2hEdge !== undefined) {
    const isAwayPick = m.selection.startsWith("Away");
    const alignedH2h = isAwayPick ? -h2hEdge : h2hEdge;
    if (alignedH2h >= 0.4) {
      score += 8;
      reasons.push(`H2H edge: ${(nativeSplits?.h2hSummary ?? externalStats.h2hSummary) ?? `${Math.round(alignedH2h * 100)}%`}`);
    } else if (alignedH2h <= -0.4) {
      score -= 6;
      reasons.push(`Unfavorable H2H: ${(nativeSplits?.h2hSummary ?? externalStats.h2hSummary) ?? `${Math.round(alignedH2h * 100)}%`}`);
    } else if ((nativeSplits?.h2hSummary ?? externalStats.h2hSummary)) {
      reasons.push(`H2H: ${(nativeSplits?.h2hSummary ?? externalStats.h2hSummary)}`);
    }
  }

  if (homeRest === 0 || awayRest === 0) {
    score -= 7;
    reasons.push("B2B fatigue risk (0 rest days)");
  }

  if (extraBonus !== 0) {
    score += extraBonus;
    for (const b of extraBadges) {
      if (b) reasons.push(b);
    }
  }

  score = score * (0.80 + 0.20 * completeness);
  const compositeScore = Number(Math.min(Math.max(score, 0), 100).toFixed(1));

  let tier: "Tier A" | "Tier B" | "Tier C";
  if (compositeScore >= 72 && completeness >= 0.6) {
    tier = "Tier A";
  } else if (compositeScore >= 56 && completeness >= 0.4) {
    tier = "Tier B";
  } else {
    tier = "Tier C";
  }

  const badgeStr = extraBadges.filter(Boolean).join(" ");
  const bankerTag = completeness >= 0.7 ? "[BANKER-ELIGIBLE] " : "";
  const formattedLine =
    `[${tier} | Score:${compositeScore} | NoVig:${(noVigProb * 100).toFixed(0)}% | Data:${Math.round(completeness * 100)}%] ` +
    `${bankerTag}${badgeStr ? badgeStr + " " : ""}[${m.sport.toUpperCase()} | ${m.league}] ` +
    `${m.homeTeam} vs ${m.awayTeam} (${m.kickoffWAT}) -> ${m.selection} @ ${m.odds.toFixed(2)} | Why: ${reasons.slice(1).join("; ") || "Price efficiency"}`;

  return {
    ...m,
    noVigProb,
    dataCompleteness: completeness,
    compositeScore,
    tier,
    reasons,
    formattedLine,
  };
}

export function applyQuotasSortAndPage(
  picks: RankedSlatePick[],
  requestedSports: string[],
  sortBy: "score" | "kickoff",
  offset: number,
  limit: number
): { totalMatched: number; items: RankedSlatePick[] } {
  const compare = (a: RankedSlatePick, b: RankedSlatePick) =>
    sortBy === "kickoff" ? a.kickoffMs - b.kickoffMs || b.compositeScore - a.compositeScore : b.compositeScore - a.compositeScore;

  // At most 2 lines per match up front; the rest move to later pages.
  const perEvent: Record<string, number> = {};
  const primary: RankedSlatePick[] = [];
  const extra: RankedSlatePick[] = [];
  for (const p of [...picks].sort((a, b) => b.compositeScore - a.compositeScore)) {
    perEvent[p.eventId] = (perEvent[p.eventId] ?? 0) + 1;
    (perEvent[p.eventId] <= 2 ? primary : extra).push(p);
  }

  // Take turns between requested sports so one sport cannot fill a page.
  const queues = Array.from(new Set(requestedSports)).map((sp) => primary.filter((p) => p.sport === sp).sort(compare));
  const mixed: RankedSlatePick[] = [];
  for (let i = 0; queues.some((q) => i < q.length); i++) {
    for (const q of queues) if (i < q.length) mixed.push(q[i]);
  }

  const combined = fixPicks([...mixed, ...extra.sort(compare)], { limit: 500, perEvent: 2 });
  return {
    totalMatched: combined.length,
    items: combined.slice(offset, offset + limit).sort(compare),
  };
}

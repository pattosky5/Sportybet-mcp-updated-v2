import type { RankedSlatePick } from "./slateEngine.js";

export interface PostProcessedPick extends RankedSlatePick {
  dataPct: number;
  bankerEligible: boolean;
  pace: "Slow" | "Average" | "Fast" | null;
  handicap: "Asian" | "3-way (European)" | "Unconfirmed" | "2-way" | null;
  highStakes: boolean;
  rankScore: number;
}

// Pace works for EVERY basketball league.
// Game length sets the fallback: [lowest believable, slow below, fast above, highest believable]
const LONG_GAMES = /\b(NBA|CBA|PBA)\b/i; // 48 minutes; add others here
const NOT_LONG = /WNBA|WCBA|NBA\s*G|G[ -]League/i;
const FALLBACK: Record<40 | 48, [number, number, number, number]> = {
  40: new Array(110, 152, 170, 220) as [number, number, number, number],
  48: new Array(175, 215, 235, 285) as [number, number, number, number],
};

const minutes = (l?: string): 40 | 48 =>
  LONG_GAMES.test(l || "") && !NOT_LONG.test(l || "") ? 48 : 40;

const median = (a: number[]): number => {
  const s = [...a].sort((x, y) => x - y);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

function adapt(p: any) {
  const dataPct = p.dataPct ?? Math.round((p.dataCompleteness ?? 0) * 100);
  const marketName =
    p.marketName ?? p.marketDesc ?? `${p.marketType ?? ""} ${p.period ?? ""}`.trim();
  return {
    ...p,
    marketName,
    dataPct,
    totalLine: p.totalLine ?? p.line,
    score: p.score ?? p.compositeScore ?? 0,
  };
}

function fullTotal(p: any): number | null {
  const name = (p.marketName || "").toLowerCase();
  const isTotal =
    p.marketType === "totals" || name.includes("total") || name.includes("over/under");
  if (p.sport !== "basketball" || !isTotal) return null; // no pace on spreads
  if (p.period && p.period !== "full_time") return null;
  if (/half|quarter|team|1st|2nd|3rd|4th|home|away/.test(name)) return null;
  const [lo, , , hi] = FALLBACK[minutes(p.league)];
  const t = Number(p.totalLine ?? p.line);
  return t >= lo && t <= hi ? t : null;
}

// Typical total per league, from the slate itself (one value per game)
export function leagueNorms(picks: any[], minGames = 5): Map<string, number> {
  const L = new Map<string, Map<string, number[]>>();
  for (const p of picks) {
    const t = fullTotal(p);
    if (t === null) continue;
    if (!L.has(p.league)) L.set(p.league, new Map());
    const g = L.get(p.league)!;
    g.set(p.eventId, [...(g.get(p.eventId) || []), t]);
  }
  const out = new Map<string, number>();
  for (const [league, g] of L) {
    if (g.size >= minGames) {
      out.set(league, median([...g.values()].map(median)));
    }
  }
  return out;
}

export function paceTag(
  p: any,
  norms: Map<string, number> = new Map()
): "Slow" | "Average" | "Fast" | null {
  const t = fullTotal(p);
  if (t === null) return null;
  const n = norms.get(p.league);
  const [, slow, fast] = FALLBACK[minutes(p.league)];
  return t < (n ? n * 0.96 : slow)
    ? "Slow"
    : t > (n ? n * 1.04 : fast)
    ? "Fast"
    : "Average";
}

export function handicapType(
  p: any
): "Asian" | "3-way (European)" | "Unconfirmed" | "2-way" | null {
  const name = (p.marketName || "").toLowerCase();
  const isHandicap = p.marketType === "handicap" || /handicap|spread/.test(name);
  if (!isHandicap) return null;
  if (name.includes("asian")) return "Asian";
  if (p.sport === "football" && String(p.marketId) === "14") return "3-way (European)";
  if (p.sport === "football" && String(p.marketId) === "16") return "Asian";
  return p.sport === "football" ? "Unconfirmed" : "2-way";
}

export const dataTier = (d: number): "Tier A" | "Tier B" | "Tier C" =>
  d >= 70 ? "Tier A" : d >= 45 ? "Tier B" : "Tier C";

export function fixPicks<T extends RankedSlatePick>(
  ranked: T[],
  {
    limit = 50,
    perEvent = 1,
    minData = 0,
  }: { limit?: number; perEvent?: number; minData?: number } = {}
): (T & PostProcessedPick)[] {
  const seen = new Map<string, number>();
  const all = ranked.map(adapt);
  const norms = leagueNorms(all);

  return all
    .filter((p) => (p.dataPct ?? 0) >= minData)
    .map((p) => {
      const data = p.dataPct ?? 0;
      const tier = dataTier(data);
      const hcap = handicapType(p);
      const pace = paceTag(p, norms);
      const bankerEligible = data >= 70 && hcap !== "Unconfirmed";
      const highStakes = Boolean(p.importance);
      const rankScore = (p.score ?? 0) * (0.7 + (0.3 * data) / 100);

      let formattedLine = p.formattedLine || "";
      if (formattedLine) {
        formattedLine = formattedLine.replace(/\[Tier [ABC]/, `[${tier}`);
        if (pace && !formattedLine.includes(`Pace:${pace}`)) {
          formattedLine += ` | Pace:${pace}`;
        }
        if (hcap && !formattedLine.includes(`Hcap:${hcap}`)) {
          formattedLine += ` | Hcap:${hcap}`;
        }
        if (bankerEligible && !formattedLine.includes("BANKER")) {
          formattedLine += " | BANKER";
        }
      }

      return {
        ...p,
        tier,
        bankerEligible,
        pace,
        handicap: hcap,
        highStakes,
        rankScore,
        formattedLine,
      };
    })
    .sort((a, b) => b.rankScore - a.rankScore)
    .filter((p) => {
      const n = seen.get(p.eventId) || 0;
      seen.set(p.eventId, n + 1);
      return n < perEvent;
    })
    .slice(0, limit);
}

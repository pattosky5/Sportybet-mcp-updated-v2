import type { RankedSlatePick } from "./slateEngine.js";

export interface PostProcessedPick extends RankedSlatePick {
  dataPct: number;
  bankerEligible: boolean;
  pace: "Slow" | "Average" | "Fast" | null;
  handicap: "Asian" | "3-way (European)" | "Unconfirmed" | "2-way" | null;
  highStakes: boolean;
  rankScore: number;
}

// Full-game total ranges: [lowest believable, slow below, fast above, highest believable]
const PACE: Record<string, [number, number, number, number]> = {
  Euroleague: new Array(130, 158, 170, 200) as [number, number, number, number],
  NBA: new Array(190, 220, 235, 270) as [number, number, number, number],
};

function adapt(p: any) {
  const dataPct = p.dataPct ?? Math.round((p.dataCompleteness ?? 0) * 100);
  const marketName = p.marketName ?? p.marketDesc ?? `${p.marketType ?? ""} ${p.period ?? ""}`.trim();
  return {
    ...p,
    marketName,
    dataPct,
    totalLine: p.totalLine ?? p.line,
    score: p.score ?? p.compositeScore ?? 0,
  };
}

export function paceTag(p: any): "Slow" | "Average" | "Fast" | null {
  const name = (p.marketName || "").toLowerCase();
  const isTotal = p.marketType === "totals" || name.includes("total") || name.includes("over/under");
  if (p.sport !== "basketball" || !isTotal) return null; // no pace on spreads
  if (p.period && p.period !== "full_time") return null;
  if (/half|quarter|team|1st|2nd|3rd|4th|home|away/.test(name)) return null;

  const leagueKey = Object.keys(PACE).find(
    (k) => (p.league || "").toLowerCase().includes(k.toLowerCase())
  );
  const r = leagueKey ? PACE[leagueKey] : undefined;
  const t = Number(p.totalLine ?? p.line);
  if (!r || !(t >= r[0] && t <= r[3])) return null;
  return t < r[1] ? "Slow" : t > r[2] ? "Fast" : "Average";
}

export function handicapType(p: any): "Asian" | "3-way (European)" | "Unconfirmed" | "2-way" | null {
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
  { limit = 50, perEvent = 1, minData = 0 }: { limit?: number; perEvent?: number; minData?: number } = {}
): (T & PostProcessedPick)[] {
  const seen = new Map<string, number>();
  return ranked
    .map(adapt)
    .filter((p) => (p.dataPct ?? 0) >= minData)
    .map((p) => {
      const data = p.dataPct ?? 0;
      const tier = dataTier(data);
      const hcap = handicapType(p);
      const pace = paceTag(p);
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

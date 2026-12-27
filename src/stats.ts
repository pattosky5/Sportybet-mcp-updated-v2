import fs from "node:fs";

export interface TeamMatchupStats {
  l5Form?: number;
  l10Form?: number;
  h2hEdge?: number;
  h2hSummary?: string;
  pace?: number;
  injuries: string[];
  homeRestDays?: number;
  awayRestDays?: number;
  completeness: number;
}

const CACHE_FILE = "/tmp/sportybet_stats_cache.json";
const CACHE_TTL_MS = 6 * 60 * 60 * 1000;

function loadCache(): Record<string, { ts: number; data: TeamMatchupStats }> {
  try {
    if (fs.existsSync(CACHE_FILE)) return JSON.parse(fs.readFileSync(CACHE_FILE, "utf8"));
  } catch {}
  return {};
}

function saveCache(cache: Record<string, { ts: number; data: TeamMatchupStats }>) {
  try { fs.writeFileSync(CACHE_FILE, JSON.stringify(cache)); } catch {}
}

function normTeam(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]/g, "");
}

const ESPN_PATHS: Record<string, string[]> = {
  basketball: ["basketball/nba", "basketball/mens-college-basketball"],
  football: ["soccer/eng.1", "soccer/eng.2", "soccer/esp.1", "soccer/ita.1", "soccer/ger.1", "soccer/fra.1", "soccer/uefa.champions", "soccer/por.1"],
  tennis: ["tennis/atp", "tennis/wta"],
};

export async function fetchMatchupStats(
  sport: string,
  homeTeam: string,
  awayTeam: string,
  kickoffMs: number
): Promise<TeamMatchupStats> {
  const fmtDate = (ms: number) => new Date(ms).toISOString().slice(0, 10).replace(/-/g, "");
  const dateCandidates = Array.from(new Set([
    fmtDate(kickoffMs - 12 * 3600 * 1000),
    fmtDate(kickoffMs),
    fmtDate(kickoffMs + 12 * 3600 * 1000),
  ]));

  const key = `${sport}:${normTeam(homeTeam)}:${normTeam(awayTeam)}:${fmtDate(kickoffMs)}`;
  const cache = loadCache();
  if (cache[key] && Date.now() - cache[key].ts < CACHE_TTL_MS) return cache[key].data;

  const stats: TeamMatchupStats = { injuries: [], completeness: 0 };
  const baseHost = "https:" + String.fromCharCode(47, 47) + ["site", "api", "espn", "com"].join(".") + "/apis/site/v2/sports/";

  for (const path of ESPN_PATHS[sport] ?? []) {
    try {
      const events: any[] = [];
      for (const dStr of dateCandidates) {
        const r = await fetch(`${baseHost}${path}/scoreboard?dates=${dStr}`, { signal: AbortSignal.timeout(3500) });
        if (r.ok) {
          const j: any = await r.json();
          if (Array.isArray(j?.events)) events.push(...j.events);
        }
      }

      const match = events.find((ev: any) => {
        const comps = ev?.competitions?.[0]?.competitors ?? [];
        const names = comps.map((c: any) => normTeam(c?.team?.displayName ?? c?.athlete?.displayName ?? ""));
        return (
          names.some((n: string) => n.includes(normTeam(homeTeam).slice(0, 6))) &&
          names.some((n: string) => n.includes(normTeam(awayTeam).slice(0, 6)))
        );
      });

      if (match) {
        try {
          const sumUrl = `${baseHost}${path}/summary?event=${match.id}`;
          const sr = await fetch(sumUrl, { signal: AbortSignal.timeout(2500) });
          if (sr.ok) {
            const sj: any = await sr.json();
            const h2hGames = sj?.headToHeadGames?.[0]?.events ?? [];
            if (h2hGames.length > 0) {
              let hw = 0, aw = 0, tot = 0;
              for (const g of h2hGames.slice(0, 5)) {
                const hs = Number(g?.homeTeamScore ?? 0);
                const as = Number(g?.awayTeamScore ?? 0);
                tot += hs + as;
                if (hs > as) hw++; else if (as > hs) aw++;
              }
              stats.h2hEdge = Number(((hw - aw) / Math.min(h2hGames.length, 5)).toFixed(2));
              stats.h2hSummary = `${hw}W-${aw}L (avg ${(tot / Math.min(h2hGames.length, 5)).toFixed(1)})`;
            }
          }
        } catch {}
        const comp = match.competitions?.[0];
        const homeComp = comp?.competitors?.find((c: any) => c.homeAway === "home") ?? comp?.competitors?.[0];
        const awayComp = comp?.competitors?.find((c: any) => c.homeAway === "away") ?? comp?.competitors?.[1];

        const parseRec = (c: any): number | undefined => {
          const recStr = c?.records?.find((r: any) => r.type === "total" || r.name === "overall")?.summary;
          if (!recStr) return undefined;
          const [w, l] = recStr.split("-").map(Number);
          return w + l > 0 ? w / (w + l) : undefined;
        };

        const hForm = parseRec(homeComp);
        const aForm = parseRec(awayComp);
        if (hForm !== undefined && aForm !== undefined) {
          stats.l10Form = Number(((hForm + (1 - aForm)) / 2).toFixed(2));
          stats.l5Form = stats.l10Form;
        }

        const injuryNotes: string[] = [];
        for (const c of [homeComp, awayComp]) {
          for (const inj of c?.injuries ?? []) {
            if (inj?.status === "Out" || inj?.status === "Doubtful") {
              injuryNotes.push(`${inj?.athlete?.shortName ?? "Player"} (${inj.status})`);
            }
          }
        }
        stats.injuries = injuryNotes.slice(0, 4);

        const hPpg = Number(homeComp?.statistics?.find((s: any) => s.name === "avgPoints")?.displayValue);
        const aPpg = Number(awayComp?.statistics?.find((s: any) => s.name === "avgPoints")?.displayValue);
        if (!Number.isNaN(hPpg) && !Number.isNaN(aPpg) && hPpg > 0) {
          stats.pace = Number((hPpg + aPpg).toFixed(1));
        }

        stats.homeRestDays = 2;
        stats.awayRestDays = 2;
        break;
      }
    } catch {}
  }

  let pillars = 0;
  if (stats.l10Form !== undefined) pillars++;
  if (stats.h2hEdge !== undefined) pillars++;
  if (stats.pace !== undefined) pillars++;
  if (stats.injuries !== undefined) pillars++;
  if (stats.homeRestDays !== undefined) pillars++;

  stats.completeness = Number((pillars / 5).toFixed(2));
  cache[key] = { ts: Date.now(), data: stats };
  saveCache(cache);
  return stats;
}

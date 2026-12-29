import fs from "node:fs";

const PACE_CACHE_FILE = "./pace_cache.json";
const CACHE_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours

interface PaceEntry {
  pace: number;
  source: "espn" | "realgm";
  updatedAt: number;
}

const ESPN_LEAGUES = [
  "nba",
  "mens-college-basketball",
  "womens-college-basketball",
  "wnba",
  "fiba",
];

// Top international leagues on RealGM (covers EuroLeague, ACB, BSL, BBL, LNB, LBA, NBL, CBA, KBL, B.League)
const REALGM_LEAGUES = [
  { id: 1, slug: "Euroleague" },
  { id: 2, slug: "Eurocup" },
  { id: 4, slug: "Spanish-ACB" },
  { id: 7, slug: "Turkish-BSL" },
  { id: 15, slug: "German-BBL" },
  { id: 12, slug: "French-Jeep-Elite" },
  { id: 13, slug: "Italian-Lega-Basket-Serie-A" },
  { id: 5, slug: "Australian-NBL" },
  { id: 40, slug: "Chinese-CBA" },
  { id: 41, slug: "South-Korean-KBL" },
  { id: 45, slug: "Japanese-BLeague" },
];

let memoryCache: Record<string, PaceEntry> | null = null;
let realgmHydratedAt = 0;

function loadCache(): Record<string, PaceEntry> {
  if (memoryCache) return memoryCache;
  try {
    memoryCache = JSON.parse(fs.readFileSync(PACE_CACHE_FILE, "utf8"));
  } catch {
    memoryCache = {};
  }
  return memoryCache!;
}

function saveCache() {
  if (!memoryCache) return;
  try {
    fs.writeFileSync(PACE_CACHE_FILE, JSON.stringify(memoryCache, null, 2));
  } catch {
    // Ignore read-only filesystem errors on serverless hosts
  }
}

function normalizeName(name: string): string {
  return name
    .toLowerCase()
    .replace(/\b(bc|bk|kk|sk|cb|as|fc|club|basketball|basket)\b/g, "")
    .replace(/[^a-z0-9]/g, "")
    .trim();
}

async function hydrateRealGmLeagues(): Promise<void> {
  if (Date.now() - realgmHydratedAt < CACHE_TTL_MS) return;
  realgmHydratedAt = Date.now();
  const cache = loadCache();

  await Promise.allSettled(
    REALGM_LEAGUES.map(async (lg) => {
      const url = `https://realgm.com{lg.id}/${lg.slug}/team-stats/2027/Averages/Team_Totals`;
      const res = await fetch(url, {
        headers: { "User-Agent": "Mozilla/5.0" },
      });
      if (!res.ok) return;
      const html = await res.text();

      // Match table rows containing team name and pace column
      const rowRegex = /<tr[^>]*>([\s\S]*?)<\/tr>/gi;
      let rowMatch: RegExpExecArray | null;
      while ((rowMatch = rowRegex.exec(html)) !== null) {
        const cells = [...rowMatch[1].matchAll(/<td[^>]*>([\s\S]*?)<\/td>/gi)].map((m) =>
          m[1].replace(/<[^>]+>/g, "").trim()
        );
        // RealGM Team_Totals puts Team at index 1 and Pace near the end (usually index 22 or 23)
        if (cells.length >= 23) {
          const teamRaw = cells[1];
          const paceVal = parseFloat(cells[cells.length - 2]) || parseFloat(cells[cells.length - 1]);
          if (teamRaw && paceVal >= 55 && paceVal <= 115) {
            cache[normalizeName(teamRaw)] = {
              pace: Number(paceVal.toFixed(1)),
              source: "realgm",
              updatedAt: Date.now(),
            };
          }
        }
      }
    })
  );

  saveCache();
}

async function fetchEspnTeamPace(teamName: string): Promise<number | null> {
  const normTarget = normalizeName(teamName);
  if (!normTarget) return null;

  for (const league of ESPN_LEAGUES) {
    try {
      const teamsRes = await fetch(
        `https://espn.com{league}/teams?limit=500`
      );
      if (!teamsRes.ok) continue;
      const teamsData = await teamsRes.json();
      const teams = teamsData?.sports?.[0]?.leagues?.[0]?.teams || [];

      const match = teams.find((t: any) => {
        const d = normalizeName(t.team?.displayName || "");
        const s = normalizeName(t.team?.shortDisplayName || "");
        return d === normTarget || s === normTarget || d.includes(normTarget) || normTarget.includes(d);
      });
      if (!match) continue;

      const schedRes = await fetch(
        `https://espn.com{league}/teams/${match.team.id}/schedule`
      );
      if (!schedRes.ok) continue;
      const schedData = await schedRes.json();
      const completed = (schedData?.events || [])
        .filter((e: any) => e.competitions?.[0]?.status?.type?.completed)
        .slice(-5);

      if (completed.length === 0) continue;

      let totalPoss = 0;
      let count = 0;

      for (const ev of completed) {
        const sumRes = await fetch(
          `https://espn.com{league}/summary?event=${ev.id}`
        );
        if (!sumRes.ok) continue;
        const sumData = await sumRes.json();
        const boxTeams = sumData?.boxscore?.teams || [];
        if (boxTeams.length < 2) continue;

        let gamePoss = 0;
        for (const bt of boxTeams) {
          const stats = bt.statistics || [];
          const getAttempts = (name: string) => {
            const s = stats.find((x: any) => x.name === name);
            if (!s?.displayValue) return 0;
            const parts = String(s.displayValue).split("-");
            return Number(parts[parts.length - 1]) || 0;
          };

          const fga = getAttempts("fieldGoalsMade-fieldGoalsAttempted");
          const fta = getAttempts("freeThrowsMade-freeThrowsAttempted");
          const orb = getAttempts("offensiveRebounds");
          const tov = getAttempts("turnovers");

          if (fga > 0) gamePoss += fga + 0.44 * fta - orb + tov;
        }

        if (gamePoss > 0) {
          totalPoss += gamePoss / 2;
          count++;
        }
      }

      if (count > 0) return Number((totalPoss / count).toFixed(1));
    } catch {
      continue;
    }
  }

  return null;
}

export async function getTrueBasketballPace(
  teamName: string
): Promise<{ pace: number; source: "espn" | "realgm" } | null> {
  const key = normalizeName(teamName);
  if (!key) return null;

  const cache = loadCache();
  if (cache[key] && Date.now() - cache[key].updatedAt < CACHE_TTL_MS) {
    return { pace: cache[key].pace, source: cache[key].source };
  }

  // 1. Check RealGM international league tables first (batch-cached)
  await hydrateRealGmLeagues();
  if (cache[key]) {
    return { pace: cache[key].pace, source: cache[key].source };
  }

  // 2. Check ESPN public box scores (NBA, NCAA, WNBA, FIBA)
  const espnPace = await fetchEspnTeamPace(teamName);
  if (espnPace !== null) {
    cache[key] = { pace: espnPace, source: "espn", updatedAt: Date.now() };
    saveCache();
    return { pace: espnPace, source: "espn" };
  }

  return null;
}

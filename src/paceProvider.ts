import fs from "node:fs";

const PACE_CACHE_FILE = "./pace_cache.json";
const CACHE_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours

interface PaceEntry {
  pace: number;
  source: "espn" | "365scores";
  updatedAt: number;
}

const ESPN_HOST = ["site", "api", "espn", "com"].join(".");
const S365_HOST = ["webws", "365scores", "com"].join(".");

const ESPN_LEAGUES = [
  "nba",
  "mens-college-basketball",
  "womens-college-basketball",
  "wnba",
  "fiba",
];

let memoryCache: Record<string, PaceEntry> | null = null;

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
    // Ignore read-only filesystem errors
  }
}

function normalizeName(name: string): string {
  return name
    .toLowerCase()
    .replace(/\b(bc|bk|kk|sk|cb|as|fc|club|basketball|basket|baloncesto)\b/g, "")
    .replace(/[^a-z0-9]/g, "")
    .trim();
}

async function fetchEspnTeamPace(teamName: string): Promise<number | null> {
  const normTarget = normalizeName(teamName);
  if (!normTarget) return null;

  for (const league of ESPN_LEAGUES) {
    try {
      const base = `https://${ESPN_HOST}/apis/site/v2/sports/basketball/${league}`;
      const teamsRes = await fetch(`${base}/teams?limit=500`);
      if (!teamsRes.ok) continue;
      const teamsData = await teamsRes.json();
      const teams = teamsData?.sports?.[0]?.leagues?.[0]?.teams || [];

      const match = teams.find((t: any) => {
        const d = normalizeName(t.team?.displayName || "");
        const s = normalizeName(t.team?.shortDisplayName || "");
        const loc = normalizeName(t.team?.location || "");
        return (
          d === normTarget ||
          s === normTarget ||
          loc === normTarget ||
          (normTarget.length >= 5 && (d.includes(normTarget) || normTarget.includes(d)))
        );
      });
      if (!match) continue;

      const schedRes = await fetch(`${base}/teams/${match.team.id}/schedule`);
      if (!schedRes.ok) continue;
      const schedData = await schedRes.json();
      const completed = (schedData?.events || [])
        .filter((e: any) => e.competitions?.[0]?.status?.type?.completed)
        .slice(-5);

      if (completed.length === 0) continue;

      let totalPoss = 0;
      let count = 0;

      for (const ev of completed) {
        const sumRes = await fetch(`${base}/summary?event=${ev.id}`);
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
          const tov = getAttempts("totalTurnovers") || getAttempts("turnovers");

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

async function fetch365ScoresTeamPace(teamName: string): Promise<number | null> {
  try {
    const searchRes = await fetch(
      `https://${S365_HOST}/web/search/?query=${encodeURIComponent(teamName)}&langId=1`
    );
    if (!searchRes.ok) return null;
    const searchData = await searchRes.json();
    const comp = (searchData?.competitors || []).find((c: any) => c.sportId === 2);
    if (!comp?.id) return null;

    const resultsRes = await fetch(
      `https://${S365_HOST}/web/games/results/?competitors=${comp.id}&langId=1`
    );
    if (!resultsRes.ok) return null;
    const resultsData = await resultsRes.json();
    const recentGames = (resultsData?.games || []).slice(0, 5);
    if (recentGames.length === 0) return null;

    const parseAttempts = (val?: string) => {
      if (!val) return 0;
      const m = val.match(/\/(\d+)/);
      return m ? Number(m[1]) : 0;
    };

    let totalPoss = 0;
    let count = 0;

    const statPages = await Promise.all(
      recentGames.map(async (g: any) => {
        const res = await fetch(`https://${S365_HOST}/web/game/stats/?games=${g.id}&langId=1`);
        return res.ok ? res.json() : null;
      })
    );

    for (const statsData of statPages) {
      const allStats = statsData?.statistics || [];
      const gMap = new Map<number, Record<string, string>>();
      for (const st of allStats) {
        if (!st.competitorId) continue;
        if (!gMap.has(st.competitorId)) gMap.set(st.competitorId, {});
        gMap.get(st.competitorId)![st.name] = String(st.value || "");
      }
      if (gMap.size < 2) continue;
      let gamePoss = 0;
      let validTeams = 0;
      for (const teamStats of gMap.values()) {
        const fga = parseAttempts(teamStats["Field Goals"]);
        const fta = parseAttempts(teamStats["Free Throws"]);
        const orb = Number(teamStats["Off. Rebounds"] || 0);
        const tov = Number(teamStats["Turnovers"] || 0);
        if (fga > 0) {
          gamePoss += fga + 0.44 * fta - orb + tov;
          validTeams++;
        }
      }
      if (validTeams === 2 && gamePoss > 0) {
        totalPoss += gamePoss / 2;
        count++;
      }
    }

    if (count > 0) return Number((totalPoss / count).toFixed(1));
  } catch {
    return null;
  }

  return null;
}

export async function getTrueBasketballPace(
  teamName: string
): Promise<{ pace: number; source: "espn" | "365scores" } | null> {
  const key = normalizeName(teamName);
  if (!key) return null;

  const cache = loadCache();
  if (cache[key] && Date.now() - cache[key].updatedAt < CACHE_TTL_MS) {
    return { pace: cache[key].pace, source: cache[key].source };
  }

  // 1. 365Scores covers almost all global leagues (EuroLeague, ACB, BSL, NBL, CBA, KBL, B.League, NBA, NCAA)
  const s365Pace = await fetch365ScoresTeamPace(teamName);
  if (s365Pace !== null) {
    cache[key] = { pace: s365Pace, source: "365scores", updatedAt: Date.now() };
    saveCache();
    return { pace: s365Pace, source: "365scores" };
  }

  // 2. ESPN public box scores fallback (NBA, NCAA Men/Women, WNBA, FIBA)
  const espnPace = await fetchEspnTeamPace(teamName);
  if (espnPace !== null) {
    cache[key] = { pace: espnPace, source: "espn", updatedAt: Date.now() };
    saveCache();
    return { pace: espnPace, source: "espn" };
  }

  return null;
}

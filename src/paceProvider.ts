import fs from "node:fs";

const PACE_CACHE_FILE = "./pace_cache.json";
const CACHE_TTL_MS = 24 * 60 * 60 * 1000;

interface PaceEntry {
  pace: number;
  source: "espn" | "365scores";
  sampleGames: number;
  updatedAt: number;
}

const ESPN_HOST = ["site", "api", "espn", "com"].join(".");
const S365_HOST = ["webws", "365scores", "com"].join(".");
const ESPN_LEAGUES = ["nba", "mens-college-basketball", "womens-college-basketball", "wnba", "fiba"];

const timedFetch = (url: string) => fetch(url, { signal: AbortSignal.timeout(3500) });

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
  } catch {}
}

function normalizeName(name: string): string {
  return name
    .toLowerCase()
    .replace(/\b(bc|bk|kk|sk|cb|as|fc|club|basketball|basket|baloncesto)\b/g, "")
    .replace(/[^a-z0-9]/g, "")
    .trim();
}

function getRegulationMinutes(leagueName = ""): number {
  return /\b(NBA|CBA|PBA)\b/i.test(leagueName) ? 48 : 40;
}

function getActualGameMinutes(regulation: number, statusOrPeriods?: string | number): number {
  if (typeof statusOrPeriods === "number" && statusOrPeriods > 4) {
    return regulation + (statusOrPeriods - 4) * 5;
  }
  const str = String(statusOrPeriods || "");
  const otMatch = str.match(/(\d+)\s*(?:OT|ET)/i);
  if (otMatch) return regulation + Number(otMatch[1]) * 5;
  if (/\b(?:OT|ET|AOT)\b/i.test(str)) return regulation + 5;
  return regulation;
}

async function fetch365ScoresTeamPace(
  teamName: string,
  leagueHint = "",
  debugLog = false
): Promise<{ pace: number; games: number } | null> {
  try {
    const searchRes = await timedFetch(`https://${S365_HOST}/web/search/?query=${encodeURIComponent(teamName)}&langId=1`);
    if (!searchRes.ok) return null;
    const searchData = await searchRes.json();
    const comp = (searchData?.competitors || []).find((c: any) => c.sportId === 2);
    if (!comp?.id) return null;

    const resultsRes = await timedFetch(`https://${S365_HOST}/web/games/results/?competitors=${comp.id}&langId=1`);
    if (!resultsRes.ok) return null;
    const resultsData = await resultsRes.json();
    const recentGames = (resultsData?.games || []).slice(0, 6);
    if (recentGames.length < 3) return null;

    const parseAttempts = (val?: string): number => {
      if (!val) return NaN;
      const m = val.match(/\/(\d+)/);
      return m ? Number(m[1]) : NaN;
    };
    const parseIntStrict = (val?: string): number => (val === undefined || val === null || val === "" ? NaN : Number(val));

    const statPages = await Promise.all(
      recentGames.map(async (g: any) => {
        const res = await timedFetch(`https://${S365_HOST}/web/game/stats/?games=${g.id}&langId=1`);
        return res.ok ? { game: g, data: await res.json() } : null;
      })
    );

    let totalPoss = 0;
    let games = 0;

    for (const entry of statPages) {
      if (!entry || games >= 5) continue;
      const { game, data } = entry;
      const gMap = new Map<number, Record<string, string>>();
      for (const st of data?.statistics || []) {
        if (!st.competitorId) continue;
        if (!gMap.has(st.competitorId)) gMap.set(st.competitorId, {});
        gMap.get(st.competitorId)![st.name] = String(st.value ?? "");
      }
      if (gMap.size < 2) continue;

      const [t1, t2] = [...gMap.values()];
      const homeFga = parseAttempts(t1["Field Goals"]);
      const homeFta = parseAttempts(t1["Free Throws"]);
      const homeOrb = parseIntStrict(t1["Off. Rebounds"]);
      const homeTov = parseIntStrict(t1["Turnovers"]);
      const awayFga = parseAttempts(t2["Field Goals"]);
      const awayFta = parseAttempts(t2["Free Throws"]);
      const awayOrb = parseIntStrict(t2["Off. Rebounds"]);
      const awayTov = parseIntStrict(t2["Turnovers"]);

      const all8 = [homeFga, homeFta, homeOrb, homeTov, awayFga, awayFta, awayOrb, awayTov];
      if (!all8.every(Number.isFinite) || homeFga <= 0 || awayFga <= 0) continue;

      const compName = game.competitionDisplayName || leagueHint || "";
      const regMin = getRegulationMinutes(compName);
      const gameMinutes = getActualGameMinutes(regMin, game.shortStatusText || game.statusText);
      const homePoss = homeFga + 0.44 * homeFta - homeOrb + homeTov;
      const awayPoss = awayFga + 0.44 * awayFta - awayOrb + awayTov;
      const scaledPace = ((homePoss + awayPoss) / 2) * (regMin / gameMinutes);

      if (debugLog && games === 0) {
        console.log(`Box Score (${game.homeCompetitor?.name} vs ${game.awayCompetitor?.name} [${compName}], ${gameMinutes}/${regMin}m):`, {
          homeFga, homeFta, homeOrb, homeTov, awayFga, awayFta, awayOrb, awayTov,
          gamePace: Number(scaledPace.toFixed(1)),
        });
      }
      totalPoss += scaledPace;
      games++;
    }

    return games >= 3 ? { pace: Number((totalPoss / games).toFixed(1)), games } : null;
  } catch {
    return null;
  }
}

async function fetchEspnTeamPace(teamName: string, leagueHint = ""): Promise<{ pace: number; games: number } | null> {
  const normTarget = normalizeName(teamName);
  if (!normTarget) return null;

  for (const league of ESPN_LEAGUES) {
    try {
      const base = `https://${ESPN_HOST}/apis/site/v2/sports/basketball/${league}`;
      const teamsRes = await timedFetch(`${base}/teams?limit=500`);
      if (!teamsRes.ok) continue;
      const teams = (await teamsRes.json())?.sports?.[0]?.leagues?.[0]?.teams || [];
      const match = teams.find((t: any) => {
        const d = normalizeName(t.team?.displayName || "");
        const s = normalizeName(t.team?.shortDisplayName || "");
        return d === normTarget || s === normTarget || (normTarget.length >= 5 && (d.includes(normTarget) || normTarget.includes(d)));
      });
      if (!match) continue;

      const schedRes = await timedFetch(`${base}/teams/${match.team.id}/schedule`);
      if (!schedRes.ok) continue;
      const completed = ((await schedRes.json())?.events || [])
        .filter((e: any) => e.competitions?.[0]?.status?.type?.completed)
        .slice(-5);
      if (completed.length < 3) continue;

      const regMin = league === "nba" ? 48 : getRegulationMinutes(leagueHint || league);
      let totalPoss = 0;
      let games = 0;

      for (const ev of completed) {
        const sumRes = await timedFetch(`${base}/summary?event=${ev.id}`);
        if (!sumRes.ok) continue;
        const boxTeams = (await sumRes.json())?.boxscore?.teams || [];
        if (boxTeams.length < 2) continue;

        const parseBox = (bt: any) => {
          const stats = bt.statistics || [];
          const getAtt = (n: string) => {
            const s = stats.find((x: any) => x.name === n);
            return s?.displayValue ? Number(String(s.displayValue).split("-").pop()) : NaN;
          };
          const getVal = (names: string[]) => {
            for (const n of names) {
              const s = stats.find((x: any) => x.name === n);
              if (s?.displayValue !== undefined) return Number(s.displayValue);
            }
            return NaN;
          };
          return {
            fga: getAtt("fieldGoalsMade-fieldGoalsAttempted"),
            fta: getAtt("freeThrowsMade-freeThrowsAttempted"),
            orb: getVal(["offensiveRebounds"]),
            tov: getVal(["totalTurnovers", "turnovers"]),
          };
        };

        const h = parseBox(boxTeams[0]);
        const a = parseBox(boxTeams[1]);
        if (![h.fga, h.fta, h.orb, h.tov, a.fga, a.fta, a.orb, a.tov].every(Number.isFinite) || h.fga <= 0 || a.fga <= 0) continue;

        const gameMinutes = getActualGameMinutes(regMin, ev.competitions?.[0]?.status?.period || ev.competitions?.[0]?.status?.type?.shortDetail);
        const homePoss = h.fga + 0.44 * h.fta - h.orb + h.tov;
        const awayPoss = a.fga + 0.44 * a.fta - a.orb + a.tov;
        totalPoss += ((homePoss + awayPoss) / 2) * (regMin / gameMinutes);
        games++;
      }

      if (games >= 3) return { pace: Number((totalPoss / games).toFixed(1)), games };
    } catch {}
  }
  return null;
}

export async function getTrueBasketballPace(
  teamName: string,
  leagueHint = "",
  debugLog = false
): Promise<{ pace: number; source: "espn" | "365scores"; sampleGames: number } | null> {
  const key = normalizeName(teamName);
  if (!key) return null;

  const cache = loadCache();
  if (!debugLog && cache[key] && Date.now() - cache[key].updatedAt < CACHE_TTL_MS) {
    return { pace: cache[key].pace, source: cache[key].source, sampleGames: cache[key].sampleGames };
  }

  const s365 = await fetch365ScoresTeamPace(teamName, leagueHint, debugLog);
  if (s365) {
    cache[key] = { pace: s365.pace, source: "365scores", sampleGames: s365.games, updatedAt: Date.now() };
    saveCache();
    return { pace: s365.pace, source: "365scores", sampleGames: s365.games };
  }

  const espn = await fetchEspnTeamPace(teamName, leagueHint);
  if (espn) {
    cache[key] = { pace: espn.pace, source: "espn", sampleGames: espn.games, updatedAt: Date.now() };
    saveCache();
    return { pace: espn.pace, source: "espn", sampleGames: espn.games };
  }

  return null;
}

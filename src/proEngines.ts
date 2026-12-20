import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

const LS_HOST = ["prod-public-api", "livescore", "com"].join(".");
const ESPN_HOST = ["site.api", "espn", "com"].join(".");
const UA_HEADERS = { "User-Agent": "Mozilla/5.0" };

function getWatDates(daysAhead = 1): string[] {
  const nowWat = new Date(Date.now() + 3600 * 1000);
  const out: string[] = [];
  for (let d = 0; d <= daysAhead; d++) {
    const dt = new Date(nowWat.getTime() + d * 86400 * 1000);
    const y = dt.getUTCFullYear();
    const m = String(dt.getUTCMonth() + 1).padStart(2, "0");
    const day = String(dt.getUTCDate()).padStart(2, "0");
    out.push(`${y}${m}${day}`);
  }
  return out;
}

function getNowWatInt(): number {
  const dt = new Date(Date.now() + 3600 * 1000);
  const y = dt.getUTCFullYear();
  const m = String(dt.getUTCMonth() + 1).padStart(2, "0");
  const d = String(dt.getUTCDate()).padStart(2, "0");
  const hh = String(dt.getUTCHours()).padStart(2, "0");
  const mm = String(dt.getUTCMinutes()).padStart(2, "0");
  const ss = String(dt.getUTCSeconds()).padStart(2, "0");
  return Number(`${y}${m}${d}${hh}${mm}${ss}`);
}

function isReserveOrWomen(teamName: string, queryLower: string): boolean {
  const low = teamName.toLowerCase();
  const tags = [" u17", " u18", " u19", " u20", " u21", " u23", " w", " women", " ii", " b", " reserves"];
  return (
    tags.some((t) => low.endsWith(t) || low.includes(t + " ")) &&
    !tags.some((t) => queryLower.includes(t.trim()))
  );
}

function matchesClubName(t1: string, t2: string, qLow: string): { matched: boolean; isHome: boolean; name: string; opp: string } {
  const l1 = t1.toLowerCase();
  const l2 = t2.toLowerCase();
  const m1 = l1 === qLow || (qLow.length >= 6 && (l1.startsWith(qLow + " ") || l1.endsWith(" " + qLow)));
  const m2 = l2 === qLow || (qLow.length >= 6 && (l2.startsWith(qLow + " ") || l2.endsWith(" " + qLow)));
  if (m1) return { matched: true, isHome: true, name: t1, opp: t2 };
  if (m2) return { matched: true, isHome: false, name: t2, opp: t1 };
  return { matched: false, isHome: false, name: "", opp: "" };
}

function txt(text: string) {
  return { content: [{ type: "text" as const, text }] };
}

export function registerProEngines(server: McpServer): void {
  server.tool(
    "scan_full_slate",
    "Scan all upcoming global football fixtures across worldwide competitions with WAT kickoff times.",
    {
      date: z.string().optional(),
      limit: z.number().int().min(10).max(250).default(120),
    },
    async ({ date, limit }) => {
      const dates = date ? [date.replace(/-/g, "")] : getWatDates(1);
      const nowInt = getNowWatInt();
      const lines: string[] = [];
      const seen = new Set<string>();
      for (const dStr of dates) {
        try {
          const url = `https://${LS_HOST}/v1/api/app/date/soccer/${dStr}/1?countryCode=NG&locale=en`;
          const resp = await fetch(url, { headers: UA_HEADERS });
          if (!resp.ok) continue;
          const data: any = await resp.json();
          for (const st of data?.Stages || []) {
            const cnm = String(st?.Cnm || "").trim();
            const snm = String(st?.Snm || "").trim();
            const comp = cnm && snm && cnm.toLowerCase() !== snm.toLowerCase() ? `${cnm} - ${snm}` : snm || cnm || "Football";
            for (const ev of st?.Events || []) {
              const eid = String(ev?.Eid || "");
              if (!eid || seen.has(eid)) continue;
              const status = String(ev?.Eps || "").trim();
              if (["FT", "AET", "AP", "HT", "1H", "2H", "Canc.", "Postp.", "Aband."].includes(status)) continue;
              const esd = Number(ev?.Esd || 0);
              if (esd && esd <= nowInt) continue;
              const t1 = String(ev?.T1?.[0]?.Nm || "").trim();
              const t2 = String(ev?.T2?.[0]?.Nm || "").trim();
              if (!t1 || !t2) continue;
              seen.add(eid);
              const esdStr = String(esd);
              const watStr = esdStr.length >= 12 ? `${esdStr.slice(0, 4)}-${esdStr.slice(4, 6)}-${esdStr.slice(6, 8)} ${esdStr.slice(8, 10)}:${esdStr.slice(10, 12)} WAT` : "TBD WAT";
              lines.push(`[${comp}] ${watStr} | ${t1} vs ${t2} | id:${eid}`);
              if (lines.length >= limit) break;
            }
            if (lines.length >= limit) break;
          }
        } catch {}
        if (lines.length >= limit) break;
      }
      return txt(`=== GLOBAL FOOTBALL UPCOMING SLATE | Total: ${lines.length} ===\n` + lines.join("\n"));
    }
  );

  server.tool(
    "analyze_matches_batch",
    "Batch-analyze candidate football fixtures for last-10 scoring, Over 1.5/2.5, and BTTS two-way consistency.",
    {
      teams: z.array(z.string()).min(1).max(60),
    },
    async ({ teams }) => {
      const teamSet = new Set<string>();
      for (const item of teams) {
        if (item.includes(" vs ")) {
          const [h, a] = item.split(" vs ");
          if (h?.trim()) teamSet.add(h.trim());
          if (a?.trim()) teamSet.add(a.trim());
        } else if (item.trim()) {
          teamSet.add(item.trim());
        }
      }
      const nowWat = Date.now() + 3600 * 1000;
      const dates: string[] = [];
      for (let d = 0; d < 40; d++) {
        const dt = new Date(nowWat - d * 86400 * 1000);
        dates.push(`${dt.getUTCFullYear()}${String(dt.getUTCMonth() + 1).padStart(2, "0")}${String(dt.getUTCDate()).padStart(2, "0")}`);
      }
      const dayStages = await Promise.all(
        dates.map(async (dStr) => {
          try {
            const r = await fetch(`https://${LS_HOST}/v1/api/app/date/soccer/${dStr}/1?countryCode=NG&locale=en`, { headers: UA_HEADERS });
            if (!r.ok) return [];
            const j: any = await r.json();
            return j?.Stages || [];
          } catch {
            return [];
          }
        })
      );
      const out: string[] = [];
      for (const rawTeam of Array.from(teamSet).slice(0, 40)) {
        const qLow = rawTeam.toLowerCase();
        let o15 = 0, o25 = 0, btts = 0, sc = 0, n = 0;
        for (const stages of dayStages) {
          for (const st of stages) {
            for (const ev of st?.Events || []) {
              if (!["FT", "AET", "AP"].includes(String(ev?.Eps || ""))) continue;
              const t1 = String(ev?.T1?.[0]?.Nm || "").trim();
              const t2 = String(ev?.T2?.[0]?.Nm || "").trim();
              const m = matchesClubName(t1, t2, qLow);
              if (!m.matched || isReserveOrWomen(m.name, qLow)) continue;
              const g1 = Number(ev?.Tr1 || 0);
              const g2 = Number(ev?.Tr2 || 0);
              const gf = m.isHome ? g1 : g2;
              if (g1 + g2 >= 2) o15++;
              if (g1 + g2 >= 3) o25++;
              if (g1 > 0 && g2 > 0) btts++;
              if (gf > 0) sc++;
              n++;
              if (n >= 10) break;
            }
            if (n >= 10) break;
          }
          if (n >= 10) break;
        }
        out.push(n > 0 ? `${rawTeam} (L${n}): Scored ${sc}/${n} | O1.5 ${o15}/${n} | O2.5 ${o25}/${n} | BTTS ${btts}/${n}` : `${rawTeam}: No L10 senior data`);
      }
      return txt(`=== BATCH FOOTBALL CONSISTENCY REPORT ===\n` + out.join("\n"));
    }
  );

  server.tool(
    "scan_multisport_slate",
    "Scan 40+ international basketball leagues (ACB, BBL, BSL, LNB, Lega A, NBL, CBA, KBL, EuroLeague, NBA, NCAA) plus Tennis.",
    {
      sport: z.enum(["all", "basketball", "tennis", "hockey"]).default("basketball"),
      limit: z.number().int().min(10).max(200).default(100),
    },
    async ({ sport, limit }) => {
      const sKey = sport.toLowerCase();
      const dates = getWatDates(1);
      const nowInt = getNowWatInt();
      const lines: string[] = [];
      const seen = new Set<string>();
      if (sKey === "basketball" || sKey === "all") {
        for (const dStr of dates) {
          try {
            const url = `https://${LS_HOST}/v1/api/app/date/basketball/${dStr}/1?countryCode=NG&locale=en`;
            const resp = await fetch(url, { headers: UA_HEADERS });
            if (!resp.ok) continue;
            const data: any = await resp.json();
            for (const st of data?.Stages || []) {
              const cnm = String(st?.Cnm || "").trim();
              const snm = String(st?.Snm || "").trim();
              const label = cnm && snm && cnm.toLowerCase() !== snm.toLowerCase() ? `${cnm} - ${snm}` : snm || cnm || "Basketball";
              for (const ev of st?.Events || []) {
                const eid = String(ev?.Eid || "");
                if (!eid || seen.has(eid)) continue;
                const status = String(ev?.Eps || "").trim();
                if (["FT", "AOT", "1Q", "2Q", "3Q", "4Q", "HT", "OT", "AP", "Canc.", "Postp.", "Aband."].includes(status)) continue;
                const esd = Number(ev?.Esd || 0);
                if (esd && esd <= nowInt) continue;
                const t1 = String(ev?.T1?.[0]?.Nm || "").trim();
                const t2 = String(ev?.T2?.[0]?.Nm || "").trim();
                if (!t1 || !t2) continue;
                seen.add(eid);
                const esdStr = String(esd);
                const watStr = esdStr.length >= 12 ? `${esdStr.slice(0, 4)}-${esdStr.slice(4, 6)}-${esdStr.slice(6, 8)} ${esdStr.slice(8, 10)}:${esdStr.slice(10, 12)} WAT` : "TBD WAT";
                lines.push(`[${label}] ${watStr} | ${t1} vs ${t2}`);
                if (lines.length >= limit) break;
              }
              if (lines.length >= limit) break;
            }
          } catch {}
          if (lines.length >= limit) break;
        }
      }
      if (sKey === "tennis" || sKey === "all") {
        for (const [lbl, slug] of [["ATP", "atp"], ["WTA", "wta"]]) {
          try {
            const r = await fetch(`https://${ESPN_HOST}/apis/site/v2/sports/tennis/${slug}/scoreboard`, { headers: UA_HEADERS });
            if (!r.ok) continue;
            const j: any = await r.json();
            for (const ev of j?.events || []) {
              const name = String(ev?.name || "").trim();
              if (name && lines.length < limit) lines.push(`[${lbl}] Upcoming | ${name}`);
            }
          } catch {}
        }
      }
      return txt(`=== MULTISPORT UPCOMING SLATE (${sKey.toUpperCase()}) | Total: ${lines.length} ===\n` + lines.join("\n"));
    }
  );

  server.tool(
    "get_basketball_boxscore_history",
    "Fetch last N global basketball results with 1Q/2Q (1H) half-time totals and full-game splits.",
    {
      team_name: z.string(),
      last_n: z.number().int().min(3).max(15).default(10),
    },
    async ({ team_name, last_n }) => {
      const qLow = team_name.trim().toLowerCase();
      const nowWat = Date.now() + 3600 * 1000;
      const dates: string[] = [];
      for (let d = 0; d < 45; d++) {
        const dt = new Date(nowWat - d * 86400 * 1000);
        dates.push(`${dt.getUTCFullYear()}${String(dt.getUTCMonth() + 1).padStart(2, "0")}${String(dt.getUTCDate()).padStart(2, "0")}`);
      }
      const results = await Promise.all(
        dates.map(async (dStr) => {
          try {
            const r = await fetch(`https://${LS_HOST}/v1/api/app/date/basketball/${dStr}/1?countryCode=NG&locale=en`, { headers: UA_HEADERS });
            if (!r.ok) return { dStr, stages: [] };
            const j: any = await r.json();
            return { dStr, stages: j?.Stages || [] };
          } catch {
            return { dStr, stages: [] };
          }
        })
      );
      const games: string[] = [];
      let matchedName = team_name;
      for (const { dStr, stages } of results) {
        for (const st of stages) {
          const comp = String(st?.Snm || "");
          for (const ev of st?.Events || []) {
            if (!["FT", "AOT"].includes(String(ev?.Eps || ""))) continue;
            const t1 = String(ev?.T1?.[0]?.Nm || "").trim();
            const t2 = String(ev?.T2?.[0]?.Nm || "").trim();
            const m = matchesClubName(t1, t2, qLow);
            if (!m.matched || isReserveOrWomen(m.name, qLow)) continue;
            matchedName = m.name;
            const venue = m.isHome ? "HOME" : "AWAY";
            const s1 = Number(ev?.Tr1 || 0);
            const s2 = Number(ev?.Tr2 || 0);
            const h1_1 = Number(ev?.Tr1Q1 || 0) + Number(ev?.Tr1Q2 || 0);
            const h1_2 = Number(ev?.Tr2Q1 || 0) + Number(ev?.Tr2Q2 || 0);
            const scored = m.isHome ? s1 : s2;
            const allowed = m.isHome ? s2 : s1;
            const h1Sc = m.isHome ? h1_1 : h1_2;
            const h1Al = m.isHome ? h1_2 : h1_1;
            const h1Tot = h1_1 + h1_2;
            const h1Str = h1Tot > 0 ? `1H: ${h1Sc}-${h1Al} (Tot ${h1Tot})` : "1H: N/A";
            games.push(`${dStr} [${comp}] ${venue} vs ${m.opp} | FT: ${scored}-${allowed} (Tot ${s1 + s2}) | ${h1Str}`);
            if (games.length >= last_n) break;
          }
          if (games.length >= last_n) break;
        }
        if (games.length >= last_n) break;
      }
      if (!games.length) return txt(`No completed global basketball games found in last 45 days for '${team_name}'.`);
      return txt(`=== ${matchedName} LAST ${games.length} GAMES (GLOBAL BOX SCORES) ===\n` + games.join("\n"));
    }
  );

  server.tool(
    "get_football_xg_and_lineups",
    "Fetch last N senior first-team global football matches and Over 1.5/2.5/BTTS hit rates.",
    {
      team_name: z.string(),
      last_n: z.number().int().min(3).max(15).default(10),
    },
    async ({ team_name, last_n }) => {
      const qLow = team_name.trim().toLowerCase();
      const nowWat = Date.now() + 3600 * 1000;
      const dates: string[] = [];
      for (let d = 0; d < 45; d++) {
        const dt = new Date(nowWat - d * 86400 * 1000);
        dates.push(`${dt.getUTCFullYear()}${String(dt.getUTCMonth() + 1).padStart(2, "0")}${String(dt.getUTCDate()).padStart(2, "0")}`);
      }
      const results = await Promise.all(
        dates.map(async (dStr) => {
          try {
            const r = await fetch(`https://${LS_HOST}/v1/api/app/date/soccer/${dStr}/1?countryCode=NG&locale=en`, { headers: UA_HEADERS });
            if (!r.ok) return { dStr, stages: [] };
            const j: any = await r.json();
            return { dStr, stages: j?.Stages || [] };
          } catch {
            return { dStr, stages: [] };
          }
        })
      );
      const games: string[] = [];
      let matchedName = team_name;
      let o15 = 0, o25 = 0, btts = 0, sc = 0;
      for (const { dStr, stages } of results) {
        for (const st of stages) {
          const comp = String(st?.Snm || "");
          for (const ev of st?.Events || []) {
            if (!["FT", "AET", "AP"].includes(String(ev?.Eps || ""))) continue;
            const t1 = String(ev?.T1?.[0]?.Nm || "").trim();
            const t2 = String(ev?.T2?.[0]?.Nm || "").trim();
            const m = matchesClubName(t1, t2, qLow);
            if (!m.matched || isReserveOrWomen(m.name, qLow)) continue;
            matchedName = m.name;
            const venue = m.isHome ? "HOME" : "AWAY";
            const g1 = Number(ev?.Tr1 || 0);
            const g2 = Number(ev?.Tr2 || 0);
            const gf = m.isHome ? g1 : g2;
            const ga = m.isHome ? g2 : g1;
            const tot = g1 + g2;
            if (tot >= 2) o15++;
            if (tot >= 3) o25++;
            if (g1 > 0 && g2 > 0) btts++;
            if (gf > 0) sc++;
            games.push(`${dStr} [${comp}] ${venue} vs ${m.opp}: ${gf}-${ga} (Tot ${tot})`);
            if (games.length >= last_n) break;
          }
          if (games.length >= last_n) break;
        }
        if (games.length >= last_n) break;
      }
      const n = games.length;
      if (!n) return txt(`No completed senior football matches found in last 45 days for '${team_name}'.`);
      return txt(
        `=== ${matchedName} LAST ${n} MATCHES ===\n` +
        `Scored: ${sc}/${n} | Over 1.5: ${o15}/${n} | Over 2.5: ${o25}/${n} | BTTS: ${btts}/${n}\n` +
        games.join("\n")
      );
    }
  );

  server.tool(
    "calculate_fair_odds",
    "Strip bookmaker margin (vig) from decimal odds and flag traps with > 6.5% house vig.",
    {
      odds: z.array(z.number().gt(1.0)).min(2),
    },
    async ({ odds }) => {
      const implied = odds.map((o) => 1 / o);
      const totalImp = implied.reduce((a, b) => a + b, 0);
      const vigPct = (totalImp - 1) * 100;
      const verdict = vigPct <= 6.5 ? "PASS (Low/Fair Margin)" : "REJECT TRAP (High House Vig > 6.5%)";
      const lines = [`Bookmaker Overround: ${(totalImp * 100).toFixed(2)}% | House Vig: ${vigPct.toFixed(2)}% | Verdict: ${verdict}`];
      odds.forEach((o, idx) => {
        const fp = implied[idx] / totalImp;
        lines.push(`Outcome ${idx + 1}: Offered @${o.toFixed(2)} -> True Prob ${(fp * 100).toFixed(1)}% | Fair Odds @${(1 / fp).toFixed(2)}`);
      });
      return txt(lines.join("\n"));
    }
  );

  server.tool(
    "poisson_football_fair_odds",
    "Compute Poisson true probabilities and fair decimal odds for 1X2, Double Chance, Over 1.5/2.5, and BTTS.",
    {
      home_expected_goals: z.number().min(0.1).max(6.0),
      away_expected_goals: z.number().min(0.1).max(6.0),
    },
    async ({ home_expected_goals, away_expected_goals }) => {
      const fact = (k: number): number => (k <= 1 ? 1 : k * fact(k - 1));
      const pois = (k: number, lam: number): number => (Math.pow(lam, k) * Math.exp(-lam)) / fact(k);
      let pH = 0, pD = 0, pA = 0, pO15 = 0, pO25 = 0, pBtts = 0;
      for (let i = 0; i <= 8; i++) {
        const pi = pois(i, home_expected_goals);
        for (let j = 0; j <= 8; j++) {
          const p = pi * pois(j, away_expected_goals);
          if (i > j) pH += p;
          else if (i === j) pD += p;
          else pA += p;
          if (i + j >= 2) pO15 += p;
          if (i + j >= 3) pO25 += p;
          if (i >= 1 && j >= 1) pBtts += p;
        }
      }
      const fmt = (lbl: string, pr: number) => {
        const c = Math.max(0.001, Math.min(0.999, pr));
        return `${lbl}: ${(c * 100).toFixed(1)}% (Fair @${(1 / c).toFixed(2)})`;
      };
      return txt(
        `=== POISSON FAIR ODDS MODEL (Home xG ${home_expected_goals.toFixed(2)} vs Away xG ${away_expected_goals.toFixed(2)}) ===\n` +
        `${fmt("Home Win (1)", pH)} | ${fmt("Draw (X)", pD)} | ${fmt("Away Win (2)", pA)}\n` +
        `${fmt("Double Chance 1X", pH + pD)} | ${fmt("Double Chance 2X", pA + pD)}\n` +
        `${fmt("Over 1.5 Goals", pO15)} | ${fmt("Over 2.5 Goals", pO25)} | ${fmt("BTTS Yes", pBtts)}`
      );
    }
  );
}

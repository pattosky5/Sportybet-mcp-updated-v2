import * as fs from "fs";
import * as path from "path";

const HISTORY_FILE = path.join(process.cwd(), "odds_history.json");

interface OddsSnapshot {
  open: number[];
  last: number[];
  updatedAt: number;
}

function loadOddsHistory(): Record<string, OddsSnapshot> {
  try {
    if (fs.existsSync(HISTORY_FILE)) {
      return JSON.parse(fs.readFileSync(HISTORY_FILE, "utf-8"));
    }
  } catch {}
  return {};
}

function saveOddsHistory(data: Record<string, OddsSnapshot>) {
  try {
    // Prune entries older than 48 hours to keep file tiny on Termux
    const cutoff = Date.now() - 48 * 3600 * 1000;
    for (const key of Object.keys(data)) {
      if (data[key].updatedAt < cutoff) delete data[key];
    }
    fs.writeFileSync(HISTORY_FILE, JSON.stringify(data, null, 2));
  } catch {}
}

/**
 * 1. ODD MOVEMENT TRACKER
 * Tracks opening vs current odds across scans and flags sharp drops (steam).
 */
export function getOddMovementBadge(eventId: string, currentOdds: number[]): { badge: string; bonusScore: number } {
  if (!eventId || !currentOdds || currentOdds.length === 0) {
    return { badge: "", bonusScore: 0 };
  }

  const history = loadOddsHistory();
  const now = Date.now();
  const existing = history[eventId];

  if (!existing) {
    history[eventId] = { open: currentOdds, last: currentOdds, updatedAt: now };
    saveOddsHistory(history);
    return { badge: "[ODDS: OPEN]", bonusScore: 0 };
  }

  // Compare primary outcomes (Home / Away) against opening odds
  let sharpestDropPct = 0;
  let movedOutcome = "";
  let newPrice = 0;

  currentOdds.forEach((curr, idx) => {
    const open = existing.open[idx];
    if (open && curr && open > 1.01) {
      const pctChange = ((curr - open) / open) * 100; // negative = odds dropping (money coming in)
      if (pctChange < sharpestDropPct) {
        sharpestDropPct = pctChange;
        movedOutcome = idx === 0 ? "Home" : idx === currentOdds.length - 1 ? "Away" : "Draw";
        newPrice = curr;
      }
    }
  });

  history[eventId] = { open: existing.open, last: currentOdds, updatedAt: now };
  saveOddsHistory(history);

  if (sharpestDropPct <= -8) {
    return {
      badge: `[🔥 STEAM: ${movedOutcome} ↓${newPrice.toFixed(2)} (${sharpestDropPct.toFixed(1)}%)]`,
      bonusScore: 15,
    };
  } else if (sharpestDropPct <= -3) {
    return {
      badge: `[📉 MOVE: ${movedOutcome} ↓${newPrice.toFixed(2)} (${sharpestDropPct.toFixed(1)}%)]`,
      bonusScore: 5,
    };
  }

  return { badge: "[ODDS: STABLE]", bonusScore: 0 };
}

/**
 * 2. ALL-LEAGUE BASKETBALL PACE INDICATOR (Dynamic Percentile + Scoring-Tempo Proxy)
 * Ranks each team's median total match points against all teams in the same league on the slate.
 */
export function getBasketballPaceBadge(
  leagueName: string,
  homeTotals: number[],
  awayTotals: number[],
  leaguePoolTotals: number[],
  marketTotal?: number,
  extPace?: number,
  selection = ""
): { badge: string; bonusScore: number } {
  if (homeTotals.length < 3 || awayTotals.length < 3) {
    // True possessions per game (40/48-min scaled from 365Scores / ESPN)
    if (extPace && extPace >= 45 && extPace <= 120) {
      const is48 = /\b(NBA|CBA|PBA)\b/i.test(leagueName || "");
      const isHigh = extPace >= (is48 ? 100.5 : 73.5);
      const isSlow = extPace <= (is48 ? 96.5 : 68.5);
      const sel = (selection || "").toLowerCase();
      const side = sel.includes("under") ? "under" : sel.includes("over") ? "over" : "neutral";
      const agrees = (isHigh && side === "over") || (isSlow && side === "under");
      const tag = isHigh ? "🔥High" : isSlow ? "🧊Slow" : "⚖️Avg";
      return {
        badge: `[🏀 PACE: ${tag} (${extPace.toFixed(1)} poss)]`,
        bonusScore: agrees ? 10 : 0,
      };
    }

    const impliedTotal = extPace ?? marketTotal;
    if (!impliedTotal || impliedTotal <= 0) {
      return { badge: "[🏀 PACE: N/A]", bonusScore: 0 };
    }
    const getPct = (val: number, pool: number[]) => {
      if (pool.length < 4) return val >= 224 || (val >= 166 && val < 195) ? 80 : val <= 154 || (val >= 195 && val <= 212) ? 20 : 50;
      const below = pool.filter((x) => x <= val).length;
      return Math.round((below / pool.length) * 100);
    };
    const pct = getPct(impliedTotal, leaguePoolTotals);
    const tag = pct >= 75 ? "🔥High" : pct <= 25 ? "🧊Slow" : "⚖️Avg";
    const clash = pct >= 75 ? "🔥TRACK MEET (Over)" : pct <= 25 ? "🧊GRIND (Under)" : "Balanced";
    const bonusScore = pct >= 75 ? 10 : pct <= 25 ? 8 : 0;
    return {
      badge: `[🏀 PACE: ${tag}(O/U ${impliedTotal}) - ${clash}]`,
      bonusScore,
    };
  }

  const median = (arr: number[]) => {
    const s = [...arr].sort((a, b) => a - b);
    const mid = Math.floor(s.length / 2);
    return s.length % 2 !== 0 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
  };

  const hPace = median(homeTotals);
  const aPace = median(awayTotals);

  // Calculate percentile within the specific league
  const getPercentile = (val: number, pool: number[]) => {
    if (pool.length < 4) return val >= 168 ? 80 : val <= 152 ? 20 : 50; // Fallback if single match in league
    const below = pool.filter((x) => x <= val).length;
    return Math.round((below / pool.length) * 100);
  };

  const hPct = getPercentile(hPace, leaguePoolTotals);
  const aPct = getPercentile(aPace, leaguePoolTotals);

  const tag = (pct: number) => (pct >= 75 ? "🔥High" : pct <= 25 ? "🧊Slow" : "⚖️Avg");
  const hTag = tag(hPct);
  const aTag = tag(aPct);

  let clash = "Balanced";
  let bonusScore = 0;
  if (hPct >= 75 && aPct >= 75) {
    clash = "🔥TRACK MEET (Over)";
    bonusScore = 15;
  } else if (hPct <= 25 && aPct <= 25) {
    clash = "🧊GRIND (Under)";
    bonusScore = 12;
  } else if ((hPct >= 75 && aPct <= 25) || (hPct <= 25 && aPct >= 75)) {
    clash = "⚡TEMPO CLASH";
    bonusScore = 6;
  }

  return {
    badge: `[🏀 PACE: H:${hTag}(${hPct}%) vs A:${aTag}(${aPct}%) → ${clash}]`,
    bonusScore,
  };
}

/**
 * 3. MATCH IMPORTANCE DETECTOR
 * Checks tournament/round keywords & stakes to flag high-motivation or rotation-risk games.
 */
export function getMatchImportanceBadge(tournamentName: string, roundInfo?: string): { badge: string; bonusScore: number } {
  const text = `${tournamentName} ${roundInfo || ""}`.toLowerCase();

  if (/final|semi|quarter|playoff|knockout|relegation|promotion|champions|libertadores|euroleague/.test(text)) {
    return { badge: "[⭐ HIGH STAKES]", bonusScore: 10 };
  }
  if (/friendly|club friendlies|exhibition|pre-season|trophy|efl cup|carabao|coppa/.test(text)) {
    return { badge: "[⚠️ ROTATION RISK]", bonusScore: -10 };
  }
  return { badge: "[STD STAKES]", bonusScore: 0 };
}

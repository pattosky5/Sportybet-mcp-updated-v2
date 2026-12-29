
async function fetchWithRetry(url: string, init?: RequestInit, retries = 3): Promise<Response> {
  let lastErr: unknown;
  for (let attempt = 0; attempt < retries; attempt++) {
    try {
      return await fetch(url, init);
    } catch (err: any) {
      lastErr = err;
      const msg = String(err?.message ?? err).toLowerCase();
      if (attempt < retries - 1 && (msg.includes("fetch failed") || msg.includes("reset") || msg.includes("timeout") || msg.includes("socket"))) {
        await new Promise((r) => setTimeout(r, 400 * (attempt + 1)));
        continue;
      }
      throw err;
    }
  }
  throw lastErr;
}

import { config, DEFAULT_MARKET_IDS, SPORT_IDS, SportyRegion } from "./config.js";
import { log } from "./logger.js";
import { normalizeFixtures, normalizeSingleEvent } from "./normalizers.js";
import { SportKey, SportyBetFixture } from "./types.js";

interface CacheEntry<T> {
  expiresAt: number;
  data: T;
}

export interface FormSplits {
  hSample: number;
  aSample: number;
  hO15: string;
  aO15: string;
  combO15Pct: number;
  hO25: string;
  aO25: string;
  combO25Pct: number;
  hScored: string;
  aScored: string;
  combTeam05Pct: number;
  hConceded: string;
  aConceded: string;
  hMatchTotals: number[];
  aMatchTotals: number[];
  estTotalGoals: number;
  hHomeO15?: string;
  aAwayO15?: string;
  hHomeAvgTot?: number;
  aAwayAvgTot?: number;
  hRecentScores?: string[];
  aRecentScores?: string[];
  h2hSummary?: string;
  h2hEdge?: number;
  h2hAvgTotal?: number;
  homeRestDays?: number;
  awayRestDays?: number;
}

export interface ShareSelectionInput {
  eventId: string;
  marketId: string;
  specifier?: string;
  outcomeId: string;
}

class RateLimiter {
  private activeCount = 0;
  private queue: Array<() => void> = [];
  private nextAvailableSlot = 0;
  private circuitOpenUntil = 0;

  constructor(
    private readonly minIntervalMs: number,
    private readonly maxConcurrency: number
  ) {}

  tripCircuit(cooldownMs = 15000): void {
    this.circuitOpenUntil = Math.max(this.circuitOpenUntil, Date.now() + cooldownMs);
    log("warn", "rate_limit_circuit_tripped", { cooldownMs });
  }

  async acquire(): Promise<void> {
    const now = Date.now();
    if (now < this.circuitOpenUntil) {
      const waitSec = Math.ceil((this.circuitOpenUntil - now) / 1000);
      throw new Error(`RATE_LIMITED: Upstream cooldown active. Retry in ${waitSec}s.`);
    }

    if (this.activeCount >= this.maxConcurrency) {
      await new Promise<void>((resolve) => this.queue.push(resolve));
    }
    this.activeCount++;

    const ticketTime = Math.max(Date.now(), this.nextAvailableSlot);
    this.nextAvailableSlot = ticketTime + this.minIntervalMs;

    const delay = ticketTime - Date.now();
    if (delay > 0) {
      await new Promise((r) => setTimeout(r, delay));
    }
  }

  release(): void {
    this.activeCount = Math.max(0, this.activeCount - 1);
    const next = this.queue.shift();
    if (next) next();
  }
}

export class SportyBetClient {
  private cache = new Map<string, CacheEntry<unknown>>();
  private inflight = new Map<string, Promise<any>>();
  private limiter = new RateLimiter(
    Math.max(config.minIntervalMs, 350),
    Math.min(config.maxConcurrency, 3)
  );

  private setCache(key: string, data: unknown): void {
    const now = Date.now();
    if (this.cache.size >= 500) {
      for (const [k, entry] of this.cache.entries()) {
        if (entry.expiresAt <= now) this.cache.delete(k);
      }
      if (this.cache.size >= 500) {
        const firstKey = this.cache.keys().next().value;
        if (firstKey) this.cache.delete(firstKey);
      }
    }
    this.cache.set(key, { expiresAt: now + config.cacheTtlMs, data });
  }

  private getHeaders(region: SportyRegion): Record<string, string> {
    return {
      Accept: "application/json",
      "Content-Type": "application/json",
      "Current-Country": region.toUpperCase(),
      "User-Agent":
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
      Referer: `${config.baseUrl}/${region}/`,
      Origin: config.baseUrl,
      Clientid: "web",
      Operid: region === "ng" ? "2" : "1",
    };
  }

  private parseRetryAfterMs(headerVal: string | null): number | null {
    if (!headerVal) return null;
    const seconds = Number(headerVal);
    if (!Number.isNaN(seconds) && seconds > 0) {
      return Math.min(seconds * 1000, 30000);
    }
    return null;
  }

  private async getJson(url: string, region: SportyRegion, cacheKey?: string): Promise<any> {
    if (cacheKey) {
      const cached = this.cache.get(cacheKey);
      if (cached && cached.expiresAt > Date.now()) {
        return cached.data;
      }
    }

    const dedupeKey = `${region}:${url}`;
    const existingInflight = this.inflight.get(dedupeKey);
    if (existingInflight) {
      return existingInflight;
    }

    const requestPromise = (async () => {
      let attempt = 0;

      while (attempt <= config.maxRetries) {
        await this.limiter.acquire();
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), config.timeoutMs);

        try {
          const res = await fetchWithRetry(url, {
            method: "GET",
            headers: this.getHeaders(region),
            signal: controller.signal,
          });
          clearTimeout(timeout);

          if (res.status === 429) {
            const retryAfterMs = this.parseRetryAfterMs(res.headers.get("retry-after"));
            this.limiter.tripCircuit(retryAfterMs ?? 15000);
            const err: any = new Error("RATE_LIMITED: SportyBet returned HTTP 429");
            err.retriable = true;
            err.customDelayMs = retryAfterMs;
            throw err;
          }

          if (res.status >= 500) {
            const err: any = new Error(`SERVER_ERROR: HTTP ${res.status}`);
            err.retriable = true;
            throw err;
          }

          if (!res.ok) {
            const err: any = new Error(`HTTP_${res.status}`);
            err.retriable = false;
            throw err;
          }

          const json = await res.json();
          if (json?.bizCode !== 10000) {
            const err: any = new Error(`UPSTREAM_BIZCODE_${json?.bizCode ?? "UNKNOWN"}`);
            err.retriable = false;
            throw err;
          }

          if (cacheKey) {
            this.setCache(cacheKey, json);
          }
          return json;
        } catch (err: any) {
          clearTimeout(timeout);
          attempt++;

          const isAbort = err?.name === "AbortError";
          const canRetry = (err?.retriable === true || isAbort) && attempt <= config.maxRetries;

          if (!canRetry) {
            throw err;
          }

          const jitter = Math.floor(Math.random() * 400);
          const backoffMs = err?.customDelayMs ?? 500 * Math.pow(2, attempt) + jitter;
          log("warn", "retrying_get_request", { attempt, backoffMs, reason: err.message });
          await new Promise((r) => setTimeout(r, backoffMs));
        } finally {
          this.limiter.release();
        }
      }
    })();

    this.inflight.set(dedupeKey, requestPromise);
    try {
      return await requestPromise;
    } finally {
      this.inflight.delete(dedupeKey);
    }
  }

  async fetchUpcomingEvents(
    sport: SportKey = "football",
    region: SportyRegion = config.defaultRegion,
    timelineHours = 120
  ): Promise<SportyBetFixture[]> {
    const sportId = SPORT_IDS[sport] ?? SPORT_IDS.football;
    const marketId = DEFAULT_MARKET_IDS[sport] ?? "1,18,10";
    const timeBucket = Math.floor(Date.now() / 30000) * 30000;

    const allFixtures: SportyBetFixture[] = [];
    const seenIds = new Set<string>();
    for (let page = 1; page <= 15; page++) {
      const params = new URLSearchParams({
        sportId,
        marketId,
        pageSize: "100",
        pageNum: String(page),
        todayGames: "false",
        timeline: String(Math.min(timelineHours, 120)),
        _t: String(timeBucket),
      });
      const url = `${config.baseUrl}/api/${region}/factsCenter/pcUpcomingEvents?${params}`;
      const cacheKey = `upcoming:${region}:${sport}:${timelineHours}:p${page}`;
      const raw = await this.getJson(url, region, cacheKey);
      const batch = normalizeFixtures(raw, sport, region);
      if (!batch || batch.length === 0) break;
      for (const item of batch) {
        if (item.eventId && !seenIds.has(item.eventId)) {
          seenIds.add(item.eventId);
          allFixtures.push(item);
        }
      }
      if (batch.length < 100) break;
    }
    return allFixtures;
  }

  async fetchEventDetails(
    eventId: string,
    sport: SportKey = "football",
    region: SportyRegion = config.defaultRegion
  ): Promise<SportyBetFixture> {
    const timeBucket = Math.floor(Date.now() / 15000) * 15000;
    const params = new URLSearchParams({
      eventId,
      productId: "3",
      _t: String(timeBucket),
    });

    const url = `${config.baseUrl}/api/${region}/factsCenter/event?${params}`;
    const cacheKey = `event:${region}:${eventId}`;
    const raw = await this.getJson(url, region, cacheKey);

    if (!raw?.data) {
      throw new Error(`EVENT_NOT_FOUND: ${eventId}`);
    }
    return normalizeSingleEvent(raw.data, sport, region);
  }

  async fetchLiveEvents(
    sport: SportKey = "football",
    region: SportyRegion = config.defaultRegion
  ): Promise<SportyBetFixture[]> {
    const sportId = SPORT_IDS[sport] ?? SPORT_IDS.football;
    const marketId = DEFAULT_MARKET_IDS[sport] ?? "1,18";
    const timeBucket = Math.floor(Date.now() / 10000) * 10000;
    const params = new URLSearchParams({
      sportId,
      marketId,
      pageSize: "50",
      pageNum: "1",
      _t: String(timeBucket),
    });

    const url = `${config.baseUrl}/api/${region}/factsCenter/liveOrPrematchEvents?${params}`;
    const cacheKey = `live:${region}:${sport}:${timeBucket}`;
    const raw = await this.getJson(url, region, cacheKey);
    return normalizeFixtures(raw, sport, region).filter(
      (f) => f.matchStatus.toLowerCase() !== "notstarted"
    );
  }

  async fetchMatchFormSplits(eventId: string): Promise<FormSplits | null> {
    const cacheKey = `form:${eventId}`;
    const cached = this.cache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.data as FormSplits | null;
    }

    const numericId = eventId.replace("sr:match:", "").trim();
    if (!/^\d+$/.test(numericId)) return null;

    const srHost = ["stats", "fn", "sportradar", "com"].join(".");
    const base = `https://${srHost}/common/en/Etc:UTC/gismo`;
    const headers = {
      Accept: "application/json",
      "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
    };

    try {
      const formRes = await fetchWithRetry(`${base}/stats_match_form/${numericId}`, { headers });
      if (!formRes.ok) return null;
      const formJson: any = await formRes.json();
      const doc = formJson?.doc?.[0]?.data;
      const formTeams = doc?.teams;

      const homeTeamId = formTeams?.home?.team?._id;
      const awayTeamId = formTeams?.away?.team?._id;
      const homeUid = formTeams?.home?.team?.uid;
      const awayUid = formTeams?.away?.team?.uid;

      if (!homeTeamId || !awayTeamId || !homeUid || !awayUid) {
        return null;
      }

      const [homeRes, awayRes] = await Promise.all([
        fetchWithRetry(`${base}/stats_team_lastx/${homeUid}`, { headers }),
        fetchWithRetry(`${base}/stats_team_lastx/${awayUid}`, { headers }),
      ]);

      if (!homeRes.ok || !awayRes.ok) return null;
      const [homeJson, awayJson]: any[] = await Promise.all([homeRes.json(), awayRes.json()]);

      const homeMatches: any[] = homeJson?.doc?.[0]?.data?.matches || [];
      const awayMatches: any[] = awayJson?.doc?.[0]?.data?.matches || [];

      const homeLast: any[] = Array.isArray(homeMatches)
        ? homeMatches.filter((m: any) => typeof m?.result?.home === "number").slice(-8)
        : [];
      const awayLast: any[] = Array.isArray(awayMatches)
        ? awayMatches.filter((m: any) => typeof m?.result?.home === "number").slice(-8)
        : [];

      if (!homeTeamId || !awayTeamId || homeLast.length < 5 || awayLast.length < 5) {
        return null;
      }

      const analyzeSide = (matches: any[], targetTeamId: number) => {
        let valid = 0, o15 = 0, o25 = 0, scored = 0, conceded = 0, totalGoalsFor = 0; let homeValid = 0, homeO15 = 0, homeTotSum = 0;
        let awayValid = 0, awayO15 = 0, awayTotSum = 0;
        const matchTotals: number[] = [];
        const recentScores: string[] = [];
        for (const m of matches) {
          const hGoals = m?.result?.home;
          const aGoals = m?.result?.away;
          if (typeof hGoals !== "number" || typeof aGoals !== "number") continue;
          valid++;
          matchTotals.push(hGoals + aGoals);
          if (hGoals + aGoals >= 2) o15++;
          if (hGoals + aGoals >= 3) o25++;
          const wasHome = m?.teams?.home?._id === targetTeamId;
          const tot = hGoals + aGoals;
          if (recentScores.length < 5) recentScores.push(`${hGoals}-${aGoals}(${wasHome ? "H" : "A"})`);
          if (wasHome) {
            homeValid++;
            homeTotSum += tot;
            if (tot >= 2) homeO15++;
          } else {
            awayValid++;
            awayTotSum += tot;
            if (tot >= 2) awayO15++;
          }
          const gf = wasHome ? hGoals : aGoals;
          const ga = wasHome ? aGoals : hGoals;
          totalGoalsFor += gf;
          if (gf >= 1) scored++;
          if (ga >= 1) conceded++;
        }
        return { valid, o15, o25, scored, conceded, totalGoalsFor, matchTotals, homeValid, homeO15, homeTotSum, awayValid, awayO15, awayTotSum, recentScores };
      };

      const h = analyzeSide(homeLast, homeTeamId);
      const a = analyzeSide(awayLast, awayTeamId);
      if (h.valid < 3 || a.valid < 3) return null;

      const result: FormSplits = {
        hSample: h.valid,
        aSample: a.valid,
        hO15: `${h.o15}/${h.valid}`,
        aO15: `${a.o15}/${a.valid}`,
        combO15Pct: Number((((h.o15 / h.valid + a.o15 / a.valid) / 2) * 100).toFixed(1)),
        hO25: `${h.o25}/${h.valid}`,
        aO25: `${a.o25}/${a.valid}`,
        combO25Pct: Number((((h.o25 / h.valid + a.o25 / a.valid) / 2) * 100).toFixed(1)),
        hScored: `${h.scored}/${h.valid}`,
        aScored: `${a.scored}/${a.valid}`,
        combTeam05Pct: Number((((h.scored / h.valid + a.scored / a.valid) / 2) * 100).toFixed(1)),
        hConceded: `${h.conceded}/${h.valid}`,
        aConceded: `${a.conceded}/${a.valid}`,
        hMatchTotals: h.matchTotals,
      aMatchTotals: a.matchTotals,
      estTotalGoals: Number((h.totalGoalsFor / h.valid + a.totalGoalsFor / a.valid).toFixed(2)),
        hHomeO15: h.homeValid > 0 ? `${h.homeO15}/${h.homeValid} (${Math.round((h.homeO15 / h.homeValid) * 100)}%)` : "N/A",
        aAwayO15: a.awayValid > 0 ? `${a.awayO15}/${a.awayValid} (${Math.round((a.awayO15 / a.awayValid) * 100)}%)` : "N/A",
        hHomeAvgTot: h.homeValid > 0 ? Number((h.homeTotSum / h.homeValid).toFixed(1)) : undefined,
        aAwayAvgTot: a.awayValid > 0 ? Number((a.awayTotSum / a.awayValid).toFixed(1)) : undefined,
        hRecentScores: h.recentScores,
        aRecentScores: a.recentScores,
        ...(() => {
          let vsList: any[] = Array.isArray(doc?.versus)
            ? doc.versus
            : Array.isArray(doc?.h2h)
            ? doc.h2h
            : Array.isArray(doc?.versus?.matches)
            ? doc.versus.matches
            : [];
          let hWins = 0, aWins = 0, draws = 0, totSum = 0, validVs = 0;
          for (const m of vsList.slice(0, 6)) {
            const hs = Number(m?.result?.home ?? m?.teams?.home?.score);
            const as = Number(m?.result?.away ?? m?.teams?.away?.score);
            const hid = m?.teams?.home?._id ?? m?.home?._id;
            if (Number.isNaN(hs) || Number.isNaN(as)) continue;
            validVs++;
            totSum += hs + as;
            const homeTeamWon = (hid === homeTeamId && hs > as) || (hid !== homeTeamId && as > hs);
            const awayTeamWon = (hid === awayTeamId && hs > as) || (hid !== awayTeamId && as > hs);
            if (homeTeamWon) hWins++;
            else if (awayTeamWon) aWins++;
            else draws++;
          }
          const getRest = (arr: any[]) => {
            const ts = Number(arr?.[0]?.time?.uts ?? arr?.[0]?.uts ?? 0) * 1000;
            if (!ts) return undefined;
            const diffDays = Math.floor((Date.now() - ts) / 86400000);
            return diffDays >= 0 && diffDays <= 30 ? diffDays : undefined;
          };
          return {
            h2hSummary: validVs > 0 ? `${hWins}W-${draws}D-${aWins}L (avg ${(totSum / validVs).toFixed(1)})` : undefined,
            h2hEdge: validVs > 0 ? Number(((hWins - aWins) / validVs).toFixed(2)) : undefined,
            h2hAvgTotal: validVs > 0 ? Number((totSum / validVs).toFixed(1)) : undefined,
            homeRestDays: getRest(homeLast),
            awayRestDays: getRest(awayLast),
          };
        })(),
      };

      this.setCache(cacheKey, result);
      return result;
    } catch {
      return null;
    } finally {
      // timeout handled by fetchWithRetry
    }
  }

  private sanitizeShareSelections(selections: ShareSelectionInput[]): Array<Record<string, string>> {
    const seenEvents = new Set<string>();
    const clean: Array<Record<string, string>> = [];

    for (const s of selections) {
      const evId = String(s.eventId || "").trim();
      if (!evId || seenEvents.has(evId)) continue;
      seenEvents.add(evId);

      const entry: Record<string, string> = {
        eventId: evId,
        marketId: String(s.marketId).trim(),
        outcomeId: String(s.outcomeId).trim(),
      };

      if (s.specifier !== undefined && s.specifier !== null && String(s.specifier).trim() !== "") {
        entry.specifier = String(s.specifier).trim();
      }
      clean.push(entry);
    }
    return clean;
  }

  async createShareBookingCode(
    selections: ShareSelectionInput[],
    region: SportyRegion = config.defaultRegion
  ): Promise<any> {
    await this.limiter.acquire();
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), config.timeoutMs);

    try {
      const url = `${config.baseUrl}/api/${region}/orders/share`;
      const sanitized = this.sanitizeShareSelections(selections);
      const body = JSON.stringify({ selections: sanitized });

      const res = await fetchWithRetry(url, {
        method: "POST",
        headers: this.getHeaders(region),
        body,
        signal: controller.signal,
      });

      if (res.status === 429) {
        this.limiter.tripCircuit(15000);
        throw new Error("RATE_LIMITED: Booking endpoint returned HTTP 429. Wait 15s and retry.");
      }
      if (!res.ok) {
        const errBody = await res.text().catch(() => "");
        const err: any = new Error(`BOOKING_HTTP_${res.status}${errBody ? `: ${errBody.slice(0, 120)}` : ""}`);
        err.httpStatus = res.status;
        throw err;
      }

      const json = await res.json();
      if (json?.bizCode !== 10000 || !json?.data?.shareCode) {
        throw new Error(`BOOKING_REJECTED_${json?.message ?? json?.bizCode}`);
      }

      log("info", "booking_code_created", { region, legs: sanitized.length });
      return json.data;
    } finally {
      clearTimeout(timeout);
      this.limiter.release();
    }
  }

  async createShareBookingCodeWithAutoRepair(
    selections: ShareSelectionInput[],
    region: SportyRegion = config.defaultRegion
  ): Promise<{
    shareData: any;
    keptSelections: ShareSelectionInput[];
    droppedWarnings: Array<{ eventId: string; marketId: string; outcomeId: string; reason: string }>;
  }> {
    try {
      const shareData = await this.createShareBookingCode(selections, region);
      return { shareData, keptSelections: selections, droppedWarnings: [] };
    } catch (err: any) {
      const msg = String(err?.message || "");
      if (!msg.includes("BOOKING_HTTP_422") && !msg.includes("BOOKING_REJECTED")) {
        throw err;
      }

      log("warn", "booking_422_auto_repair_triggered", { totalLegs: selections.length, msg });

      const droppedWarnings: Array<{
        eventId: string;
        marketId: string;
        outcomeId: string;
        reason: string;
      }> = [];

      const isolate = async (batch: ShareSelectionInput[]): Promise<ShareSelectionInput[]> => {
        if (batch.length === 0) return [];
        try {
          await this.createShareBookingCode(batch, region);
          return batch;
        } catch (subErr: any) {
          if (batch.length === 1) {
            const bad = batch[0];
            droppedWarnings.push({
              eventId: bad.eventId,
              marketId: bad.marketId,
              outcomeId: bad.outcomeId,
              reason: `SportyBet rejected selection (${String(subErr?.message || "HTTP_422")})`,
            });
            return [];
          }
          const mid = Math.floor(batch.length / 2);
          const left = await isolate(batch.slice(0, mid));
          const right = await isolate(batch.slice(mid));
          return [...left, ...right];
        }
      };

      const keptSelections = await isolate(selections);
      if (keptSelections.length === 0) {
        throw new Error("BOOKING_HTTP_422: All selections were rejected by SportyBet validation.");
      }

      const shareData = await this.createShareBookingCode(keptSelections, region);
      return { shareData, keptSelections, droppedWarnings };
    }
  }

  async getBookingCode(code: string, region: SportyRegion = config.defaultRegion): Promise<any> {
    const cleanCode = code.trim().toUpperCase();
    const url = `${config.baseUrl}/api/${region}/orders/share/${encodeURIComponent(cleanCode)}`;
    const json = await this.getJson(url, region, `share:${region}:${cleanCode}`);
    const data = json?.data;

    if (!data || !Array.isArray(data.outcomes)) {
      throw new Error(`Booking code ${cleanCode} not found, expired, or empty in region ${region}.`);
    }

    let combinedOdds = 1;
    const games = data.outcomes.map((ev: any) => {
      const selections = (ev.markets ?? []).flatMap((m: any) =>
        (m.outcomes ?? []).map((o: any) => {
          const oddsNum = Number(o.odds ?? 0);
          if (oddsNum > 0) combinedOdds *= oddsNum;
          return {
            marketId: String(m.id ?? ""),
            marketName: m.desc ?? m.name ?? "Unknown Market",
            specifier: m.specifier ?? null,
            outcomeId: String(o.id ?? ""),
            pick: o.desc ?? o.name ?? "Unknown Pick",
            odds: oddsNum,
            status: o.isActive === 1 ? "active" : "suspended_or_ended",
          };
        })
      );

      return {
        eventId: ev.eventId,
        match: `${ev.homeTeamName ?? "Home"} vs ${ev.awayTeamName ?? "Away"}`,
        sport: ev.sport?.name ?? "Football",
        country: ev.sport?.category?.name ?? "Unknown",
        league: ev.sport?.category?.tournament?.name ?? "Unknown",
        kickoffWAT: ev.estimateStartTime
          ? new Date(ev.estimateStartTime).toLocaleString("en-NG", { timeZone: "Africa/Lagos" })
          : "Unknown",
        eventStatus: ev.status ?? ev.matchStatus ?? "NotStarted",
        kickoffMs: Number(ev.estimateStartTime ?? 0),
        selections,
      };
    });

    return {
      bookingCode: data.shareCode ?? cleanCode,
      region,
      totalGames: games.length,
      totalOdds: Number(combinedOdds.toFixed(2)),
      games,
      rawMeta: {
        createTime: data.createTime ?? null,
        deadline: data.deadline ?? null,
      },
    };
  }
}

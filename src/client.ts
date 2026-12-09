import { config, DEFAULT_MARKET_IDS, SPORT_IDS, SportyRegion } from "./config.js";
import { log } from "./logger.js";
import { normalizeFixtures, normalizeSingleEvent } from "./normalizers.js";
import { SportKey, SportyBetFixture } from "./types.js";

interface CacheEntry<T> {
  expiresAt: number;
  data: T;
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
          const res = await fetch(url, {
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

    const params = new URLSearchParams({
      sportId,
      marketId,
      pageSize: "100",
      pageNum: "1",
      todayGames: "false",
      timeline: String(Math.min(timelineHours, 720)),
      _t: String(timeBucket),
    });

    const url = `${config.baseUrl}/api/${region}/factsCenter/pcUpcomingEvents?${params}`;
    const cacheKey = `upcoming:${region}:${sport}:${timelineHours}`;
    const raw = await this.getJson(url, region, cacheKey);
    return normalizeFixtures(raw, sport, region);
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

  /**
   * SAFETY BOUNDARY:
   * Only posts to /orders/share (anonymous booking code creation).
   * Single-attempt only (never auto-retried). Contains zero stake/wager logic.
   */
  async createShareBookingCode(
    selections: Array<{ eventId: string; marketId: string; specifier?: string; outcomeId: string }>,
    region: SportyRegion = config.defaultRegion
  ): Promise<any> {
    await this.limiter.acquire();
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), config.timeoutMs);

    try {
      const url = `${config.baseUrl}/api/${region}/orders/share`;
      const body = JSON.stringify({
        selections: selections.map((s) => ({
          eventId: s.eventId,
          marketId: s.marketId,
          specifier: s.specifier ?? "",
          outcomeId: s.outcomeId,
        })),
      });

      const res = await fetch(url, {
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
        throw new Error(`BOOKING_HTTP_${res.status}`);
      }

      const json = await res.json();
      if (json?.bizCode !== 10000 || !json?.data?.shareCode) {
        throw new Error(`BOOKING_REJECTED_${json?.message ?? json?.bizCode}`);
      }

      log("info", "booking_code_created", { region, legs: selections.length });
      return json.data;
    } finally {
      clearTimeout(timeout);
      this.limiter.release();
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

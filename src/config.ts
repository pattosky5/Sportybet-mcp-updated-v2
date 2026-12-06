export type SportyRegion = "ng" | "gh" | "ke" | "zm" | "tz";

export const SPORT_IDS: Record<string, string> = {
  football: "sr:sport:1",
  basketball: "sr:sport:2",
  tennis: "sr:sport:5",
  table_tennis: "sr:sport:20",
  efootball: "sr:sport:137",
};

export const DEFAULT_MARKET_IDS: Record<string, string> = {
  football: "1,18,10,29,11,26,36,14,60100",
  basketball: "219,223,225",
  tennis: "186,187,188",
  table_tennis: "186,187",
  efootball: "1,18,10",
};

export const config = {
  defaultRegion: (process.env.SPORTYBET_REGION?.toLowerCase() as SportyRegion) || "ng",
  baseUrl: process.env.SPORTYBET_API_BASE_URL || "https://www.sportybet.com",
  timeoutMs: Number(process.env.SPORTYBET_TIMEOUT_MS) || 15000,
  minIntervalMs: Number(process.env.SPORTYBET_MIN_INTERVAL_MS) || 350,
  maxConcurrency: Number(process.env.SPORTYBET_MAX_CONCURRENCY) || 3,
  maxRetries: Number(process.env.SPORTYBET_MAX_RETRIES) || 3,
  cacheTtlMs: Number(process.env.SPORTYBET_CACHE_TTL_MS) || 60000,
  tzOffsetMin: Number(process.env.SPORTYBET_TZ_OFFSET_MIN) || 60,
};

export type SportyRegion = "ng" | "gh" | "ke" | "zm" | "tz";

export const SPORT_IDS: Record<string, string> = {
  football: "sr:sport:1", basketball: "sr:sport:2", baseball: "sr:sport:3",
  ice_hockey: "sr:sport:4", tennis: "sr:sport:5", handball: "sr:sport:6",
  boxing: "sr:sport:10", rugby: "sr:sport:12", american_football: "sr:sport:16",
  table_tennis: "sr:sport:20", cricket: "sr:sport:21", darts: "sr:sport:22",
  volleyball: "sr:sport:23", mma: "sr:sport:117", efootball: "sr:sport:137",
};

export const DEFAULT_MARKET_IDS: Record<string, string> = {
  football: "1,18,10,29,11,26,36,14,60100", basketball: "219,223,225,68",
  baseball: "251,256,258", ice_hockey: "1,18,10,29,11", tennis: "186,187,188",
  handball: "1,18,10,16", boxing: "186,187", rugby: "1,18,10,16",
  american_football: "219,223,225", table_tennis: "186,187", cricket: "340,342",
  darts: "186,187", volleyball: "186,237,238", mma: "186,187", efootball: "1,18,10",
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

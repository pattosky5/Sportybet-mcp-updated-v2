import { SportyRegion } from "./config.js";

export type SportKey = "football" | "basketball" | "tennis" | "table_tennis" | "ice_hockey" | "handball" | "volleyball" | "rugby" | "baseball" | "american_football" | "cricket" | "darts" | "mma" | "boxing" | "efootball";

export interface SportyBetOutcome {
  outcomeId: string;
  outcomeName: string;
  odds: number;
  isActive: boolean;
}

export interface SportyBetMarket {
  marketId: string;
  marketName: string;
  specifier?: string;
  status: number;
  outcomes: SportyBetOutcome[];
}

export interface SportyBetFixture {
  eventId: string;
  sport: SportKey;
  region: SportyRegion;
  league: string;
  country: string;
  homeTeam: string;
  awayTeam: string;
  startTimeWAT: string;
  startDateWAT: string;
  startEpochMs: number;
  matchStatus: string;
  score?: string;
  venue?: string;
  markets: SportyBetMarket[];
}

export interface BetSelectionInput {
  eventId: string;
  sport?: SportKey;
  marketId: string;
  outcomeId: string;
  specifier?: string;
  expectedOdds?: number;
}

export interface ValidatedSelection {
  eventId: string;
  sport: SportKey;
  matchName: string;
  marketId: string;
  marketName: string;
  specifier?: string;
  outcomeId: string;
  outcomeName: string;
  liveOdds: number;
  qualifiesForBonus: boolean;
  oddsDeltaPercent?: number;
}

export interface BonusBreakdown {
  qualifyingLegs: number;
  minOddsThreshold: number;
  estimatedBonusPercent: number;
  rawCombinedOdds: number;
  effectiveCombinedOddsWithBonus: number;
  note: string;
}

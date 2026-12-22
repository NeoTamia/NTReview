// Extensible provider interface. A provider runs one isolated agent session
// (review or verify) against a work directory that holds snapshot.json, and
// returns the raw tool submissions the agent made plus the inspection trace.
// The only production implementation is VibeAcpProvider (src/acp.ts), which
// uses the existing Mistral Vibe subscription through vibe-acp. Tests use a
// fake provider; no other provider is wired in and there is no paid fallback.
import type { TraceEntry } from "./snapshot.ts";
import type { Finding } from "./findings.ts";
import type { SessionUsage, AccountBudget } from "./usage.ts";

export type SessionMode = "review" | "verify";

export interface ProviderSessionRequest {
  mode: SessionMode;
  model: string;
  prompt: string;
  /** Isolated directory containing snapshot.json; submissions and trace land here. */
  workDir: string;
  signal: AbortSignal;
  /** Set in verify mode: the candidate finding under verification. */
  finding?: Finding;
  /**
   * Called with the ACP session ID and measured token usage after the session
   * completes. Used for quota accounting. Optional: providers that cannot
   * measure usage simply omit it (usage stays explicitly unknown).
   */
  onUsage?: (sessionId: string, usage: SessionUsage) => void;
  onMissingUsage?: (sessionId: string) => void;
  onBudget?: (budget: AccountBudget) => void;
}

export interface ProviderSessionResult {
  model: string;
  submissions: unknown[];
  trace: TraceEntry[];
  /** ACP session ID, when the provider exposes one. */
  sessionId?: string;
  /** Measured token usage, when the provider reports it. */
  usage?: SessionUsage;
}

export interface ReviewProvider {
  readonly id: string;
  runSession(req: ProviderSessionRequest): Promise<ProviderSessionResult>;
}

export const DEFAULT_REVIEW_MODEL = "mistral-5-0-flash";
export const DEFAULT_VERIFY_MODEL = "zai-glm-5-3";
export const SECOND_REVIEW_MODEL = "deepseek-v4-1-flash-1017";

/** Vibe models NTReview is tested with. The only models the app may select. */
export const VIBE_MODEL_IDS = [
  "mistral-5-0-flash",
  "mistral-5-0-nano",
  "mistral-large-4-0",
  "deepseek-v4-1-flash-1017",
  "zai-glm-5-3",
  "zai-glm-5-3-flash",
] as const;

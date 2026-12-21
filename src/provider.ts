// Extensible provider interface. A provider runs one isolated agent session
// (review or verify) against a work directory that holds snapshot.json, and
// returns the raw tool submissions the agent made plus the inspection trace.
// The only production implementation is VibeAcpProvider (src/acp.ts), which
// uses the existing Mistral Vibe subscription through vibe-acp. Tests use a
// fake provider; no other provider is wired in and there is no paid fallback.
import type { TraceEntry } from "./snapshot.ts";
import type { Finding } from "./findings.ts";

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
}

export interface ProviderSessionResult {
  model: string;
  submissions: unknown[];
  trace: TraceEntry[];
}

export interface ReviewProvider {
  readonly id: string;
  runSession(req: ProviderSessionRequest): Promise<ProviderSessionResult>;
}

export const DEFAULT_REVIEW_MODEL = "mistral-5-0-flash";
export const DEFAULT_VERIFY_MODEL = "zai-glm-5-3";
export const SECOND_REVIEW_MODEL = "deepseek-v4-1-flash-1017";

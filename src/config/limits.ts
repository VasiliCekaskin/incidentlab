/**
 * Hard limits. Every run is bounded in turns, tokens, tool output size and
 * money; the public demo is additionally bounded per visitor and per day.
 */
export const LIMITS = {
  /** Model calls per run (the last one is forced to submit a diagnosis). */
  maxTurns: 10,
  /** maxTokens passed to every Converse call (never left at the model default). */
  maxOutputTokensPerCall: 1200,
  /** Reasoning models spend output tokens on thinking before they call a tool. */
  maxOutputTokensPerCallReasoning: 4000,
  /** Run-level token budget; when crossed, the agent must conclude. */
  maxRunInputTokens: 90_000,
  maxRunOutputTokens: 8_000,
  /** Tool results are truncated before they reach the model. */
  maxToolOutputChars: 6_000,
  maxLogLineChars: 400,
  /** Visitor-supplied injection test text. */
  maxInjectionChars: 400,
  /** Max tool calls the model may request in one turn. */
  maxToolCallsPerTurn: 4,
  /** Wall clock budget for one run. */
  maxRunMs: 110_000,
} as const

/** Public demo guard rails (overridable via Lambda environment). */
export const DEMO_DEFAULTS = {
  dailyBudgetUsd: 3,
  runsPerIpPerHour: 6,
} as const

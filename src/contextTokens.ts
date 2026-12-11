/**
 * Input-token estimate for an AI Context text: OpenAI's o200k_base encoding (gpt-tokenizer).
 * Other models (Claude, Gemini, ...) tokenize differently, so the UI shows it as an estimate.
 * KEEP IN SYNC with st-ck-server/src/helpers/anamnesis/aiContextTokens.ts.
 */
export const AI_CONTEXT_TOKENIZER = "o200k_base";

type CountTokens = (text: string, options?: { disallowedSpecial?: Set<string> }) => number;
let counter: CountTokens | null = null;

/** Loaded on first use: the o200k rank table is large and is only needed for local-mode records. */
function load(): CountTokens {
  if (!counter) {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    counter = (require("gpt-tokenizer/encoding/o200k_base") as { countTokens: CountTokens }).countTokens;
  }
  return counter;
}

const NO_SPECIAL = new Set<string>();

export function countAiContextTokens(text: string): number {
  const value = String(text ?? "");
  if (!value) return 0;
  try {
    // Special-token strings such as <|endoftext|> are counted as plain text.
    return load()(value, { disallowedSpecial: NO_SPECIAL });
  } catch {
    return Math.ceil(value.length / 4);
  }
}

/** "12.4k" style number. */
export function compactNumber(n: number): string {
  if (n < 1000) return String(n);
  if (n < 1_000_000) return `${(n / 1000).toFixed(n < 10_000 ? 1 : 0).replace(/\.0$/, "")}k`;
  return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
}

/** "≈12.4k tokens" label. */
export function tokenLabel(tokens: number | undefined): string {
  if (typeof tokens !== "number") return "";
  return `≈${compactNumber(tokens)} token${tokens === 1 ? "" : "s"}`;
}

const WINDOWS: Array<[string, number]> = [
  ["32k", 32_000],
  ["128k", 128_000],
  ["200k", 200_000],
  ["1M", 1_000_000],
];

/** Tooltip lines: exact count and share of common context windows. */
export function tokenTooltip(tokens: number, chars: number): string {
  const shares = WINDOWS.map(([name, size]) => {
    const pct = (tokens / size) * 100;
    return `${name}: ${pct < 1 ? pct.toFixed(1) : Math.round(pct)}%${pct > 100 ? " (too large)" : ""}`;
  }).join(" · ");
  return [
    `≈${tokens.toLocaleString("en-US")} input tokens (${chars.toLocaleString("en-US")} characters)`,
    `Estimate with the ${AI_CONTEXT_TOKENIZER} tokenizer; other models count differently.`,
    `Share of a context window: ${shares}`,
  ].join("\n");
}

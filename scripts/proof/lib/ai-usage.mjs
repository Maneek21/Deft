// Model usage for runs with the model on: the token counts the provider returned, as the app stored them
// on each model turn, and an estimate at list price. The estimate is not the bill.
// Usage: node lib/ai-usage.mjs <out.json>   (reads DATABASE_URL)
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';

// OpenAI standard (non-batch) list prices, US$ per 1M tokens, short context. Input is priced as uncached (the higher rate).
export const PRICES = {
  source: 'https://developers.openai.com/api/docs/pricing',
  read_on: '2026-12-11',
  per_million_usd: {
    'gpt-5.6-sol': { input: 5.0, output: 30.0 },
    'text-embedding-3-small': { input: 0.02, output: 0 },
  },
};

const DB = process.env.DATABASE_URL || 'postgres://postgres:postgres@localhost:5432/deft_proof';
const SQL = "SELECT coalesce(json_agg(t), '[]') FROM (SELECT coalesce(metadata->>'model', 'unknown') AS model, count(*)::int AS turns, "
  + "coalesce(sum((metadata->>'tokens_in')::bigint), 0)::bigint AS tokens_in, coalesce(sum((metadata->>'tokens_out')::bigint), 0)::bigint AS tokens_out "
  + "FROM messages WHERE metadata ? 'tokens_in' GROUP BY 1) t";

export function storedTurns() {
  const raw = execFileSync('psql', [DB, '-tAq', '-c', SQL], { encoding: 'utf8', timeout: 20_000 }).trim();
  return JSON.parse(raw || '[]');
}

function priceFor(model) {
  const bare = String(model).split('/').pop();
  const key = Object.keys(PRICES.per_million_usd).find((k) => bare === k || bare.startsWith(`${k}-`));
  return key ? PRICES.per_million_usd[key] : null;
}

export function usage() {
  const models = storedTurns().map((m) => {
    const p = priceFor(m.model);
    const usd = p ? (Number(m.tokens_in) * p.input + Number(m.tokens_out) * p.output) / 1e6 : null;
    return { ...m, tokens_in: Number(m.tokens_in), tokens_out: Number(m.tokens_out), estimate_usd: usd === null ? null : Math.round(usd * 10000) / 10000 };
  });
  const priced = models.filter((m) => m.estimate_usd !== null);
  return {
    label: 'estimate at list price, not the bill',
    note: 'Counts only model turns the app stores (Defty replies). Background calls such as embeddings and summaries are not stored and not counted.',
    prices: PRICES,
    models,
    unpriced_models: models.filter((m) => m.estimate_usd === null).map((m) => m.model),
    total_estimate_usd: Math.round(priced.reduce((s, m) => s + m.estimate_usd, 0) * 10000) / 10000,
  };
}

if (process.argv[1] && process.argv[1].endsWith('ai-usage.mjs') && process.argv[2]) {
  let out;
  try { out = usage(); } catch (e) { out = { label: 'estimate at list price, not the bill', error: `usage not read: ${String(e.message).slice(0, 200)}` }; }
  fs.writeFileSync(process.argv[2], `${JSON.stringify(out, null, 2)}\n`);
  console.log(JSON.stringify(out, null, 2));
}

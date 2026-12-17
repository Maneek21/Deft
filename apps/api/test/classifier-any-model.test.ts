/**
 * Classification works with any configured model (170): asked for "JSON only",
 * models answer in different shapes. Some send the bare object, some wrap it in
 * a fence, some add a line before or after it, and open reasoning models (on
 * Ollama or OpenRouter) send a <think> block first. Each shape reaches the same
 * result; an answer with no JSON object still falls back to the local rules.
 */
import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import * as classifier from '../src/lib/classifier.js';
import { parseModelJsonObject } from '../src/lib/model-json.js';

const deps = (classifier as any)._deps;
const original = { ...deps };
afterEach(() => { Object.assign(deps, original); });

const OBJECT = { intent: 'discussion', confidence: 0.9, decision: 'Use Postgres for the billing service', memorable_facts: [] };
const JSON_TEXT = JSON.stringify(OBJECT);
const SHAPES: Record<string, string> = {
  bare: JSON_TEXT,
  fenced: `\`\`\`json\n${JSON_TEXT}\n\`\`\``,
  'fenced without a language': `\`\`\`\n${JSON_TEXT}\n\`\`\``,
  'a line before': `Here is the classification:\n${JSON_TEXT}`,
  'a line before a fence': `Here is the JSON you asked for:\n\n\`\`\`json\n${JSON_TEXT}\n\`\`\`\nLet me know if you need more.`,
  'a line after': `${JSON_TEXT}\n\nThe message records a decision.`,
  'a think block first': `<think>The user wants JSON. The message decides {something}.</think>\n${JSON_TEXT}`,
};

for (const [shape, text] of Object.entries(SHAPES)) {
  test(`the JSON object is read from an answer with ${shape}`, () => {
    assert.deepEqual(parseModelJsonObject(text), OBJECT);
  });

  test(`classification uses the model's answer with ${shape}`, async () => {
    deps.hasAnyAIProvider = async () => true;
    deps.getOrgAIConfig = async () => ({});
    deps.llm = async () => ({ text });
    const result = await classifier.classifyMessage('We decided to use Postgres for the billing service.', 'org-any-model');
    assert.equal(result.decision, 'Use Postgres for the billing service');
    assert.equal(result.confidence, 0.9);
  });
}

test('an answer with no JSON object is refused, and classification falls back to the local rules', async () => {
  for (const text of ['', 'I cannot help with that.', '[1, 2, 3]', 'null', '{not json}']) {
    assert.throws(() => parseModelJsonObject(text), /no JSON object/, text);
  }
  deps.hasAnyAIProvider = async () => true;
  deps.getOrgAIConfig = async () => ({});
  deps.llm = async () => ({ text: 'I cannot help with that.' });
  const content = 'We decided to use Postgres for the billing service.';
  assert.deepEqual(await classifier.classifyMessage(content, 'org-any-model'), classifier.classifyMessageLocally(content));
});

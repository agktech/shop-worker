// Shop Worker server — Gemini API (customer's own free key).
// Model gemini-3-flash-preview. gemini-2.5-flash returns 404 — do not use it.
// Returns { text, tokens } where tokens comes from the API's own usage count,
// so the customer always sees the real number.
//
// NOTE (tested 29 Nov 2026): this model spends most of a small output budget
// on internal reasoning ("thoughts"), so a 2048-token cap cuts the JSON off
// mid-answer (finishReason MAX_TOKENS). Two guards: thinking is switched off
// for this simple extraction job, and the cap starts at 4096. If the answer
// is still cut off, generate() retries once with the cap doubled.
const config = require('./config');

async function callOnce(apiKey, prompt, maxTokens, thinkingBudget) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${config.geminiModel}:generateContent?key=${encodeURIComponent(apiKey)}`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      contents: [{ parts: [{ text: prompt }] }],
      generationConfig: {
        temperature: 0.2,
        maxOutputTokens: maxTokens,
        thinkingConfig: { thinkingBudget },
      },
    }),
  });
  const data = await res.json();
  if (!res.ok) {
    const err = new Error(`gemini failed: ${data.error?.message || res.status}`);
    err.status = res.status;
    throw err;
  }
  const candidate = data.candidates?.[0];
  const text = candidate?.content?.parts?.map((p) => p.text || '').join('') || '';
  const tokens = data.usageMetadata?.totalTokenCount || 0;
  return { text, tokens, finishReason: candidate?.finishReason };
}

async function generate(apiKey, prompt) {
  let out = await callOnce(apiKey, prompt, 4096, 0);
  if (out.finishReason === 'MAX_TOKENS' || !out.text.trim().endsWith('}')) {
    out = await callOnce(apiKey, prompt, 8192, 0);
  }
  return { text: out.text, tokens: out.tokens };
}

module.exports = { generate };

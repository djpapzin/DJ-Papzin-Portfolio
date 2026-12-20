const PROVIDERS = [
  { key: 'GROQ_API_KEY', url: 'https://api.groq.com/openai/v1/chat/completions', models: ['openai/gpt-oss-120b', 'openai/gpt-oss-20b'] },
  { key: 'OPENROUTER_API_KEY', url: 'https://openrouter.ai/api/v1/chat/completions', models: ['openrouter/free', 'liquid/lfm-2.5-2.6b:free', 'google/gemma-4-26b-a4b-it:free'] },
  { key: 'OPENAI_API_KEY', url: 'https://api.openai.com/v1/chat/completions', models: ['gpt-6-luna'] },
];
function jsonResponse(statusCode, data) {
  return { statusCode, headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' }, body: JSON.stringify(data) };
}
function parseConversation(body) {
  let data;
  try { data = JSON.parse(body); } catch { throw new Error('Invalid JSON'); }
  if (!data || typeof data.message !== 'string' || !data.message.trim() || data.message.length > 4000) throw new Error('A message of 1–4000 characters is required');
  const history = Array.isArray(data.history) ? data.history.filter(turn => turn && ['user', 'assistant'].includes(turn.role) && typeof turn.content === 'string').slice(-10).map(turn => ({ role: turn.role, content: turn.content.slice(0, 4000) })) : [];
  return { message: data.message.trim(), history };
}
async function requestReply(prompt, message, history = []) {
  // Groq needs only its key. OpenAI still requires an explicit paid opt-in.
  const available = PROVIDERS.filter(provider => process.env[provider.key] && (
    provider.key !== 'OPENAI_API_KEY' ||
    process.env.CHAT_ALLOW_PAID_PROVIDERS === 'true'
  ));
  const deadline = Date.now() + 20000;
  for (const [index, provider] of available.entries()) {
    const apiKey = process.env[provider.key];
    // Reserve time for each remaining provider, including the free backup.
    const providerDeadline = Date.now() + Math.floor((deadline - Date.now()) / (available.length - index));
    for (const model of provider.models) {
      const remaining = providerDeadline - Date.now();
      if (remaining <= 0) break;
      const modelsRemaining = provider.models.length - provider.models.indexOf(model);
      // A router may need longer to select and warm a model. Use the available
      // budget while reserving at least a short attempt for each fallback.
      const reserved = Math.min(2000, Math.floor(remaining / modelsRemaining)) * (modelsRemaining - 1);
      const attemptTimeout = Math.max(1, Math.min(15000, Math.floor(remaining - reserved)));
      try {
        const response = await fetch(provider.url, {
          method: 'POST', signal: AbortSignal.timeout(attemptTimeout),
          headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json', 'HTTP-Referer': 'https://djpapzin.com', 'X-Title': 'DJ Papzin Assistant' },
          body: JSON.stringify({ model, messages: [{role: 'system', content: prompt}, ...history, { role: 'user', content: message }], temperature: 0.2,
            ...(provider.key === 'GROQ_API_KEY'
              ? { max_completion_tokens: 2048, reasoning_effort: 'medium', include_reasoning: false }
              // GPT-6 Luna is a reasoning model: it takes max_completion_tokens, and
              // OpenAI's GPT-4.x migration guide recommends starting at effort none.
              : provider.key === 'OPENAI_API_KEY'
                ? { max_completion_tokens: 1000, reasoning_effort: 'none' }
                : { max_tokens: 1000 }),
            ...(provider.key === 'OPENROUTER_API_KEY' ? { reasoning: { effort: 'low', exclude: true } } : {}),
          }),
        });
        // Invalid credentials affect the entire provider, not just one model.
        if (response.status === 401) {
          console.warn('Chat provider rejected credentials', {provider: provider.key, status: response.status});
          break;
        }
        const data = await response.json();
        const reply = data.choices?.[0]?.message?.content;
        const replyModel = data.model || model;
        // The free router can select a classifier instead of a chat model.
        // Its labels are not conversational answers; try the next free model.
        if (provider.key === 'OPENROUTER_API_KEY' && /(?:^|[\/_-])(?:guard|safeguard|moderation|content-safety)(?:$|[\/_:-])/i.test(replyModel)) {
          console.warn('Chat provider selected a classification model', {provider: provider.key, model: replyModel});
          continue;
        }
        if (response.ok && typeof reply === 'string' && reply.trim()) {
          console.info('Chat provider replied', {provider: provider.key, model: replyModel});
          return { reply: reply.trim(), model: replyModel, mode: 'ai' };
        }
        const limitSource = data.error?.metadata?.limit_source;
        // Log only the structured reason, never provider messages or credentials.
        const safeLimitSource = typeof limitSource === 'string' && /^[a-z0-9_]{1,80}$/.test(limitSource) ? limitSource : undefined;
        console.warn('Chat provider returned no usable reply', {provider: provider.key, model, status: response.status, finishReason: data.choices?.[0]?.finish_reason, errorCode: data.error?.code, limitSource: safeLimitSource});
        // Switching models cannot fix an account-wide OpenRouter free quota.
        if (response.status === 429 && safeLimitSource?.startsWith('openrouter_free_tier_')) break;
      } catch (error) {
        console.warn('Chat provider request failed', {provider: provider.key, kind: error.name});
      }
    }
  }
  const error = new Error('Chat provider unavailable');
  error.code = available.length ? 'PROVIDER_UNAVAILABLE' : 'CHAT_NOT_CONFIGURED';
  throw error;
}
module.exports = { requestReply, parseConversation, jsonResponse };

import { retryAfterMs } from '../chat-client.mjs';

const unsupportedStatuses = new Set([400, 404, 413, 422]);
const waitStatuses = new Set([429, 503]);
const authStatuses = new Set([401, 403]);

export function createContextSender({ url, authorization, userAgent, timeoutMs, fallbackWaitMs, fetch = globalThis.fetch, clock, log, signal }) {
  let retryAt = 0;
  const logged = new Set();
  const report = { lastSentAt: null, lastError: null, lastErrorAt: null };

  function problem(kind, message) {
    report.lastError = message;
    report.lastErrorAt = new Date(clock.now()).toISOString();
    if (logged.has(kind)) return;
    logged.add(kind);
    log(`context: ${message}`);
  }

  function post(readings) {
    return fetch(url, {
      method: 'POST',
      headers: { Authorization: authorization, 'Content-Type': 'application/json', 'User-Agent': userAgent },
      body: JSON.stringify({ readings }),
      signal: AbortSignal.any([AbortSignal.timeout(timeoutMs), signal]),
    });
  }

  async function send(readings) {
    const delivered = [];
    if (!readings.length || clock.now() < retryAt) return delivered;
    let start = 0;
    let size = readings.length;
    while (start < readings.length && !signal.aborted) {
      const batch = readings.slice(start, start + size);
      let response;
      try { response = await post(batch); }
      catch (error) {
        if (!signal.aborted) problem(`network:${error.name}`, `sending the context readings failed (${error.name}); they are kept and sent again in the next round`);
        break;
      }
      if (waitStatuses.has(response.status)) {
        retryAt = clock.now() + (retryAfterMs(response.headers.get('retry-after'), clock.now) ?? fallbackWaitMs);
        problem(`wait:${response.status}`, `the chat asked to wait before receiving context readings (${response.status})`);
        break;
      }
      if (response.status === 413 && batch.length > 1) {
        size = Math.max(1, Math.floor(batch.length / 2));
        continue;
      }
      if (unsupportedStatuses.has(response.status)) {
        problem(`unsupported:${response.status}`, `the chat does not take these context readings (${response.status}); they are kept and sent again in a later round`);
        break;
      }
      if (authStatuses.has(response.status)) {
        problem(`auth:${response.status}`, `the chat refused the bot credential when receiving context readings (${response.status})`);
        break;
      }
      if (!response.ok) {
        problem(`status:${response.status}`, `the chat answered ${response.status} when receiving context readings; they are kept and sent again in the next round`);
        break;
      }
      const answer = await response.json().catch(() => null);
      const refused = Array.isArray(answer?.rejected) ? answer.rejected : [];
      if (refused.length) log(`context: the chat refused ${refused.length} of ${batch.length} readings (${[...new Set(refused.map((entry) => entry?.field))].join(', ')}); they are not sent again`);
      delivered.push(...batch);
      start += batch.length;
      report.lastSentAt = new Date(clock.now()).toISOString();
      logged.clear();
    }
    return delivered;
  }

  return { send, problem, clearProblems: () => logged.clear(), status: () => ({ ...report }) };
}

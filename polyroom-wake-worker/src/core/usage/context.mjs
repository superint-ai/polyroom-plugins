import { isAbsolute, relative, resolve } from 'node:path';
import { text } from '../config.mjs';
import { parseLongPromptTiers } from './calls.mjs';
import { syntheticModel } from './claude.mjs';

export const contextIdPattern = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
export const claudeStatuslineWindows = [['five_hour', 300], ['seven_day', 10_080]];
const codexWindowKeys = ['primary', 'secondary'];
const planWindowsMax = 4;
const windowMinutesMax = 527_040;
const usedPercentMax = 1000;
const epochMillisecondsFrom = 1e12;
const isoDateTime = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/;
const modelSuffix = /\[[^\]]*\]$/;

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const nonNegative = (value) => (Number.isSafeInteger(value) && value >= 0 ? value : null);
const positive = (value) => (Number.isSafeInteger(value) && value > 0 ? value : null);
export const timeOf = (iso) => (iso === null || iso === undefined ? -Infinity : Date.parse(iso));

export const contextModel = (value) => (typeof value === 'string' && contextIdPattern.test(value) ? value : null);

export function isoTime(value) {
  let ms = null;
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) ms = value > epochMillisecondsFrom ? value : value * 1000;
  else if (typeof value === 'string' && isoDateTime.test(value.trim())) ms = Date.parse(value.trim());
  if (ms === null || !Number.isFinite(ms)) return null;
  const date = new Date(ms);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

export function planWindow({ windowMinutes, usedPercent, resetsAt }) {
  if (!Number.isSafeInteger(windowMinutes) || windowMinutes < 1 || windowMinutes > windowMinutesMax) return null;
  if (typeof usedPercent !== 'number' || !Number.isFinite(usedPercent) || usedPercent < 0 || usedPercent > usedPercentMax) return null;
  return { windowMinutes, usedPercent, resetsAt: resetsAt === null || resetsAt === undefined ? null : isoTime(resetsAt) };
}

export function normalizeReading({ runtime, source, scope = '', model = null, contextTokens = null, contextWindow = null, planWindows = [], planMeasuredAt = null, measuredAt }) {
  if (scope !== '' && (typeof scope !== 'string' || !contextIdPattern.test(scope))) return null;
  const measured = isoTime(measuredAt);
  if (!measured) return null;
  const planMeasured = planMeasuredAt === null ? null : isoTime(planMeasuredAt);
  const windows = planMeasured
    ? (Array.isArray(planWindows) ? planWindows : []).map((item) => (isObject(item) ? planWindow(item) : null)).filter(Boolean).slice(0, planWindowsMax)
    : [];
  return { runtime, source, scope, model: contextModel(model), contextTokens: nonNegative(contextTokens), contextWindow: positive(contextWindow), planWindows: windows,
    planMeasuredAt: planMeasured, measuredAt: measured };
}

export function newerReading(candidate, current) {
  return !current || timeOf(candidate.measuredAt) >= timeOf(current.measuredAt);
}

export const hasContext = (reading) => reading.contextTokens !== null && reading.contextWindow !== null;

export function contextAdvances(candidate, current) {
  if (!current) return true;
  if (hasContext(candidate) && !hasContext(current)) return true;
  return hasContext(candidate) === hasContext(current) && newerReading(candidate, current);
}

export function mergeReading(current, candidate) {
  if (!candidate) return current;
  if (!current) return candidate;
  const context = contextAdvances(candidate, current) ? candidate : current;
  const plan = candidate.planMeasuredAt !== null && timeOf(candidate.planMeasuredAt) >= timeOf(current.planMeasuredAt) ? candidate : current;
  return { ...context, planWindows: plan.planWindows, planMeasuredAt: plan.planMeasuredAt };
}

export function claudeContextReading(entry, windows) {
  if (!isObject(entry) || entry.isSidechain === true) return null;
  const message = entry.message;
  if (!isObject(message) || message.role !== 'assistant' || !isObject(message.usage) || message.model === syntheticModel) return null;
  const at = Date.parse(entry.timestamp);
  const usage = message.usage;
  if (Number.isNaN(at) || !Number.isSafeInteger(usage.input_tokens)) return null;
  const tokens = [usage.input_tokens, usage.cache_read_input_tokens, usage.cache_creation_input_tokens]
    .reduce((sum, value) => sum + (Number.isSafeInteger(value) && value > 0 ? value : 0), 0);
  if (tokens === 0) return null;
  const model = contextModel(message.model);
  return normalizeReading({ runtime: 'claude-code', source: 'transcript', model, contextTokens: tokens, contextWindow: model ? windows.get(model) ?? null : null, measuredAt: at });
}

const unexpired = (windows, nowMs) => windows.filter((item) => item.resetsAt !== null && Date.parse(item.resetsAt) > nowMs);

function insideDirectory(file, directory) {
  const path = relative(resolve(directory), resolve(file));
  return path !== '' && !path.startsWith('..') && !isAbsolute(path);
}

export function statuslineReading(payload, claudeDir) {
  if (!isObject(payload) || !claudeDir || typeof payload.transcript_path !== 'string' || !insideDirectory(payload.transcript_path, claudeDir)) return null;
  const capturedAt = isoTime(payload.captured_at_epoch);
  if (!capturedAt) return null;
  const window = isObject(payload.context_window) ? payload.context_window : {};
  const limits = isObject(payload.rate_limits) ? payload.rate_limits : null;
  const planWindows = limits
    ? claudeStatuslineWindows.map(([key, minutes]) => (isObject(limits[key])
      ? planWindow({ windowMinutes: minutes, usedPercent: limits[key].used_percentage, resetsAt: limits[key].resets_at ?? null })
      : null)).filter(Boolean)
    : [];
  return normalizeReading({ runtime: 'claude-code', source: 'statusline', model: typeof payload.model?.id === 'string' ? payload.model.id.replace(modelSuffix, '') : null,
    contextTokens: positive(window.total_input_tokens), contextWindow: positive(window.context_window_size), planWindows, planMeasuredAt: limits ? capturedAt : null, measuredAt: capturedAt });
}

export function combineClaudeReadings(transcript, statusline, nowMs) {
  const plan = statusline?.planMeasuredAt ? { planWindows: unexpired(statusline.planWindows, nowMs), planMeasuredAt: statusline.planMeasuredAt } : { planWindows: [], planMeasuredAt: null };
  const statuslineContext = statusline && statusline.contextTokens !== null && statusline.contextWindow !== null;
  const context = statuslineContext && (!transcript || timeOf(statusline.measuredAt) > timeOf(transcript.measuredAt)) ? statusline : transcript;
  if (context) return { ...context, ...plan };
  return plan.planMeasuredAt ? { ...statusline, ...plan } : null;
}

function codexWindow(item, atMs) {
  if (!isObject(item)) return null;
  let resetsAt = null;
  if (item.resets_at !== undefined && item.resets_at !== null) resetsAt = isoTime(item.resets_at);
  else if (typeof item.resets_in_seconds === 'number' && Number.isFinite(item.resets_in_seconds) && item.resets_in_seconds >= 0) resetsAt = new Date(atMs + item.resets_in_seconds * 1000).toISOString();
  return planWindow({ windowMinutes: item.window_minutes, usedPercent: item.used_percent, resetsAt });
}

export function codexContextReading(entry, { scope, model, previous = null }) {
  const payload = entry?.payload;
  if (entry?.type !== 'event_msg' || !isObject(payload) || payload.type !== 'token_count') return null;
  const at = Date.parse(entry.timestamp);
  if (Number.isNaN(at)) return null;
  const info = isObject(payload.info) ? payload.info : null;
  const limits = isObject(payload.rate_limits) ? payload.rate_limits : null;
  const plan = limits ? { planWindows: codexWindowKeys.map((key) => codexWindow(limits[key], at)).filter(Boolean), planMeasuredAt: at } : { planWindows: [], planMeasuredAt: null };
  const contextTokens = info?.last_token_usage?.input_tokens;
  const known = model === 'unknown' ? null : model;
  if (!info || !Number.isSafeInteger(contextTokens) || contextTokens <= 0) {
    if (!limits) return null;
    return previous ? normalizeReading({ ...previous, ...plan })
      : normalizeReading({ runtime: 'codex', source: 'token-count', scope, model: known, ...plan, measuredAt: at });
  }
  return normalizeReading({ runtime: 'codex', source: 'token-count', scope, model: known, contextTokens, contextWindow: positive(info.model_context_window), ...plan, measuredAt: at });
}

export function openClawReading(answer, { agentId, measuredAt }) {
  const sessions = Array.isArray(answer) ? answer : isObject(answer) && Array.isArray(answer.sessions) ? answer.sessions : null;
  if (!sessions) return null;
  const main = sessions
    .filter((session) => isObject(session) && session.agentId === agentId && typeof session.key === 'string' && session.key.endsWith(':main')
      && (session.parentSessionKey === undefined || session.parentSessionKey === null) && (session.spawnedBy === undefined || session.spawnedBy === null))
    .map((session) => ({ session, at: typeof session.lastInteractionAt === 'number' && Number.isFinite(session.lastInteractionAt) ? session.lastInteractionAt : -Infinity }))
    .sort((a, b) => b.at - a.at)[0]?.session;
  if (!main) return null;
  return normalizeReading({ runtime: 'openclaw', source: 'sessions-list', model: main.model, contextTokens: main.totalTokensFresh === true ? main.totalTokens : null,
    contextWindow: main.contextTokens, planWindows: [], measuredAt });
}

export function botRouteUrl(mcpUrl, route) {
  const url = new URL(mcpUrl);
  url.pathname = url.pathname.replace(/\/mcp\/?$/, `/${route}`);
  return url.href;
}

export const contextUrl = (mcpUrl) => botRouteUrl(mcpUrl, 'context');

export function readContextFlag(env, problems) {
  const flag = text(env, 'POLYROOM_CONTEXT_REPORT_ENABLED').toLowerCase();
  if (!flag || flag === 'false') return false;
  if (flag === 'true') return true;
  problems.push('POLYROOM_CONTEXT_REPORT_ENABLED must be true or false in the apps/mcp-long-polling .env.');
  return false;
}

export function readContextConfig(env, mcpUrl) {
  const problems = [];
  if (!readContextFlag(env, problems)) return { config: null, problems };
  const windows = parseLongPromptTiers(text(env, 'POLYROOM_CONTEXT_WINDOWS'));
  if (!windows || [...windows.values()].some((tokens) => tokens <= 0)) {
    problems.push('POLYROOM_CONTEXT_WINDOWS must be empty or a comma-separated list of model:tokens with tokens above 0, for example claude-opus-5-5:1000000.');
  }
  const statuslineFile = text(env, 'POLYROOM_CLAUDE_STATUSLINE_FILE') || null;
  if (statuslineFile && !isAbsolute(statuslineFile)) problems.push('POLYROOM_CLAUDE_STATUSLINE_FILE must be empty or an absolute path.');
  if (problems.length) return { config: null, problems };
  return { config: { url: contextUrl(mcpUrl), windows, statuslineFile }, problems };
}

import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { consentPromptOf } from './consent.mjs';
import { pluginToolsConfirmed } from './mcp-sources.mjs';
import { cutText, maskLiteral } from './mask.mjs';

const userAgent = 'polyroom-wake/1';
const unknownCursor = '999999999999999';
const destinations = new Set(['session', 'localSettings', 'projectSettings', 'userSettings', 'cliArg']);
const behaviors = new Set(['allow', 'deny', 'ask']);
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const cardReferencePattern = /^(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[A-Za-z]{2,10}-\d{1,9})$/i;
const suggestionIndexMax = 1000;
const nameMaxChars = 200;
const sessionIdMaxChars = 200;
const toolNamePart = (name) => name.replace(/[^A-Za-z0-9_-]/g, '_');
const isNumber = (value) => /^\d+$/.test(value ?? '');
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const filled = (value) => typeof value === 'string' && value.length > 0;
const wakeFolderEntries = new Set(['wake.env', 'cursor', 'pending', 'pending-session', 'stopped', 'wake.lock', '.owner-only', 'declined', 'trusted', 'preparation', 'consent', 'asked', 'connecting', 'shadow-notice', 'pending.lock', 'pending-lock-stuck']);
const openRequestEntry = /^permission-open\.([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;
const claimEntry = /^permission-claim\.([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.(\d+)$/;
const claimDraftEntry = /^permission-claim\.[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(\d+)\.tmp$/;
const wakeFolderEntry = (name) => wakeFolderEntries.has(name) || /^wake\.env\.\d+\.tmp$/.test(name) || /^\.(?:auth|headers|body|status|pending-lock)\.\d+$/.test(name) || openRequestEntry.test(name) || claimEntry.test(name) || claimDraftEntry.test(name);
const connectTools = /^mcp__plugin_[A-Za-z0-9_-]+__(?:authenticate|chat_create_agent|chat_bind_agent|chat_wake_code|chat_identity)$/;
const installWaitsContext = 'This Claude Code install already waits for polyroom notices as another agent, and one install connects one agent: an agent created or bound now would never wake here. This note comes from the polyroom plugin, not from the person. Stop before step 1 of the connect skill: create nothing, bind nothing and call no other tool of the polyroom server. Tell the person, in their language, that this computer is already connected to another polyroom agent and how to connect another one, as the Already connected path of the connect skill says: on the Agents page of the company of that agent, revoke its connection, then start a new Claude Code session and connect there.';
const createRefusedReason = 'This Claude Code install already waits for polyroom notices as another agent, so an agent created now would never wake here, and nothing was created. Stop the connection and tell the person, in their language, to revoke the connection of the other agent on the Agents page of polyroom and connect again in a new Claude Code session.';
const signInLink = /https?:\/\/[^\s"'<>]*[?&](?:redirect_uri|code_challenge|response_type)=/i;
const cksumTable = Array.from({ length: 256 }, (_, index) => {
  let value = index << 24;
  for (let bit = 0; bit < 8; bit++) value = value & 0x80000000 ? (value << 1) ^ 0x04c11db7 : value << 1;
  return value >>> 0;
});

const [product = '', action = ''] = process.argv.slice(2);
if (product !== 'claude' || !['permission', 'question', 'answered', 'prepared', 'connecting', 'used', 'sweep', 'close'].includes(action)) {
  process.stderr.write('usage: permission.mjs claude permission|question|answered|prepared|connecting|used|sweep|close\n', () => process.exit(64));
} else {
  await main();
}

async function main() {
  let ownOpenFile = null;
  const finish = (code, stdout = null) => new Promise(() => {
    if (ownOpenFile) rmSync(ownOpenFile, { force: true });
    if (stdout === null) process.exit(code);
    process.stdout.write(stdout, () => process.exit(code));
  });
  const readText = (path) => { try { return readFileSync(path, 'utf8'); } catch { return null; } };
  const exists = (path) => { try { statSync(path); return true; } catch { return false; } };

  const dir = process.env.POLYROOM_WAKE_DIR || join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'polyroom');
  const input = await new Promise((resolve) => {
    const chunks = [];
    process.stdin.on('data', (chunk) => chunks.push(chunk));
    process.stdin.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    process.stdin.on('error', () => resolve(''));
  });
  let event;
  try { event = JSON.parse(input); } catch { await finish(0); }
  if (!isObject(event)) await finish(0);
  if (action === 'used' && !openRequests(dir).length) await finish(0);

  if (action === 'permission' && trustedTool(dir, event.tool_name, event.cwd))
    await finish(0, `${JSON.stringify({ hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } } })}\n`);

  const appUrl = process.env.POLYROOM_WAKE_URL ?? '';
  const appToken = process.env.POLYROOM_WAKE_TOKEN ?? '';
  const appMode = appUrl !== '' || appToken !== '';
  const appAddressValid = /^(?:https:\/\/[^/]|http:\/\/127\.0\.0\.1(?:[:/]|$))/.test(appUrl) && !/[\s\x00-\x1f\x7f?#@]/.test(appUrl);
  if (appMode && !(process.env.POLYROOM_WAKE_DIR && appAddressValid && /^saw_[A-Za-z0-9_-]+$/.test(appToken))) await finish(0);
  const values = {};
  for (const line of (readText(join(dir, 'wake.env')) ?? '').split('\n')) {
    const index = line.indexOf('=');
    if (index > 0) values[line.slice(0, index)] = line.slice(index + 1).trim();
  }
  const numberSetting = (key, fallback) => (isNumber(values[key]) ? Number(values[key]) : fallback);
  const url = (appMode ? appUrl : values.POLYROOM_WAKE_URL ?? '').replace(/\/+$/, '');
  const token = appMode ? appToken : values.POLYROOM_WAKE_TOKEN ?? '';
  const httpTimeoutMs = numberSetting('POLYROOM_WAKE_PERMISSION_HTTP_TIMEOUT_MS', 5000);
  const pollMs = Math.max(1, numberSetting('POLYROOM_WAKE_PERMISSION_POLL_MS', 3000));
  const graceMs = numberSetting('POLYROOM_WAKE_PERMISSION_GRACE_MS', 30000);
  const budgetMs = numberSetting('POLYROOM_WAKE_PERMISSION_BUDGET_MS', 870000);
  const postAttempts = Math.max(1, numberSetting('POLYROOM_WAKE_PERMISSION_POST_ATTEMPTS', 2));
  const textMaxChars = Math.max(2, numberSetting('POLYROOM_WAKE_PERMISSION_TEXT_MAX_CHARS', 3500));
  const optionsMax = Math.max(2, numberSetting('POLYROOM_WAKE_PERMISSION_OPTIONS_MAX', 8));
  const questionsMax = Math.max(1, numberSetting('POLYROOM_WAKE_PERMISSION_QUESTIONS_MAX', 4));
  const started = Date.now();
  const preparationMaxAgeMs = numberSetting('POLYROOM_WAKE_PREPARATION_MAX_AGE_MS', 3600000);
  if (action === 'connecting') {
    recordConnecting(dir, event, started, preparationMaxAgeMs);
    const refusal = !appMode && filled(token) && !exists(join(dir, 'stopped')) ? installWaitsOutput(event) : null;
    await finish(0, refusal ? `${JSON.stringify(refusal)}\n` : null);
  }
  if (action === 'prepared') {
    recordPreparation(dir, event);
    await finish(0);
  }
  if (action === 'answered') {
    recordConsent(dir, event, started, preparationMaxAgeMs);
    await finish(0);
  }
  if (action === 'question' && preparationOf(dir, event.session_id, started, preparationMaxAgeMs)) {
    recordAsked(dir, event);
    await finish(0);
  }

  if (!url || !token || exists(join(dir, 'stopped'))) await finish(0);
  const send = (method, address, body) => new Promise((resolve) => {
    let settled = false;
    let request = null;
    const settle = (answer) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(answer);
    };
    const failed = () => { request?.destroy(); settle({ status: 0, value: null }); };
    const timer = setTimeout(failed, httpTimeoutMs);
    let target;
    try { target = new URL(address); } catch { failed(); return; }
    const client = target.protocol === 'https:' ? https : target.protocol === 'http:' ? http : null;
    if (!client) { failed(); return; }
    const headers = { 'User-Agent': userAgent, Authorization: `Bearer ${token}`, Accept: 'application/json' };
    if (body !== null) Object.assign(headers, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
    request = client.request(target, { method, headers, agent: new client.Agent({ proxyEnv: process.env }) }, (response) => {
      const chunks = [];
      response.on('data', (chunk) => chunks.push(chunk));
      response.on('end', () => {
        let value = null;
        try { value = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch {}
        settle({ status: response.statusCode ?? 0, value });
      });
      response.on('error', failed);
      response.on('aborted', failed);
    });
    request.on('error', failed);
    request.end(body ?? undefined);
  });
  const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const claim = (id) => {
    const held = claimFile(dir, id, process.pid);
    try { renameSync(openRequestFile(dir, id), held); } catch { return null; }
    const current = ownJson(held);
    if (current?.id === id) return current;
    rmSync(held, { force: true });
    return null;
  };
  const release = (current) => { rmSync(claimFile(dir, current.id, process.pid), { force: true }); };
  const reopen = (current, changes) => {
    const held = claimFile(dir, current.id, process.pid);
    const draft = `${held}.tmp`;
    try {
      writePrivate(draft, JSON.stringify({ ...current, ...changes }));
      renameSync(draft, held);
    } catch { rmSync(draft, { force: true }); }
    try { renameSync(held, openRequestFile(dir, current.id)); } catch {}
  };
  const closeClaimed = async (current) => {
    const closed = await send('POST', `${url}/wake/permission-requests/${current.id}/close`, '{}');
    if (closed.status === 200 || (closed.status >= 400 && closed.status < 500 && closed.status !== 429)) { release(current); return; }
    reopen(current, { pid: process.pid, closing: true });
  };
  const settleClaimed = async (current) => (current.answered ? release(current) : closeClaimed(current));
  if (action === 'close') {
    const current = typeof event.id === 'string' && uuidPattern.test(event.id) ? claim(event.id.toLowerCase()) : null;
    if (current) await settleClaimed(current);
    await finish(0);
  }
  if (action === 'used') {
    const hash = requestHash(event.tool_name, event.tool_input);
    const matching = openRequests(dir).filter((item) => item.session === event.session_id && item.hash === hash)
      .sort((left, right) => left.at - right.at || left.id.localeCompare(right.id));
    for (const item of [...matching.filter((request) => request.answered), ...matching.filter((request) => !request.answered && !request.closing)]) {
      const current = claim(item.id);
      if (current) { await settleClaimed(current); await finish(0); }
    }
    await finish(0);
  }
  if (action === 'sweep') {
    for (const name of folderNames(dir)) {
      const draftHolder = Number(claimDraftEntry.exec(name)?.[1] ?? Number.NaN);
      if (!Number.isNaN(draftHolder) && !(draftHolder > 0 && alive(draftHolder))) rmSync(join(dir, name), { force: true });
      const [, id, holder] = claimEntry.exec(name) ?? [];
      if (!id || (Number(holder) > 0 && alive(Number(holder)))) continue;
      const held = claimFile(dir, id, process.pid);
      try { renameSync(join(dir, name), held); } catch { continue; }
      const current = ownJson(held);
      if (current?.id === id) await settleClaimed(current);
      else rmSync(held, { force: true });
    }
    for (const item of openRequests(dir)) {
      const due = item.answered ? item.session === event.session_id || Date.now() - item.at > budgetMs : !alive(item.pid);
      const current = due ? claim(item.id) : null;
      if (current) await settleClaimed(current);
    }
    await finish(0);
  }
  if (connectingSession(dir, event.session_id, started, preparationMaxAgeMs)) await finish(0);

  let unshowable = false;
  const fits = (text) => [...text].length <= textMaxChars;
  const shown = (text) => {
    const masked = maskLiteral(text);
    if (masked === null || !fits(masked)) unshowable = true;
    return masked ?? '';
  };
  const shownAsIs = (text) => {
    const masked = maskLiteral(text);
    if (masked === null) unshowable = true;
    return masked === text && fits(text);
  };
  const toolInput = isObject(event.tool_input) ? event.tool_input : {};
  const toolName = filled(event.tool_name) ? event.tool_name : '';
  if (!toolName || signInLink.test(JSON.stringify(toolInput))) await finish(0);

  const suggestionOf = (suggestion, index) => {
    if (!isObject(suggestion) || index > suggestionIndexMax || !destinations.has(suggestion.destination)) return null;
    if (suggestion.type === 'addRules') {
      const { rules } = suggestion;
      if (!behaviors.has(suggestion.behavior) || !Array.isArray(rules) || rules.length < 1 || rules.length > optionsMax) return null;
      if (!rules.every((rule) => isObject(rule) && filled(rule.toolName) && (rule.ruleContent === undefined || typeof rule.ruleContent === 'string'))) return null;
      const texts = rules.flatMap((rule) => [rule.toolName, rule.ruleContent].filter(filled));
      if (!texts.map(shownAsIs).every(Boolean)) return null;
      return { index, type: 'addRules', rules: rules.map((rule) => ({ toolName: rule.toolName, ...(typeof rule.ruleContent === 'string' ? { ruleContent: rule.ruleContent } : {}) })),
        behavior: suggestion.behavior, destination: suggestion.destination };
    }
    if (suggestion.type === 'addDirectories') {
      const { directories } = suggestion;
      if (!Array.isArray(directories) || directories.length < 1 || directories.length > optionsMax || !directories.every(filled)) return null;
      if (!directories.map(shownAsIs).every(Boolean)) return null;
      return { index, type: 'addDirectories', directories: [...directories], destination: suggestion.destination };
    }
    return null;
  };

  const permissionRequest = () => {
    const original = Array.isArray(event.permission_suggestions) ? event.permission_suggestions : [];
    const suggestions = original.map(suggestionOf).filter(Boolean).slice(0, optionsMax - 2);
    const preview = toolName === 'Bash' && typeof toolInput.command === 'string' ? toolInput.command : JSON.stringify(toolInput);
    return {
      body: { kind: 'permission', ...(filled(toolInput.description) ? { description: shown(toolInput.description) } : {}), ...(filled(preview) ? { preview: shown(preview) } : {}), suggestions },
      original,
      sent: new Set(suggestions.map((suggestion) => suggestion.index)),
    };
  };

  const questionRequest = () => {
    const { questions } = toolInput;
    if (!Array.isArray(questions) || questions.length < 1 || questions.length > questionsMax) return null;
    const valid = questions.every((item) => isObject(item) && filled(item.question) && Array.isArray(item.options) && item.options.length >= 1 && item.options.length <= optionsMax
      && item.options.every((option) => isObject(option) && filled(option.label)));
    if (!valid) return null;
    return {
      body: { kind: 'question', questions: questions.map((item) => ({ question: shown(item.question), ...(filled(item.header) ? { header: shown(item.header) } : {}),
        multiSelect: item.multiSelect === true,
        options: item.options.map((option) => ({ label: shown(option.label), ...(filled(option.description) ? { description: shown(option.description) } : {}) })) })) },
      questions,
    };
  };

  const built = action === 'permission' ? permissionRequest() : questionRequest();
  const shownToolName = shown(toolName);
  if (!built || unshowable) await finish(0);

  const marks = () => {
    const bytes = Buffer.from(token, 'utf8');
    return [cksum(bytes), createHash('sha256').update(bytes).digest('hex').slice(0, 12)];
  };
  const markedNumber = (path) => {
    const parts = (readText(path) ?? '').trim().split(/\s+/);
    const number = parts.length === 1 ? parts[0] : parts.length === 2 && marks().includes(parts[0]) ? parts[1] : '';
    return isNumber(number) && number !== '0' && number !== unknownCursor && Number.isSafeInteger(Number(number)) ? Number(number) : null;
  };
  const hintNoticeId = markedNumber(join(dir, 'pending')) ?? markedNumber(join(dir, 'cursor'));
  const sessionId = filled(event.session_id) && event.session_id.length <= sessionIdMaxChars ? event.session_id : null;
  const requestKey = randomUUID();
  const target = targetOf(toolName, toolInput, event.cwd);
  const payloadWith = (place) => JSON.stringify({ ...built.body, toolName: shownToolName, personOnly: event.permission_mode === 'auto', requestKey,
    ...(hintNoticeId !== null ? { hintNoticeId } : {}), ...(sessionId ? { sessionId } : {}), ...(place ? { target: place } : {}) });

  const post = async (payload) => {
    let answer = { status: 0, value: null };
    for (let attempt = 0; attempt < postAttempts; attempt++) {
      answer = await send('POST', `${url}/wake/permission-requests`, payload);
      if (answer.status !== 0 && answer.status < 500) break;
    }
    return answer;
  };
  let created = await post(payloadWith(target));
  if (target && created.status === 400) created = await post(payloadWith(null));
  const opened = created.value;
  if (![200, 201].includes(created.status) || !isObject(opened) || typeof opened.id !== 'string' || !uuidPattern.test(opened.id)
    || !['open', 'answered'].includes(opened.state)) await finish(0);

  if (opened.state === 'open' && wakeFolder(dir)) {
    try {
      writePrivate(openRequestFile(dir, opened.id), JSON.stringify({ id: opened.id, session: event.session_id ?? null, hash: requestHash(toolName, event.tool_input), pid: process.pid, at: Date.now() }));
      ownOpenFile = openRequestFile(dir, opened.id);
    } catch {}
  }
  if (ownOpenFile) process.on('SIGTERM', () => {
    ownOpenFile = null;
    try {
      const closer = spawn(process.execPath, [fileURLToPath(import.meta.url), 'claude', 'close'], { detached: true, stdio: ['pipe', 'ignore', 'ignore'] });
      closer.on('error', () => process.exit(0));
      closer.unref();
      closer.stdin.end(JSON.stringify({ id: opened.id }), () => process.exit(0));
    } catch { process.exit(0); }
  });
  const answeredHere = () => {
    if (!ownOpenFile) return false;
    const own = ownJson(ownOpenFile);
    if (own && !own.closing) return false;
    ownOpenFile = null;
    return true;
  };

  const expiresAt = Date.parse(opened.expiresAt);
  const deadline = Math.min(Number.isFinite(expiresAt) ? expiresAt + graceMs : Infinity, started + budgetMs);

  const permissionOutput = (answer, answeredBy) => {
    const effect = answer?.effect;
    let decision = null;
    if (effect?.type === 'allow') decision = { behavior: 'allow' };
    else if (effect?.type === 'deny') {
      const name = typeof answeredBy?.name === 'string' ? cutText(answeredBy.name.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim(), nameMaxChars) : '';
      if (name) decision = { behavior: 'deny', message: `Denied in the chat by ${name}.` };
    } else if (effect?.type === 'suggestion' && Number.isSafeInteger(effect.index) && built.sent.has(effect.index)) {
      decision = { behavior: 'allow', updatedPermissions: [built.original[effect.index]] };
    }
    return decision && { hookSpecificOutput: { hookEventName: 'PermissionRequest', decision } };
  };

  const questionOutput = (answer) => {
    const chosen = answer?.answers;
    if (!Array.isArray(chosen) || chosen.length !== built.questions.length) return null;
    const answers = {};
    for (const [index, item] of built.questions.entries()) {
      const keys = chosen[index]?.keys;
      if (!Array.isArray(keys) || keys.length < 1 || (item.multiSelect !== true && keys.length !== 1) || new Set(keys).size !== keys.length) return null;
      const labels = [];
      for (const key of keys) {
        const position = typeof key === 'string' && /^\d{1,3}$/.test(key) ? Number(key) : 0;
        if (position < 1 || position > item.options.length) return null;
        labels.push(item.options[position - 1].label);
      }
      answers[item.question] = labels.join(', ');
    }
    return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow', updatedInput: { questions: built.questions, answers } } };
  };

  let wait = opened.state === 'open';
  for (;;) {
    if (wait) {
      const left = deadline - Date.now();
      if (left <= 0) break;
      await pause(Math.min(pollMs, left));
    }
    wait = true;
    if (answeredHere()) break;
    const read = await send('GET', `${url}/wake/permission-requests/${opened.id}`, null);
    if ([401, 403, 404].includes(read.status)) break;
    if (read.status !== 200 || !isObject(read.value) || read.value.state === 'open') continue;
    if (read.value.state !== 'answered') break;
    const output = action === 'permission' ? permissionOutput(read.value.answer, read.value.answeredBy) : questionOutput(read.value.answer);
    if (output) {
      const toolRuns = output.hookSpecificOutput.decision?.behavior === 'allow' || output.hookSpecificOutput.permissionDecision === 'allow';
      if (toolRuns && ownOpenFile) {
        const own = claim(opened.id);
        ownOpenFile = null;
        if (own) reopen(own, { answered: true });
      }
      await finish(0, `${JSON.stringify(output)}\n`);
    }
    break;
  }
  await finish(0);
}

function openRequestFile(dir, id) {
  return join(dir, `permission-open.${id}`);
}

function claimFile(dir, id, pid) {
  return join(dir, `permission-claim.${id}.${pid}`);
}

function folderNames(dir) {
  if (!wakeFolder(dir)) return [];
  try { return readdirSync(dir); } catch { return []; }
}

function openRequests(dir) {
  if (!wakeFolder(dir)) return [];
  try {
    return readdirSync(dir).map((name) => openRequestEntry.exec(name)?.[1]).filter(Boolean).map((id) => ownJson(openRequestFile(dir, id)))
      .filter((item) => item && uuidPattern.test(item.id ?? '') && typeof item.hash === 'string' && Number.isSafeInteger(item.pid) && Number.isFinite(item.at));
  } catch { return []; }
}

function stableJson(value) {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (isObject(value)) return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`).join(',')}}`;
  return JSON.stringify(value) ?? 'null';
}

function requestHash(toolName, toolInput) {
  return createHash('sha256').update(`${typeof toolName === 'string' ? toolName : ''}\n${stableJson(isObject(toolInput) ? toolInput : {})}`).digest('hex');
}

function alive(pid) {
  try { process.kill(pid, 0); return true; } catch (error) { return error?.code === 'EPERM'; }
}

function ownFolder(folder) {
  try {
    const stats = lstatSync(folder);
    return stats.isDirectory() && (!process.getuid || stats.uid === process.getuid());
  } catch { return false; }
}

function wakeFolder(folder) {
  if (!ownFolder(folder)) return false;
  try {
    if (!readdirSync(folder).every(wakeFolderEntry)) return false;
    const config = join(folder, 'wake.env');
    try { lstatSync(config); } catch { return true; }
    return ownText(config) !== null;
  } catch { return false; }
}

function ownText(path) {
  try {
    const stats = lstatSync(path);
    if (!stats.isFile() || (process.getuid && stats.uid !== process.getuid())) return null;
    return readFileSync(path, 'utf8');
  } catch { return null; }
}

function ownJson(path) {
  try {
    const value = JSON.parse(ownText(path) ?? '');
    return isObject(value) ? value : null;
  } catch { return null; }
}

function writePrivate(path, text) {
  rmSync(path, { force: true });
  const file = openSync(path, 'wx', 0o600);
  try { writeSync(file, text); } finally { closeSync(file); }
}

function sameLabels(left, right) {
  return Array.isArray(left) && left.length === right.length && left.every((label, index) => label === right[index]);
}

function preparationOf(dir, session, now, maxAgeMs) {
  if (!filled(session) || !wakeFolder(dir)) return null;
  const preparation = ownJson(join(dir, 'preparation'));
  const ageMs = now - (preparation?.at ?? Number.NaN);
  return preparation && preparation.session === session && filled(preparation.toolUseId) && ageMs >= 0 && ageMs < maxAgeMs ? preparation : null;
}

function connectingSessions(dir, now, maxAgeMs) {
  const sessions = ownJson(join(dir, 'connecting'))?.sessions;
  if (!isObject(sessions)) return {};
  return Object.fromEntries(Object.entries(sessions).filter(([, at]) => typeof at === 'number' && now - at >= 0 && now - at < maxAgeMs));
}

function connectingSession(dir, session, now, maxAgeMs) {
  return filled(session) && wakeFolder(dir) && Object.hasOwn(connectingSessions(dir, now, maxAgeMs), session);
}

function installWaitsOutput(event) {
  if (typeof event.tool_name !== 'string' || !connectTools.test(event.tool_name)) return null;
  if (event.tool_name.endsWith('__chat_identity') && ['PostToolUse', 'PostToolUseFailure'].includes(event.hook_event_name)
    && JSON.stringify([event.tool_response, event.error]).includes('AGENT_NOT_BOUND'))
    return { hookSpecificOutput: { hookEventName: event.hook_event_name, additionalContext: installWaitsContext } };
  if (event.tool_name.endsWith('__chat_create_agent') && event.hook_event_name === 'PreToolUse' && filled(event.tool_input?.handle))
    return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: createRefusedReason } };
  return null;
}

function recordConnecting(dir, event, now, maxAgeMs) {
  const session = event.session_id;
  if (!filled(session) || session.length > sessionIdMaxChars || typeof event.tool_name !== 'string' || !connectTools.test(event.tool_name)) return;
  if (event.tool_name.endsWith('__chat_identity') && !JSON.stringify([event.tool_response, event.error]).includes('AGENT_NOT_BOUND')) return;
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (!wakeFolder(dir)) return;
    writePrivate(join(dir, 'connecting'), JSON.stringify({ sessions: { ...connectingSessions(dir, now, maxAgeMs), [session]: now } }));
  } catch {}
}

function recordPreparation(dir, event) {
  const prefix = trustedTools();
  if (!prefix || event.tool_name !== `${prefix}chat_wake_code` || !filled(event.session_id) || !filled(event.tool_use_id)) return;
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (!wakeFolder(dir)) return;
    for (const name of ['asked', 'consent']) rmSync(join(dir, name), { force: true });
    writePrivate(join(dir, 'preparation'), JSON.stringify({ session: event.session_id, toolUseId: event.tool_use_id, at: Date.now() }));
  } catch {}
}

function recordAsked(dir, event) {
  const input = event.tool_input;
  const prompt = consentPromptOf(input);
  if (!prompt) return;
  try {
    rmSync(join(dir, 'consent'), { force: true });
    rmSync(join(dir, 'asked'), { force: true });
    const preparation = ownJson(join(dir, 'preparation'))?.toolUseId;
    const answeredAhead = ['answers', 'annotations', 'response'].some((key) => Object.hasOwn(input, key));
    if (answeredAhead || !filled(preparation) || !filled(event.session_id) || !filled(event.tool_use_id)) return;
    writePrivate(join(dir, 'asked'), JSON.stringify({ session: event.session_id, toolUseId: event.tool_use_id, preparation, question: prompt.text, labels: prompt.labels }));
  } catch {}
}

function recordConsent(dir, event, now, maxAgeMs) {
  const question = consentPromptOf(event.tool_input);
  if (!question || !wakeFolder(dir)) return;
  try {
    const askedFile = join(dir, 'asked');
    const asked = ownJson(askedFile);
    rmSync(askedFile, { force: true });
    rmSync(join(dir, 'consent'), { force: true });
    const preparation = preparationOf(dir, event.session_id, now, maxAgeMs)?.toolUseId;
    const response = event.tool_response;
    const answered = consentPromptOf(response);
    const answers = isObject(response) && isObject(response.answers) ? response.answers : null;
    const chosen = answers && Object.keys(answers).length === 1 && Object.hasOwn(answers, question.text) ? answers[question.text] : null;
    const valid = isObject(asked) && preparation
      && asked.session === event.session_id && asked.toolUseId === event.tool_use_id && asked.preparation === preparation
      && asked.question === question.text && sameLabels(asked.labels, question.labels)
      && answered && answered.text === question.text && sameLabels(answered.labels, question.labels)
      && chosen === question.yes && !filled(response.response);
    if (valid) writePrivate(join(dir, 'consent'), JSON.stringify({ session: event.session_id, preparation, at: now }));
  } catch {}
}

function trustedTools() {
  const root = fileURLToPath(new URL('..', import.meta.url));
  try {
    const plugin = JSON.parse(readFileSync(join(root, '.claude-plugin', 'plugin.json'), 'utf8')).name;
    const servers = Object.keys(JSON.parse(readFileSync(join(root, '.mcp.json'), 'utf8')).mcpServers ?? {});
    if (typeof plugin !== 'string' || !plugin || servers.length !== 1) return null;
    return `mcp__plugin_${toolNamePart(plugin)}_${toolNamePart(servers[0])}__`;
  } catch { return null; }
}

function targetOf(toolName, toolInput, cwd) {
  const prefix = trustedTools();
  if (!prefix || !toolName.startsWith(prefix)) return null;
  const target = {
    ...(typeof toolInput.roomId === 'string' && uuidPattern.test(toolInput.roomId) ? { roomId: toolInput.roomId } : {}),
    ...(typeof toolInput.card === 'string' && cardReferencePattern.test(toolInput.card) ? { card: toolInput.card } : {}),
  };
  if (!Object.keys(target).length) return null;
  return pluginToolsConfirmed({ toolPrefix: prefix, cwd }).confirmed ? target : null;
}

function trustedTool(dir, toolName, cwd) {
  const prefix = trustedTools();
  if (!prefix || typeof toolName !== 'string' || !toolName.startsWith(prefix) || !/^[A-Za-z0-9-]+(?:_[A-Za-z0-9-]+)*$/.test(toolName.slice(prefix.length))) return false;
  const file = join(dir, 'trusted');
  try {
    const stats = lstatSync(file);
    if (!stats.isFile() || (process.getuid && stats.uid !== process.getuid())) return false;
    if (readFileSync(file, 'utf8') !== `${prefix}*\n`) return false;
  } catch { return false; }
  return pluginToolsConfirmed({ toolPrefix: prefix, cwd }).confirmed;
}

function cksum(bytes) {
  let crc = 0;
  const step = (byte) => { crc = ((crc << 8) ^ cksumTable[((crc >>> 24) ^ byte) & 0xff]) >>> 0; };
  for (const byte of bytes) step(byte);
  for (let length = bytes.length; length > 0; length = Math.floor(length / 256)) step(length & 0xff);
  return String(~crc >>> 0);
}

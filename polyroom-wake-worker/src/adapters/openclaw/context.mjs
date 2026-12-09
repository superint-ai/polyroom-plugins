import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { extname } from 'node:path';
import { contextUrl, normalizeReading, openClawReading } from '../../core/usage/context.mjs';
import { createContextSender } from '../../core/usage/context-sender.mjs';
import { stateFile, writeJsonAtomic } from '../../core/state.mjs';
import { createWait } from '../../core/wait.mjs';
import { systemClock } from '../../notices.mjs';

const scriptExtensions = new Set(['.mjs', '.js', '.cjs']);

export function openClawLaunch(command) {
  return scriptExtensions.has(extname(command).toLowerCase()) ? { file: process.execPath, prefix: [command] } : { file: command, prefix: [] };
}

export const sessionsListArgs = (agentId) => ['sessions', 'list', '--json', '--agent', agentId, '--limit', 'all'];

export function runOpenClawSessions(settings, signal) {
  const { file, prefix } = openClawLaunch(settings.command);
  return new Promise((resolve) => {
    execFile(file, [...prefix, ...sessionsListArgs(settings.agentId)], {
      timeout: settings.commandTimeoutMs, maxBuffer: settings.commandMaxBytes, killSignal: 'SIGKILL', windowsHide: true, shell: false, signal,
    }, (error, stdout) => {
      if (!error) resolve({ stdout: String(stdout) });
      else if (error.name === 'AbortError') resolve({ failure: 'cancelled', kind: 'cancelled' });
      else if (error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') resolve({ failure: 'it printed more than POLYROOM_OPENCLAW_COMMAND_MAX_BYTES', kind: 'too_large' });
      else if (error.killed) resolve({ failure: `it did not answer within POLYROOM_OPENCLAW_COMMAND_TIMEOUT_MS and was stopped`, kind: 'timeout' });
      else if (Number.isInteger(error.code)) resolve({ failure: `it exited with code ${error.code}`, kind: `exit:${error.code}` });
      else if (error.signal) resolve({ failure: `it was stopped by ${error.signal}`, kind: `signal:${error.signal}` });
      else resolve({ failure: `it could not be started (${error.code ?? error.name})`, kind: `start:${error.code ?? error.name}` });
    });
  });
}

export const openClawContextFile = (dataDirectory, handle, botId) => stateFile(dataDirectory, 'openclaw-context', handle, botId);

const forgetful = { load: () => null, save: () => {} };
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

function savedPending(pending) {
  if (pending === null) return null;
  if (!isObject(pending) || typeof pending.signature !== 'string' || !isObject(pending.reading)) return undefined;
  const reading = normalizeReading(pending.reading);
  return reading ? { signature: pending.signature, reading } : undefined;
}

export function createDeliveredMemory({ dataDirectory, handle, botId, log, writeRetry, write = writeJsonAtomic }) {
  const file = () => openClawContextFile(dataDirectory, handle, botId());
  return {
    load() {
      const path = file();
      let saved;
      try { saved = JSON.parse(readFileSync(path, 'utf8')); }
      catch (error) {
        if (error.code !== 'ENOENT') log(`the context state ${path} could not be read (${error.code ?? error.name}); the current reading is sent again`);
        return null;
      }
      const pending = savedPending(saved?.pending);
      if (saved?.botId !== botId() || (saved.delivered !== null && typeof saved.delivered !== 'string') || pending === undefined) {
        log(`the context state ${path} is not a state of this bot; the current reading is sent again`);
        return null;
      }
      return { delivered: saved.delivered, pending };
    },
    save(state) { write(file(), { botId: botId(), ...state }, writeRetry); },
  };
}

export function createOpenClawContextReader({ settings, url, authorization, userAgent, log, fetch = globalThis.fetch, clock = systemClock, ready = () => true, run = runOpenClawSessions,
  memory = forgetful }) {
  const stopping = new AbortController();
  const wait = createWait(clock);
  const sender = createContextSender({ url: contextUrl(url), authorization, userAgent, timeoutMs: settings.commandTimeoutMs, fallbackWaitMs: settings.contextIntervalMs,
    fetch, clock, log, signal: stopping.signal });
  const report = { lastRunAt: null, lastReadingAt: null };
  let loop = null;
  let stopped = false;
  let state;

  function persist(next, consequence) {
    try {
      memory.save(next);
      return true;
    } catch (error) {
      sender.problem(`state:${error.code ?? error.name}`, `the context state could not be saved (${error.code ?? error.name}); ${consequence}`);
      return false;
    }
  }

  async function tick() {
    const startedAt = clock.now();
    const answer = await run(settings, stopping.signal);
    if (stopped) return;
    report.lastRunAt = new Date(startedAt).toISOString();
    if (answer.failure) {
      sender.problem(`command:${answer.kind}`, `openclaw sessions list failed: ${answer.failure}; it runs again in the next round`);
      return;
    }
    let parsed;
    try { parsed = JSON.parse(answer.stdout); }
    catch {
      sender.problem('command:json', 'openclaw sessions list did not print JSON; it runs again in the next round');
      return;
    }
    const reading = openClawReading(parsed, { agentId: settings.agentId, measuredAt: startedAt });
    if (!reading) {
      sender.problem('command:no_main', `openclaw sessions list has no main session of the agent "${settings.agentId}"; nothing was sent`);
      return;
    }
    if (state === undefined) state = memory.load() ?? { delivered: null, pending: null };
    const signature = JSON.stringify({ ...reading, measuredAt: undefined });
    let outgoing = state.pending;
    if (outgoing?.signature !== signature) {
      if (!outgoing && state.delivered === signature) return;
      const next = { delivered: state.delivered, pending: { signature, reading } };
      if (!persist(next, 'the reading was not sent and goes in the next round')) return;
      state = next;
      outgoing = next.pending;
    }
    report.lastReadingAt = outgoing.reading.measuredAt;
    if (!(await sender.send([outgoing.reading])).length) return;
    state = { delivered: outgoing.signature, pending: null };
    persist(state, 'after a restart the reading is sent again with its own time, so the chat does not count it twice');
  }

  async function runLoop() {
    while (!stopped) {
      const isReady = ready();
      if (isReady) {
        try { await tick(); }
        catch (error) { sender.problem(`round:${error.code ?? error.name}`, `the context round failed (${error.code ?? error.name})`); }
      }
      if (!stopped) await wait(isReady ? settings.contextIntervalMs : settings.statusIntervalMs);
    }
  }

  return {
    tick,
    start() {
      if (loop || stopped || !settings.contextEnabled || !settings.contextIntervalMs) return;
      loop = runLoop();
    },
    async stop() {
      stopped = true;
      stopping.abort();
      wait.cancel();
      await loop;
    },
    status() {
      if (!settings.contextEnabled || !settings.contextIntervalMs) return { state: 'off' };
      return { state: stopped ? 'stopped' : 'on', ...report, ...sender.status() };
    },
  };
}

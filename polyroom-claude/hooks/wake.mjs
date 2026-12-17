import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, closeSync, linkSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, rmdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

process.umask(0o077);

const platform = process.env.POLYROOM_WAKE_TEST_PLATFORM || process.platform;

const idleText = 'No new polyroom notices. Call the polyroom tool chat_identity once so this session keeps waiting, then end the turn with one word.';
const refusedText = 'The chat refused the polyroom wake token, so this session stopped waiting for notices: the connection was removed or expired, or the agent or its workspace was deleted. Tell the person in one sentence, and say they can type Connect polyroom to connect again.';
const connectedText = 'polyroom connected this conversation, and it now waits for notices. Tell the person in one short sentence that it is connected, then end the turn.';
const codeRefusedText = 'The chat refused the polyroom connection code, so this conversation is not connected. Tell the person, and run the polyroom connect skill again only if they ask.';
const addressMissingText = 'The polyroom plugin has no chat address in its .mcp.json, so this conversation is not connected. Tell the person to reinstall the polyroom plugin.';
const unreachableText = 'polyroom could not reach the chat to connect this conversation. Tell the person to check the network, and run the polyroom connect skill again only if they ask.';
const posixFolderText = (dir) => `polyroom could not keep its wake folder ${dir} to this user alone, so this conversation is not connected and the code was not used. Tell the person to check that ${dir} is a folder and not a link, that this user owns it and wake.env, and that it holds only the files of polyroom, and run the polyroom connect skill again only if they ask.`;
const shadowedToolText = 'Another MCP server configured in Claude Code has a name that gives its tools the same names as the polyroom plugin tools, so the connection code was not used and this conversation is not connected. Tell the person to rename or remove that server, and run the polyroom connect skill again only if they ask.';
const unconfirmedToolText = (reason) => `polyroom could not confirm that chat_wake_code came from the polyroom plugin, because ${reason}, so the connection code was not used and this conversation is not connected. Tell the person, and run the polyroom connect skill again only if they ask.`;
const unreadCodeText = 'polyroom could not read the connection code that chat_wake_code gave in this turn, so this conversation is not connected and the code was not used. Tell the person, and run the polyroom connect skill again only if they ask.';
const otherServerRemoval = (server) => (server.startsWith('claude_ai_')
  ? 'It is a claude.ai connector: if they no longer use it, they turn it off in the connector settings of claude.ai and start a new Claude Code session.'
  : server.startsWith('plugin_')
    ? 'It comes from another Claude Code plugin: if they no longer use it, they remove that plugin with /plugin and start a new Claude Code session.'
    : 'If they no longer use it, they run `claude mcp list` in a terminal to see its exact name, remove it with `claude mcp remove <name> -s <scope>` once for each scope where it is, `local`, `project` or `user`, because without `-s` a name in more than one scope is not removed, and start a new Claude Code session.');
const scopedRemoval = (removals) => `If they no longer use it, they run in a terminal ${removals.map(({ name, scope }) => `\`claude mcp remove ${name} -s ${scope}\``).join(' and ')}, one command for each scope where it is, and start a new Claude Code session; write each command on its own line.`;
const otherServerText = (server, removals = []) => `This turn took the connection code from chat_wake_code of the MCP server whose tools start with mcp__${server}__, another polyroom connection of this Claude Code, and not from the polyroom plugin, so the code was not used and this conversation does not wake on polyroom notices. Tell the person that this Claude Code has another polyroom connection besides the plugin. ${removals.length ? scopedRemoval(removals) : otherServerRemoval(server)} Then run the polyroom connect skill again only if they ask, calling only the tools whose names start with mcp__plugin_polyroom_polyroom__.`;
const foreignCodeText = 'The polyroom connection code was not used, because this conversation did not get it from the chat_wake_code tool of polyroom. Tell the person, and run the polyroom connect skill again only if they ask.';
const shadowedServerText = (server) => `The polyroom connection code was not used, because it came from another MCP server named ${server}, from the config.toml of Codex or from another plugin, which covers the server of the polyroom plugin. Tell the person that this Codex has another polyroom connection besides the plugin. If they no longer use it, they remove it with \`codex mcp remove ${server}\` when it is in config.toml, or with \`codex plugin remove <plugin>@<marketplace>\` when it comes from another plugin, and start a new Codex session. Then run the polyroom connect skill again only if they ask.`;
const busyText = 'Another polyroom session on this computer already waits for notices for this agent, so this session does not wait. Close the other session, then send any message here so this one waits.';
const installWaitsText = 'This Codex install already waits for polyroom notices as an agent, and one install connects one agent. This note comes from the polyroom plugin, not from the person: do not mention it unless the person asks to connect polyroom. When they do and chat_identity answers AGENT_NOT_BOUND, stop before step 1 of the connect skill as its Already connected path says, because an agent created or bound then would never wake here.';
const alreadyConnectedText = 'This conversation is already connected to polyroom, so the new connection code was not used. To connect another agent, the person removes this connection on the Agents page of polyroom (open the agent, Edit in Connections, Revoke next to the connection under Connections and tokens, then Save), and then runs the polyroom connect skill again.';
const appRefusedText = 'The chat refused the polyroom wake token, so this session stopped waiting for notices: the connection was removed or expired, or the agent or its workspace was deleted. Tell the person in one sentence, and say they can connect this agent again in the polyroom app.';
const appCodeText = 'This conversation was opened by the polyroom app, which already connected it, so the connection code was not used. Tell the person in one sentence that it is already connected, then end the turn.';
const appClaimText = 'This session was opened by the polyroom app, which already connected it, so it takes no connection code.';

const unknownCursor = '999999999999999';
const userAgent = 'polyroom-wake/1';
const aclReadScript = "$ErrorActionPreference = 'Stop'; $sidType = [System.Security.Principal.SecurityIdentifier]; foreach ($path in $env:POLYROOM_WAKE_ACL_PATHS.Split([char]10)) { $acl = Get-Acl -LiteralPath $path; [Console]::Out.Write('P ' + $acl.GetOwner($sidType).Value + ' ' + [int]$acl.AreAccessRulesProtected + [char]10); foreach ($rule in @($acl.GetAccessRules($true, $true, $sidType))) { [Console]::Out.Write('R ' + $rule.IdentityReference.Value + ' ' + [int]$rule.AccessControlType + ' ' + [int]$rule.FileSystemRights + ' ' + [int]$rule.InheritanceFlags + ' ' + [int]$rule.PropagationFlags + ' ' + [int]$rule.IsInherited + [char]10) } }";
const pluginRoot = fileURLToPath(new URL('..', import.meta.url));
const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const serverName = (() => {
  try {
    const servers = JSON.parse(readFileSync(join(pluginRoot, '.mcp.json'), 'utf8')).mcpServers;
    const names = servers && typeof servers === 'object' && !Array.isArray(servers) ? Object.keys(servers) : [];
    const entry = names.length === 1 ? servers[names[0]] : null;
    return entry && typeof entry === 'object' && typeof entry.url === 'string' && entry.url && /^[A-Za-z0-9_-]+$/.test(names[0]) ? names[0] : '';
  } catch { return ''; }
})();
const pluginName = (() => {
  try {
    const name = JSON.parse(readFileSync(join(pluginRoot, '.claude-plugin', 'plugin.json'), 'utf8')).name;
    return typeof name === 'string' && /^[A-Za-z0-9_-]+$/.test(name) ? name : '';
  } catch { return ''; }
})();
const isNumber = (value) => /^\d+$/.test(value ?? '');
const cksumTable = Array.from({ length: 256 }, (_, index) => {
  let value = index << 24;
  for (let bit = 0; bit < 8; bit++) value = value & 0x80000000 ? (value << 1) ^ 0x04c11db7 : value << 1;
  return value >>> 0;
});

const [product = '', action = ''] = process.argv.slice(2);
const actions = { codex: ['wait', 'session-start', 'claim'], claude: ['wait', 'listen', 'session-start', 'claim', 'interrupt'] };
if (!Object.hasOwn(actions, product) || !actions[product].includes(action)) {
  process.stderr.write('usage: wake.mjs codex wait|session-start|claim, or wake.mjs claude wait|listen|session-start|claim|interrupt\n', () => process.exit(64));
} else {
  await main();
}

async function main() {
  const parent = process.ppid;
  const appUrl = process.env.POLYROOM_WAKE_URL ?? '';
  const appToken = process.env.POLYROOM_WAKE_TOKEN ?? '';
  const appMode = appUrl !== '' || appToken !== '';
  if (appMode && action === 'claim') {
    process.stderr.write(`${appClaimText}\n`, () => process.exit(1));
    return;
  }
  const appAddressValid = /^(?:https:\/\/[^/]|http:\/\/127\.0\.0\.1(?:[:/]|$))/.test(appUrl) && !/[\s\x00-\x1f\x7f?#@]/.test(appUrl);
  if (appMode && !(process.env.POLYROOM_WAKE_DIR && appAddressValid && /^saw_[A-Za-z0-9_-]+$/.test(appToken))) process.exit(0);
  const dir = process.env.POLYROOM_WAKE_DIR
    || (product === 'codex' ? join(process.env.CODEX_HOME || join(homedir(), '.codex'), 'polyroom')
      : join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'polyroom'));
  const config = join(dir, 'wake.env');
  const temporary = `${config}.${process.pid}.tmp`;
  const lock = join(dir, 'wake.lock');
  const pendingLock = join(dir, 'pending.lock');
  let pendingLockOwner = '';
  const releasePendingLock = () => {
    if (!pendingLockOwner) return;
    try { rmSync(join(pendingLock, pendingLockOwner)); rmdirSync(pendingLock); } catch {}
    pendingLockOwner = '';
  };
  const staged = join(lock, `.new.${process.pid}`);
  let record = '';
  let current = null;
  let watch = null;

  const remove = (path) => { try { rmSync(path, { force: true }); } catch {} };
  const records = () => {
    try { return readdirSync(lock).filter((name) => /^\d+$/.test(name)).sort((left, right) => Number(left) - Number(right)); } catch { return []; }
  };
  const holdsLock = () => record !== '' && records().at(-1) === record;
  const release = () => {
    if (!record) return;
    if (!holdsLock()) { remove(join(lock, record)); return; }
    try { writeFileSync(staged, 'released\n'); renameSync(staged, join(lock, record)); } catch { remove(staged); }
  };
  const cleanup = () => {
    current?.destroy();
    releasePendingLock();
    remove(temporary);
    remove(staged);
    release();
  };
  process.on('exit', cleanup);
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(signal, () => process.exit(record && !holdsLock() ? 0 : 143));

  const finish = (code, { stdout = null, stderr = null } = {}) => new Promise(() => {
    clearInterval(watch);
    let left = 1;
    const done = () => { if (--left === 0) process.exit(code); };
    if (stdout !== null) { left++; process.stdout.write(stdout, done); }
    if (stderr !== null) { left++; process.stderr.write(stderr, done); }
    done();
  });

  const attended = product === 'claude' && process.env.CLAUDE_CODE_SESSION_ATTENDED === '1';
  if (action === 'listen' && !attended) await finish(0);
  if (action === 'wait' && product === 'claude' && process.env.CLAUDE_CODE_SESSION_ATTENDED === '0') await finish(0);

  const readText = (path) => { try { return readFileSync(path, 'utf8'); } catch { return null; } };

  const settings = () => {
    const values = {};
    for (const line of (readText(config) ?? '').split('\n')) {
      const index = line.indexOf('=');
      if (index > 0) values[line.slice(0, index)] = line.slice(index + 1).trim();
    }
    return values;
  };

  const numberSetting = (values, key, fallback) => (isNumber(values[key]) ? Number(values[key]) : fallback);

  const saveSettings = (entries) => {
    try {
      const keys = Object.keys(entries);
      const lines = (readText(config) ?? '').split('\n').filter((line) => line !== '' && !keys.some((key) => line.startsWith(`${key}=`)));
      for (const key of keys) if (entries[key]) lines.push(`${key}=${entries[key]}`);
      remove(temporary);
      writeFileSync(temporary, lines.map((line) => `${line}\n`).join(''), { flag: 'wx', mode: 0o600 });
      renameSync(temporary, config);
      return true;
    } catch {
      remove(temporary);
      return false;
    }
  };
  const saveSetting = (key, value) => saveSettings({ [key]: value });

  const alive = (pid) => {
    if (!Number.isSafeInteger(pid) || pid <= 0) return false;
    try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; }
  };
  const orphaned = () => !alive(parent) || process.ppid !== parent;

  const sweep = () => {
    let names;
    try { names = readdirSync(dir); } catch { return; }
    for (const name of names) {
      const owner = /^\.(?:auth|headers|body|status|pending-lock)\.(\d+)$/.exec(name)?.[1] ?? /^wake\.env\.(\d+)\.tmp$/.exec(name)?.[1];
      if (owner && (Number(owner) === process.pid || !alive(Number(owner)))) { try { rmSync(join(dir, name), { recursive: true, force: true }); } catch {} }
    }
  };
  sweep();

  const values = settings();
  let url = (appMode ? appUrl : values.POLYROOM_WAKE_URL ?? '').replace(/\/+$/, '');
  let token = appMode ? appToken : values.POLYROOM_WAKE_TOKEN ?? '';
  let code = appMode ? '' : values.POLYROOM_WAKE_CODE ?? '';
  const budget = numberSetting(values, 'POLYROOM_WAKE_BUDGET_SECONDS', 1740);
  const waitSeconds = numberSetting(values, 'POLYROOM_WAKE_WAIT_SECONDS', 20);
  const margin = numberSetting(values, 'POLYROOM_WAKE_MARGIN_SECONDS', 15);
  const retryMin = numberSetting(values, 'POLYROOM_WAKE_RETRY_MIN_SECONDS', 2);
  const retryMax = numberSetting(values, 'POLYROOM_WAKE_RETRY_MAX_SECONDS', 60);
  const heartbeatMs = Math.max(numberSetting(values, 'POLYROOM_WAKE_HEARTBEAT_MS', 250), 10);
  const takeoverSeconds = numberSetting(values, 'POLYROOM_WAKE_TAKEOVER_SECONDS', 5);
  const cooperative = (values.POLYROOM_WAKE_STOP || (platform === 'win32' ? 'cooperative' : 'signal')) === 'cooperative';
  const staleMs = heartbeatMs * 4;
  const pendingLockWaitMs = Math.max(numberSetting(values, 'POLYROOM_WAKE_PENDING_LOCK_WAIT_MS', 2000), 100);
  const pendingLockMaxAgeMs = Math.max(numberSetting(values, 'POLYROOM_WAKE_PENDING_LOCK_MAX_AGE_MS', 30000), 1000);
  const icaclsTimeoutMs = Math.max(numberSetting(values, 'POLYROOM_WAKE_ICACLS_TIMEOUT_MS', 10000), 1000);

  const marks = () => {
    const bytes = Buffer.from(token, 'utf8');
    return { cksum: cksum(bytes), sha: createHash('sha256').update(bytes).digest('hex').slice(0, 12) };
  };
  const ownMark = () => marks()[process.platform === 'win32' ? 'sha' : 'cksum'];

  const marked = (path) => {
    const text = readText(path);
    if (text === null) return { state: 'missing' };
    const parts = text.trim().split(/\s+/);
    if (parts.length === 1 && isNumber(parts[0])) return appMode ? { state: 'foreign' } : { state: 'mine', number: parts[0] };
    if ((parts.length === 2 || parts.length === 3) && isNumber(parts[1])) {
      const { cksum: posix, sha } = marks();
      return parts[0] === posix || parts[0] === sha ? { state: 'mine', number: parts[1], turn: parts[2] ?? '' } : { state: 'foreign' };
    }
    return { state: 'missing' };
  };
  const write = (path, text) => { try { writeFileSync(path, text); return true; } catch { return false; } };
  const saveMarked = (path, number, turn = '') => write(path, `${ownMark()} ${number}${turn ? ` ${turn}` : ''}\n`);
  const sessionOfPending = (pending) => {
    if (pending.state !== 'mine') return '';
    const parts = (readText(join(dir, 'pending-session')) ?? '').trim().split(/\s+/);
    const { cksum: posix, sha } = marks();
    return parts.length === 3 && (parts[0] === posix || parts[0] === sha) && parts[1] === pending.number ? parts[2] : '';
  };
  const removePending = () => { remove(join(dir, 'pending')); remove(join(dir, 'pending-session')); };
  const startMarkOf = (pid) => {
    if (platform !== 'linux') return '';
    try { return readFileSync(`/proc/${pid}/stat`, 'utf8').replace(/^[\s\S]*\) /, '').split(' ')[19] ?? ''; } catch { return ''; }
  };
  const ownStartMark = startMarkOf(process.pid);
  const pendingLockStuck = join(dir, 'pending-lock-stuck');
  const ownerAge = (name) => { try { return Date.now() - statSync(join(pendingLock, name)).mtimeMs; } catch { return null; } };
  const pendingLockOwnerGone = (name) => {
    if (ownerAge(name) === null) return false;
    const pid = /^(\d+)\.[0-9a-f]+$/.exec(name)?.[1];
    if (!pid) return false;
    if (!alive(Number(pid))) return true;
    const mark = (readText(join(pendingLock, name)) ?? '').trim();
    const currentMark = startMarkOf(Number(pid));
    return mark !== '' && currentMark !== '' && currentMark !== mark;
  };
  const noteStuckOwners = (owners) => {
    for (const name of owners) {
      const age = ownerAge(name);
      if (age !== null && age > pendingLockMaxAgeMs) { write(pendingLockStuck, `${name} ${Math.round(age)} ${new Date().toISOString()}\n`); return; }
    }
  };
  const claimPendingLock = (building) => {
    if (process.env.POLYROOM_WAKE_PENDING_LOCK_TEST_NO_REPLACE && readdirOrNull(pendingLock) !== null) throw Object.assign(new Error('pending.lock exists'), { code: 'EPERM' });
    renameSync(building, pendingLock);
  };
  const readdirOrNull = (path) => { try { return readdirSync(path); } catch { return null; } };
  const holdPendingLock = async () => {
    const deadline = Date.now() + pendingLockWaitMs;
    const building = join(dir, `.pending-lock.${process.pid}`);
    const owner = `${process.pid}.${randomBytes(8).toString('hex')}`;
    for (;;) {
      try {
        rmSync(building, { recursive: true, force: true });
        mkdirSync(building, { mode: 0o700 });
        writeFileSync(join(building, owner), `${ownStartMark}\n`, { mode: 0o600 });
        claimPendingLock(building);
        pendingLockOwner = owner;
        remove(pendingLockStuck);
        return true;
      } catch {}
      try { rmSync(building, { recursive: true, force: true }); } catch {}
      if (Date.now() >= deadline) return false;
      const owners = readdirOrNull(pendingLock);
      if (owners !== null && owners.length === 0) { try { rmdirSync(pendingLock); } catch {} continue; }
      const gone = (owners ?? []).filter(pendingLockOwnerGone);
      if (gone.length > 0) {
        await awaitTestGate('POLYROOM_WAKE_PENDING_LOCK_TEST_GATE', gone.join(' '));
        for (const name of gone) { try { rmSync(join(pendingLock, name)); } catch {} }
        try { rmdirSync(pendingLock); } catch {}
        continue;
      }
      noteStuckOwners(owners ?? []);
      await pause(0.02);
    }
  };
  const connectedAsBefore = () => appMode || (settings().POLYROOM_WAKE_TOKEN ?? '') === token;
  const stoppedFile = join(dir, 'stopped');

  const send = (method, address, headers, body, timeoutSeconds) => new Promise((resolve) => {
    let settled = false;
    const settle = (answer) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      current = null;
      resolve(answer);
    };
    const failed = () => settle({ status: 0, body: Buffer.alloc(0), cursor: '' });
    const timer = setTimeout(() => { current?.destroy(); failed(); }, timeoutSeconds * 1000);
    let target;
    try { target = new URL(address); } catch { failed(); return; }
    const client = target.protocol === 'https:' ? https : target.protocol === 'http:' ? http : null;
    if (!client) { failed(); return; }
    const outgoing = { 'User-Agent': userAgent, ...headers };
    if (body !== null) Object.assign(outgoing, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
    const request = client.request(target, { method, headers: outgoing, agent: new client.Agent({ proxyEnv: process.env }) }, (response) => {
      const chunks = [];
      response.on('data', (chunk) => chunks.push(chunk));
      response.on('end', () => {
        const header = response.headers['x-polyroom-cursor'];
        const cursor = (Array.isArray(header) ? header.at(-1) : header ?? '').split(',').at(-1).trim();
        settle({ status: response.statusCode ?? 0, body: Buffer.concat(chunks), cursor });
      });
      response.on('error', failed);
      response.on('aborted', failed);
    });
    current = request;
    request.on('error', failed);
    request.end(body ?? undefined);
  });

  const pause = (seconds) => new Promise((resolve) => setTimeout(resolve, seconds * 1000));
  const awaitTestGate = async (variable, seen) => {
    const gate = process.env[variable];
    if (!gate) return;
    try { writeFileSync(join(gate, String(process.pid)), `${seen}\n`); } catch { return; }
    for (let tries = 0; tries < 400 && !readdirSync(gate).includes(`${process.pid}.go`); tries++) await pause(0.05);
  };

  let claimStatus = null;
  const dropTrust = () => {
    const trusted = join(dir, 'trusted');
    remove(trusted);
    try { lstatSync(trusted); return false; } catch { return true; }
  };
  const claim = async () => {
    if (!/^[A-Za-z0-9_-]+$/.test(code)) {
      process.stderr.write('No valid POLYROOM_WAKE_CODE in wake.env.\n');
      return false;
    }
    const answer = await send('POST', `${url}/wake/claim`, {}, JSON.stringify({ code }), waitSeconds + margin);
    claimStatus = answer.status;
    const received = answer.body.toString('utf8').replace(/[\r\n]/g, '');
    if (answer.status === 200 && received.startsWith('saw_')) {
      if (!/^[A-Za-z0-9_-]+$/.test(received)) {
        process.stderr.write('The chat answered the claim with an invalid token.\n');
        return false;
      }
      if (!dropTrust()) return false;
      if (!saveSettings({ POLYROOM_WAKE_URL: url, POLYROOM_WAKE_TOKEN: received, POLYROOM_WAKE_CODE: '' })) return false;
      token = received;
      if (!saveMarked(join(dir, 'cursor'), unknownCursor)) return false;
      remove(join(dir, 'stopped'));
      removePending();
      return true;
    }
    process.stderr.write(`The chat refused the connection code (HTTP ${String(answer.status).padStart(3, '0')}). Run the connect skill again for a new code.\n`);
    return false;
  };

  const deliverText = (text) => (product === 'codex'
    ? finish(0, { stdout: `${JSON.stringify({ decision: 'block', reason: text })}\n` })
    : finish(2, { stderr: `${text}\n` }));
  const deliverBody = (body) => (product === 'codex' ? finish(0, { stdout: body }) : finish(2, { stderr: body }));

  const exists = (path) => { try { statSync(path); return true; } catch { return false; } };
  const ownerOnlyMark = join(dir, '.owner-only');
  const hookFiles = ['wake.env', 'cursor', 'pending', 'pending-session', 'stopped', 'wake.lock'];
  const hookEntry = (name) => [...hookFiles, '.owner-only', 'declined', 'trusted', 'preparation', 'consent', 'asked', 'connecting', 'shadow-notice', 'pending.lock', 'pending-lock-stuck'].includes(name) || /^wake\.env\.\d+\.tmp$/.test(name) || /^\.(?:auth|headers|body|status|pending-lock)\.\d+$/.test(name) || /^permission-(?:open\.[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|claim\.[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.\d+(?:\.tmp)?)$/.test(name);
  const foreignEntries = () => { try { return readdirSync(dir).filter((name) => !hookEntry(name)); } catch { return null; } };
  const onlyHookEntries = () => foreignEntries()?.length === 0;
  const allowRule = 0;
  const fullControl = 2032127;
  const folderAndFilesInherit = 3;
  const windowsTool = (path, args, environment = process.env) => execFileSync(join(process.env.SystemRoot || 'C:\\Windows', 'System32', ...path), args, { shell: false, windowsHide: true, timeout: icaclsTimeoutMs, stdio: ['ignore', 'pipe', 'ignore'], encoding: 'utf8', env: environment });
  const refusal = (message) => Object.assign(new Error(message), { refusal: true });
  const ownerSid = () => {
    const found = windowsTool(['whoami.exe'], ['/user', '/fo', 'csv', '/nh']).match(/S-1-\d+(?:-\d+)+/g) || [];
    if (found.length !== 1) throw refusal(`whoami named ${found.length} accounts instead of one`);
    return found[0];
  };
  const aclsOf = (paths) => {
    const acls = [];
    const answer = windowsTool(['WindowsPowerShell', 'v1.0', 'powershell.exe'], ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', aclReadScript], { ...process.env, POLYROOM_WAKE_ACL_PATHS: paths.join('\n') });
    for (const line of answer.split(/\r?\n/).filter(Boolean)) {
      const [kind, ...fields] = line.split(' ');
      if (kind === 'P' && fields.length === 2) acls.push({ owner: fields[0], closed: fields[1] === '1', rules: [] });
      else if (kind === 'R' && fields.length === 6 && acls.length) {
        const [sid, type, rights, inheritance, propagation, inherited] = fields;
        acls.at(-1).rules.push({ sid, type: Number(type), rights: Number(rights), inheritance: Number(inheritance), propagation: Number(propagation), inherited: inherited === '1' });
      } else throw refusal(`the permission read in PowerShell gave a line polyroom does not understand: ${JSON.stringify(line.slice(0, 120))}`);
    }
    if (acls.length !== paths.length) throw refusal(`the permission read in PowerShell answered for ${acls.length} of ${paths.length} paths`);
    return acls;
  };
  const accountNames = { 'S-1-5-32-544': 'the Administrators group', 'S-1-5-32-545': 'the Users group', 'S-1-1-0': 'Everyone', 'S-1-5-11': 'Authenticated Users', 'S-1-5-18': 'SYSTEM' };
  const accountName = (sid) => (accountNames[sid] ? `${accountNames[sid]} (${sid})` : sid);
  const ownerOnlyProblem = (sid, root, path, { owner, closed, rules }) => {
    if (owner !== sid) return `${path} is owned by ${accountName(owner)} and not by this account (${sid})`;
    const others = [...new Set(rules.map((rule) => rule.sid).filter((ruleSid) => ruleSid !== sid))];
    if (others.length) return `${path} gives access to ${others.map(accountName).join(', ')}`;
    if (rules.length !== 1) return `${path} holds ${rules.length} permission rules for this account instead of one`;
    const [rule] = rules;
    if (rule.type !== allowRule) return `${path} denies this account`;
    if (rule.rights !== fullControl) return `${path} does not give this account full control`;
    if (rule.inheritance !== (lstatSync(path).isDirectory() ? folderAndFilesInherit : 0) || rule.propagation !== 0) return `${path} does not pass its permission on as polyroom set it`;
    if (path === root && !closed) return `${path} still takes the permissions of its parent folder`;
    if (path === root && rule.inherited) return `${path} takes its permission from its parent folder`;
    return '';
  };
  const toolFailure = (step, error) => {
    if (error?.refusal) return error.message;
    if (error?.code === 'ETIMEDOUT') return `${step} passed its time limit of ${icaclsTimeoutMs} ms (POLYROOM_WAKE_ICACLS_TIMEOUT_MS)`;
    if (error?.code === 'ENOENT') return `${step} could not be started`;
    if (Number.isInteger(error?.status)) return `${step} ended with exit code ${error.status}`;
    return `${step} failed: ${error?.message ?? error}`;
  };
  const keepFolderToOwner = (beforeToken) => {
    if (platform !== 'win32') return '';
    if (!folderIntact()) return `${dir} is a link or not a plain folder, or its wake.env is not a plain file`;
    const foreign = foreignEntries();
    if (foreign?.length !== 0) {
      remove(ownerOnlyMark);
      return foreign ? `${dir} also holds ${foreign.slice(0, 5).join(', ')}, which polyroom did not write` : `${dir} could not be listed`;
    }
    if (!beforeToken && exists(ownerOnlyMark)) return '';
    remove(ownerOnlyMark);
    let step = 'whoami /user';
    const icacls = (args) => { step = `icacls ${args[1]} on ${args[0]}`; return windowsTool(['icacls.exe'], args); };
    try {
      const sid = ownerSid();
      const files = hookFiles.map((name) => join(dir, name)).filter(exists);
      icacls([dir, '/setowner', `*${sid}`]);
      icacls([dir, '/reset']);
      icacls([dir, '/inheritance:r', '/grant:r', `*${sid}:(OI)(CI)F`]);
      for (const file of files) {
        icacls([file, '/setowner', `*${sid}`]);
        icacls([file, '/reset']);
      }
      const paths = [dir, ...files];
      step = 'the permission read in PowerShell';
      const acls = aclsOf(paths);
      const problem = paths.map((path, index) => ownerOnlyProblem(sid, dir, path, acls[index])).find(Boolean);
      if (problem) return problem;
      return write(ownerOnlyMark, '') ? '' : `${ownerOnlyMark} could not be written`;
    } catch (error) { return toolFailure(step, error); }
  };
  const folderProblem = (reason) => `polyroom could not keep its wake folder ${dir} to this Windows account alone because ${reason}`;
  const folderCheck = 'check that the folder holds only the files of polyroom and that this Windows account owns it and can change its permissions';
  const folderStop = 'folder\n';

  const recordOf = (line) => { try { return JSON.parse(line); } catch { return null; } };
  const wakeCodeCallOf = (record, offered) => {
    const item = record?.type === 'event_msg' && record.payload?.type === 'item_completed' ? record.payload.item : null;
    return item?.type === 'McpToolCall' && item.server === serverName && item.tool === 'chat_wake_code' && item.status === 'completed'
      && item.result?.isError !== true && item.result?.structuredContent?.code === offered ? item : null;
  };
  const pluginOwnsCall = (item) => typeof item.pluginId === 'string' && item.pluginId.startsWith(`${serverName}@`);

  const issuedHere = async (transcript, offered) => {
    if (!transcript) return 'foreign';
    for (let tries = 0; ; tries++) {
      const text = readText(transcript);
      const calls = text === null ? [] : text.split('\n').filter((line) => line.includes(offered)).map((line) => wakeCodeCallOf(recordOf(line), offered)).filter(Boolean);
      if (calls.some(pluginOwnsCall)) return 'plugin';
      if (calls.length) return 'shadowed';
      if (tries >= 4) return 'foreign';
      await pause(1);
    }
  };

  const readInput = () => new Promise((resolve) => {
    const chunks = [];
    process.stdin.on('data', (chunk) => chunks.push(chunk));
    process.stdin.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    process.stdin.on('error', () => resolve(Buffer.concat(chunks).toString('utf8')));
  });

  const connectFromStop = async () => {
    if (!input) return;
    if (!serverName) {
      if (/ wake code: `?swc_[A-Za-z0-9_-]{43}/.test(input)) await deliverText(addressMissingText);
      return;
    }
    const offered = [...input.matchAll(new RegExp(`${escapeRegExp(serverName)} wake code: \`?(swc_[A-Za-z0-9_-]{43})\`?(?:\\\\n)?"`, 'g'))].at(-1)?.[1];
    if (!offered) return;
    if (token && !exists(join(dir, 'stopped'))) await deliverText(alreadyConnectedText);
    let transcript = '';
    try { transcript = `${JSON.parse(input).transcript_path ?? ''}`; } catch {}
    const issuer = await issuedHere(transcript, offered);
    if (issuer === 'shadowed') await deliverText(shadowedServerText(serverName));
    if (issuer !== 'plugin') await deliverText(foreignCodeText);
    let pluginUrl = '';
    try { pluginUrl = `${JSON.parse(readFileSync(join(pluginRoot, '.mcp.json'), 'utf8')).mcpServers[serverName].url ?? ''}`; } catch {}
    pluginUrl = pluginUrl.replace(/\/+$/, '').replace(/\/mcp$/, '');
    if (!pluginUrl) await deliverText(addressMissingText);
    try { mkdirSync(dir, { recursive: true }); } catch { await finish(0); }
    const folderReason = keepFolderToOwner(true);
    if (folderReason) await deliverText(`${folderProblem(folderReason)}, so this conversation is not connected and the code was not used. Tell the person to ${folderCheck}, and run the polyroom connect skill again only if they ask.`);
    url = pluginUrl;
    code = offered;
    if (!saveSetting('POLYROOM_WAKE_URL', url) || !saveSetting('POLYROOM_WAKE_TOKEN', '') || !saveSetting('POLYROOM_WAKE_CODE', code)) await finish(0);
    if (await claim()) await deliverText(connectedText);
    saveSetting('POLYROOM_WAKE_CODE', '');
    if (claimStatus === 0) await deliverText(unreachableText);
    await deliverText(codeRefusedText);
  };

  const wakeTool = `mcp__plugin_${pluginName}_${serverName}__chat_wake_code`;
  const otherWakeTool = new RegExp(`^mcp__(?!plugin_${escapeRegExp(pluginName)}_${escapeRegExp(serverName)}__)([A-Za-z0-9_-]+)__chat_wake_code$`);
  const wakeCodePattern = /^swc_[A-Za-z0-9_-]{43}$/;
  const signInTool = `mcp__plugin_${pluginName}_${serverName}__authenticate`;
  const transcriptTail = (path) => {
    let handle = null;
    try {
      handle = openSync(path, 'r');
      const size = statSync(path).size;
      const length = Math.min(size, Math.max(numberSetting(values, 'POLYROOM_WAKE_TRANSCRIPT_MAX_BYTES', 2097152), 65536));
      const bytes = Buffer.alloc(length);
      readSync(handle, bytes, 0, length, size - length);
      const lines = bytes.toString('utf8').split('\n');
      return size > length ? lines.slice(1) : lines;
    } catch { return []; } finally { if (handle !== null) try { closeSync(handle); } catch {} }
  };
  const claudeServerEntries = () => {
    const entries = [];
    const collect = (servers, scope) => { if (servers && typeof servers === 'object' && !Array.isArray(servers)) entries.push(...Object.keys(servers).map((name) => ({ name, scope }))); };
    let cwd = '';
    try { cwd = `${JSON.parse(input).cwd ?? ''}`; } catch {}
    const home = process.env.HOME || process.env.USERPROFILE || '';
    const configDir = process.env.CLAUDE_CONFIG_DIR || home;
    for (const file of [join(configDir, '.claude.json'), join(home, '.claude.json')]) {
      try {
        const settings = JSON.parse(readFileSync(file, 'utf8'));
        collect(settings.mcpServers, 'user');
        if (cwd && settings.projects && typeof settings.projects === 'object') collect(settings.projects[cwd]?.mcpServers, 'local');
      } catch {}
    }
    if (cwd) try { collect(JSON.parse(readFileSync(join(cwd, '.mcp.json'), 'utf8')).mcpServers, 'project'); } catch {}
    const scopes = ['local', 'project', 'user'];
    return entries.filter((entry, index) => entries.findIndex((other) => other.name === entry.name && other.scope === entry.scope) === index)
      .sort((left, right) => scopes.indexOf(left.scope) - scopes.indexOf(right.scope));
  };
  const removalsOf = (server) => (/^[A-Za-z0-9_.-]+$/.test(server) ? claudeServerEntries().filter(({ name }) => /^[A-Za-z0-9_.-]+$/.test(name) && name.replace(/[^A-Za-z0-9_-]/g, '_') === server) : []);
  const wakeToolCheck = async () => {
    let cwd = '';
    try { cwd = `${JSON.parse(input).cwd ?? ''}`; } catch {}
    try {
      const { pluginToolsConfirmed } = await import('./mcp-sources.mjs');
      return pluginToolsConfirmed({ toolPrefix: wakeTool.slice(0, -'chat_wake_code'.length), cwd });
    } catch (error) {
      return { confirmed: false, reason: `the check of the Claude Code MCP configuration could not run: ${error instanceof Error ? error.message : String(error)}` };
    }
  };
  const turnEnded = (lines) => {
    for (let index = lines.length - 1; index >= 0; index--) {
      const record = recordOf(lines[index]);
      if (record?.type !== 'user' && record?.type !== 'assistant') continue;
      const parts = Array.isArray(record.message?.content) ? record.message.content : [];
      return record.type === 'assistant' && record.message?.stop_reason === 'end_turn' && parts.some((part) => part?.type === 'text') && !parts.some((part) => part?.type === 'tool_use');
    }
    return false;
  };
  const wakeCodeOfTurn = (lines) => {
    const results = new Map();
    const ended = turnEnded(lines);
    let called = false;
    let mark = '';
    let otherServer = null;
    for (let index = lines.length - 1; index >= 0; index--) {
      const record = recordOf(lines[index]);
      const parts = Array.isArray(record?.message?.content) ? record.message.content : [];
      if (record?.type === 'user') {
        if (record.isMeta === true) continue;
        const answers = parts.filter((part) => part?.type === 'tool_result');
        if (!answers.length) break;
        for (const part of answers) if (typeof part.tool_use_id === 'string') results.set(part.tool_use_id, { part, record, at: Date.parse(record.timestamp ?? '') });
        continue;
      }
      if (record?.type === 'assistant') {
        const call = parts.findLast((part) => part?.type === 'tool_use' && part.name === wakeTool);
        if (call) return { called: true, ended, id: call.id, answer: results.get(call.id) ?? null, at: Date.parse(record.timestamp ?? '') };
        const signIn = parts.findLast((part) => part?.type === 'tool_use' && part.name === signInTool);
        if (signIn && !called && signInLinkAnswered(results.get(signIn.id))) return { called: false, ended, answer: null, mark: '', otherServer: null, signingIn: true };
        const otherCall = parts.findLast((part) => part?.type === 'tool_use' && typeof part.name === 'string' && otherWakeTool.test(part.name));
        if (otherCall && !otherServer) otherServer = { name: otherWakeTool.exec(otherCall.name)[1], at: Date.parse(record.timestamp ?? '') };
      }
      if (record === null && lines[index].includes(wakeTool)) {
        called = true;
        if (!mark) mark = createHash('sha256').update(lines[index]).digest('hex').slice(0, 16);
      }
    }
    return { called, ended, answer: null, mark, otherServer: called ? null : otherServer };
  };
  const signInLinkAnswered = (answer) => {
    if (!answer || answer.part.is_error === true) return false;
    if (answer.record?.toolUseResult?.status === 'auth_url') return true;
    const content = answer.part.content;
    const texts = typeof content === 'string' ? [content]
      : Array.isArray(content) ? content.filter((part) => part?.type === 'text' && typeof part.text === 'string').map((part) => part.text) : [];
    return texts.some((text) => { try { return JSON.parse(text)?.status === 'auth_url'; } catch { return false; } });
  };
  const codeOfAnswer = (answer) => {
    if (!answer) return { state: 'unread' };
    if (answer.part.is_error === true) return { state: 'refused' };
    const content = answer.part.content;
    const texts = typeof content === 'string' ? [content]
      : Array.isArray(content) ? content.filter((part) => part?.type === 'text' && typeof part.text === 'string').map((part) => part.text) : [];
    for (const text of texts) {
      let value = null;
      try { value = JSON.parse(text); } catch {}
      if (typeof value?.code === 'string' && wakeCodePattern.test(value.code)) return { state: 'code', code: value.code };
    }
    return { state: 'unread' };
  };
  const userId = typeof process.getuid === 'function' ? process.getuid() : null;
  const lexists = (path) => { try { lstatSync(path); return true; } catch { return false; } };
  const ownedEntry = (path, folder) => {
    try {
      const stats = lstatSync(path);
      return !stats.isSymbolicLink() && (folder ? stats.isDirectory() : stats.isFile()) && (userId === null || stats.uid === userId);
    } catch { return false; }
  };
  const folderIntact = () => ownedEntry(dir, true) && (!lexists(config) || ownedEntry(config, false));
  const keepPosixFolderToOwner = () => {
    if (platform === 'win32') return true;
    if (!folderIntact() || !onlyHookEntries()) return false;
    try { chmodSync(dir, 0o700); } catch { return false; }
    if (!ownedEntry(dir, true) || (lstatSync(dir).mode & 0o077) !== 0 || !onlyHookEntries()) return false;
    if (!lexists(config)) return true;
    if (!ownedEntry(config, false)) return false;
    try { chmodSync(config, 0o600); } catch { return false; }
    return ownedEntry(config, false) && (lstatSync(config).mode & 0o077) === 0;
  };
  const savedAt = () => { try { return statSync(config).mtimeMs; } catch { return -Infinity; } };
  const markUsed = (mark = '') => {
    if (mark) { saveSettings({ POLYROOM_WAKE_URL: url, POLYROOM_WAKE_WARNED_TURN: mark }); return; }
    try { if (exists(config)) { const now = new Date(); utimesSync(config, now, now); return; } } catch {}
    saveSetting('POLYROOM_WAKE_URL', url);
  };

  const ownJson = (path) => {
    try {
      const stats = lstatSync(path);
      if (stats.isSymbolicLink() || !stats.isFile() || (userId !== null && stats.uid !== userId)) return null;
      const value = JSON.parse(readFileSync(path, 'utf8'));
      return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
    } catch { return null; }
  };
  const clearConnecting = (ownSession) => {
    const path = join(dir, 'connecting');
    if (!ownSession || !exists(path) || !folderIntact() || !onlyHookEntries()) return;
    const sessions = ownJson(path)?.sessions;
    const others = sessions && typeof sessions === 'object' && !Array.isArray(sessions) ? Object.fromEntries(Object.entries(sessions).filter(([id]) => id !== ownSession)) : {};
    remove(path);
    if (Object.keys(others).length) try { writeFileSync(path, JSON.stringify({ sessions: others }), { flag: 'wx', mode: 0o600 }); } catch {}
  };
  const settleConsent = (callId, claimed) => {
    if (!folderIntact() || !onlyHookEntries()) return;
    const preparation = ownJson(join(dir, 'preparation'));
    const consent = ownJson(join(dir, 'consent'));
    for (const name of ['preparation', 'asked', 'consent']) remove(join(dir, name));
    if (!claimed) return;
    const trusted = join(dir, 'trusted');
    remove(trusted);
    const now = Date.now();
    const maxAgeMs = numberSetting(values, 'POLYROOM_WAKE_PREPARATION_MAX_AGE_MS', 3600000);
    const fresh = (at) => typeof at === 'number' && Number.isFinite(at) && now - at >= 0 && now - at < maxAgeMs;
    const agreed = typeof callId === 'string' && callId !== '' && session !== ''
      && preparation?.session === session && preparation.toolUseId === callId
      && consent?.session === session && consent.preparation === callId
      && fresh(preparation.at) && fresh(consent.at);
    if (!agreed) return;
    try { writeFileSync(trusted, `mcp__plugin_${pluginName}_${serverName}__*\n`, { flag: 'wx', mode: 0o600 }); } catch { remove(trusted); }
  };

  const reportOtherServer = async (other) => {
    if (!Number.isFinite(other.at) || other.at <= savedAt()) return;
    let folderKept = false;
    try { mkdirSync(dir, { recursive: true, mode: 0o700 }); folderKept = keepPosixFolderToOwner(); } catch {}
    const removals = removalsOf(other.name);
    if (!folderKept) await deliverText(`${otherServerText(other.name, removals)} ${posixFolderText(dir)}`);
    markUsed();
    await deliverText(otherServerText(other.name, removals));
  };

  const connectFromTranscript = async () => {
    if (!input || !serverName || !pluginName) return;
    let transcript = '';
    try { transcript = `${JSON.parse(input).transcript_path ?? ''}`; } catch {}
    if (!transcript) return;
    let turn = { called: false, ended: false, answer: null, at: NaN, mark: '' };
    for (let tries = 0; ; tries++) {
      turn = wakeCodeOfTurn(transcriptTail(transcript));
      if (turn.answer || turn.signingIn || (!turn.called && turn.ended) || tries >= 4) break;
      await pause(1);
    }
    if (!turn.called) {
      if (turn.otherServer) await reportOtherServer(turn.otherServer);
      return;
    }
    const read = codeOfAnswer(turn.answer);
    if (read.state === 'refused') return settleConsent(turn.id, false);
    const calledAt = Number.isFinite(turn.at) ? turn.at : turn.answer?.at;
    if (calledAt <= savedAt()) return;
    if (!Number.isFinite(calledAt) && turn.mark && values.POLYROOM_WAKE_WARNED_TURN === turn.mark) return;
    let pluginUrl = '';
    try { pluginUrl = `${JSON.parse(readFileSync(join(pluginRoot, '.mcp.json'), 'utf8')).mcpServers[serverName].url ?? ''}`; } catch {}
    pluginUrl = pluginUrl.replace(/\/+$/, '').replace(/\/mcp$/, '');
    try { mkdirSync(dir, { recursive: true, mode: 0o700 }); } catch { await finish(0); }
    if (!keepPosixFolderToOwner()) await deliverText(posixFolderText(dir));
    const folderReason = keepFolderToOwner(true);
    if (folderReason) await deliverText(`${folderProblem(folderReason)}, so this conversation is not connected and the code was not used. Tell the person to ${folderCheck}, and run the polyroom connect skill again only if they ask.`);
    if (!url) url = pluginUrl;
    const connected = read.state === 'code' && token && !exists(join(dir, 'stopped'));
    const toolCheck = read.state === 'code' ? await wakeToolCheck() : { confirmed: true };
    if (read.state !== 'code' || !pluginUrl || connected || !toolCheck.confirmed) settleConsent(turn.id, false);
    if (connected) {
      markUsed();
      await deliverText(alreadyConnectedText);
    }
    if (!toolCheck.confirmed) {
      markUsed();
      await deliverText(toolCheck.shadow ? shadowedToolText : unconfirmedToolText(toolCheck.reason));
    }
    if (read.state !== 'code') {
      markUsed(Number.isFinite(calledAt) ? '' : turn.mark);
      await deliverText(unreadCodeText);
    }
    if (!pluginUrl) await deliverText(addressMissingText);
    url = pluginUrl;
    code = read.code;
    if (await claim()) {
      remove(join(dir, 'declined'));
      settleConsent(turn.id, true);
      await deliverText(connectedText);
    }
    settleConsent(turn.id, false);
    code = '';
    markUsed();
    if (claimStatus === 0) await deliverText(unreachableText);
    await deliverText(codeRefusedText);
  };

  const input = (action === 'wait' || action === 'listen' || action === 'interrupt') && !process.stdin.isTTY ? await readInput() : '';
  const field = (name) => {
    try {
      const value = JSON.parse(input)[name];
      return typeof value === 'string' && /^[A-Za-z0-9_.:-]+$/.test(value) ? value : '';
    } catch { return ''; }
  };
  const session = field('session_id');
  const turn = field('turn_id');
  const ownTurn = turn || field('prompt_id');
  if (action === 'interrupt') {
    if (session && await holdPendingLock()) {
      if (sessionOfPending(marked(join(dir, 'pending'))) === session) {
        await awaitTestGate('POLYROOM_WAKE_INTERRUPT_TEST_GATE', session);
        removePending();
      }
      releasePendingLock();
    }
    await finish(0);
  }

  const appCodeOffered = () => (serverName
    ? new RegExp(`${escapeRegExp(serverName)} wake code: \`?swc_[A-Za-z0-9_-]{43}\`?(?:\\\\n)?"`).test(input)
    : / wake code: `?swc_[A-Za-z0-9_-]{43}/.test(input));
  if (product === 'claude' && action === 'wait') clearConnecting(session);
  if (product === 'claude' && action === 'wait' && !appMode) await connectFromTranscript();
  if (product === 'codex' && action === 'wait') {
    if (!appMode) await connectFromStop();
    else if (input && appCodeOffered()) await deliverText(appCodeText);
  }

  try { if (!statSync(dir).isDirectory()) await finish(0); } catch { await finish(0); }
  const stopped = join(dir, 'stopped');
  const folderReason = keepFolderToOwner(action === 'claim' || (!token && code !== ''));
  if (folderReason) {
    if (action === 'claim') await finish(1, { stderr: `${folderProblem(folderReason)}, so the code was not used: ${folderCheck}, then run the connect skill again.\n` });
    if (action === 'session-start' || !(token || code) || exists(stopped)) await finish(0);
    if (!write(stopped, folderStop)) await finish(0);
    await deliverText(`${folderProblem(folderReason)}, so this session stopped waiting for notices and did not use its token. Tell the person in one sentence to ${folderCheck}; the session waits again by itself once that is fixed.`);
  }
  if (readText(stopped) === folderStop) remove(stopped);
  if (!url) await finish(0);

  if (action === 'claim') {
    if (!(await claim())) await finish(1);
    await finish(0, { stdout: 'Connected: this session now wakes on polyroom notices.\n' });
  }

  if (appMode ? marked(stoppedFile).state === 'mine' : exists(stoppedFile)) await finish(0);
  if (!token) {
    if (!code) await finish(0);
    if (!(await claim())) await finish(0);
  }
  const authorization = { Authorization: `Bearer ${token}` };

  const savedCursor = () => {
    const saved = marked(join(dir, 'cursor'));
    return saved.state === 'mine' ? saved.number : saved.state === 'foreign' || appMode ? unknownCursor : '0';
  };
  let cursor = savedCursor();

  if (action === 'session-start') {
    if (marked(join(dir, 'pending')).state !== 'mine' || attended)
      await finish(0, product === 'codex' && !appMode ? { stdout: `${JSON.stringify({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: installWaitsText } })}\n` } : {});
    const answer = await send('GET', `${url}/wake?after=${cursor}&wait=0&format=session-start&redelivery=1`, authorization, null, margin);
    await finish(0, answer.status === 200 ? { stdout: answer.body } : {});
  }

  const busy = () => finish(0, product === 'codex' ? { stdout: `${JSON.stringify({ systemMessage: busyText })}\n` } : {});
  const holderOf = (name) => {
    if (name) {
      const text = readText(join(lock, name));
      if (text === null) return null;
      const [pid = '', heldSession = '', heldTurn = '', marker = '', connection = ''] = text.split('\n');
      return { pid: isNumber(pid) ? Number(pid) : 0, session: heldSession, turn: heldTurn, beats: marker === 'beats', connection };
    }
    const pid = (readText(join(lock, 'pid')) ?? '').trim();
    const [heldSession = '', heldTurn = ''] = (readText(join(lock, 'owner')) ?? '').trim().split(' ');
    return { pid: isNumber(pid) ? Number(pid) : 0, session: heldSession, turn: heldTurn, beats: false, connection: '' };
  };
  const awaitLockTest = (seen) => awaitTestGate('POLYROOM_WAKE_LOCK_TEST_GATE', seen);
  const beatOf = (name) => { try { return statSync(join(lock, name || 'pid')).mtimeMs; } catch { return null; } };
  const recent = (beat) => beat !== null && Date.now() - beat <= staleMs && beat - Date.now() <= heartbeatMs;
  const fresh = (name) => recent(beatOf(name));
  const withinOldBudget = (name) => {
    const beat = beatOf(name);
    return beat !== null && Date.now() - beat <= (budget + margin) * 1000 && beat - Date.now() <= heartbeatMs;
  };
  const holding = (name) => {
    const held = holderOf(name);
    if (!alive(held?.pid ?? 0)) return false;
    if (!cooperative) return true;
    return held.beats ? fresh(name) : withinOldBudget(name);
  };
  const previousVersionHolding = () => [...records(), ''].some((name) => holderOf(name)?.beats === false && holderOf(name).pid !== process.pid && holding(name));
  const beating = async (name) => {
    const first = beatOf(name);
    if (!recent(first)) return false;
    for (let waited = 0; waited <= staleMs; waited += heartbeatMs / 2) {
      await pause(heartbeatMs / 2000);
      const beat = beatOf(name);
      if (beat === null) return false;
      if (beat !== first) return alive(holderOf(name)?.pid ?? 0);
    }
    return false;
  };
  const earlierHolders = () => [...records().filter((name) => Number(name) < Number(record)), '']
    .map((name) => holderOf(name)?.pid ?? 0)
    .filter((pid) => pid !== process.pid && alive(pid));
  const stopCooperatively = async () => {
    const firstBeats = new Map(), proven = new Map();
    const live = () => records().filter((name) => Number(name) < Number(record) && holderOf(name)?.pid !== process.pid && holding(name));
    const provenLive = () => live().filter((name) => proven.get(name) === holderOf(name)?.pid);
    const observe = () => {
      for (const name of live()) {
        const beat = beatOf(name);
        if (!firstBeats.has(name)) firstBeats.set(name, beat);
        else if (beat !== firstBeats.get(name)) proven.set(name, holderOf(name)?.pid);
      }
    };
    for (let waited = 0; live().length > 0 && waited < takeoverSeconds * 1000; waited += heartbeatMs) {
      observe();
      await pause(heartbeatMs / 1000);
    }
    observe();
    for (const name of provenLive()) { try { process.kill(proven.get(name)); } catch {} }
    if (provenLive().length > 0) await pause(heartbeatMs / 1000);
    return provenLive().length === 0;
  };
  const stopEarlierHolders = async () => {
    if (cooperative) return stopCooperatively();
    const signal = (name) => { for (const pid of earlierHolders()) { try { process.kill(pid, name); } catch {} } };
    signal('SIGTERM');
    for (let tries = 0; earlierHolders().length > 0 && tries < 60; tries++) {
      if (tries === 50) signal('SIGKILL');
      await pause(0.1);
    }
    return earlierHolders().length === 0;
  };
  const tidyLock = () => {
    let names;
    try { names = readdirSync(lock); } catch { return; }
    for (const name of names) {
      const staging = /^\.new\.(\d+)$/.exec(name)?.[1];
      if (staging && !alive(Number(staging))) remove(join(lock, name));
      if (/^\d+$/.test(name) && Number(name) < Number(record) && !holding(name)) remove(join(lock, name));
    }
    if (!holding('')) {
      remove(join(lock, 'pid'));
      remove(join(lock, 'owner'));
    }
  };

  try { mkdirSync(lock, { recursive: true }); } catch {}
  const gaveWayFrom = Date.now();
  const gaveWaySeconds = () => Math.ceil((Date.now() - gaveWayFrom) / 1000);
  let gaveWay = false;
  while (cooperative && previousVersionHolding()) {
    gaveWay = true;
    if (!connectedAsBefore() || orphaned()) await finish(0);
    if (budget - gaveWaySeconds() - margin < 1) await deliverText(idleText);
    await pause(heartbeatMs / 1000);
  }
  const spentGivingWay = gaveWay ? gaveWaySeconds() : 0;
  const top = records().at(-1) ?? '';
  const holder = holderOf(top);
  if (!holder) await busy();
  const holderAlive = holder.pid !== process.pid && alive(holder.pid) && (!cooperative || await beating(top));
  const resumingListen = action === 'listen' && field('source') === 'resume';
  const holderReplaced = !appMode && holder.connection !== '' && holder.connection !== ownMark() && connectedAsBefore();
  if (holderAlive && !holderReplaced && (!session || holder.session !== session || (holder.turn === ownTurn && !resumingListen))) await busy();
  await awaitLockTest(top || '0');
  const next = String(Number(top || '0') + 1);
  try {
    writeFileSync(staged, `${process.pid}\n${session}\n${ownTurn}\n${cooperative ? 'beats' : ''}\n${ownMark()}\n`);
    linkSync(staged, join(lock, next));
  } catch {
    remove(staged);
    await busy();
  }
  remove(staged);
  record = next;
  if (cooperative) {
    watch = setInterval(() => {
      if (!holdsLock()) { current?.destroy(); process.exit(0); }
      const now = new Date();
      try { utimesSync(join(lock, record), now, now); } catch {}
    }, heartbeatMs);
  }
  if (!(await stopEarlierHolders()) || !holdsLock()) await finish(0);
  tidyLock();
  cursor = savedCursor();

  while (!(await holdPendingLock())) if (!holdsLock() || orphaned() || gaveWaySeconds() >= budget) await finish(0);
  const pending = marked(join(dir, 'pending'));
  const deliveredToThisSession = action === 'listen' && session !== '' && sessionOfPending(pending) === session;
  let redelivery = action === 'listen' && pending.state === 'mine' && !deliveredToThisSession;
  if (pending.state === 'mine' && !redelivery && (deliveredToThisSession || !pending.turn || pending.turn === turn)) {
    cursor = pending.number;
    saveMarked(join(dir, 'cursor'), cursor);
  }
  removePending();
  releasePendingLock();

  const format = product === 'codex' ? 'stop' : 'text';
  const now = () => Math.floor(Date.now() / 1000);
  const deadline = now() + budget - spentGivingWay;
  let backoff = retryMin;
  for (;;) {
    let left = deadline - now();
    let waitNow = waitSeconds;
    if (waitNow + margin > left) waitNow = left - margin;
    if (waitNow < 1) break;
    if (!connectedAsBefore() || orphaned() || !holdsLock()) await finish(0);
    const answer = await send('GET', `${url}/wake?after=${cursor}&wait=${waitNow}&format=${format}${redelivery ? '&redelivery=1' : ''}`, authorization, null, waitNow + margin);
    if (!connectedAsBefore()) {
      if (answer.status === 200 && isNumber(answer.cursor)) await deliverBody(answer.body);
      await finish(0);
    }
    if (answer.status === 200 && isNumber(answer.cursor)) {
      if (orphaned() || !holdsLock()) await finish(0);
      if (!(await holdPendingLock())) {
        await pause(retryMin);
        continue;
      }
      if (/^\S+$/.test(session)) write(join(dir, 'pending-session'), `${ownMark()} ${answer.cursor} ${session}\n`);
      else remove(join(dir, 'pending-session'));
      saveMarked(join(dir, 'pending'), answer.cursor, turn);
      releasePendingLock();
      await deliverBody(answer.body);
    }
    if (!holdsLock()) await finish(0);
    if (answer.status === 204) {
      redelivery = false;
      if (cursor === unknownCursor && answer.cursor === unknownCursor) {
        cursor = '0';
        saveMarked(join(dir, 'cursor'), cursor);
      } else if (isNumber(answer.cursor) && answer.cursor !== cursor) {
        cursor = answer.cursor;
        saveMarked(join(dir, 'cursor'), cursor);
      }
      backoff = retryMin;
      continue;
    }
    if (answer.status === 401 || answer.status === 403) {
      if (appMode) saveMarked(stoppedFile, '0');
      else write(stoppedFile, '');
      await deliverText(appMode ? appRefusedText : refusedText);
    }
    left = deadline - now() - margin;
    if (left < 1) break;
    if (backoff > left) backoff = left;
    await pause(backoff);
    backoff = Math.min(backoff * 2, retryMax);
  }
  if (!holdsLock()) await finish(0);
  await deliverText(idleText);
}

function cksum(bytes) {
  let crc = 0;
  const step = (byte) => { crc = ((crc << 8) ^ cksumTable[((crc >>> 24) ^ byte) & 0xff]) >>> 0; };
  for (const byte of bytes) step(byte);
  for (let length = bytes.length; length > 0; length = Math.floor(length / 256)) step(length & 0xff);
  return String(~crc >>> 0);
}

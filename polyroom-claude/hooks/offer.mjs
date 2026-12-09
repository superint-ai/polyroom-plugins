import { existsSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const offeredSources = ['startup', 'clear'];

const readText = (path) => { try { return readFileSync(path, 'utf8'); } catch { return ''; } };

const readInput = () => new Promise((resolve) => {
  if (process.stdin.isTTY) { resolve(''); return; }
  const chunks = [];
  process.stdin.on('data', (chunk) => chunks.push(chunk));
  process.stdin.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
  process.stdin.on('error', () => resolve(Buffer.concat(chunks).toString('utf8')));
});

const fieldOf = (input, name) => { try { return JSON.parse(input)[name]; } catch { return undefined; } };

const jsonOf = (path) => { try { return JSON.parse(readFileSync(path, 'utf8')); } catch { return null; } };

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

const pluginServer = () => {
  const servers = jsonOf(fileURLToPath(new URL('../.mcp.json', import.meta.url)))?.mcpServers;
  const entries = isObject(servers) ? Object.entries(servers) : [];
  return entries.length === 1 ? entries[0][0] : '';
};

const scopeOrder = ['local', 'project', 'user'];

const shadowingServers = (cwd) => {
  const plugin = pluginServer();
  if (!plugin) return [];
  const found = [];
  const collect = (servers, scope) => {
    if (!isObject(servers)) return;
    if (Object.hasOwn(servers, plugin)) found.push({ name: plugin, scope });
  };
  const home = process.env.HOME || process.env.USERPROFILE || '';
  const configs = [...new Set([join(process.env.CLAUDE_CONFIG_DIR || home, '.claude.json'), join(home, '.claude.json')])];
  for (const settings of configs.map(jsonOf).filter(isObject)) {
    collect(settings.mcpServers, 'user');
    if (typeof cwd === 'string' && cwd && isObject(settings.projects)) collect(settings.projects[cwd]?.mcpServers, 'local');
  }
  if (typeof cwd === 'string' && cwd) collect(jsonOf(join(cwd, '.mcp.json'))?.mcpServers, 'project');
  return found.filter((entry, index) => found.findIndex((other) => other.name === entry.name && other.scope === entry.scope) === index)
    .sort((left, right) => scopeOrder.indexOf(left.scope) - scopeOrder.indexOf(right.scope));
};

const shadowText = (servers, language) => [
  `This Claude Code has an MCP server added by hand with the name of the server of the polyroom plugin: ${servers.map(({ name, scope }) => `${name} in the ${scope} scope`).join(' and ')}. This notice comes from the polyroom plugin, not from the person.`,
  'While it is there, Claude Code uses it instead of the plugin, so this session would talk to polyroom as another connection and would not wake on polyroom notices.',
  `Tell the person that in one or two sentences, in ${language}, the language of this computer, because the person has not written yet; once they write a connect line of polyroom or their own words, answer in that language.`,
  `If they no longer use it, they run in a terminal, one command for each scope where it is, each on its own line: ${servers.map(({ name, scope }) => `\`claude mcp remove ${name} -s ${scope}\``).join(' and ')}. Then they start a new Claude Code session and connect polyroom there.`,
  'Write polyroom always in lowercase, also at the start of a sentence and in every language.',
  'Do not run these commands, the connect skill or any tool on your own.',
].join(' ');

const settings = (path) => {
  const values = {};
  for (const line of readText(path).split('\n')) {
    const index = line.indexOf('=');
    if (index > 0) values[line.slice(0, index)] = line.slice(index + 1).trim();
  }
  return values;
};

const languageNames = { pt: 'Brazilian Portuguese', es: 'Spanish' };

const systemLocale = () => {
  for (const name of ['LC_ALL', 'LC_MESSAGES', 'LANG']) {
    const value = (process.env[name] || '').trim();
    if (value) return value === 'C' || value === 'POSIX' || value.startsWith('C.') ? '' : value;
  }
  try { return Intl.DateTimeFormat().resolvedOptions().locale; } catch { return ''; }
};

const systemLanguage = () => languageNames[systemLocale().slice(0, 2).toLowerCase()] ?? 'English';

const offerText = (declined, language) => [
  'polyroom is installed in this Claude Code, but this session is not connected to a polyroom agent yet. This notice comes from the polyroom plugin, not from the person.',
  `Tell the person that in one sentence and ask whether they want to connect now, in ${language}, the language of this computer, because the person has not written yet; once they write in their own words, answer in their language.`,
  'A connect line copied from the polyroom screen is in the language of the person: `conecte o polyroom` is Portuguese, `connect polyroom` is English and `conecta polyroom` is Spanish, so answer it in that language.',
  `A command such as /polyroom:connect, a lone yes or ok, an @handle or the name of a workspace does not change the language: until the person writes a connect line or their own words, keep writing in ${language}.`,
  'Write polyroom always in lowercase, also at the start of a sentence and in every language.',
  'Do not run the connect skill or call any tool on your own.',
  'To connect, they paste the connect line that polyroom shows them, say connect, or type /polyroom:connect.',
  'The sign-in happens only in the browser: never ask the person for the return address of the browser sign-in, a code or a token, never accept one they paste, and never pass one to the complete_authentication tool.',
  `If they say not now, write an empty file at ${declined} with the Write tool, and tell them they can connect later with /polyroom:connect.`,
].join(' ');

const quiet = () => process.exit(0);

if (process.env.CLAUDE_CODE_SESSION_ATTENDED !== '1') quiet();
const input = await readInput();
if (!offeredSources.includes(fieldOf(input, 'source'))) quiet();

const dir = process.env.POLYROOM_WAKE_DIR || join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'polyroom');

const shadows = shadowingServers(fieldOf(input, 'cwd'));
const shadowMark = join(dir, 'shadow-notice');
const shadowSignature = `${shadows.map(({ name, scope }) => `${scope}:${name}`).join('\n')}\n`;
if (!shadows.length) { try { rmSync(shadowMark, { force: true }); } catch {} }
else if (readText(shadowMark) !== shadowSignature) {
  try { if (statSync(dir).isDirectory()) writeFileSync(shadowMark, shadowSignature, { mode: 0o600 }); } catch {}
  await new Promise((resolve) => process.stderr.write(`${shadowText(shadows, systemLanguage())}\n`, resolve));
  process.exit(2);
}
const values = settings(join(dir, 'wake.env'));
if (values.POLYROOM_WAKE_TOKEN || values.POLYROOM_WAKE_CODE || existsSync(join(dir, 'declined'))) quiet();

process.stderr.write(`${offerText(join(dir, 'declined'), systemLanguage())}\n`, () => process.exit(2));

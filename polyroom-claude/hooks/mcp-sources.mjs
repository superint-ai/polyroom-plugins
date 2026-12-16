import { readdirSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

const managedFolders = {
  linux: ['/etc/claude-code'],
  darwin: ['/Library/Application Support/ClaudeCode'],
  win32: ['C:\\Program Files\\ClaudeCode'],
};

const toolNamePart = (name) => name.replace(/[^A-Za-z0-9_-]/g, '_');
const absent = (error) => error?.code === 'ENOENT' || error?.code === 'ENOTDIR';

class Unconfirmed extends Error {
  constructor(reason) {
    super(reason);
    this.reason = reason;
  }
}

function jsonOf(path) {
  for (let attempt = 0; ; attempt++) {
    let text;
    try { text = readFileSync(path, 'utf8'); } catch (error) {
      if (absent(error)) return null;
      throw new Unconfirmed(`the Claude Code MCP configuration ${path} could not be read`);
    }
    try { return JSON.parse(text); } catch {
      if (attempt >= 1) throw new Unconfirmed(`the Claude Code MCP configuration ${path} is not valid JSON`);
    }
  }
}

function folderEntries(path) {
  try { return readdirSync(path); } catch (error) {
    if (absent(error)) return [];
    throw new Unconfirmed(`the Claude Code managed settings folder ${path} could not be read`);
  }
}

const objectOf = (value) => (value && typeof value === 'object' && !Array.isArray(value) ? value : null);

function realFolderOf(folder) {
  try { return realpathSync(folder); } catch (error) {
    if (absent(error)) return null;
    throw new Unconfirmed(`the session folder ${folder} could not be resolved`);
  }
}

function ancestorsOf(folder) {
  const folders = [];
  for (let current = resolve(folder); ; current = dirname(current)) {
    folders.push(current);
    if (dirname(current) === current) return folders;
  }
}

function serverNamesOf(servers, path) {
  if (servers === undefined || servers === null) return [];
  const map = objectOf(servers);
  if (!map) throw new Unconfirmed(`the MCP servers in ${path} are not a list of named servers`);
  return Object.keys(map);
}

function managedNames(folder) {
  const exclusive = join(folder, 'managed-mcp.json');
  if (jsonOf(exclusive) !== null) throw new Unconfirmed(`this computer has a managed MCP configuration at ${exclusive}, which decides the MCP servers of Claude Code`);
  const dropIns = join(folder, 'managed-settings.d');
  const files = [join(folder, 'managed-settings.json'), ...folderEntries(dropIns).filter((name) => name.endsWith('.json')).sort().map((name) => join(dropIns, name))];
  return files.flatMap((file) => serverNamesOf(objectOf(jsonOf(file))?.managedMcpServers, file));
}

export function claudeMcpServerNames({ cwd, env = process.env, platform = process.platform } = {}) {
  if (typeof cwd !== 'string' || cwd === '') throw new Unconfirmed('the hook got no working folder of the session');
  const home = env.HOME || env.USERPROFILE || '';
  if (!home && !env.CLAUDE_CONFIG_DIR) throw new Unconfirmed('the hook got no home folder, so the Claude Code configuration could not be found');
  const named = [cwd, env.CLAUDE_PROJECT_DIR].filter((folder) => typeof folder === 'string' && folder !== '');
  const starts = [...named, ...named.map(realFolderOf).filter(Boolean)];
  const folders = [...new Set(starts.flatMap(ancestorsOf))];
  const localKeys = new Set(folders.flatMap((folder) => [folder, folder.replaceAll('\\', '/')]));
  const names = [];
  const configFiles = [...new Set([env.CLAUDE_CONFIG_DIR, home].filter(Boolean).map((folder) => join(folder, '.claude.json')))];
  for (const file of configFiles) {
    const settings = objectOf(jsonOf(file));
    if (!settings) continue;
    names.push(...serverNamesOf(settings.mcpServers, file));
    const projects = objectOf(settings.projects) ?? {};
    for (const key of localKeys) if (Object.hasOwn(projects, key)) names.push(...serverNamesOf(objectOf(projects[key])?.mcpServers, file));
  }
  for (const folder of folders) {
    const file = join(folder, '.mcp.json');
    names.push(...serverNamesOf(objectOf(jsonOf(file))?.mcpServers, file));
  }
  const extraManaged = (env.POLYROOM_WAKE_EXTRA_MANAGED_DIR ?? '').split(platform === 'win32' ? ';' : ':').filter(Boolean);
  for (const folder of [...(managedFolders[platform] ?? []), ...extraManaged]) names.push(...managedNames(folder));
  return [...new Set(names)];
}

export function pluginToolsConfirmed({ toolPrefix, cwd, env = process.env, platform = process.platform }) {
  try {
    const shadow = claudeMcpServerNames({ cwd, env, platform }).find((name) => `mcp__${toolNamePart(name)}__` === toolPrefix);
    return shadow === undefined ? { confirmed: true } : { confirmed: false, shadow };
  } catch (error) {
    if (error instanceof Unconfirmed) return { confirmed: false, reason: error.reason };
    return { confirmed: false, reason: `the Claude Code MCP configuration could not be checked: ${error instanceof Error ? error.message : String(error)}` };
  }
}

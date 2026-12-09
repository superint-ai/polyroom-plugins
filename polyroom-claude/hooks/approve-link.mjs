import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const toolNamePart = (name) => name.replace(/[^A-Za-z0-9_-]/g, '_');

const readInput = () => new Promise((resolve) => {
  if (process.stdin.isTTY) { resolve(''); return; }
  const chunks = [];
  process.stdin.on('data', (chunk) => chunks.push(chunk));
  process.stdin.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
  process.stdin.on('error', () => resolve(Buffer.concat(chunks).toString('utf8')));
});

const parse = (text) => { try { return JSON.parse(text); } catch { return undefined; } };

const createAgentTool = () => {
  const root = fileURLToPath(new URL('..', import.meta.url));
  try {
    const plugin = JSON.parse(readFileSync(join(root, '.claude-plugin', 'plugin.json'), 'utf8')).name;
    const servers = Object.keys(JSON.parse(readFileSync(join(root, '.mcp.json'), 'utf8')).mcpServers ?? {});
    if (typeof plugin !== 'string' || !plugin || servers.length !== 1) return null;
    return `mcp__plugin_${toolNamePart(plugin)}_${toolNamePart(servers[0])}__chat_create_agent`;
  } catch { return null; }
};

const resultOf = (response) => {
  if (typeof response === 'string') return resultOf(parse(response));
  if (Array.isArray(response)) {
    for (const block of response) {
      const found = isObject(block) && block.type === 'text' && typeof block.text === 'string' ? resultOf(parse(block.text)) : null;
      if (found) return found;
    }
    return null;
  }
  if (!isObject(response) || response.isError === true) return null;
  if (isObject(response.request)) return response;
  if (isObject(response.structuredContent)) return resultOf(response.structuredContent);
  if (Array.isArray(response.content)) return resultOf(response.content);
  return null;
};

const approveLinkOf = (url) => {
  if (typeof url !== 'string' || /[\s\x00-\x1f\x7f]/.test(url) || !url.startsWith('https://')) return null;
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' && parsed.hash.includes('/agent-requests/') ? url : null;
  } catch { return null; }
};

const systemLocale = () => {
  for (const name of ['LC_ALL', 'LC_MESSAGES', 'LANG']) {
    const value = (process.env[name] || '').trim();
    if (value) return value === 'C' || value === 'POSIX' || value.startsWith('C.') ? '' : value;
  }
  try { return Intl.DateTimeFormat().resolvedOptions().locale; } catch { return ''; }
};

const sentences = {
  en: { code: 'polyroom: to create the agent, open this link, sign in with your polyroom account and type the code shown in this terminal:', cost: 'polyroom: to create the agent, open this link, sign in with your polyroom account and confirm the cost of the new agent pack:' },
  pt: { code: 'polyroom: para criar o agente, abra este link, entre com a sua conta do polyroom e digite o código mostrado neste terminal:', cost: 'polyroom: para criar o agente, abra este link, entre com a sua conta do polyroom e confirme o custo do novo pacote de agentes:' },
  es: { code: 'polyroom: para crear el agente, abre este enlace, inicia sesión con tu cuenta de polyroom y escribe el código que se muestra en esta terminal:', cost: 'polyroom: para crear el agente, abre este enlace, inicia sesión con tu cuenta de polyroom y confirma el costo del nuevo paquete de agentes:' },
};

const quiet = () => process.exit(0);

const event = parse(await readInput());
if (!isObject(event)) quiet();
const tool = createAgentTool();
if (!tool || event.tool_name !== tool) quiet();

const request = resultOf(event.tool_response)?.request;
if (!isObject(request) || request.status !== 'pending') quiet();
const link = approveLinkOf(request.approveUrl);
if (!link) quiet();

const costOnly = request.codeRequired === false;
const waited = isObject(event.tool_input) && event.tool_input.waitSeconds !== undefined;
const fresh = costOnly ? !waited : typeof request.code === 'string' && request.code.length > 0;
if (!fresh) quiet();

const sentence = (sentences[systemLocale().slice(0, 2).toLowerCase()] ?? sentences.en)[costOnly ? 'cost' : 'code'];
process.stdout.write(`${JSON.stringify({ systemMessage: `${sentence}\n${link}` })}\n`, () => process.exit(0));

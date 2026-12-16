import { readFileSync } from 'node:fs';
import http from 'node:http';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { hookLanguage, transcriptLinesOf } from './person-language.mjs';

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const toolNamePart = (name) => name.replace(/[^A-Za-z0-9_-]/g, '_');
const parse = (text) => { try { return JSON.parse(text); } catch { return undefined; } };
const toUrl = (text) => { try { return new URL(text); } catch { return null; } };

const readInput = () => new Promise((resolve) => {
  if (process.stdin.isTTY) { resolve(''); return; }
  const chunks = [];
  process.stdin.on('data', (chunk) => chunks.push(chunk));
  process.stdin.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
  process.stdin.on('error', () => resolve(Buffer.concat(chunks).toString('utf8')));
});

const authenticateTool = () => {
  const root = fileURLToPath(new URL('..', import.meta.url));
  try {
    const plugin = JSON.parse(readFileSync(join(root, '.claude-plugin', 'plugin.json'), 'utf8')).name;
    const servers = Object.keys(JSON.parse(readFileSync(join(root, '.mcp.json'), 'utf8')).mcpServers ?? {});
    return typeof plugin === 'string' && plugin && servers.length === 1 ? `mcp__plugin_${toolNamePart(plugin)}_${toolNamePart(servers[0])}__authenticate` : null;
  } catch { return null; }
};

const loopbackHosts = new Set(['localhost', '127.0.0.1']);
const single = (params, name) => { const values = params.getAll(name); return values.length === 1 && values[0] ? values[0] : null; };

const lastSignInOf = (lines, tool) => {
  const calls = new Set();
  let link = null;
  for (const line of lines) {
    if (line.includes(tool)) {
      const content = parse(line)?.message?.content;
      if (Array.isArray(content)) for (const part of content) if (part?.type === 'tool_use' && part.name === tool) calls.add(part.id);
    }
    if (!line.includes('"auth_url"')) continue;
    const entry = parse(line);
    const content = entry?.message?.content;
    const answered = Array.isArray(content) && content.some((part) => part?.type === 'tool_result' && calls.has(part.tool_use_id));
    if (answered && isObject(entry.toolUseResult) && entry.toolUseResult.status === 'auth_url' && typeof entry.toolUseResult.authUrl === 'string') link = entry.toolUseResult.authUrl;
  }
  const authorization = link && toUrl(link);
  if (!authorization) return null;
  const state = single(authorization.searchParams, 'state');
  const redirect = toUrl(single(authorization.searchParams, 'redirect_uri') ?? '');
  if (!state || !redirect || redirect.protocol !== 'http:' || !loopbackHosts.has(redirect.hostname) || redirect.pathname !== '/callback' || !/^\d{1,5}$/.test(redirect.port)) return null;
  const port = Number(redirect.port);
  return port >= 1 && port <= 65535 ? { state, port: redirect.port } : null;
};

const addressPattern = /https?:\/\/[^\s<>"'`]+|(?<![\w.:/@-])(?:localhost|127\.0\.0\.1):\d{1,5}\/callback\?[^\s<>"'`]+/gi;
const withScheme = (text) => (/^https?:/i.test(text) ? text : `http://${text}`);
const addressesIn = (prompt) => (prompt.match(addressPattern) ?? []).map(withScheme).map(toUrl).filter(Boolean);

const isReturnOf = (address, signIn) => address.protocol === 'http:' && loopbackHosts.has(address.hostname) && address.port === signIn.port && address.pathname === '/callback'
  && !address.username && !address.password && !address.hash && single(address.searchParams, 'state') === signIn.state && single(address.searchParams, 'code') !== null;

const configuredWaitMs = Number.parseInt(process.env.POLYROOM_SIGN_IN_RETURN_WAIT_MS ?? '', 10);
const returnWaitMs = Number.isInteger(configuredWaitMs) && configuredWaitMs > 0 ? configuredWaitMs : 5000;

const handOver = (address, signIn) => new Promise((resolve) => {
  let request = null;
  let settled = false;
  const settle = (outcome) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    request?.destroy();
    resolve(outcome);
  };
  const timer = setTimeout(() => settle('failed'), returnWaitMs);
  request = http.get(`http://127.0.0.1:${signIn.port}/callback${address.search}`, { agent: false }, (response) => {
    const status = response.statusCode ?? 0;
    response.on('end', () => settle(status >= 200 && status < 300 ? 'handed' : 'failed'));
    response.on('error', () => settle('failed'));
    response.on('aborted', () => settle('failed'));
    response.resume();
  });
  request.on('error', (error) => settle(error?.code === 'ECONNREFUSED' ? 'closed' : 'failed'));
});

const sentences = {
  en: {
    handed: 'polyroom: the address went to Claude Code, and it did not reach Claude. Press Ctrl+C only once to erase the address that came back to the text box, then write done. If its code had already expired, about a minute after you allowed the access, the sign-in does not finish, and Claude asks for a new link.',
    closed: 'polyroom: Claude Code is no longer waiting for this sign-in, and the address did not reach Claude. If the line before said the address went to Claude Code, press Ctrl+C only once to erase the address from the text box and write done; if not, run /polyroom:connect again.',
    refused: 'polyroom: this address is not the return of the sign-in in progress, so I did not send it, and it did not reach Claude. Run /polyroom:connect again.',
    failed: 'polyroom: Claude Code did not take this sign-in, which may have expired. The address did not reach Claude. Run /polyroom:connect again.',
  },
  pt: {
    handed: 'polyroom: o endereço foi entregue ao Claude Code, e não chegou ao Claude. Tecle Ctrl+C uma vez só para apagar o endereço que voltou para a caixa de texto e escreva pronto. Se o código dele já tinha vencido, cerca de 1 minuto depois de permitir o acesso, o login não conclui, e o Claude pede um link novo.',
    closed: 'polyroom: o Claude Code não está mais esperando esta entrada, e o endereço não chegou ao Claude. Se a linha anterior disse que o endereço foi entregue ao Claude Code, tecle Ctrl+C uma vez só para apagar o endereço da caixa de texto e escreva pronto; se não, rode /polyroom:connect de novo.',
    refused: 'polyroom: este endereço não é a volta da entrada em andamento, então não o enviei, e ele não chegou ao Claude. Rode /polyroom:connect de novo.',
    failed: 'polyroom: o Claude Code não aceitou esta entrada, que pode ter vencido. O endereço não chegou ao Claude. Rode /polyroom:connect de novo.',
  },
  es: {
    handed: 'polyroom: la dirección se entregó a Claude Code, y no llegó a Claude. Pulsa Ctrl+C una sola vez para borrar la dirección que volvió al cuadro de texto y escribe listo. Si su código ya había vencido, cerca de 1 minuto después de permitir el acceso, el inicio de sesión no termina, y Claude pide un enlace nuevo.',
    closed: 'polyroom: Claude Code ya no espera este inicio de sesión, y la dirección no llegó a Claude. Si la línea anterior dijo que la dirección se entregó a Claude Code, pulsa Ctrl+C una sola vez para borrar la dirección del cuadro de texto y escribe listo; si no, ejecuta /polyroom:connect de nuevo.',
    refused: 'polyroom: esta dirección no es la vuelta del inicio de sesión en curso, así que no la envié, y no llegó a Claude. Ejecuta /polyroom:connect de nuevo.',
    failed: 'polyroom: Claude Code no aceptó este inicio de sesión, que puede haber vencido. La dirección no llegó a Claude. Ejecuta /polyroom:connect de nuevo.',
  },
};

const pass = () => process.exit(0);

const event = parse(await readInput());
if (!isObject(event) || typeof event.prompt !== 'string' || typeof event.transcript_path !== 'string') pass();
const addresses = addressesIn(event.prompt).filter((address) => address.searchParams.has('code') || address.searchParams.has('state'));
if (addresses.length === 0) pass();
const tool = authenticateTool();
const lines = transcriptLinesOf(event.transcript_path);
const signIn = tool && lastSignInOf(lines, tool);
if (!signIn) pass();
const held = addresses.filter((address) => (loopbackHosts.has(address.hostname) && address.pathname === '/callback') || address.searchParams.getAll('state').includes(signIn.state));
if (held.length === 0) pass();

const outcome = held.length === 1 && isReturnOf(held[0], signIn) ? await handOver(held[0], signIn) : 'refused';
const { language } = hookLanguage(lines);
process.stdout.write(`${JSON.stringify({ decision: 'block', reason: (sentences[language] ?? sentences.en)[outcome], hookSpecificOutput: { hookEventName: 'UserPromptSubmit', suppressOriginalPrompt: true } })}\n`, () => process.exit(0));

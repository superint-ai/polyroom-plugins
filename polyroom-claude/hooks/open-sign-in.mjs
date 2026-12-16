import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { hookLanguage, transcriptLinesOf } from './person-language.mjs';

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

const loopbackHosts = new Set(['127.0.0.1', 'localhost', '[::1]']);

const serverOriginOf = (server) => {
  try {
    const url = new URL(server?.url);
    return url.protocol === 'https:' || (url.protocol === 'http:' && loopbackHosts.has(url.hostname)) ? url.origin : null;
  } catch { return null; }
};

const pluginServer = () => {
  const root = fileURLToPath(new URL('..', import.meta.url));
  try {
    const plugin = JSON.parse(readFileSync(join(root, '.claude-plugin', 'plugin.json'), 'utf8')).name;
    const servers = Object.entries(JSON.parse(readFileSync(join(root, '.mcp.json'), 'utf8')).mcpServers ?? {});
    if (typeof plugin !== 'string' || !plugin || servers.length !== 1) return null;
    const [name, server] = servers[0];
    return { tool: `mcp__plugin_${toolNamePart(plugin)}_${toolNamePart(name)}__authenticate`, origin: serverOriginOf(server) };
  } catch { return null; }
};

const signInLinkOf = (response) => {
  const value = typeof response === 'string' ? parse(response) : response;
  const url = isObject(value) && value.status === 'auth_url' ? value.authUrl : null;
  if (typeof url !== 'string' || /[\s\x00-\x1f\x7f]/.test(url) || !url.startsWith('https://')) return null;
  try { return new URL(url).protocol === 'https:' ? url : null; } catch { return null; }
};

const platform = process.env.POLYROOM_SIGN_IN_TEST_PLATFORM || process.platform;
const configuredWaitMs = Number.parseInt(process.env.POLYROOM_SIGN_IN_OPEN_WAIT_MS ?? '', 10);
const openWaitMs = Number.isInteger(configuredWaitMs) && configuredWaitMs > 0 ? configuredWaitMs : 5000;

const configuredShortLinkWaitMs = Number.parseInt(process.env.POLYROOM_SIGN_IN_SHORT_LINK_WAIT_MS ?? '', 10);
const shortLinkWaitMs = Number.isInteger(configuredShortLinkWaitMs) && configuredShortLinkWaitMs > 0 ? configuredShortLinkWaitMs : 3000;

const overSsh = () => Boolean(process.env.SSH_CONNECTION || process.env.SSH_TTY);
const remote = () => overSsh() || (platform !== 'darwin' && platform !== 'win32' && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY);

const openerOf = (link) => {
  if (platform === 'darwin') return overSsh() ? null : { command: 'open', args: [link] };
  if (platform === 'win32') return overSsh() ? null : { command: join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'rundll32.exe'), args: ['url.dll,FileProtocolHandler', link] };
  return process.env.DISPLAY || process.env.WAYLAND_DISPLAY ? { command: 'xdg-open', args: [link] } : null;
};

const openInBrowser = (opener) => new Promise((resolve) => {
  if (!opener) { resolve(false); return; }
  let child;
  try {
    child = spawn(opener.command, opener.args, { shell: false, stdio: 'ignore', detached: true, windowsHide: true });
  } catch { resolve(false); return; }
  const timer = setTimeout(() => { child.unref(); resolve(true); }, openWaitMs);
  child.once('error', () => { clearTimeout(timer); resolve(false); });
  child.once('exit', (code) => { clearTimeout(timer); resolve(code === 0); });
});

const postJson = (address, value, waitMs) => new Promise((resolve) => {
  let request = null;
  let settled = false;
  const settle = (answer) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    request?.destroy();
    resolve(answer);
  };
  const timer = setTimeout(() => settle(null), waitMs);
  let target;
  try { target = new URL(address); } catch { settle(null); return; }
  const client = target.protocol === 'https:' ? https : target.protocol === 'http:' ? http : null;
  if (!client) { settle(null); return; }
  const body = JSON.stringify(value);
  request = client.request(target, { method: 'POST', headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) },
    agent: new client.Agent({ proxyEnv: process.env }) }, (response) => {
    const chunks = [];
    response.on('data', (chunk) => chunks.push(chunk));
    response.on('end', () => settle({ status: response.statusCode ?? 0, text: Buffer.concat(chunks).toString('utf8') }));
    response.on('error', () => settle(null));
    response.on('aborted', () => settle(null));
  });
  request.on('error', () => settle(null));
  request.end(body);
});

const shortLinkOf = async (origin, link) => {
  if (!origin) return null;
  const answer = await postJson(`${origin}/sign-in-links`, { targetUrl: link }, shortLinkWaitMs);
  if (answer?.status !== 201) return null;
  const url = parse(answer.text)?.url;
  return typeof url === 'string' && url.startsWith(`${origin}/e/`) && /^[A-Za-z0-9]{6,32}$/.test(url.slice(origin.length + 3)) ? url : null;
};

const sentences = {
  en: { opened: 'polyroom: I opened the sign-in page in your browser. If it did not show up, click the link in the box of the Done option, just below.', shown: 'polyroom: click the link in the box of the Done option, just below, and sign in with your polyroom account.' },
  pt: { opened: 'polyroom: abri a página de entrada no seu navegador. Se ela não apareceu, clique no link da caixa da opção Pronto, logo abaixo.', shown: 'polyroom: clique no link da caixa da opção Pronto, logo abaixo, e entre com a sua conta do polyroom.' },
  es: { opened: 'polyroom: abrí la página de inicio de sesión en tu navegador. Si no apareció, haz clic en el enlace del recuadro de la opción Listo, justo debajo.', shown: 'polyroom: haz clic en el enlace del recuadro de la opción Listo, justo debajo, e inicia sesión con tu cuenta de polyroom.' },
};

const remoteSentences = {
  en: 'polyroom: open the sign-in link that Claude writes just below and sign in with your polyroom account.',
  pt: 'polyroom: abra o link de entrada que o Claude escreve logo abaixo e entre com a sua conta do polyroom.',
  es: 'polyroom: abre el enlace de inicio de sesión que Claude escribe justo debajo e inicia sesión con tu cuenta de polyroom.',
};

const pasteSentences = {
  en: 'After you allow the access, the browser shows a connection error at a localhost address: copy the whole address from its address bar right away and paste it here, alone, as your next message: it expires in about a minute.',
  pt: 'Depois de permitir o acesso, o navegador mostra um erro de conexão num endereço localhost: copie logo o endereço inteiro da barra e cole aqui, sozinho, como sua próxima mensagem: ele vence em cerca de 1 minuto.',
  es: 'Después de permitir el acceso, el navegador muestra un error de conexión en una dirección localhost: copia enseguida la dirección completa de la barra y pégala aquí, sola, como tu próximo mensaje: vence en cerca de 1 minuto.',
};

const shortSentences = {
  en: { opened: 'polyroom: I opened the sign-in page in your browser. If it did not show up, open this link, which works once and for a few minutes:', shown: 'polyroom: open this link and sign in with your polyroom account; it works once and for a few minutes:' },
  pt: { opened: 'polyroom: abri a página de entrada no seu navegador. Se ela não apareceu, abra este link, que vale uma vez e por poucos minutos:', shown: 'polyroom: abra este link e entre com a sua conta do polyroom; ele vale uma vez e por poucos minutos:' },
  es: { opened: 'polyroom: abrí la página de inicio de sesión en tu navegador. Si no apareció, abre este enlace, que sirve una vez y por pocos minutos:', shown: 'polyroom: abre este enlace e inicia sesión con tu cuenta de polyroom; sirve una vez y por pocos minutos:' },
};

const shortContexts = {
  opened: 'The polyroom plugin opened the sign-in link in the browser of this computer and showed the person a short link, for one use and a few minutes, to the same sign-in page in case the page did not show up. Do not write the short link or the sign-in link in the text of your reply or of the question. Put the whole sign-in link, alone, as the preview of the done option, for when the short link no longer works.',
  shown: 'The polyroom plugin could not open a browser on this computer and showed the person a short link, for one use and a few minutes, to the sign-in page. Do not write the short link or the sign-in link in the text of your reply or of the question. Put the whole sign-in link, alone, as the preview of the done option, for when the short link no longer works.',
  remote: 'This computer is remote, so the browser that signs in cannot come back to it by itself. The polyroom plugin showed the person a short link, for one use and a few minutes, to the sign-in page, and told them to paste here, alone, as their next message, the address the browser shows after they allow the access; the plugin hands that address to Claude Code before it reaches you. Do not write the short link or the sign-in link in the text of your reply and do not ask with AskUserQuestion: say in one line, in the language of the person, that they paste that address here as their next message right away, because it expires about a minute after they allow the access, and end the turn.',
};

const contexts = {
  opened: 'The polyroom plugin opened the sign-in link in the browser of this computer and told the person that, if the page did not show up, the link is in the preview of the done option. Put the whole link, alone, as the preview of the done option, and never write it in the text of your reply or of the question.',
  shown: 'The polyroom plugin could not open a browser on this computer and told the person to click the link in the preview of the done option. Put the whole link, alone, as the preview of the done option, and never write it in the text of your reply or of the question.',
  remote: 'This computer is remote, so the browser that signs in cannot come back to it by itself. The polyroom plugin could not open a browser and told the person to open the sign-in link you write and to paste here, alone, as their next message, the address the browser shows after they allow the access; the plugin hands that address to Claude Code before it reaches you. Write the whole sign-in link, exactly as the tool returned it, alone on its own line in the text of your reply, do not ask with AskUserQuestion, say in one line, in the language of the person, that they paste that address here as their next message right away, because it expires about a minute after they allow the access, and end the turn.',
};

const quiet = () => process.exit(0);

const event = parse(await readInput());
if (!isObject(event)) quiet();
const server = pluginServer();
if (!server || event.tool_name !== server.tool) quiet();
const link = signInLinkOf(event.tool_response);
if (!link) quiet();

const outcome = await openInBrowser(openerOf(link)) ? 'opened' : remote() ? 'remote' : 'shown';
const shortLink = await shortLinkOf(server.origin, link);
const { language, fromPerson } = hookLanguage(transcriptLinesOf(event.transcript_path));
const pick = (table) => table[language] ?? table.en;
const linkSentence = shortLink ? `${pick(shortSentences)[outcome === 'remote' ? 'shown' : outcome]}\n${shortLink}` : outcome === 'remote' ? pick(remoteSentences) : pick(sentences)[outcome];
const sentence = outcome === 'remote' ? `${linkSentence}\n${pick(pasteSentences)}` : linkSentence;
const languageNames = { en: 'English', pt: 'Brazilian Portuguese', es: 'Spanish' };
const languageContext = fromPerson && languageNames[language] ? `Write every sentence to the person in ${languageNames[language]}, the language they wrote in.` : `Write every sentence to the person in ${languageNames[language] ?? 'English'}, the language of this computer, until they write in their own words: a command such as /polyroom:connect, a lone yes or ok, an @handle or the name of a workspace does not set the language.`;
const answer = { systemMessage: sentence, hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: `${(shortLink ? shortContexts : contexts)[outcome]} ${languageContext}` } };
process.stdout.write(`${JSON.stringify(answer)}\n`, () => process.exit(0));

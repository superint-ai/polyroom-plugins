import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { authorityTarget } from './room-authority-block.mjs';
import { installAuthorityBlock, installTexts } from './room-authority-install.mjs';

const usage = 'authority.mjs --client claude|codex --company <company id> --agent @<handle> [--locale en-US|pt-BR|es]';
const options = { client: { type: 'string' }, company: { type: 'string' }, agent: { type: 'string' }, locale: { type: 'string' } };

export function authorityArguments(argv, clients) {
  let values;
  try { ({ values } = parseArgs({ args: argv, options, strict: true, allowPositionals: false })); }
  catch { return null; }
  if ((clients && !clients.includes(values.client)) || (!clients && values.client !== undefined)) return null;
  if (!values.company || !/^@?[A-Za-z][A-Za-z0-9_-]{1,39}$/.test(values.agent ?? '')) return null;
  return { client: values.client, companyId: values.company, handle: values.agent.replace(/^@/, ''), locale: values.locale ?? 'en-US' };
}

export async function main(argv = process.argv.slice(2), { env = process.env, home = homedir(), input = process.stdin, output = process.stdout, ask } = {}) {
  const parsed = authorityArguments(argv, ['claude', 'codex']);
  if (!parsed) {
    output.write(`${usage}\n`);
    return 2;
  }
  try {
    const file = authorityTarget({ client: parsed.client, env, home });
    const done = await installAuthorityBlock({ file, companyId: parsed.companyId, locale: parsed.locale, agent: `@${parsed.handle}`, input, output, ...(ask ? { ask } : {}) });
    return done.exitCode;
  } catch (error) {
    if (typeof error?.code !== 'string' || !error.code.startsWith('ROOM_AUTHORITY_')) throw error;
    output.write(`${installTexts(parsed.locale).failed(error.message)}\n`);
    return 1;
  }
}

let entry = false;
try { entry = Boolean(process.argv[1]) && pathToFileURL(realpathSync(process.argv[1])).href === import.meta.url; } catch {}
if (entry) {
  main().then((code) => { process.exitCode = code; }, () => {
    process.stderr.write('The program stopped before finishing. Check the file named above; nothing else was changed.\n');
    process.exitCode = 1;
  });
}

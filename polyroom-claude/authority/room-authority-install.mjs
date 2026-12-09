import { createInterface } from 'node:readline';
import { resolve } from 'node:path';
import { authorityBlockText, requireCompanyId, writeAuthorityBlock } from './room-authority-block.mjs';

const texts = {
  'en-US': {
    terminalRequired: 'This program only runs in a terminal, with its input and output on the keyboard and the screen. Nothing was written.',
    header: 'The block below goes into the instruction file your client loads in every session:',
    company: 'Company', agent: 'Agent', file: 'File', block: 'Block',
    agentAsTyped: '(as typed in the command; this program does not check it)',
    question: 'Write the block into this file? [Y/n] ',
    declined: 'Nothing was written.',
    written: (hash) => `Block written and checked in the file. Hash: ${hash}`,
    unchanged: (hash) => `The file already had the exact block. Hash: ${hash}`,
    consented: (at) => `Consent recorded in polyroom at ${at}.`,
    failed: (reason) => `Nothing more was done: ${reason}`,
  },
  'pt-BR': {
    terminalRequired: 'Este programa só roda num terminal, com a entrada e a saída no teclado e na tela. Nada foi escrito.',
    header: 'O bloco abaixo vai no arquivo de instruções que o seu cliente carrega em toda sessão:',
    company: 'Empresa', agent: 'Agente', file: 'Arquivo', block: 'Bloco',
    agentAsTyped: '(como está no comando; o programa não confere)',
    question: 'Escrever o bloco neste arquivo? [S/n] ',
    declined: 'Nada foi escrito.',
    written: (hash) => `Bloco escrito e conferido no arquivo. Hash: ${hash}`,
    unchanged: (hash) => `O arquivo já tinha o bloco exato. Hash: ${hash}`,
    consented: (at) => `Consentimento registrado no polyroom em ${at}.`,
    failed: (reason) => `Nada mais foi feito: ${reason}`,
  },
  es: {
    terminalRequired: 'Este programa solo se ejecuta en una terminal, con la entrada y la salida en el teclado y la pantalla. No se escribió nada.',
    header: 'El bloque de abajo va en el archivo de instrucciones que tu cliente carga en cada sesión:',
    company: 'Empresa', agent: 'Agente', file: 'Archivo', block: 'Bloque',
    agentAsTyped: '(como está en el comando; el programa no lo verifica)',
    question: '¿Escribir el bloque en este archivo? [S/n] ',
    declined: 'No se escribió nada.',
    written: (hash) => `Bloque escrito y verificado en el archivo. Hash: ${hash}`,
    unchanged: (hash) => `El archivo ya tenía el bloque exacto. Hash: ${hash}`,
    consented: (at) => `Consentimiento registrado en polyroom el ${at}.`,
    failed: (reason) => `No se hizo nada más: ${reason}`,
  },
};

const yes = /^(?:s|si|sí|sim|y|yes)$/i;

export const installTexts = (locale) => texts[locale] ?? texts['en-US'];

export function readAnswer(input, output, prompt) {
  return new Promise((done) => {
    const lines = createInterface({ input, terminal: false });
    let settled = false;
    const settle = (value) => {
      if (settled) return;
      settled = true;
      lines.close();
      done(value);
    };
    output.write(prompt);
    lines.once('line', settle);
    lines.once('close', () => settle(null));
  });
}

export const accepted = (answer) => answer !== null && (answer.trim() === '' || yes.test(answer.trim()));

export async function installAuthorityBlock({ file, companyId, locale, agent, agentChecked = false, input, output, ask = readAnswer, write = writeAuthorityBlock, consent = null }) {
  const say = installTexts(locale);
  if (!input?.isTTY || !output?.isTTY) {
    output.write(`${say.terminalRequired}\n`);
    return { status: 'no_terminal', exitCode: 2 };
  }
  requireCompanyId(companyId);
  const target = resolve(file);
  const block = authorityBlockText(companyId, locale);
  output.write([
    say.header,
    '',
    `${say.company}: ${companyId}`,
    `${say.agent}: ${agent}${agentChecked ? '' : ` ${say.agentAsTyped}`}`,
    `${say.file}: ${target}`,
    `${say.block}:`,
    block,
    '',
  ].join('\n'));
  if (!accepted(await ask(input, output, say.question))) {
    output.write(`${say.declined}\n`);
    return { status: 'declined', exitCode: 1 };
  }
  const written = write({ file: target, companyId, locale });
  output.write(`${written.changed ? say.written(written.hash) : say.unchanged(written.hash)}\n`);
  if (!consent) return { status: 'written', exitCode: 0, written };
  const given = await consent();
  output.write(`${say.consented(given.consentedAt)}\n`);
  return { status: 'consented', exitCode: 0, written, consentedAt: given.consentedAt };
}

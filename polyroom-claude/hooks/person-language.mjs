import { closeSync, fstatSync, openSync, readSync } from 'node:fs';

const markers = {
  pt: new Set(['o', 'os', 'das', 'na', 'nas', 'ao', 'aos', 'uma', 'em', 'neste', 'nesta', 'nesse', 'nessa', 'meu', 'minha', 'você', 'não', 'sim', 'é', 'quero', 'computador', 'fluxo', 'aprovado']),
  es: new Set(['el', 'los', 'la', 'las', 'del', 'al', 'en', 'un', 'una', 'mi', 'sí', 'quiero', 'computadora', 'ordenador', 'espacio', 'flujo', 'listo', 'aprobado']),
  en: new Set(['the', 'to', 'this', 'that', 'my', 'on', 'in', 'of', 'and', 'with', 'is', 'i', 'want', 'please', 'connect', 'computer', 'company', 'workspace', 'flow', 'done', 'approved', 'yes', 'it']),
};
const letters = { pt: /[ãõç]/, es: /[ñ]/ };
const languages = Object.keys(markers);

const parse = (text) => { try { return JSON.parse(text); } catch { return undefined; } };

const typedTextOf = (entry) => {
  if (entry?.type !== 'user' || entry.isMeta || entry.isCompactSummary || entry.toolUseResult !== undefined) return null;
  const content = entry.message?.content;
  if (Array.isArray(content) && content.some((part) => part?.type !== 'text' && part?.type !== 'image')) return null;
  const text = typeof content === 'string' ? content : Array.isArray(content) ? content.filter((part) => part?.type === 'text').map((part) => part.text).join('\n') : '';
  if (typeof text !== 'string' || !text) return null;
  if (text.includes('<command-name>')) return text.match(/<command-args>([\s\S]*?)<\/command-args>/)?.[1] ?? null;
  return /^\s*<[a-z][a-z-]*>/.test(text) ? null : text;
};

const languageOfText = (text) => {
  const words = text.replace(/\S+:\/\/\S+/g, ' ').replace(/[@`]\S*/g, ' ').toLowerCase().match(/\p{L}+/gu) ?? [];
  const counts = Object.fromEntries(languages.map((language) => [language, 0]));
  for (const word of words) {
    for (const language of languages) if (markers[language].has(word)) counts[language] += 1;
    for (const [language, pattern] of Object.entries(letters)) if (pattern.test(word)) counts[language] += 1;
  }
  const [best, second] = languages.map((language) => [language, counts[language]]).sort((a, b) => b[1] - a[1]);
  if (best[1] === 0) return undefined;
  return best[1] >= 2 * second[1] && best[1] > second[1] ? best[0] : null;
};

export const personLanguageOf = (lines) => {
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    if (!lines[index].includes('"user"')) continue;
    const text = typedTextOf(parse(lines[index]));
    if (!text) continue;
    const language = languageOfText(text);
    if (language) return language;
  }
  return null;
};

export const transcriptTailBytes = 8 * 1024 * 1024;

export const transcriptLinesOf = (transcriptPath, tailBytes = transcriptTailBytes) => {
  if (typeof transcriptPath !== 'string' || !transcriptPath) return [];
  let descriptor;
  try {
    descriptor = openSync(transcriptPath, 'r');
    const { size } = fstatSync(descriptor);
    const start = Math.max(0, size - tailBytes);
    const tail = Buffer.alloc(size - start);
    let filled = 0;
    while (filled < tail.length) {
      const count = readSync(descriptor, tail, filled, tail.length - filled, start + filled);
      if (count === 0) break;
      filled += count;
    }
    const lines = tail.subarray(0, filled).toString('utf8').split('\n');
    return start > 0 ? lines.slice(1) : lines;
  } catch {
    return [];
  } finally {
    if (descriptor !== undefined) try { closeSync(descriptor); } catch {}
  }
};

export const systemLocale = () => {
  for (const name of ['LC_ALL', 'LC_MESSAGES', 'LANG']) {
    const value = (process.env[name] || '').trim();
    if (value) return value === 'C' || value === 'POSIX' || value.startsWith('C.') ? '' : value;
  }
  try { return Intl.DateTimeFormat().resolvedOptions().locale; } catch { return ''; }
};

export const systemLanguage = () => systemLocale().slice(0, 2).toLowerCase();

export const hookLanguage = (lines) => {
  const person = personLanguageOf(lines);
  return person ? { language: person, fromPerson: true } : { language: systemLanguage(), fromPerson: false };
};

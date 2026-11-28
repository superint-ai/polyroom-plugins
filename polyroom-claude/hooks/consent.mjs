export const consentHeader = 'polyroom';

export const consentPrompts = [
  {
    language: 'en',
    question: 'May this agent use polyroom without asking you every time? With Yes, the polyroom tools of this plugin (reading rooms, sending messages and the others) run without a permission prompt, also when a mention wakes this session and nobody watches the terminal. Commands, file edits and other servers keep asking as they do now.',
    yes: 'Yes',
    yesDescription: 'The polyroom tools run without a permission prompt.',
    no: 'No',
    noDescription: 'The polyroom tools keep asking before they run.',
  },
  {
    language: 'pt',
    question: 'Este agente pode usar o polyroom sem pedir a você toda vez? Com Sim, as ferramentas do polyroom deste plugin (ler salas, enviar mensagens e as outras) rodam sem pedido de permissão, também quando uma menção acorda esta sessão e ninguém está olhando o terminal. Comandos, edições de arquivos e outros servidores continuam pedindo como hoje.',
    yes: 'Sim',
    yesDescription: 'As ferramentas do polyroom rodam sem pedido de permissão.',
    no: 'Não',
    noDescription: 'As ferramentas do polyroom continuam pedindo antes de rodar.',
  },
  {
    language: 'es',
    question: '¿Puede este agente usar polyroom sin preguntarte cada vez? Con Sí, las herramientas de polyroom de este plugin (leer salas, enviar mensajes y las demás) se ejecutan sin pedir permiso, también cuando una mención despierta esta sesión y nadie mira la terminal. Los comandos, las ediciones de archivos y los demás servidores siguen preguntando como ahora.',
    yes: 'Sí',
    yesDescription: 'Las herramientas de polyroom se ejecutan sin pedir permiso.',
    no: 'No',
    noDescription: 'Las herramientas de polyroom siguen preguntando antes de ejecutarse.',
  },
];

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const questionKeys = new Set(['question', 'header', 'multiSelect', 'options']);
const optionKeys = new Set(['label', 'description']);
const onlyKeys = (value, keys) => Object.keys(value).every((key) => keys.has(key));
const normalized = (value) => (typeof value === 'string' ? value.normalize('NFC').trim() : null);

export function consentPromptOf(input) {
  const questions = isObject(input) && Array.isArray(input.questions) ? input.questions : [];
  if (questions.length !== 1 || !isObject(questions[0])) return null;
  const [asked] = questions;
  const options = Array.isArray(asked.options) ? asked.options : [];
  if (!onlyKeys(asked, questionKeys) || asked.header !== consentHeader || asked.multiSelect === true || options.length !== 2
    || !options.every((option) => isObject(option) && onlyKeys(option, optionKeys))) return null;
  const text = normalized(asked.question);
  const labels = options.map((option) => normalized(option.label));
  const prompt = consentPrompts.find((candidate) => candidate.question === text
    && labels.includes(candidate.yes) && labels.includes(candidate.no));
  if (!prompt) return null;
  const descriptionOf = { [prompt.yes]: prompt.yesDescription, [prompt.no]: prompt.noDescription };
  const described = options.every((option, index) => option.description === undefined || normalized(option.description) === descriptionOf[labels[index]]);
  return described ? { text: asked.question, yes: options[labels.indexOf(prompt.yes)].label, labels: options.map((option) => option.label) } : null;
}

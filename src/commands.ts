import { existsSync } from 'node:fs';
import type { SlashCommand } from '@oh-my-pi/pi-tui/autocomplete';
import { translate, type Language } from './i18n';

export const commands = [
  { name: 'exit', aliases: ['quit'], description: 'Exit client' },
  { name: 'help', description: 'Show help' },
  { name: 'new', description: 'New session' },
  { name: 'resume', description: 'Resume session', argumentHint: '[ID]', allowArgs: true },
  { name: 'model', description: 'Select model', argumentHint: '[ID]', allowArgs: true },
  { name: 'status', description: 'Session details' },
  { name: 'stop', description: 'Stop current turn' },
  { name: 'language', description: 'Interface language', argumentHint: '[en|zh-CN]', allowArgs: true },
  { name: 'skills', description: 'Skills', argumentHint: '[search]', allowArgs: true },
  ...['reconnect', 'threads', 'next', 'unconfirmed'].map(name => ({ name, description: name, plainOnly: true })),
  ...['queue', 'reply', 'sent', 'retry'].map(name => ({ name, description: name, allowArgs: true, plainOnly: true })),
];
export type OmpCommand = { name: string; source: string; aliases?: string[]; description?: string; input?: { hint?: string } };
const ompEffort = { name: 'effort', description: 'Reasoning effort', argumentHint: '[level]', allowArgs: true };
const ompSources = new Set(['skill', 'extension', 'file']);
const ompCommandName = /^[a-z0-9_@][a-z0-9_@.:-]*$/i;

export function ompCommandCatalog(value: unknown): OmpCommand[] {
  if (!Array.isArray(value)) throw new Error('omp did not return its command catalog.');
  return value.flatMap(command => {
    if (typeof command?.name !== 'string' || !ompCommandName.test(command.name) || typeof command.source !== 'string') return [];
    return [{ name: command.name, source: command.source,
      description: typeof command.description === 'string' ? command.description : undefined,
      aliases: Array.isArray(command.aliases) ? command.aliases.filter((name: unknown): name is string =>
        typeof name === 'string' && ompCommandName.test(name)) : undefined,
      input: typeof command.input?.hint === 'string' ? { hint: command.input.hint } : undefined }];
  });
}

function localCommands(omp?: readonly OmpCommand[]) { return omp ? [...commands, ompEffort] : commands; }
const invokes = (command: { name: string; aliases?: string[] }, token: string) => command.name === token || command.aliases?.includes(token);

export function commandCompletions(language: Language = 'en', omp?: readonly OmpCommand[]): SlashCommand[] {
  const local = localCommands(omp);
  const available: SlashCommand[] = local.filter(c => !('plainOnly' in c)).map(c => ({
    ...c, ...(omp && c.name === 'model' ? { argumentHint: '[provider/model]' } : {}), description: translate(language, c.description),
  }));
  for (const command of omp ?? []) if (ompSources.has(command.source) && !local.some(c => invokes(c, command.name))) {
    available.push({ name: command.name, aliases: command.aliases?.filter(name => !local.some(c => invokes(c, name))),
      description: command.description, argumentHint: command.input?.hint, allowArgs: true });
  }
  return available;
}
export function commandHelp(plain = false, language: Language = 'en', omp?: readonly OmpCommand[]) {
  const available = plain ? commands.map(c => ({ ...c, description: translate(language, c.description) })) : commandCompletions(language, omp);
  return available.map(c => {
    const aliases = 'aliases' in c ? c.aliases?.map(alias => ' · /' + alias).join('') ?? '' : '';
    return `/${c.name}${aliases}${'argumentHint' in c && c.argumentHint ? ' ' + c.argumentHint : ''}${c.description ? ' — ' + c.description : ''}`;
  }).join('\n');
}
export type ParsedCommand = { kind: 'text' } | { kind: 'error'; message: string }
  | { kind: 'command'; name: string; args: string }
  | { kind: 'omp'; text: string; source: string };
// Tern commands are single-line. Omp commands can take a multiline prompt body.
export function parseCommand(text: string, images?: readonly string[], plain?: boolean): Exclude<ParsedCommand, { kind: 'omp' }>;
export function parseCommand(text: string, images: readonly string[], plain: false, omp: readonly OmpCommand[] | undefined): ParsedCommand;
export function parseCommand(text: string, images: readonly string[] = [], plain = false, omp?: readonly OmpCommand[]): ParsedCommand {
  if (!omp && (images.length || /[\r\n]/.test(text))) return { kind: 'text' };
  const match = (omp ? /^\/([a-z0-9_@][a-z0-9_@.:-]*)(?:([ \t\r\n])([\s\S]*))?$/i
    : /^\/([a-z][a-z0-9-]*)(?:([ \t])(.*))?$/i).exec(text.trimStart());
  if (!match) return { kind: 'text' };
  const token = match[1]!, raw = match[3] ?? '', args = token === 'queue' ? raw : raw.trim();
  const command = localCommands(omp).find(c => invokes(c, token));
  if (!command) {
    const native = omp?.find(c => invokes(c, token));
    if (native && ompSources.has(native.source)) {
      if (images.length) return { kind: 'error', message: 'Use text or paste a file path in omp.' };
      // The prompt pipeline uses a literal space to split a command from its arguments.
      return { kind: 'omp', text: '/' + native.name + (match[2] ? ' ' + raw : ''), source: native.source };
    }
    if (!native && existsSync('/' + token)) return { kind: 'text' };
    return { kind: 'error', message: native ? `Command unavailable in Tern: /${token}. See /help or open the omp terminal UI.`
      : omp ? `Unknown omp command: /${token}. See /help for available commands.` : `Unknown command: /${token}` };
  }
  if ('plainOnly' in command && !plain) return { kind: 'error', message: `Command available in --plain: /${token}` };
  if (images.length || /[\r\n]/.test(text))
    return { kind: 'error', message: 'Run Tern commands on one line without attachments.' };
  if (args && !('allowArgs' in command && command.allowArgs)) return { kind: 'error', message: `Usage: /${command.name}` };
  return { kind: 'command', name: command.name, args };
}

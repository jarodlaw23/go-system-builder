import { readFileSync } from 'node:fs';
import { win32 } from 'node:path';

interface Rule {
  family: string;
  subcommand?: string;
  flags_any?: string[];
  args_patterns?: ({ literal: string } | { regex: string })[];
  reason: string;
}
const rules = JSON.parse(
  readFileSync(new URL('../../config/protected-commands.json', import.meta.url), 'utf8'),
) as Rule[];

function commandArgs(family: string, input: readonly string[]): readonly string[] {
  if (family !== 'git') {
    if (!input[0]?.startsWith('-')) return input;
    // Tools such as gh, AWS, and kubectl accept flags before a subcommand.
    const index = input.findIndex((_, offset) => rules.some(rule =>
      rule.family === family && rule.subcommand?.split(' ').every((word, i) => word === input[offset + i]),
    ));
    return index < 0 ? input : input.slice(index);
  }
  let i = 0;
  while (input[i]?.startsWith('-')) {
    const flag = input[i]!;
    if (flag.startsWith('-c') || /^--(?:config-env|exec-path)(?:=|$)/.test(flag)) {
      throw new Error('Git executable or inline configuration overrides are not allowed');
    }
    if (['-C', '--git-dir', '--work-tree', '--namespace'].includes(flag)) i++;
    if (flag === '--') break;
    i++;
  }
  return input.slice(i);
}

function shellName(family: string): boolean {
  return /^(?:sh|bash|dash|ash|zsh|ksh|fish|csh|tcsh)$/.test(family);
}

export function assertCommandAllowed(binary: string, input: readonly string[]): void {
  const family = win32.basename(binary).toLowerCase().replace(/\.(?:exe|cmd|bat)$/, '');
  if (shellName(family) && input.some(arg => /^-[^-]*c/.test(arg) || arg === '--command')) {
    throw new Error('Opaque shell evaluation is not permitted');
  }
  const args = commandArgs(family, input);
  if (family === 'git' && args[0] === 'push') {
    const refs = args.slice(1).filter(arg => !arg.startsWith('-'));
    const unsafeFlag = /^(?:-[^-]*[fd]|--(?:force(?:-with-lease|-if-includes)?|delete|all|branches|mirror|tags|prune|follow-tags|receive-pack|exec)(?:=|$)|\+)/;
    const unsafeRef = /^(?:HEAD|@|tag)$|^:|(?:^|:)refs\/tags\/|\*/;
    if (refs.length < 2 || args.some(arg => unsafeFlag.test(arg)) ||
        refs.slice(1).some(ref => unsafeRef.test(ref))) {
      throw new Error('Implicit, forced, deletion or bulk Git push requires a human');
    }
  }
  for (const rule of rules) {
    if (rule.family !== family) continue;
    const tokens = rule.subcommand?.split(' ') ?? [];
    if (tokens.some((token, index) => args[index] !== token)) continue;
    let suffix = args.slice(tokens.length);
    if (family === 'git' && args[0] === 'push') {
      suffix = suffix.map(value => value.split(':').at(-1)!.replace(/^refs\/heads\//, ''));
    }
    if (rule.flags_any && !suffix.some(arg => rule.flags_any!.includes(arg.split('=')[0]!))) continue;
    if (rule.args_patterns && !suffix.some(arg => rule.args_patterns!.some(pattern =>
      'literal' in pattern ? pattern.literal === arg : new RegExp(pattern.regex).test(arg),
    ))) continue;
    throw new Error(rule.reason);
  }
}

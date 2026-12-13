// codz cleanup: removes what the project no longer uses and moves hardcoded text
// into one place.
//
//   1. Unused assets: listed, then moved to .codz/trash/<id>/ after a yes.
//   2. Unused strings: entries of the strings class that no code reads.
//   3. Hardcoded text in screens: into the project's locale files when it has
//      them (codz locale extract), otherwise into a strings class:
//        Flutter          lib/core/constants/app_strings.dart  Text('Save') → Text(AppStrings.save)
//        React, RN, Next  src/constants/strings.ts             <p>Save</p> → <p>{strings.save}</p>
//      An existing strings file (app_strings.dart, strings.ts) is used where it is.

import { mkdirSync, renameSync } from 'node:fs';
import { dirname, join, posix } from 'node:path';
import { addDartImport, importUri } from '../adapters/flutterGen.ts';
import { matchBrace } from '../adapters/source.ts';
import { loadMap, toolDir } from '../core/cache.ts';
import { buildChangeSet, newId, safePath } from '../core/changeset.ts';
import { loadConfig } from '../core/config.ts';
import { isDir, readText, walk } from '../core/fsutil.ts';
import { ToolError, type Adapter, type ChangeSet, type ProjectMap } from '../core/types.ts';
import { DART_RESERVED, identifier, TS_RESERVED } from '../input/naming.ts';
import { readLocales } from './locale.ts';
import { addTsImport, findDart, findJsx, planLocaleExtract, slugOf, type Found } from './localeExtract.ts';

export { findUnusedAssets } from './assets.ts';

/** Moves files into .codz/trash/<id>/, keeping their paths, so nothing is lost. Returns the trash folder. */
export function trashFiles(root: string, files: string[]): string {
  const dir = toolDir(root, 'trash', newId());
  for (const f of files) {
    const dest = join(dir, f);
    mkdirSync(dirname(dest), { recursive: true });
    renameSync(safePath(root, f), dest);
  }
  return posix.relative(root.replace(/\\/g, '/'), dir.replace(/\\/g, '/'));
}

type Lang = 'dart' | 'ts';

interface StringsClass {
  lang: Lang;
  file: string;
  /** Flutter: the class name (AppStrings); TS: the exported object (strings). */
  name: string;
  exists: boolean;
  /** Text → entry name, for entries already there. */
  entries: Map<string, string>;
}

const DART_ENTRY = /^[ \t]*static const (?:String\s+)?(\w+)\s*=\s*'((?:[^'\\\n]|\\.)*)';[ \t]*$/gm;
/** Text with values: static String hiName(Object name) => 'Hi $name'; */
const DART_FN = /^[ \t]*static String (\w+)\([^)\n]*\)\s*=>\s*'((?:[^'\\\n]|\\.)*)';[ \t]*$/gm;
/** A Dart string body with $name / ${name} → the {name} form findDart gives. */
const dartTemplate = (body: string) => unescape(body.replace(/(?<!\\)\$\{(\w+)\}|(?<!\\)\$(\w+)/g, (_m, a?: string, b?: string) => `{${a ?? b}}`));
const TS_ENTRY = /^[ \t]*(\w+):\s*'((?:[^'\\\n]|\\.)*)',?[ \t]*$/gm;
const unescape = (s: string) => s.replace(/\\(.)/g, '$1');
const dartLit = (s: string) => `'${s.replace(/\\/g, '\\\\').replace(/'/g, "\\'").replace(/\$/g, '\\$')}'`;
const tsLit = (s: string) => `'${s.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;

function langOf(adapter: Adapter): Lang | null {
  if (adapter.id === 'flutter') return 'dart';
  if (adapter.id === 'react-native' || adapter.id === 'nextjs' || adapter.id === 'react') return 'ts';
  return null;
}

/** The project's strings class, or where a new one goes (its constants folder). */
function stringsClass(root: string, map: ProjectMap, lang: Lang): StringsClass {
  if (lang === 'dart') {
    const found = walk(root, 'lib', { exts: ['.dart'] }).find((f) => /(^|\/)(app_)?strings\.dart$/.test(f) && /class\s+\w*Strings\b/.test(readText(join(root, f)) ?? ''));
    const dir = ['lib/core/constants', 'lib/constants', 'lib/app/constants', 'lib/utils/constants'].find((d) => isDir(join(root, d))) ?? (isDir(join(root, 'lib/core')) ? 'lib/core/constants' : 'lib/constants');
    const file = found ?? `${dir}/app_strings.dart`;
    const text = found ? readText(join(root, found))! : '';
    const name = /class\s+(\w*Strings)\b/.exec(text)?.[1] ?? 'AppStrings';
    const entries = new Map([...text.matchAll(DART_ENTRY)].map((m): [string, string] => [unescape(m[2]), m[1]]));
    for (const m of text.matchAll(DART_FN)) entries.set(dartTemplate(m[2]), m[1]);
    return { lang, file, name, exists: Boolean(found), entries };
  }
  const src = map.conventions.srcDir || (isDir(join(root, 'src')) ? 'src' : '.');
  const found = ['src', 'app', 'lib', 'constants', 'utils'].flatMap((d) => walk(root, d, { exts: ['.ts'] })).find((f) => /(^|\/)strings\.ts$/.test(f) && /export const strings\b/.test(readText(join(root, f)) ?? ''));
  const file = found ?? posix.join(src, 'constants/strings.ts');
  const text = found ? readText(join(root, found))! : '';
  return { lang, file, name: 'strings', exists: Boolean(found), entries: new Map([...text.matchAll(TS_ENTRY)].map((m) => [unescape(m[2]), m[1]])) };
}

/** Screen files to look in, without tests, generated files and the strings class itself. */
function sourceFiles(root: string, lang: Lang, skip: string): string[] {
  if (lang === 'dart') return walk(root, 'lib', { exts: ['.dart'] }).filter((f) => f !== skip && !/\.(g|freezed)\.dart$|(^|\/)(l10n|gen)\//.test(f));
  return ['app', 'components', 'screens', 'src'].flatMap((d) => walk(root, d, { exts: ['.ts', '.tsx', '.js', '.jsx'] })).filter((f) => f !== skip && !/\.(test|spec|stories)\.[jt]sx?$|(^|\/)__tests__\//.test(f));
}

/** Entries of the strings class that no other file reads (AppStrings.x, strings.x). */
export async function planUnusedStrings(root: string, adapter: Adapter): Promise<ChangeSet> {
  const lang = langOf(adapter);
  const summary: string[] = [];
  const files = new Map<string, string>();
  const { map } = await loadMap(root, adapter, loadConfig(root).conventions);
  const sc = lang ? stringsClass(root, map, lang) : null;
  if (!sc?.exists) {
    summary.push('No strings class yet, so no unused strings.');
    return buildChangeSet(root, 'cleanup', { files, summary, warnings: [], generated: [] });
  }
  const code = sourceFiles(root, sc.lang, sc.file).map((f) => readText(join(root, f)) ?? '').join('\n');
  const text = readText(join(root, sc.file))!;
  const unused = [...sc.entries.values()].filter((n) => !new RegExp(`\\.${n}\\b`).test(code));
  if (!unused.length) summary.push(`Every entry in ${sc.file} is used.`);
  else {
    const drop = (line: string, n: string) => (unused.includes(n) ? '\u0000' : line);
    const next = sc.lang === 'dart' ? text.replace(DART_ENTRY, drop).replace(DART_FN, drop) : text.replace(TS_ENTRY, drop);
    files.set(sc.file, next.replace(/\u0000\r?\n/g, ''));
    summary.push(`Remove ${unused.length} unused string${unused.length === 1 ? '' : 's'} from ${sc.file}: ${unused.join(', ')}`);
  }
  return buildChangeSet(root, 'cleanup', { files, summary, warnings: [], generated: [] });
}

/** Hardcoded text in screens → the locale files (when the project has them) or the strings class. */
export async function planHardcodedStrings(root: string, adapter: Adapter, only: string[] = []): Promise<ChangeSet> {
  const { map } = await loadMap(root, adapter, loadConfig(root).conventions);
  // A localized project (or Android, where strings.xml is the place) keeps its own way.
  if (adapter.id === 'ios') return buildChangeSet(root, 'cleanup', { files: new Map(), summary: ['SwiftUI already localizes Text("…") literals through a String Catalog, so text stays where it is.'], warnings: [], generated: [] });
  if (adapter.id === 'android' || readLocales(root, map)) return planLocaleExtract(root, adapter, only);
  const lang = langOf(adapter);
  if (!lang) throw new ToolError('not_supported', `codz cleanup moves text for Flutter, React, React Native, Next.js and Android; this project uses the ${adapter.id} adapter.`);
  const sc = stringsClass(root, map, lang);
  const files = new Map<string, string>();
  const summary: string[] = [];
  const warnings: string[] = [];
  const targets = only.length ? only.map((f) => f.replace(/\\/g, '/').replace(/^\.\//, '')) : sourceFiles(root, lang, sc.file).filter((f) => /\.(dart|tsx|jsx)$/.test(f));
  const found: Found[] = [];
  for (const f of targets) {
    const t = readText(join(root, f));
    if (t === null) throw new ToolError('not_found', `No file ${f}.`);
    found.push(...(lang === 'dart' ? findDart(f, t) : findJsx(f, t)));
  }
  if (!found.length) {
    summary.push('No hardcoded text in the screens.');
    return buildChangeSet(root, 'cleanup', { files, summary, warnings, generated: [] });
  }
  // Same text, same entry; new names never clash with existing ones.
  const reserved = lang === 'dart' ? DART_RESERVED : TS_RESERVED;
  const taken = new Set(sc.entries.values());
  const added: { name: string; text: string; args: string[] }[] = [];
  const nameOf = (text: string, args: string[]) => {
    let n = sc.entries.get(text);
    if (n) return n;
    const base = identifier(slugOf(text), reserved) || 'text';
    n = base;
    for (let k = 2; taken.has(n); k++) n = `${base}${k}`;
    taken.add(n);
    sc.entries.set(text, n);
    added.push({ name: n, text, args });
    return n;
  };
  for (const h of [...found].sort((a, b) => (a.file === b.file ? a.start - b.start : 0))) nameOf(h.text, h.args.map((a) => a.name)); // in reading order, so the class reads like the screens
  const byFile = new Map<string, Found[]>();
  for (const h of found) byFile.set(h.file, [...(byFile.get(h.file) ?? []), h]);
  for (const [f, hits] of byFile) {
    let t = readText(join(root, f))!;
    for (const h of [...hits].sort((a, b) => b.start - a.start)) {
      const ref = `${sc.name}.${nameOf(h.text, h.args.map((a) => a.name))}${h.args.length ? `(${h.args.map((a) => a.expr).join(', ')})` : ''}`;
      const code = lang === 'dart' ? ref : h.kind === 'jsx-attr' ? `${h.attr}={${ref}}` : `{${ref}}`;
      t = t.slice(0, h.start) + code + t.slice(h.end);
    }
    if (lang === 'dart') t = addDartImport(t, importUri(f, sc.file, map.conventions));
    else {
      const rel = posix.relative(posix.dirname(f), sc.file).replace(/\.ts$/, '');
      t = addTsImport(t, [sc.name], rel.startsWith('.') ? rel : `./${rel}`);
    }
    files.set(f, t);
    summary.push(`Update ${f}: ${hits.length} text${hits.length === 1 ? '' : 's'} → ${sc.name}`);
  }
  // The strings class: new entries at the end.
  if (added.length) {
    const lines = added.map(({ name, text, args }) => {
      if (lang === 'ts') return `  ${name}: ${tsLit(text)},`;
      if (!args.length) return `  static const ${name} = ${dartLit(text)};`;
      // {name} → $name, or ${name} when a letter follows.
      const body = args.reduce((b, a) => b.replace(new RegExp(`\\{${a}\\}(\\w?)`, 'g'), (_m, next: string) => (next ? `\${${a}}${next}` : `$${a}`)), dartLit(text));
      return `  static String ${name}(${args.map((a) => `Object ${a}`).join(', ')}) => ${body};`;
    });
    let text: string;
    if (!sc.exists) text = lang === 'dart' ? `/// Text shown in the app, in one place.\nabstract final class ${sc.name} {\n${lines.join('\n')}\n}\n` : `/** Text shown in the app, in one place. */\nexport const strings = {\n${lines.join('\n')}\n} as const;\n`;
    else {
      const cur = readText(join(root, sc.file))!;
      const open = lang === 'dart' ? new RegExp(`class\\s+${sc.name}\\b[^{]*\\{`).exec(cur) : /export const strings\b[^{]*\{/.exec(cur);
      if (!open) throw new ToolError('parse_failed', `Cannot find ${sc.name} in ${sc.file}.`);
      const close = matchBrace(cur, open.index + open[0].length - 1, lang);
      const head = cur.slice(0, close).replace(/\s*$/, '');
      text = `${head}${lang === 'ts' && !/[,{]$/.test(head) ? ',' : ''}\n${lines.join('\n')}\n${cur.slice(close)}`;
    }
    files.set(sc.file, text);
    summary.unshift(`${sc.exists ? 'Update' : 'Create'} ${sc.file}: ${added.length} string${added.length === 1 ? '' : 's'} in ${sc.name}`);
  }
  return buildChangeSet(root, 'cleanup', { files, summary, warnings, generated: [] });
}

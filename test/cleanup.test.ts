// codz cleanup: unused assets to the trash, unused strings out, hardcoded text into a strings class.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { ADAPTERS } from '../src/adapters/index.ts';
import { applyChangeSet } from '../src/core/changeset.ts';
import type { Adapter } from '../src/core/types.ts';
import { findUnusedAssets, planHardcodedStrings, planUnusedStrings, trashFiles } from '../src/skills/cleanup.ts';
import { cleanup, copyFixture } from './helpers.ts';

const apply = (dir: string, cs: Parameters<typeof applyChangeSet>[1]) => applyChangeSet(dir, cs, { allowDirty: true, format: false, verify: false });
const read = (dir: string, f: string) => readFileSync(join(dir, f), 'utf8');
const put = (dir: string, f: string, text = 'x') => {
  mkdirSync(dirname(join(dir, f)), { recursive: true });
  writeFileSync(join(dir, f), text);
};

describe('codz cleanup', () => {
  it('Flutter: unused assets go to the trash; text moves into AppStrings; unused entries go', async () => {
    const dir = copyFixture('flutter-getit');
    const a = ADAPTERS.flutter as Adapter;
    try {
      put(dir, 'assets/images/logo.png');
      put(dir, 'assets/images/old.png');
      put(dir, 'assets/flags/in.png');
      put(dir, 'lib/screens/flag.dart', "import 'package:flutter/material.dart';\n\nWidget flag(String code) => Image.asset('assets/flags/$code.png');\n");
      put(dir, 'lib/screens/home_screen.dart', "import 'package:flutter/material.dart';\n\nWidget home(String name) => Column(children: [Image.asset('assets/images/logo.png'), const Text('Home'), Text('Hi $name')]);\n");
      assert.deepEqual(await findUnusedAssets(dir, a), { unused: ['assets/images/old.png'], maybe: ['assets/flags/in.png'] });
      const trash = trashFiles(dir, ['assets/images/old.png']);
      assert.ok(!existsSync(join(dir, 'assets/images/old.png')));
      assert.ok(existsSync(join(dir, trash, 'assets/images/old.png')), 'kept in the trash');

      const cs = await planHardcodedStrings(dir, a);
      apply(dir, cs);
      const file = 'lib/constants/app_strings.dart';
      assert.match(read(dir, file), /abstract final class AppStrings \{\n {2}static const home = 'Home';\n {2}static String hi\(Object name\) => 'Hi \$name';\n\}/);
      const page = read(dir, 'lib/screens/home_screen.dart');
      assert.match(page, /const Text\(AppStrings\.home\)/);
      assert.match(page, /Text\(AppStrings\.hi\(name\)\)/);
      assert.match(page, /import '.*app_strings\.dart';/);
      assert.equal((await planHardcodedStrings(dir, a)).changes.length, 0, 'a second run changes nothing');

      writeFileSync(join(dir, file), read(dir, file).replace(/\}\n$/, "  static const gone = 'Gone';\n  static String bye(Object name) => 'Bye ${name}!';\n}\n"));
      const unused = await planUnusedStrings(dir, a);
      apply(dir, unused);
      assert.doesNotMatch(read(dir, file), /gone|bye/);
      assert.match(read(dir, file), /static const home/);
      assert.match(read(dir, file), /static String hi/);
    } finally {
      cleanup(dir);
    }
  });

  it('Next.js: JSX text into strings.ts, imported', async () => {
    const dir = copyFixture('nextjs-plain');
    const a = ADAPTERS.nextjs as Adapter;
    try {
      put(dir, 'src/components/Empty.tsx', "export function Empty() {\n  return <p title=\"Empty list\">Nothing here yet</p>;\n}\n");
      apply(dir, await planHardcodedStrings(dir, a, ['src/components/Empty.tsx']));
      const strings = read(dir, 'src/constants/strings.ts');
      assert.match(strings, /export const strings = \{\n {2}emptyList: 'Empty list',\n {2}nothingHereYet: 'Nothing here yet',\n\} as const;/);
      const c = read(dir, 'src/components/Empty.tsx');
      assert.match(c, /import \{ strings \} from '\.\.\/constants\/strings';/);
      assert.match(c, /<p title=\{strings\.emptyList\}>\{strings\.nothingHereYet\}<\/p>/);
    } finally {
      cleanup(dir);
    }
  });

  it('iOS: text is left to the String Catalog, without failing the command', async () => {
    const dir = copyFixture('ios-swiftui');
    try {
      const cs = await planHardcodedStrings(dir, ADAPTERS.ios as Adapter);
      assert.equal(cs.changes.length, 0);
      assert.match(cs.summary.join('\n'), /String Catalog/);
    } finally {
      cleanup(dir);
    }
  });

  it('--check changes nothing and exits 1 until the project is clean', () => {
    const dir = copyFixture('nextjs-plain');
    const cli = (...args: string[]) => spawnSync(process.execPath, [join(import.meta.dirname, '../bin/codz.js'), 'cleanup', ...args, '--allow-dirty', '--no-verify', '--no-format'], { cwd: dir, encoding: 'utf8' });
    try {
      const before = read(dir, 'src/app/page.tsx');
      const r = cli('--check');
      assert.equal(r.status, 1, r.stdout + r.stderr);
      assert.match(r.stdout, /Run codz cleanup/);
      assert.equal(read(dir, 'src/app/page.tsx'), before, 'nothing written');
      assert.equal(cli('--yes').status, 0);
      assert.equal(cli('--check').status, 0);
    } finally {
      cleanup(dir);
    }
  });
});

// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';

const root = join(import.meta.dirname, '..');
const baseline = join(root, 'tests/app-diagnostics.txt');
// Named ancestors survive unrelated line shifts and distinguish otherwise
// identical error sites in separate functions, methods and assigned callbacks.
function declarationPath(file: ts.SourceFile, position: number) {
  const names: string[] = [];
  function visit(node: ts.Node): boolean {
    if (position < node.pos || position >= node.end) return false;
    if ((ts.isFunctionLike(node) || ts.isClassLike(node) ||
        ts.isVariableDeclaration(node) || ts.isPropertyAssignment(node)) && node.name)
      names.push(node.name.getText(file));
    ts.forEachChild(node, visit);
    return true;
  }
  visit(file);
  return names;
}


function report(d: ts.Diagnostic) {
  const message = ts.flattenDiagnosticMessageText(d.messageText, '\n');
  if (!d.file || d.start === undefined) throw new Error(message);
  const {line, character} = d.file.getLineAndCharacterOfPosition(d.start);
  const file = d.file === program.getSourceFile(join(root, 'static/app.js')) ? 'app.js'
    : program.isSourceFileDefaultLibrary(d.file) ? d.file.fileName.split('/').pop() : undefined;
  if (!file) throw new Error(d.file.fileName + ': ' + message);
  const source = d.file.text.slice(d.file.getPositionOfLineAndCharacter(line, 0),
    d.file.getLineEndOfPosition(d.start));
  // Ignore shifts after removing a slice, but keep the exact line and column.
  const identity = [file, source, character, message, declarationPath(d.file, d.start)];
  const key = createHash('sha256').update(JSON.stringify(identity))
    .digest('hex').slice(0, 20);
  return {key: d.code + '-' + key, text: file + '(' + (line + 1) + ',' + (character + 1) +
    ') TS' + d.code + ': ' + message};
}

const config = ts.getParsedCommandLineOfConfigFile(join(root, 'tsconfig.app.json'), {}, {
  ...ts.sys, onUnRecoverableConfigFileDiagnostic(d) { throw new Error(String(d.messageText)); },
});
if (!config || config.errors.length || !config.options.checkJs || !config.options.strict)
  throw new Error('Expected a valid strict checkJs project');
const program = ts.createProgram(config.fileNames, config.options);
if (!program.getSourceFile(join(root, 'static/app.js'))) throw new Error('Missing app.js');
const diagnostics = ts.getPreEmitDiagnostics(program).map(report);
const remaining = new Map<string, number>();
for (const key of readFileSync(baseline, 'utf8').trim().split(/\s+/).filter(Boolean))
  remaining.set(key, (remaining.get(key) ?? 0) + 1);
const added = diagnostics.filter(({key}) => {
  const count = remaining.get(key) ?? 0;
  if (!count) return true;
  remaining.set(key, count - 1);
  return false;
});
console.log(diagnostics.length + ' diagnostics in the app project');
if (added.length) {
  for (const diagnostic of added) console.error(diagnostic.text);
  throw new Error(added.length + ' new diagnostics');
}
if ([...remaining.values()].some(Boolean)) {
  if (!process.argv.includes('--shrink')) throw new Error('Remove resolved diagnostics with npm run check:app -- --shrink');
  const keys = diagnostics.map(d => d.key).sort();
  const lines = [];
  for (let i = 0; i < keys.length; i += 5) lines.push(keys.slice(i, i + 5).join(' '));
  writeFileSync(baseline, lines.length ? lines.join('\n') + '\n' : '');
}

// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// Read-only documentation checks: never run OpenCode.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {test} from 'node:test';

const REPO = path.resolve(import.meta.dirname, '..');
const read = (name: string) => fs.readFileSync(path.join(REPO, name), 'utf8');

test('the security documentation describes the current private config API probe', () => {
  const security = read('SECURITY.md').split('### The OpenCode preset\n')[1].split('\n### ')[0];
  assert.match(security, /opencode api get/);
  assert.match(security, /\/api\/config/);
  assert.match(security, /location\[directory\]/);
  assert.match(security, /--standalone/);
  assert.doesNotMatch(security, /opencode debug config/);
  assert.match(security, /no shared-service fallback/i);
});

test('native probe evidence is version-specific', () => {
  const security = read('SECURITY.md').split('### The OpenCode preset\n')[1].split('\n### ')[0];
  assert.match(security, /2\.0\.28-native1m\.1/);
  assert.match(security, /2\.3\.0 is not verified/);
});

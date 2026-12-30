// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import assert from 'node:assert/strict';
import type {Locator} from 'playwright-core';

export async function assertGitHubTokenLink(container: Locator): Promise<void> {
  const link = container.getByRole('link', {name: 'Create a GitHub token'});
  const url = new URL((await link.getAttribute('href', {timeout: 3000}))!);
  assert.equal(url.origin, 'https://github.com');
  assert.equal(url.pathname, '/settings/personal-access-tokens/new');
  assert.deepEqual(Object.fromEntries(url.searchParams), {
    name: 'Session Mesh forge watch', expires_in: '90', pull_requests: 'read', actions: 'read', issues: 'read',
  });
  assert.equal(await link.getAttribute('target'), '_blank');
  assert.equal(await link.getAttribute('rel'), 'noopener noreferrer');
}

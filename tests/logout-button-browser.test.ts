// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

// The sidebar footer's two logout buttons in a real browser (the API: tests/test_logout_all.py).
// Replaces tests/browser/test_logout_button.py. Needs MESH_CHROMIUM and MESH_PTYHOST_CMD.
import assert from 'node:assert/strict';
import {beforeEach, afterEach, describe, test} from 'node:test';
import {Batch0Mesh, goto, skip, ui, type DialogPage} from './browser-fixtures/batch0-harness.ts';

describe('logout buttons', {skip}, () => {
  let mesh: Batch0Mesh;
  let page: DialogPage;
  beforeEach(async () => {
    mesh = new Batch0Mesh();
    await mesh.start();
    page = await mesh.page();
  });
  afterEach(async () => { await mesh.stop(); });

  /** Signed in, on the interface, with the logout popover open. */
  async function loggedIn(): Promise<void> {
    await mesh.signInContext(page.context());
    await goto(page, `${mesh.base}/`);
    await page.locator('[popovertarget="logout-pop"]').click();
    await page.locator('#btn-logout').waitFor({state: 'visible', timeout: 10000});
  }
  const cookieNames = async (): Promise<string[]> => (await page.context().cookies()).map(cookie => cookie.name);

  test('quitter clears this browser only', async () => {
    await loggedIn();
    await page.locator('#btn-logout').click();
    await page.waitForURL('**/login');
    assert.ok(!(await cookieNames()).includes('mesh_auth'));
    assert.equal(mesh.generation(), 0);   // the other devices keep their login
  });

  test('all devices asks first and cancelling changes nothing', async () => {
    await loggedIn();   // the fixture's page dismisses dialogs and records them
    await page.locator('#btn-logout-all').click();
    await page.waitForTimeout(300);
    assert.deepEqual(page.dialogs, [ui('logout.allConfirm')]);
    assert.equal(mesh.generation(), 0);
    assert.ok(!page.url().includes('/login'));
  });

  test('all devices confirmed logs everyone out', async () => {
    await loggedIn();
    const otherDevice = await mesh.context();
    await mesh.signInContext(otherDevice);
    const sessions = `${mesh.base}/api/sessions`;
    assert.equal((await otherDevice.request.get(sessions)).status(), 200);
    assert.equal(mesh.generation(), 0);

    await page.evaluate(() => { window.confirm = () => true; });   // the fixture's handler would dismiss a real dialog
    await page.locator('#btn-logout-all').click();
    await page.waitForURL('**/login');
    assert.equal(mesh.generation(), 1);
    assert.ok(!(await cookieNames()).includes('mesh_auth'));
    assert.equal((await otherDevice.request.get(sessions)).status(), 401);
  });
});

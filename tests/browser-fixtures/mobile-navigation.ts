// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import type {Page} from 'playwright-core';

// Exercise the visible navigation path: Actions lives inside the Sessions drawer.
export async function openMobileActions(page: Page, touch = false): Promise<void> {
  const press = async (selector: string) => {
    if (touch) await page.locator(selector).tap();
    else await page.locator(selector).click();
  };
  if (!await page.locator('body').evaluate(body => body.classList.contains('drawer'))) {
    await press('#btn-menu');
  }
  await press('#btn-mobile-actions');
}

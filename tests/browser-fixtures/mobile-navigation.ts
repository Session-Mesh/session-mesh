// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import type {Page} from 'playwright-core';

// Actions is reachable from the compact header even when Sessions is closed.
export async function openMobileActions(page: Page, touch = false): Promise<void> {
  const press = async (selector: string) => {
    if (touch) await page.locator(selector).tap();
    else await page.locator(selector).click();
  };
  await press('#btn-mobile-actions');
}

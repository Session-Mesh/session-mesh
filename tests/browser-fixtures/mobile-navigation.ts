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
  // The drawer slides in from beyond the viewport. Wait for a real hit target
  // before clicking or tapping its Actions control.
  await page.waitForFunction(() => {
    const button = document.querySelector<HTMLElement>('#btn-mobile-actions');
    if (!button) return false;
    const style = getComputedStyle(button);
    const rect = button.getBoundingClientRect();
    if (style.display === 'none' || style.visibility !== 'visible' || rect.width === 0 || rect.height === 0
      || rect.left < 0 || rect.top < 0 || rect.right > innerWidth || rect.bottom > innerHeight) return false;
    const target = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
    return !!target && (target === button || button.contains(target));
  }, null, {timeout: 5_000});
  await press('#btn-mobile-actions');
}

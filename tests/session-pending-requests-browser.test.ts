// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import assert from "node:assert/strict";
import { test } from "node:test";
import { Desk, launch, PHONE, skip } from "./browser-fixtures/batch3-desk.ts";

declare function refresh(): Promise<unknown>;

const request = (id: string, model = null as string | null) => ({
  id, model, action: "create", state: "pending", preset: "codex", source: { id: "shared-session" },
});

for (const mobile of [false, true]) {
  test(`reopen a global pending request from the ${mobile ? "touch drawer" : "desktop sidebar"}`,
    { skip, timeout: 45_000 }, async () => {
      const browser = await launch();
      const desk = await Desk.start(browser);
      try {
        const context = await desk.context(mobile ? PHONE : { viewport: { width: 1100, height: 650 } });
        const page = await context.newPage();
        let rows: ReturnType<typeof request>[] = [];
        const writes: string[] = [];
        // Exercise the listing fallback: this fixture owns the pending requests.
        await page.routeWebSocket("**/ws/control/events", socket => socket.close());
        await page.route("**/api/sessions*", async route => {
          const response = await route.fetch();
          const body = await response.json();
          await route.fulfill({ response, json: { ...body, sessionRequests: rows } });
        });
        await page.route("**/api/session-actions/**", route => {
          writes.push(route.request().url());
          return route.fulfill({ status: 409, json: { error: "fixture" } });
        });
        await desk.signIn(page);
        await page.bringToFront();
        const consent = page.locator("#dlg-session-request");
        const trigger = page.locator("#btn-pending-session-requests");
        const queue = page.locator("#dlg-pending-session-requests");
        rows = [request("shared"), request("shared")];
        await page.evaluate(() => refresh());
        if (mobile) {
          assert.equal(await consent.isVisible(), false, "phone decisions wait for an explicit choice");
          await page.waitForFunction(() => document.getElementById("btn-menu")?.dataset.badge === "1");
          if (!await page.locator("body.drawer").count()) await page.locator("#btn-menu").tap();
          await page.locator('[data-session-filter="decisions"]').tap();
          const decisions = page.locator('#list [data-mobile-decision="session"]');
          await decisions.first().waitFor();
          assert.equal(await decisions.count(), 1);
          await decisions.tap();
        }
        await consent.waitFor({ state: "visible" });
        if (mobile) await consent.locator('[value="later"]').tap();
        else await page.keyboard.press("Escape");
        await consent.waitFor({ state: "hidden" });
        await page.evaluate(() => refresh());
        assert.equal(await consent.isVisible(), false);
        await trigger.waitFor({ state: "visible" });
        assert.match((await trigger.getAttribute("aria-label")) ?? "", /\(1\)$/);
        await trigger.click();
        const row = queue.locator("[data-pending-request]");
        await row.waitFor({ state: "visible" });
        assert.equal(await row.count(), 1);
        rows = [request("shared", "fresh-model")];
        await row.click();
        await consent.waitFor({ state: "visible" });
        assert.match(await consent.innerText(), /fresh-model/, "opening re-reads the request");
        await consent.locator('[value="later"]').click();
        await consent.waitFor({ state: "hidden" });
        await page.waitForFunction(() => document.activeElement?.id === "btn-pending-session-requests");
        await trigger.click();
        await row.waitFor({ state: "visible" });
        rows = [];
        await row.click();
        await page.waitForFunction(() => document.getElementById("pending-session-requests-status")?.textContent?.includes("expired"));
        assert.equal(await row.count(), 0);
        assert.equal(await consent.isVisible(), false);
        assert.deepEqual(writes, [], "dismissal or expiry never claims or decides anything");
      } finally {
        await desk.stop();
        await browser.close();
      }
    });
}

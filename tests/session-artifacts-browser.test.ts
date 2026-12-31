// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>
// Generated-asset component test, not full application acceptance.
import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdir, readFile } from "node:fs/promises";
import http from "node:http";
import { join } from "node:path";
import { chromium } from "playwright-core";
import { artifactChangeToken, artifactUnrecordedAt, parseSessionReferences, type createSessionArtifactsPanel } from "../static/session-artifacts.ts";
import { chromiumLaunchOptions } from "./helpers/browser-launch.ts";

const share = {
  connector: "notes", id: "share-1", kind: "note", title: "Shared copy",
  availability: "pending-target", url: "https://example.invalid/s/fixture#capability",
};
const note = {
  connector: "notes", id: "note-1", kind: "note", title: "Original note", link_kind: "note",
  availability: "observed-present", url: "https://example.invalid/notes/fixture.md",
  shares: [share],
};

test("Artifacts references validate the complete grouped Note and its independently bounded shares", () => {
  const parsed = parseSessionReferences({references: [note]});
  assert.deepEqual(parsed, [note]);
  assert.deepEqual(parseSessionReferences({references: [share]}), [share]);
  assert.deepEqual(parseSessionReferences({references: [{...note, shares: []}]}), [{...note, shares: []}]);
  const invalid = [
    [{...note, shares: [note]}],
    [note, share],
    [{...note, shares: [share, share]}],
    [{...note, shares: Array.from({length: 128}, (_, index) => ({...share, id: String(index)}))}],
    [{...note, shares: [{...share, url: "javascript:alert(1)"}]}],
    [{...note, shares: [{...share, url: "https://elsewhere.invalid/s/fixture"}]}],
    [{...note, shares: [{...share, availability: "revoked"}]}],
    [{...note, url: note.url + "#capability"}],
    [{...note, availability: "pending-target"}],
    [{...note, shares: undefined}],
    [{...share, shares: []}],
  ];
  for (const references of invalid) assert.throws(() => parseSessionReferences({references}));
});

test("Artifacts pane: internal scrolling, untrusted text, external link and stale response", {
  timeout:20000, skip:!process.env.MESH_CHROMIUM && !process.env.MESH_REQUIRE_BROWSER ? "MESH_CHROMIUM required" : false,
}, async () => {
  const js = await readFile(new URL("../static/pane-actions.js",import.meta.url),"utf8");
  const css = await readFile(new URL("../static/style.css",import.meta.url),"utf8");
  const en = JSON.parse(await readFile(new URL("../static/i18n/en.json",import.meta.url),"utf8"));
  const fr = JSON.parse(await readFile(new URL("../static/i18n/fr.json",import.meta.url),"utf8"));
  for (const key of Object.keys(en).filter(k => k.startsWith("artifacts."))) assert.equal(typeof fr[key],"string");
  let delay = false;
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let longList = false;
  let grouped = false;
  const server = http.createServer(async (req,res) => {
    if (req.url?.startsWith("/api/session-artifacts?")) {
      if (delay) {
        started.resolve();
        await release.promise;
      }
      const reference = {
        connector:"notes",id:"fixture",kind:"note",title:"<img src=x onerror=alert(1)>",
        availability:"pending-target",url:"https://example.invalid/s/fixture#capability",
      };
      const references = longList
        ? Array.from({length: 24}, (_, index) => ({...reference, id: `note-${index}`, title: `Note ${index + 1}`}))
        : grouped ? [{...note, title: reference.title, shares: [
          share, {...share, id: "share-2", title: "Former copy", availability: "revoked", url: null},
        ]}] : [reference];
      res.writeHead(200,{"content-type":"application/json"}).end(JSON.stringify({references}));
    } else if (req.url === "/pane-actions.js") res.writeHead(200,{"content-type":"text/javascript"}).end(js);
    else if (req.url === "/style.css") res.writeHead(200,{"content-type":"text/css"}).end(css);
    else res.writeHead(200,{"content-type":"text/html"}).end('<link rel="stylesheet" href="/style.css"><button id="open">Artifacts</button><button id="close">Close</button><div style="position:relative;height:min(260px,65vh)"><div id="artifact-host" class="detail"></div></div><script src="/pane-actions.js"></script>');
  });
  await new Promise<void>(resolve => server.listen(0,"127.0.0.1",resolve));
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
  try {
    browser = await chromium.launch(chromiumLaunchOptions(process.env.MESH_CHROMIUM || "", ["--no-sandbox"]));
    const page = await browser.newPage({viewport:{width:390,height:844}});
    page.setDefaultTimeout(4000);
    await page.goto(`http://127.0.0.1:${(server.address() as {port:number}).port}`);
    await page.evaluate((catalogue) => {
      const w = window as unknown as {
        MeshPaneActions: {createSessionArtifactsPanel: typeof createSessionArtifactsPanel};
        current: boolean;
        revalidate: () => void;
      };
      w.current = true;
      let panel: ReturnType<typeof createSessionArtifactsPanel>;
      document.querySelector<HTMLButtonElement>("#open")!.onclick = () => {
        panel = w.MeshPaneActions.createSessionArtifactsPanel({
          host: document.querySelector<HTMLElement>("#artifact-host")!,
          session: {name: "fixture", created: 1}, current: () => w.current, changeToken: () => null, unrecordedAt: () => null,
          translate: key => catalogue[key] ?? key, request: fetch,
        });
        w.revalidate = panel.revalidate;
        void panel.reload();
      };
      document.querySelector<HTMLButtonElement>("#close")!.onclick = () => panel.dispose();
    },en);
    await page.getByRole("button",{name:"Artifacts",exact:true}).click();
    await page.getByRole("link",{name:"Open externally"}).waitFor();
    const panel = page.getByRole("region", {name: "Artifacts", exact: true});
    assert.equal(await panel.locator("img").count(),0);
    assert.match(await panel.innerText(),/<img src=x/);
    const link = page.getByRole("link");
    assert.equal(await link.getAttribute("target"),"_blank");
    assert.equal(await link.getAttribute("rel"),"noopener noreferrer");
    assert.equal(await link.getAttribute("referrerpolicy"),"no-referrer");
    assert.ok((await panel.boundingBox())!.width <= 390);
    assert.equal(await page.locator("dialog").count(),0);
    await page.getByRole("button", {name: "Close", exact: true}).click();
    await panel.waitFor({state:"detached"});
    grouped = true;
    await page.getByRole("button", {name: "Artifacts", exact: true}).click();
    const noteLink = panel.getByRole("link", {name: "Open note"});
    const shareLink = panel.getByRole("link", {name: "Open share"});
    await shareLink.waitFor();
    assert.equal(await shareLink.getAttribute("aria-label"), null);
    assert.equal(await panel.locator("ul > li").count(), 1);
    assert.equal(await panel.getByRole("link").count(), 2);
    assert.equal(await noteLink.getAttribute("href"), note.url);
    assert.equal(await shareLink.getAttribute("href"), share.url);
    assert.match(await panel.innerText(), /Note created/);
    assert.match(await panel.innerText(), /Share minted; target not yet present/);
    assert.match(await panel.innerText(), /Former copy — Revoked through this connector/);
    for (const link of [noteLink, shareLink]) {
      assert.equal(await link.getAttribute("target"), "_blank");
      assert.equal(await link.getAttribute("rel"), "noopener noreferrer");
      assert.equal(await link.getAttribute("referrerpolicy"), "no-referrer");
    }
    await page.getByRole("button", {name: "Close", exact: true}).click();
    await panel.waitFor({state:"detached"});
    grouped = false;
    longList = true;
    await page.setViewportSize({width: 320, height: 400});
    await page.getByRole("button",{name:"Artifacts",exact:true}).click();
    const finalLink = panel.getByRole("link").last();
    await finalLink.waitFor();
    assert.equal(await panel.getByRole("link").count(), 24);
    assert.ok((await panel.boundingBox())!.height <= 260);
    assert.equal(await panel.evaluate(node => node.scrollHeight > node.clientHeight), true);
    await panel.hover();
    await page.mouse.wheel(0, 3600);
    await page.waitForFunction(() => document.querySelector(".session-artifacts")!.scrollTop > 0);
    await page.waitForFunction(() => {
      const panel = document.querySelector(".session-artifacts")!;
      const last = panel.querySelector("li:last-child a")!;
      return last.getBoundingClientRect().bottom <= panel.getBoundingClientRect().bottom;
    }, undefined, {timeout: 4000});
    await page.getByRole("button", {name: "Close", exact: true}).click();
    await panel.waitFor({state:"detached"});
    longList = false;
    delay = true;
    await page.getByRole("button",{name:"Artifacts",exact:true}).click();
    await started.promise;
    await page.evaluate(() => { (window as unknown as {current:boolean}).current = false; });
    release.resolve();
    await page.getByText("This session was replaced or closed.",{exact:false}).waitFor();
    assert.equal(await panel.getByRole("link").count(),0);
    await page.evaluate(() => {
      const fixture = window as unknown as { current: boolean; revalidate(): void };
      fixture.current = true;
      fixture.revalidate();
    });
    await panel.getByRole("link", {name: "Open externally"}).waitFor();
    await page.getByRole("button", {name: "Close", exact: true}).click();
  } finally { release.resolve(); await browser?.close(); await new Promise<void>(resolve => server.close(() => resolve())); }
});

test("Repeated share captions have distinct accessible names in English and French", {
  timeout: 20000, skip: !process.env.MESH_CHROMIUM && !process.env.MESH_REQUIRE_BROWSER ? "MESH_CHROMIUM required" : false,
}, async () => {
  const js = await readFile(new URL("../static/pane-actions.js", import.meta.url), "utf8");
  const css = await readFile(new URL("../static/style.css", import.meta.url), "utf8");
  const screenshotDir = process.env.MESH_SHOT_DIR;
  if (screenshotDir) await mkdir(screenshotDir, {recursive: true});
  const browser = await chromium.launch(chromiumLaunchOptions(process.env.MESH_CHROMIUM || "", ["--no-sandbox"]));
  try {
    for (const language of ["en", "fr"]) {
      const catalogue = JSON.parse(await readFile(new URL(`../static/i18n/${language}.json`, import.meta.url), "utf8"));
      for (const width of [390, 1440]) {
        const touch = width === 390;
        const page = await browser.newPage({viewport: {width, height: 844}, locale: language,
          hasTouch: touch, isMobile: touch});
        try {
          await page.setContent('<meta name="viewport" content="width=device-width, initial-scale=1"><div id="artifact-host" class="detail"></div>');
          await page.addStyleTag({content: css});
          await page.addScriptTag({content: js});
          for (const title of ["Shared copy", "https://example.invalid/s/title#placeholder"]) {
            const shares = [
              {...share, title},
              {...share, id: "share-2", title, availability: "revoked", url: null},
              {...share, id: "share-3", title, url: "https://example.invalid/s/second#placeholder"},
            ];
            await page.evaluate(({catalogue, references}) => {
              const w = window as unknown as {
                MeshPaneActions: {createSessionArtifactsPanel: typeof createSessionArtifactsPanel};
              };
              const panel = w.MeshPaneActions.createSessionArtifactsPanel({
                host: document.querySelector<HTMLElement>("#artifact-host")!,
                session: {name: "fixture", created: 1}, current: () => true, changeToken: () => null, unrecordedAt: () => null,
                translate: key => catalogue[key] ?? key,
                request: async () => new Response(JSON.stringify({references})),
              });
              return panel.reload();
            }, {catalogue, references: [{...note, shares}]});
            const panel = page.getByRole("region", {name: catalogue["artifacts.title"], exact: true});
            const caption = catalogue["artifacts.openShare"];
            const suffix = title.includes("//") ? "" : ` — ${title}`;
            const first = panel.getByRole("link", {name: `${caption} 1${suffix}`, exact: true});
            const second = panel.getByRole("link", {name: `${caption} 2${suffix}`, exact: true});
            assert.equal(await first.count(), 1);
            assert.equal(await second.count(), 1);
            if (title === "Shared copy") {
              const openNote = panel.getByRole("link", {name: catalogue["artifacts.openNote"], exact: true});
              assert.equal(await openNote.count(), 1);
              for (const link of [openNote, first, second]) {
                const geometry = await link.evaluate(anchor => {
                  const box = anchor.getBoundingClientRect();
                  const parent = anchor.parentElement!.getBoundingClientRect();
                  return {coarse: matchMedia("(pointer: coarse)").matches, display: getComputedStyle(anchor).display,
                    width: box.width, height: box.height, parentWidth: parent.width,
                    scrollWidth: anchor.scrollWidth, clientWidth: anchor.clientWidth};
                });
                assert.equal(geometry.coarse, touch);
                assert.ok(geometry.width <= geometry.parentWidth, `artifact link exceeds its row at ${width}px`);
                assert.ok(geometry.scrollWidth <= geometry.clientWidth, `artifact link text is clipped at ${width}px`);
                if (touch) assert.ok(geometry.height >= 44, `artifact target is only ${geometry.height}px high`);
                assert.equal(geometry.display, touch ? "block" : "inline-block");
              }
            }
            assert.equal(await first.textContent(), caption);
            assert.equal(await second.textContent(), caption);
            assert.equal(await first.getAttribute("href"), shares[0].url);
            assert.equal(await second.getAttribute("href"), shares[2].url);
            assert.equal(await panel.getByRole("link").count(), 3);
            assert.match(await panel.innerText(), new RegExp(catalogue["artifacts.state.revoked"]));
            if (screenshotDir && title === "Shared copy") {
              await panel.screenshot({path: join(screenshotDir, `notes-artifacts-${language}-${width}.png`)});
            }
          }
        } finally { await page.close(); }
      }
    }
  } finally { await browser.close(); }
});

test("An open Artifacts pane reads again only when a change is announced", {
  timeout: 20000, skip: !process.env.MESH_CHROMIUM && !process.env.MESH_REQUIRE_BROWSER ? "MESH_CHROMIUM required" : false,
}, async () => {
  const js = await readFile(new URL("../static/pane-actions.js", import.meta.url), "utf8");
  const en = JSON.parse(await readFile(new URL("../static/i18n/en.json", import.meta.url), "utf8"));
  const browser = await chromium.launch(chromiumLaunchOptions(process.env.MESH_CHROMIUM || "", ["--no-sandbox"]));
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(4000);
    await page.setContent('<div id="artifact-host"></div>');
    await page.addScriptTag({content: js});
    type Fixture = {
      MeshPaneActions: {createSessionArtifactsPanel: typeof createSessionArtifactsPanel};
      references: unknown[] | null; reads: number; token: string | null; unrecordedAt: number | null; row: Element | null;
      panel: ReturnType<typeof createSessionArtifactsPanel>;
    };
    await page.evaluate(({catalogue, references}) => {
      const w = window as unknown as Fixture;
      w.references = references;
      w.reads = 0;
      w.token = null;
      w.unrecordedAt = null;
      w.panel = w.MeshPaneActions.createSessionArtifactsPanel({
        host: document.querySelector<HTMLElement>("#artifact-host")!,
        session: {name: "fixture", created: 1}, current: () => true, changeToken: () => w.token, unrecordedAt: () => w.unrecordedAt,
        translate: key => catalogue[key] ?? key,
        request: async () => {
          w.reads++;
          return w.references ? new Response(JSON.stringify({references: w.references})) : new Response("", {status: 503});
        },
      });
      return w.panel.reload();
    }, {catalogue: en, references: [{...note, shares: []}] as unknown[]});
    const panel = page.getByRole("region", {name: "Artifacts", exact: true});
    const noteLink = panel.getByRole("link", {name: "Open note"});
    const shareLink = panel.getByRole("link", {name: "Open share"});
    const reads = () => page.evaluate(() => (window as unknown as Fixture).reads);
    const serve = (references: unknown[] | null) =>
      page.evaluate(value => { (window as unknown as Fixture).references = value; }, references);
    // One control message, and the read it may start.
    const announce = (token: string | null) => page.evaluate(async value => {
      const w = window as unknown as Fixture;
      w.token = value;
      w.panel.notified();
      w.panel.revalidate();
      for (let n = 0; n < 20; n++) await Promise.resolve();
    }, token);
    await noteLink.waitFor();
    await noteLink.focus();
    await page.evaluate(() => { (window as unknown as Fixture).row = document.querySelector("li"); });

    await announce(null);
    assert.equal(await reads(), 1, "nothing announced, nothing read");
    await announce("one:0");
    assert.equal(await reads(), 2, "the first notice closes the gap before the socket connected");
    assert.equal(await page.evaluate(() => (window as unknown as Fixture).row === document.querySelector("li")), true,
      "an unchanged catalogue is not drawn again");
    await announce("one:0");
    assert.equal(await reads(), 2, "a message without a change for this session does not read");

    await serve([note]);
    await announce("one:1");
    await shareLink.waitFor();
    assert.equal(await reads(), 3);
    assert.equal(await shareLink.getAttribute("href"), share.url);
    assert.equal(await noteLink.evaluate(link => link === document.activeElement), true, "focus stays on the same link");

    await serve(null);
    await announce("one:2");
    await panel.getByText("Artifact references unavailable.", {exact: false}).waitFor();
    assert.equal(await panel.getByRole("link").count(), 0, "an unconfirmed catalogue shows no link");
    await serve([note]);
    await announce("one:2");
    await shareLink.waitFor();
    assert.equal(await panel.getByText("Artifact references unavailable.", {exact: false}).count(), 0);

    // A reference that was not saved is reported without another read, and whatever the catalogue answers.
    const warning = panel.locator(".session-artifacts-unrecorded");
    const unrecorded = (at: number | null) => page.evaluate(value => { (window as unknown as Fixture).unrecordedAt = value; }, at);
    assert.equal(await warning.textContent(), "");
    const before = await reads();
    await unrecorded(1000);
    await announce("one:2");
    assert.equal(await reads(), before);
    assert.ok((await warning.innerText()).startsWith(en["artifacts.unrecorded"]));
    assert.equal(await warning.getAttribute("role"), "status");
    assert.equal(await warning.locator("time").getAttribute("datetime"), "1970-01-01T00:16:40.000Z");
    assert.equal(await shareLink.count(), 1, "the confirmed links stay");
    await serve(null);
    await unrecorded(2000);
    await announce("one:3");
    await panel.getByText("Artifact references unavailable.", {exact: false}).waitFor();
    assert.equal(await warning.locator("time").getAttribute("datetime"), "1970-01-01T00:33:20.000Z");
    await unrecorded(null);
    await announce("one:3");
    assert.equal(await warning.textContent(), "");
  } finally { await browser.close(); }
});

test("An unrecorded operation concerns one exact incarnation", () => {
  const session = {name: "fixture", created: 1.5};
  const rows = [null, {session: "other", created: 1.5, at: 3}, {session: "fixture", created: 2, at: 4}];
  assert.equal(artifactUnrecordedAt(undefined, session), null);
  assert.equal(artifactUnrecordedAt(rows, session), null);
  assert.equal(artifactUnrecordedAt([...rows, {session: "fixture", created: 1.5, at: 5}], session), 5);
  assert.equal(artifactUnrecordedAt([{session: "fixture", created: 1.5, at: "5"}], session), null);
});

test("A change notice concerns one exact incarnation, or every session", () => {
  const session = {name: "fixture", created: 1.5};
  const change = (name: string | null, created: number | null, revision: unknown) => ({session: name, created, revision});
  assert.equal(artifactChangeToken(null, [], session), null);
  assert.equal(artifactChangeToken("a", undefined, session), null);
  assert.equal(artifactChangeToken("a", [change("other", 1.5, 4), change("fixture", 2, 5), null, change("fixture", 1.5, "6")], session), "a:0");
  assert.equal(artifactChangeToken("a", [change("fixture", 1.5, 3)], session), "a:3");
  assert.equal(artifactChangeToken("a", [change(null, null, 7), change("fixture", 1.5, 3)], session), "a:7");
  assert.notEqual(artifactChangeToken("b", [], session), artifactChangeToken("a", [], session), "a restarted server reads again");
});

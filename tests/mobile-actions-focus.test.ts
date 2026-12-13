// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Atacama <contact@atacama.tech>

import assert from 'node:assert/strict';
import path from 'node:path';
import {test} from 'node:test';
import type {Page} from 'playwright-core';
import {openMobileActions} from './browser-fixtures/mobile-navigation.ts';
import {ProjectsUiFixture} from './helpers/projects-ui.ts';

const root=path.resolve(import.meta.dirname,'..');
const focusedId=(page:Page)=>page.evaluate(()=>document.activeElement?.id??'');
const mobileActionsReachable=(page:Page)=>page.evaluate(()=>{
  const button=document.querySelector<HTMLElement>('#btn-mobile-actions');
  if(!button)return false;
  const rect=button.getBoundingClientRect();
  const target=document.elementFromPoint(rect.left+rect.width/2,rect.top+rect.height/2);
  return rect.width>0&&rect.height>0&&rect.left>=0&&rect.top>=0&&rect.right<=innerWidth&&rect.bottom<=innerHeight
    &&!!target&&(target===button||button.contains(target));
});
const dialogClosed=(page:Page)=>page.evaluate(()=>new Promise<void>(resolve=>{
  const sheet=document.querySelector<HTMLDialogElement>('#mobile-actions-sheet')!;
  if(!sheet.open){setTimeout(resolve,0);return;}
  sheet.addEventListener('close',()=>setTimeout(resolve,0),{once:true});
}));

test('mobile actions sheet: an action keeps the focus it moved, dismissal returns it to the button',
  {timeout:60000,skip:!process.env.MESH_CHROMIUM&&!process.env.MESH_REQUIRE_BROWSER?'MESH_CHROMIUM not configured':false},async()=>{
    assert.ok(process.env.MESH_CHROMIUM);
    const fixture=new ProjectsUiFixture(root);
    try{
      await fixture.start();
      const {page}=await fixture.sessionPage(true);
      await fixture.optIntoLegacy(page);
      try{
        assert.equal(page.viewportSize()!.width,390);
        // Hold the drawer offscreen until the reachability assertion has run;
        // a slow runner must not let the entrance finish first.
        await page.locator('#side').evaluate(side=>{
          side.style.transitionDuration='0s';
          document.body.classList.remove('drawer');
          side.style.transform='translateX(-105%)';
          void side.offsetWidth;
        });
        await page.locator('#btn-menu').click();
        await page.waitForTimeout(900);
        assert.equal(await mobileActionsReachable(page),false,'Actions begins outside the viewport during the drawer entrance');
        await page.locator('#side').evaluate(side=>{
          void side.offsetWidth;
          side.style.transitionDuration='800ms';
          side.style.transform='';
          const busyDot=document.createElement('span');
          busyDot.className='dot busy';
          busyDot.style.cssText='position:absolute;left:2px;top:2px;pointer-events:none';
          side.append(busyDot);
        });
        await page.locator('#btn-mobile-actions').evaluate(button=>{
          button.addEventListener('click',()=>{
            const drawer=document.querySelector('#side')!;
            const animations=drawer.getAnimations({subtree:true}).filter(animation=>animation.playState==='running');
            const evidence=window as Window & {
              __drawerTransitionRunningAtActionsClick?:boolean;
              __busyDescendantAnimationAtActionsClick?:boolean;
            };
            evidence.__drawerTransitionRunningAtActionsClick=animations.some(animation=>animation.effect?.target===drawer);
            evidence.__busyDescendantAnimationAtActionsClick=animations.some(animation=>
              animation.effect?.target===drawer.querySelector('.dot.busy'));
          },{capture:true,once:true});
        });
        await openMobileActions(page);
        assert.equal(await page.evaluate(()=>
          (window as Window & {__drawerTransitionRunningAtActionsClick?:boolean}).__drawerTransitionRunningAtActionsClick),
        false,'the Actions click lands after the drawer transform settles');
        assert.equal(await page.evaluate(()=>
          (window as Window & {__busyDescendantAnimationAtActionsClick?:boolean}).__busyDescendantAnimationAtActionsClick),
        true,'an animated busy descendant does not block the Actions click');
        await page.keyboard.press('Escape');
        await dialogClosed(page);
        assert.equal(await mobileActionsReachable(page),true,'Actions is a visible hit target before activation');
        await page.locator('#side').evaluate(side=>{side.style.transitionDuration='';});

        await openMobileActions(page);
        const closed=page.evaluate(()=>new Promise<void>(resolve=>{
          document.querySelector('#mobile-actions-sheet')!.addEventListener('close',()=>setTimeout(resolve,0),{once:true});
        }));
        await page.locator('[data-mobile-action="btn-projects"]').click();
        await closed;
        await page.locator('#projects-return').waitFor({state:'visible'});
        assert.equal(await focusedId(page),'projects-return','focus stays on the control the action moved it to');
        await page.locator('#projects-return').click();

        for(const dismissal of ['Escape','Cancel']){
          await openMobileActions(page);
          await page.locator('#mobile-actions-sheet').waitFor({state:'visible'});
          if(dismissal==='Escape')await page.keyboard.press('Escape');
          else await page.locator('#mobile-actions-sheet [value=cancel]').click();
          await dialogClosed(page);
          assert.equal(await focusedId(page),'btn-mobile-actions',dismissal+' returns focus to the actions button');
        }
      }finally{await page.close();}
    }finally{await fixture.stop();}
  });

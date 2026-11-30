import assert from 'node:assert/strict';
import type { Page } from 'playwright-core';

export async function verifyPlayerControls(page: Page, origin: string, episode: string, next: string) {
  const settings = origin + '/settings#controls';
  await page.goto(settings);
  const speedUp = page.getByRole('button',{name:'재생 속도 높이기 단축키'});
  await speedUp.click(); await speedUp.press('k');
  await page.getByRole('alert').filter({hasText:'이미'}).waitFor();
  await speedUp.press('u');
  const mute = page.getByRole('button',{name:'음소거 단축키'});
  await mute.click(); await mute.press('Delete');
  const hold = page.getByRole('combobox',{name:'길게 누르기 배속'});
  await hold.click(); await page.getByRole('option',{name:'3배속',exact:true}).click();
  await page.reload();
  assert.equal(await speedUp.textContent(),'U'); assert.equal(await mute.textContent(),'사용 안 함');
  await page.goto(origin+'/watch/'+episode+'?t=0');
  const video = page.locator('video');
  await page.waitForFunction(()=>(document.querySelector('video')?.readyState ?? 0)>=2);
  // Keep the short fixture playing during the holds. A focused player button must retain Space.
  await video.evaluate(async (v: HTMLVideoElement)=>{ v.currentTime=0; v.loop=true; await v.play(); });
  await page.keyboard.press('u');
  assert.equal(await video.evaluate((v: HTMLVideoElement)=>v.playbackRate),1.25);
  await page.keyboard.press('m'); assert.equal(await video.evaluate((v: HTMLVideoElement)=>v.muted),false);
  await page.keyboard.down('Space'); await page.waitForFunction(()=>document.querySelector('video')!.playbackRate===3);
  await page.keyboard.up('Space'); assert.equal(await video.evaluate((v: HTMLVideoElement)=>v.playbackRate),1.25);
  await page.mouse.move(120,180); await page.mouse.down();
  await page.waitForFunction(()=>document.querySelector('video')!.playbackRate===3);
  await page.evaluate(()=>window.dispatchEvent(new Event('blur')));
  await page.mouse.up(); assert.equal(await video.evaluate((v: HTMLVideoElement)=>v.playbackRate),1.25);
  await video.evaluate((v: HTMLVideoElement)=>{ (window as any).__controlsPreviousVideo=v; });
  await page.getByRole('button',{name:'다음 화 (N)'}).click({force:true});
  await page.waitForURL(origin+'/watch/'+next);
  // The URL changes before React retires the ready video from the previous episode.
  await page.waitForFunction(()=>{
    const v=document.querySelector<HTMLVideoElement>('video.player-video');
    return v && v!==(window as any).__controlsPreviousVideo && v.readyState>=2;
  });
  assert.equal(await video.evaluate((v: HTMLVideoElement)=>v.playbackRate),1.25);
  await page.getByRole('button',{name:'회차 목록'}).click({force:true});
  await page.getByRole('dialog',{name:'회차 목록'}).locator('[aria-current=true]').waitFor();
  await page.keyboard.press('u'); assert.equal(await video.evaluate((v: HTMLVideoElement)=>v.playbackRate),1.25);
  await page.keyboard.press('Escape');
  await page.setViewportSize({width:390,height:844});
  try {
    await page.evaluate(()=>{ localStorage.setItem('moa.volume','0'); localStorage.setItem('moa.lastAudibleVolume','0.35'); });
    await page.reload(); await page.waitForFunction(()=>(document.querySelector('video')?.readyState ?? 0)>=2);
    assert.equal(await video.evaluate((v: HTMLVideoElement)=>v.playbackRate),1);
    const sound = page.getByRole('button',{name:'소리 켜기',exact:true});
    await sound.click(); assert.equal(await video.evaluate((v: HTMLVideoElement)=>!v.muted && v.volume===0.35),true);
    await page.goto(settings);
    await page.getByRole('button',{name:'기본 단축키 복원'}).click();
    assert.equal(await mute.textContent(),'M');
    await hold.click(); await page.getByRole('option',{name:'2배속',exact:true}).click();
  } finally { await page.setViewportSize({width:1280,height:720}); }
}

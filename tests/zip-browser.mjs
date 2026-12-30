// ZIP save through the real workspace, worker and ZIP writer in an isolated
// Chrome profile. Only navigator.share/canShare are replaced at their API
// boundary; real iOS share sheets and Safari downloads remain manual QA.
import {forceUILanguage} from './helpers/japanese-ui.mjs';
import assert from 'node:assert/strict';
import {mkdtemp,cp,readFile,writeFile,mkdir,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createServer} from 'node:http';
const {chromium}=await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const repo=fileURLToPath(new URL('../',import.meta.url));
const scratch=await mkdtemp(join(tmpdir(),'imagecrate-zip-qa-'));
const extension=join(scratch,'extension');await cp(join(repo,'extension'),extension,{recursive:true});
await forceUILanguage(extension);
const workerPath=join(extension,'background.js');await writeFile(workerPath,(await readFile(workerPath,'utf8'))+'\nglobalThis.__openWorkspace=openWorkspace;\n');
const manifest=JSON.parse(await readFile(join(extension,'manifest.json'),'utf8'));
manifest.host_permissions=['http://127.0.0.1/*'];await writeFile(join(extension,'manifest.json'),JSON.stringify(manifest));
let empty=true;
const server=createServer((req,res)=>{
  if(req.url.endsWith('.svg')) {
    res.setHeader('Content-Type','image/svg+xml');
    if(empty&&req.url==='/empty.svg')return res.end();
    return res.end('<svg xmlns="http://www.w3.org/2000/svg" width="400" height="300"><rect width="400" height="300" fill="#566ac4"/></svg>');
  }
  res.setHeader('Content-Type','text/html');res.end('<!doctype html><title>ZIP fixture</title><img src="/red.svg"><img src="/blue.svg"><img src="/empty.svg">');
});
await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
const origin=`http://127.0.0.1:${server.address().port}`;
let context;
try {
  context=await chromium.launchPersistentContext(join(scratch,'profile'),{channel:process.env.CHROME_CHANNEL || 'chrome',headless:true,chromiumSandbox:true,acceptDownloads:true,viewport:{width:1280,height:900},ignoreDefaultArgs:['--disable-extensions'],args:['--enable-unsafe-extension-debugging','--no-first-run']});
  const browserSession=await context.browser().newBrowserCDPSession();
  const {id}=await browserSession.send('Extensions.loadUnpacked',{path:extension});
  let worker=context.serviceWorkers().find(w=>w.url().includes(id));
  if(!worker) worker=await context.waitForEvent('serviceworker',{predicate:w=>w.url().includes(id)});
  const page=await context.newPage();await page.goto(origin);
  const tab=await worker.evaluate(async origin=>(await chrome.tabs.query({})).find(t=>t.url?.startsWith(origin)),origin);
  const [manager]=await Promise.all([context.waitForEvent('page'),worker.evaluate(tab=>globalThis.__openWorkspace(tab),tab)]);
  manager.setDefaultTimeout(10000);
  await manager.addInitScript(()=>{
    localStorage.setItem('imagecrate.onboarding.completed','true');
    window.__share={mode:'unsupported',calls:[]};
    Object.defineProperty(navigator,'canShare',{configurable:true,value:()=>window.__share.mode!=='unsupported'});
    Object.defineProperty(navigator,'share',{configurable:true,value:async({files})=>{
      const mode=window.__share.mode;
      window.__share.calls.push({mode,name:files[0].name,bytes:[...new Uint8Array(await files[0].arrayBuffer())]});
      if(mode==='cancel')throw new DOMException('cancelled','AbortError');
      if(mode==='expired')throw new DOMException('no user activation','NotAllowedError');
    }});
  });
  const errors=[];manager.on('pageerror',e=>errors.push(e.message));
  await manager.reload();
  await manager.waitForFunction(()=>/候補を取得|前回の取得結果/.test(document.querySelector('#message').textContent));
  if(await manager.locator('#onboarding').evaluate(dialog=>dialog.open))await manager.locator('#onboarding-skip').click();
  const downloadFolder=join(scratch,'downloads');await mkdir(downloadFolder);
  const cdp=await context.newCDPSession(manager);await cdp.send('Browser.setDownloadBehavior',{behavior:'allow',downloadPath:downloadFolder,eventsEnabled:true});
  const session=()=>manager.evaluate(async()=>{const key=`workspace:${new URL(location.href).searchParams.get('id')}`;return (await chrome.storage.session.get(key))[key];});
  const statuses=async()=>(await session()).jobs.map(job=>job.status).sort();
  const select=async names=>{
    await manager.locator('#clear').isEnabled()&&await manager.locator('#clear').click();
    for(const name of names)await manager.locator('.card').filter({hasText:name}).locator('.image-select').check();
    await manager.waitForFunction(count=>document.querySelector('#selection').textContent.startsWith(`選択${count}件`),names.length);
  };
  const shareMode=mode=>manager.evaluate(mode=>{window.__share.mode=mode;},mode);
  const entries=bytes=>[...Buffer.from(bytes).toString('latin1').matchAll(/PK\x01\x02[\s\S]{42}([^P]*?\.svg)/g)].map(match=>match[1]);
  const waiting=()=>manager.locator('#zip-deliver').waitFor({state:'visible'});
  const idle=()=>manager.waitForFunction(()=>document.querySelector('#cancel').hidden&&!document.querySelector('#destination-change').disabled);

  // Applying the ZIP destination must succeed and be remembered.
  await manager.locator('#destination-change').click();
  await manager.locator('#destination-zip').check();
  await manager.locator('#settings-done').click();
  await manager.waitForFunction(()=>!document.querySelector('#save-settings').open);
  assert.equal(await manager.evaluate(async()=>(await (await import('./directory-store.js')).getLastDestination()).destination),'zip');

  // Leave room for the phone browser toolbar and check the actual scroll port.
  const checkPhoneHandoff = async (button) => {
    await manager.setViewportSize({width: 390, height: 660});
    const layout = await manager.evaluate(id => {
      const tray = document.querySelector('.footer-inner');
      const box = tray.getBoundingClientRect();
      const visible = selector => {
        const r = document.querySelector(selector).getBoundingClientRect();
        return r.height > 0 && r.top >= box.top && r.bottom <= Math.min(box.bottom, innerHeight) + 1;
      };
      return {
        ready: [id, '#cancel', '#save-status', '#batch', '#batch-toggle'].every(visible),
        overflow: tray.scrollWidth > tray.clientWidth || tray.scrollHeight > tray.clientHeight + 1,
        duplicate: !!document.querySelector('#save').getClientRects().length,
      };
    }, button);
    assert.deepEqual(layout, {ready:true, overflow:false, duplicate:false});
    await manager.setViewportSize({width:1280,height:900});
  };

  // A cancelled or refused share sheet is not a save. The user can try again.
  await manager.waitForFunction(()=>document.querySelectorAll('.thumb img').length===2);
  await shareMode('cancel');await select(['red.svg','blue.svg']);
  await manager.locator('#save').click();await waiting();
  assert.deepEqual(await statuses(),['in_progress','in_progress'],'nothing is complete before the ZIP is handed over');
  await checkPhoneHandoff('#zip-deliver');
  assert.equal((await session()).selectedURLs.length,2);
  assert.equal(await manager.locator('.thumb img').count(),2,'loaded previews stay visible while saving');
  for(const mode of ['cancel','expired']) {
    await shareMode(mode);const before=await manager.evaluate(()=>window.__share.calls.length);
    await manager.locator('#zip-deliver').click();
    await manager.waitForFunction(before=>window.__share.calls.length>before,before);
    await waiting();
    assert.doesNotMatch(await manager.locator('#save-status').textContent(),/保存しました/);
    assert.deepEqual(await statuses(),['in_progress','in_progress']);
  }
  await shareMode('ok');await manager.locator('#zip-deliver').click();await idle();
  assert.deepEqual(await statuses(),['complete','complete']);
  assert.equal((await session()).selectedURLs.length,0);
  assert.match(await manager.locator('#save-status').textContent(),/共有先に渡しました.*2件/);
  assert.match(await manager.locator('#batch').innerText(),/2件共有済み/);
  assert.doesNotMatch(await manager.locator('#batch-progress').getAttribute('aria-valuetext'),/保存完了/);
  assert.equal(await manager.locator('.item-status').filter({hasText:'共有済み'}).count(),2);
  await manager.setViewportSize({width:390,height:660});
  const details=manager.locator('#batch-toggle');
  assert.ok(await details.isVisible());
  assert.ok(await manager.locator('#batch').isVisible());
  assert.ok(await manager.locator('#batch-destination').isHidden());
  assert.ok(await manager.locator('#save').isHidden());
  assert.ok(await manager.locator('#destination-change').isVisible());
  assert.ok(await manager.locator('.footer-inner').evaluate(el=>el.offsetHeight<=innerHeight*.22));
  await details.click();
  assert.ok(await manager.locator('#batch-destination').isVisible());
  assert.ok(await manager.locator('#batch-format').isVisible());
  await details.click();
  await select(['red.svg']);
  assert.ok(await manager.locator('#save').isEnabled() && await manager.locator('#save').isVisible());
  await select([]);
  await manager.setViewportSize({width:1280,height:900});
  const shared=await manager.evaluate(()=>window.__share.calls.at(-1));
  assert.equal(entries(shared.bytes).length,2,'the shared ZIP holds both images');

  await manager.reload();
  await manager.waitForFunction(()=>document.querySelector('#batch').textContent.includes('2件共有済み'));
  assert.equal(await manager.locator('.item-status').filter({hasText:'共有済み'}).count(),2);

  // Stop while the ZIP is waiting: nothing is lost, selection stays.
  await shareMode('cancel');await select(['red.svg','blue.svg']);
  await manager.locator('#save').click();await waiting();
  await manager.locator('#cancel').click();await idle();
  assert.deepEqual(await statuses(),['interrupted','interrupted']);
  assert.equal((await session()).selectedURLs.length,2);

  await manager.setViewportSize({width:390,height:660});
  assert.ok(await details.isHidden());
  assert.ok(await manager.locator('#retry').isVisible());
  assert.ok(await manager.locator('#batch-destination').isVisible());
  await manager.setViewportSize({width:1280,height:900});

  // Reload while waiting: same, and the batch can be retried.
  await select(['blue.svg']);await manager.locator('#save').click();await waiting();
  manager.once('dialog',dialog=>dialog.accept());
  await manager.reload();await manager.waitForFunction(()=>document.querySelector('#message').textContent.includes('前回の取得結果'));
  assert.deepEqual(await statuses(),['interrupted']);
  assert.equal((await session()).selectedURLs.length,1);
  // A short save still holds the click's activation, so the sheet opens at once.
  await shareMode('ok');await manager.locator('#retry').click();await idle();
  assert.deepEqual(await statuses(),['complete']);
  assert.equal(await manager.evaluate(()=>window.__share.calls.length),1);

  // Without Web Share the download cannot be observed, so the user confirms.
  await shareMode('unsupported');await select(['red.svg']);
  const downloaded=manager.waitForEvent('download');
  await manager.locator('#save').click();await downloaded;await waiting();
  assert.deepEqual(await statuses(),['in_progress']);
  await manager.waitForTimeout(1800);
  await checkPhoneHandoff('#zip-confirm');
  const again=manager.waitForEvent('download');await manager.locator('#zip-deliver').click();
  assert.equal(await (await again).failure(),null,'the same ZIP can be downloaded again later');
  await manager.locator('#zip-confirm').click();await idle();
  assert.deepEqual(await statuses(),['complete']);

  assert.match(await manager.locator('#save-status').textContent(),/ZIPを保存しました.*1件/);
  assert.match(await manager.locator('#batch').innerText(),/1件保存完了/);
  assert.equal(await manager.locator('.item-status').filter({hasText:'保存完了'}).count(),1);

  // An empty response is a failure, not an empty ZIP entry.
  await select(['empty.svg']);await manager.locator('#save').click();await idle();
  assert.deepEqual(await statuses(),['interrupted']);
  assert.match((await session()).jobs[0].error,/空/);
  assert.equal(await manager.locator('#zip-deliver').isVisible(),false);

  // A later ZIP in one batch can use a different handoff method.
  await shareMode('ok');await select(['red.svg','empty.svg']);
  await manager.locator('#save').click();await idle();
  assert.deepEqual(await statuses(),['complete','interrupted']);
  empty=false;
  await shareMode('unsupported');
  const retryDownload=manager.waitForEvent('download');
  await manager.locator('#retry').click();await retryDownload;await waiting();
  await manager.locator('#zip-confirm').click();await idle();
  assert.match(await manager.locator('#batch').innerText(),/1件共有済み.*1件保存完了/);
  assert.match(await manager.locator('#batch-progress').getAttribute('aria-valuetext'),/1件共有済み.*1件保存完了/);
  assert.match(await manager.locator('.card').filter({hasText:'blue.svg'}).locator('.item-status').innerText(),/共有済み/,'older shared images retain the handoff method in history');

  // Errors from the footer's save button are shown next to it.
  await manager.evaluate(()=>{chrome.permissions.request=async()=>false;});
  await select(['red.svg']);await manager.locator('#save').click();
  await manager.locator('#footer #save-error').waitFor({state:'visible'});
  assert.match(await manager.locator('#save-error').textContent(),/許可されません/);

  assert.deepEqual(errors,[],'no uncaught page errors');
  console.log('ImageCrate ZIP browser PASS (isolated Chrome, stubbed Web Share). Real iOS share sheet remains manual.');
} finally {await context?.close();await new Promise(resolve=>server.close(resolve));await rm(scratch,{recursive:true,force:true});}

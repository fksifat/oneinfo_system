import { createRequire } from 'node:module';
import { inflateRawSync } from 'node:zlib';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, existsSync, readFileSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import assert from 'node:assert/strict';
import { fileURLToPath, pathToFileURL } from 'node:url';
const root = fileURLToPath(new URL('../',import.meta.url));
if(existsSync(join(root,'.env')))process.loadEnvFile(join(root,'.env'));
const chromePath=process.env.CHROME_PATH??['/usr/bin/google-chrome','/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',join(process.env.PROGRAMFILES??'C:\\Program Files','Google/Chrome/Application/chrome.exe')].find(existsSync);
if(!chromePath)throw new Error('Chrome is required for UI checks. Set CHROME_PATH to its executable.');
for(const port of [3001,5173,5174,5175]){const response=await fetch(`http://127.0.0.1:${port}${port===3001?'/health':''}`,{signal:AbortSignal.timeout(4000)});assert.ok(response.ok,`Start the local API and all three UIs before running this check (port ${port}).`);}
const require = createRequire(root + '/apps/api/package.json');
const { Client } = require('pg');
const source = new URL(process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL ?? 'postgresql://oneinfo:oneinfo@localhost:55432/oneinfo');
const admin = new Client({ connectionString: source.href });
const database = `oneinfo_print_stock_${process.pid}_test`;
let created = false, closing = false, app, connection, chrome, socket;
const chromeProfile = mkdtempSync(join(tmpdir(), 'oneinfo-client-ui-'));
await admin.connect();
try {
  await admin.query(`create database "${database}"`); created = true;
  source.pathname = '/' + database;
  process.env.DATABASE_URL = source.href; process.env.NODE_ENV = 'test';
  process.env.PRODUCT_MEDIA_DIR = join(chromeProfile, 'profile-media');
  delete process.env.BLOB_READ_WRITE_TOKEN; delete process.env.VERCEL;
  const { npmCommand } = await import(pathToFileURL(join(root,'scripts/start-local.mjs')).href);
  const {config}=await import(pathToFileURL(join(root,'apps/api/dist/config.js')).href);
  assert.equal(new URL(config.DATABASE_URL).pathname,'/'+database,'Refusing to populate a non-test database');
  const adminTestPassword = 'isolated browser administrator password';
  const {hashPassword}=await import(pathToFileURL(join(root,'apps/api/dist/domain/customer-auth.js')).href);
  config.ADMIN_EMAIL='admin-ui@example.com';config.ADMIN_PASSWORD_HASH=await hashPassword(adminTestPassword);
  Object.assign(config,{BREVO_SMTP_USER:undefined,BREVO_SMTP_KEY:undefined,RESEND_API_KEY:'browser-test',ORDER_EMAIL_FROM:'Oneinfo <test@example.com>',STOREFRONT_URL:'http://127.0.0.1:5174',CRM_LEAD_WEBHOOK_URL:'https://crm.example.com/leads'});
  const [binary, args] = npmCommand(['run', 'db:migrate']);
  const migration = spawnSync(binary, args, { cwd: root, env: process.env, encoding: 'utf8' });
  assert.equal(migration.status, 0, migration.stderr);
  connection = await import(pathToFileURL(join(root,'apps/api/dist/db/client.js')).href);
  connection.pool.on('error',error=>{if(!closing){console.warn('UI test database connection failed:',error.code);process.exitCode=1;}});
  const schema = await import(pathToFileURL(join(root,'apps/api/dist/db/schema.js')).href);
  const { eq } = require('drizzle-orm');
  app = (await import(pathToFileURL(join(root,'apps/api/dist/app.js')).href)).buildApp();
  const lanModule=await import(pathToFileURL(join(root,'apps/api/dist/domain/lan-connection.js')).href);
  const lanIdentity=await lanModule.loadLanIdentity(join(chromeProfile,'test-lan-identity.json'));
  lanModule.configureLanConnection(lanIdentity.cert,3443);
  app.log.level = 'silent';
  const api = async (path, payload, headers = {}) => {
    const response = await app.inject({ method: payload ? 'POST' : 'GET', url: path, headers, ...(payload && { payload }) });
    assert.ok(response.statusCode < 300, response.body); return response.json();
  };
  const auth = await api('/api/v1/dev/token', {});
  const headers = { authorization: `Bearer ${auth.accessToken}` };
  const station = await api('/api/v1/production/stations/register', { stationCode: 'BROWSER-QA', name: 'Browser test station' }, headers);
  headers['x-station-key'] = station.stationCredential;
  const batch = await api('/api/v1/production/batches', { batchCode: 'BROWSER-QA', productVariantId: 'ONEINFO-NFC-CARD', quantity: 1 }, headers);
  await api(`/api/v1/production/batches/${batch.id}/generate-qr`, {}, headers);
  await api(`/api/v1/production/batches/${batch.id}/confirm-print`, { confirmed: true }, headers);
  const [card] = await connection.db.select().from(schema.cards);
  const pendingAdminBatch = await api('/api/v1/production/batches',{batchCode:'ADMIN-UNPRINTED-QA',productVariantId:'ONEINFO-NFC-CARD',quantity:1},headers);
  await connection.db.update(schema.cards).set({ qcStatus: 'PASSED', nfcStatus: 'WRITTEN', lifecycleStatus: 'QC_PASSED', inventoryStatus: 'SALEABLE' }).where(eq(schema.cards.id, card.id));
  await connection.db.update(schema.productionJobs).set({status:'COMPLETED',completedAt:new Date()}).where(eq(schema.productionJobs.cardId,card.id));
  const secret = await api(`/api/v1/customer/cards/${card.id}/activation-code`, {}, headers);
  const catalog = await fetch('http://127.0.0.1:3001/api/v1/products/public').then(r => r.json());
  assert.ok(catalog.items.length, 'Published storefront products needed for UI audit');
  // This is the guarded disposable database: replace migration seed IDs with the read-only catalog fixture.
  await connection.db.delete(schema.products);
  for(const {createdAt,updatedAt,...product} of catalog.items)await connection.db.insert(schema.products).values(product).onConflictDoUpdate({target:schema.products.id,set:product});
  await connection.db.update(schema.products).set({customizable:true}).where(eq(schema.products.slug,'oneinfo-signature'));
  await connection.db.insert(schema.storeShippingSettings).values({id:'default',rates:{insideDhaka:6000,subDhaka:10000,outsideDhaka:12000},codAdvanceTaka:0}).onConflictDoUpdate({target:schema.storeShippingSettings.id,set:{codAdvanceTaka:0}});
  const nativeFetch=globalThis.fetch;
  const emails=[],crmForwards=[];
  let customLogoUploaded = false;
  globalThis.fetch=(url,...args)=>{
    if(String(url)===config.CRM_LEAD_WEBHOOK_URL){crmForwards.push(JSON.parse(args[0].body));return Promise.resolve(Response.json({accepted:true}));}
    if(String(url)!=='https://api.resend.com/emails')return nativeFetch(url,...args);
    emails.push(JSON.parse(args[0].body));
    return Promise.resolve(Response.json({id:'ui-test-email'}));
  };
  const product=catalog.items[0],variant=product.variants.find(v=>v.available);
  const uiOrder = await api('/api/v1/orders',{requestId:crypto.randomUUID(),customer:{name:'UI audit buyer',email:'ui-audit@example.com',phone:'01712345678'},deliveryAddress:{district:'Dhaka',dhakaArea:'city',addressLine:'UI test address'},shippingMinor:6000,items:[{productId:product.id,variantId:variant.id,quantity:1,unitPriceMinor:variant.salePriceMinor??variant.priceMinor}]});
  await api('/api/v1/profiles',{publicSlug:'ui-audit-profile',displayName:'UI Audit Profile',headline:'Profile with longer description for responsive checks',company:'Oneinfo',links:[{label:'Portfolio',url:'https://example.com'}]},headers);
  const pairing=await api('/api/v1/local-nfc/pairings',{},headers);
  const device=await api('/api/v1/local-nfc/devices/pair',{pairingCode:pairing.pairingCode,deviceName:'UI audit NFC device'},headers);
  const deviceHeaders={'x-oneinfo-device-token':device.deviceToken};
  globalThis.uiHeartbeat=setInterval(()=>void app.inject({method:'GET',url:'/api/v1/local-nfc/device/status',headers:deviceHeaders}),5000);
  chrome = spawn(chromePath, ['--headless=new', '--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu', '--no-first-run', '--no-default-browser-check', '--remote-debugging-port=0', `--user-data-dir=${chromeProfile}`, 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] });
  let chromeError = '';
  chrome.stderr.on('data', data => { chromeError = (chromeError + data).slice(-8000); });
  chrome.on('error', error => { chromeError = error.message; });
  for (let i = 0; i < 300 && !existsSync(join(chromeProfile, 'DevToolsActivePort')) && chrome.exitCode === null && chrome.signalCode === null; i++) await delay(100);
  assert.ok(existsSync(join(chromeProfile, 'DevToolsActivePort')), `Chrome did not start (exit ${chrome.exitCode}, signal ${chrome.signalCode}): ${chromeError}`);
  const port = readFileSync(join(chromeProfile, 'DevToolsActivePort'), 'utf8').split('\n')[0];
  const targets = await fetch(`http://127.0.0.1:${port}/json/list`).then(r => r.json());
  socket = new WebSocket(targets.find(t => t.type === 'page').webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject; });
  let seq = 0, requestedWidth = 390; const waiting = new Map(); const browserErrors = []; const adminReads = [];
  let failProfileSave=false,failInventory=false,delayInventory=false,expirePairingSoon=false;
  const backupBytes=Buffer.from('PGDMP browser-only backup fixture');
  const backupId=crypto.randomUUID();
  const backupFixture={id:backupId,fileName:`oneinfo-database-2026-11-11T00-00-00-000Z-${backupId}.dump`,createdAt:'2026-11-11T00:00:00.000Z',database:'browser_fixture',source:'Docker',bytes:backupBytes.length,sha256:require('node:crypto').createHash('sha256').update(backupBytes).digest('hex')};
  let backupSaved=false,backupFailure=false,backupCorrupt=false;
  let contactFailure='none';const contactAttempts=[];
  function command(method, params = {}) {
    if(method==='Emulation.setDeviceMetricsOverride')requestedWidth=params.width;
    return new Promise((resolve, reject) => { const id = ++seq; waiting.set(id, { resolve, reject }); socket.send(JSON.stringify({ id, method, params })); });
  }
  socket.onmessage = async event => {
    const msg = JSON.parse(event.data);
    if (msg.id) { const pending = waiting.get(msg.id); waiting.delete(msg.id); if (msg.error) pending.reject(new Error(JSON.stringify(msg.error))); else pending.resolve(msg.result); }
    if (msg.method === 'Runtime.exceptionThrown') {
      const { text, exception, url, lineNumber } = msg.params.exceptionDetails;
      const detail = [exception?.description ?? text, url && `${url}:${lineNumber + 1}`].filter(Boolean).join(' · ');
      browserErrors.push(detail);
      console.error('Browser exception:', detail);
    }
    if (msg.method === 'Fetch.requestPaused') {
      const paused = msg.params;
      try {
        const url = new URL(paused.request.url);
        if(paused.request.method==='GET'&&url.pathname.startsWith('/api/v1/admin/'))adminReads.push(url.pathname);
        if(url.pathname==='/api/v1/company/public/127.0.0.1')url.pathname='/api/v1/company/public/team-ui.example';
        const contactShare=paused.request.method==='POST'&&url.pathname.endsWith('/contact-leads');
        if(contactShare)contactAttempts.push(JSON.parse(paused.request.postData));
        const inventoryRead = paused.request.method === 'GET' && url.pathname === '/api/v1/admin/cards';
        if (delayInventory && inventoryRead) await delay(1000);
        const failed=(contactShare&&contactFailure==='before-save')||(failProfileSave&&url.pathname==='/api/v1/profiles'&&paused.request.method==='POST')||(failInventory&&inventoryRead);
        let backupResponse;
        if(url.pathname==='/api/v1/production/backups'){
          if(paused.request.method==='POST'&&backupFailure)backupResponse={statusCode:503,headers:{'content-type':'application/json'},body:JSON.stringify({message:'Backup tools unavailable; previous backups retained.'})};
          else {if(paused.request.method==='POST')backupSaved=true;backupResponse={statusCode:200,headers:{'content-type':'application/json'},body:JSON.stringify(paused.request.method==='POST'?backupFixture:{directory:'/private/oneinfo-ui/backups/database',items:backupSaved?[backupFixture]:[]})};}
        }else if(url.pathname===`/api/v1/production/backups/${backupId}/download`){const bytes=backupCorrupt?Buffer.from('damaged'):backupBytes;backupResponse={statusCode:200,headers:{'content-type':'application/octet-stream'},rawPayload:bytes,body:bytes.toString()};}
        if(backupResponse)backupResponse.headers={...backupResponse.headers,'access-control-allow-origin':paused.request.headers.origin??'http://127.0.0.1:5173','access-control-allow-methods':'GET,POST,OPTIONS','access-control-allow-headers':'authorization,x-station-key,x-request-id,content-type'};
        const result = backupResponse??(failed?{statusCode:503,headers:{'content-type':'application/json','access-control-allow-origin':'http://127.0.0.1:5174'},body:JSON.stringify({message:'UI test connection failure'})}:await app.inject({ method: paused.request.method, url: url.pathname + url.search, headers: paused.request.headers,
          ...(paused.request.postDataEntries?.some(entry=>entry.bytes) ? {payload:Buffer.concat(paused.request.postDataEntries.map(entry=>Buffer.from(entry.bytes??'','base64')))} : paused.request.postData ? { payload: paused.request.postData } : {}) }));
        if(contactShare&&contactFailure==='after-save'){result.statusCode=503;result.body=JSON.stringify({message:'Saved response interrupted; retry your contact.'});result.headers['content-length']=String(Buffer.byteLength(result.body));}
        if(expirePairingSoon&&url.pathname==='/api/v1/local-nfc/pairings'&&result.statusCode===201){result.body=JSON.stringify({...JSON.parse(result.body),expiresAt:new Date(Date.now()+1500).toISOString()});expirePairingSoon=false;}
        if (url.pathname.includes('/product-media/custom-logo/') && result.statusCode === 201) customLogoUploaded = true;
        await command('Fetch.fulfillRequest', { requestId: paused.requestId, responseCode: result.statusCode,
          responseHeaders: Object.entries(result.headers).map(([name, value]) => ({ name, value: String(value) })), body: (/^(image\/|application\/(zip|octet-stream))/.test(String(result.headers['content-type'])) ? result.rawPayload : Buffer.from(result.body)).toString('base64') });
      } catch (error) {
        if(closing||/Invalid InterceptionId/i.test(error.message))return;
        browserErrors.push(error.message);
        await command('Fetch.failRequest', { requestId: paused.requestId, errorReason: 'Failed' }).catch(failure=>{
          if(!closing&&!/Invalid InterceptionId/i.test(failure.message))browserErrors.push(failure.message);
        });
      }
    }
  };
  await command('Page.enable'); await command('Runtime.enable');
  await command('Page.addScriptToEvaluateOnNewDocument',{source:`if(location.search.includes('ui-auth')){localStorage.removeItem('oneinfo.credentials');localStorage.removeItem('oneinfo.admin.token');}else{if(location.port==='5173')localStorage.setItem('oneinfo.credentials',${JSON.stringify(JSON.stringify({accessToken:auth.accessToken,stationKey:station.stationCredential}))});if(location.port==='5174')localStorage.setItem('oneinfo.admin.token',${JSON.stringify(auth.accessToken)});}`});
  await command('Fetch.enable', { patterns: [{ urlPattern: '*://*/api/v1/*', requestStage: 'Request' }] });
  await command('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
  const evaluate = async expression => {
    const result = await command('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true,userGesture:true });
    if (result.exceptionDetails) throw new Error(JSON.stringify(result.exceptionDetails));
    return result.result?.value;
  };
  async function until(expression) {
    for (let i = 0; i < 150; i++) { try {if (await evaluate(expression)) return;}catch(error){if(!/context|navigation/i.test(error.message))throw error;} await delay(100); }
    throw new Error('Browser check timed out: ' + await evaluate('document.body.innerText') + '\n' + browserErrors.join('\n'));
  }
  const fill = (label, value) => evaluate(`(() => {const l = [...document.querySelectorAll('label')].find(l => l.textContent.toLowerCase().includes(${JSON.stringify(label.toLowerCase())})); const el = l?.querySelector('input,textarea') || (l?.htmlFor ? document.getElementById(l.htmlFor) : l?.parentElement?.querySelector('input,textarea')); if(!el) throw Error('Missing field ' + ${JSON.stringify(label)}); const type = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement : HTMLInputElement; Object.getOwnPropertyDescriptor(type.prototype,'value').set.call(el,${JSON.stringify(value)}); el.dispatchEvent(new Event('input',{bubbles:true})); })()`);
  const click = async label => {await until(`[...document.querySelectorAll('button')].some(b=>b.getClientRects().length&&!b.disabled&&b.textContent.trim().toLowerCase()===${JSON.stringify(label.toLowerCase())})`);return evaluate(`(()=>{[...document.querySelectorAll('button')].find(b=>b.getClientRects().length&&!b.disabled&&b.textContent.trim().toLowerCase()===${JSON.stringify(label.toLowerCase())}).click()})()`);};
  const reload=async()=>{const before=await evaluate('performance.timeOrigin');await command('Page.reload');await until(`performance.timeOrigin!==${before}&&document.readyState==='complete'`);};
  const set = (selector,value)=>evaluate(`(()=>{const e=document.querySelector(${JSON.stringify(selector)});if(!e)throw Error('Missing field '+${JSON.stringify(selector)});const p=e instanceof HTMLTextAreaElement?HTMLTextAreaElement:e instanceof HTMLSelectElement?HTMLSelectElement:HTMLInputElement;Object.getOwnPropertyDescriptor(p.prototype,'value').set.call(e,${JSON.stringify(value)});e.dispatchEvent(new Event(e instanceof HTMLSelectElement?'change':'input',{bubbles:true}));})()`);
  mkdirSync(root + '/.oneinfo/qa', { recursive: true });
  async function screenshot(name) { const shot = await command('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true }); writeFileSync(root + '/.oneinfo/qa/' + name + '.png', Buffer.from(shot.data, 'base64')); }
  async function inspect(name){
    await delay(200);
    const data=await evaluate(`(()=>{const visible=e=>e.getClientRects().length&&getComputedStyle(e).visibility!=='hidden';return {width:innerWidth,documentWidth:document.documentElement.scrollWidth,hiddenVisible:[...document.querySelectorAll('[hidden]')].filter(visible).map(e=>e.className),unlabelled:[...document.querySelectorAll('input:not([type=hidden]),select,textarea')].filter(visible).filter(e=>!e.closest('label')&&!e.getAttribute('aria-label')&&!e.getAttribute('aria-labelledby')&&![...document.querySelectorAll('label[for]')].some(l=>l.htmlFor===e.id)).map(e=>e.placeholder||e.id||e.type),buttons:[...document.querySelectorAll('button')].filter(visible).filter(e=>!e.textContent.trim()&&!e.getAttribute('aria-label')).length}})()`);
    console.log(name,JSON.stringify(data));assert.ok(data.documentWidth<=requestedWidth+2,name+' overflows the requested viewport');assert.equal(data.hiddenVisible.length,0,name+' shows hidden panels');assert.equal(data.unlabelled.length,0,name+' has unlabelled fields');assert.equal(data.buttons,0,name+' has unlabelled buttons');await screenshot('audit-'+name);
  }
  const uploadPhoto = async () => {
  await evaluate(`(async()=>{const canvas=document.createElement('canvas');canvas.width=900;canvas.height=600;const ctx=canvas.getContext('2d');ctx.fillStyle='#367c7a';ctx.fillRect(0,0,900,600);ctx.fillStyle='#f4d7a4';ctx.beginPath();ctx.arc(450,280,160,0,Math.PI*2);ctx.fill();const blob=await new Promise(resolve=>canvas.toBlob(resolve,'image/png'));const transfer=new DataTransfer();transfer.items.add(new File([blob],'portrait.png',{type:'image/png'}));const input=document.querySelector('input[aria-label="Upload profile photo"]');input.files=transfer.files;input.dispatchEvent(new Event('change',{bubbles:true}));})()`);
  await until(`!!document.querySelector('.crop-btn-save:not([disabled])')`);
  await evaluate(`(()=>{document.querySelector('.crop-btn-save:not([disabled])')?.click();})()`);
  await until(`!document.querySelector('.photo-crop-modal') && !!document.querySelector('.photo-editor-avatar img') && !document.querySelector('input[aria-label="Upload profile photo"]').disabled`);
  assert.equal(await evaluate(`document.querySelector('.photo-editor-avatar img').src.includes('/api/v1/product-media/')`),true);
  };
  for(const width of [1440,768,390,320]){
    await command('Emulation.setDeviceMetricsOverride',{width,height:900,deviceScaleFactor:1,mobile:width<600});
    await command('Page.navigate',{url:'http://127.0.0.1:5174/'});await until(`!!document.querySelector('.sidebar')`);await delay(250);
    for(const label of ['Overview','Orders','Reviews','Products','Client profiles','Companies','Cards & inventory','Assigned cards','Production batches','Stations','Audit history','NFC & QR operations']){
      const found=await evaluate(`(()=>{const b=[...document.querySelectorAll('.sidebar nav button')].find(b=>b.textContent.trim().endsWith(${JSON.stringify(label)}));if(!b)return false;b.click();return true})()`);
      assert.equal(found,true,'Missing Admin navigation: '+label);
      await delay(350);await inspect('admin-'+label.replace(/[^a-z]/gi,'-')+'-'+width);
      if(label==='NFC & QR operations')assert.equal(await evaluate(`!!document.querySelector('.production-frame')`),true);
      if(width===1440&&label==='Cards & inventory'){
        await until(`document.querySelector('table')?.textContent.includes(${JSON.stringify(card.publicSlug)})`);
        assert.equal(await evaluate(`document.querySelector('table').textContent.includes('Generate secret code')`),false);
        await fill('Search cards','unmatched-card-filter');await until(`document.querySelectorAll('table tbody tr').length===0`);
        await fill('Search cards',card.publicSlug);await until(`document.querySelectorAll('table tbody tr').length===1`);
        await set('.production-controls select','SALEABLE');await until(`document.querySelectorAll('table tbody tr').length===0`);
        await set('.production-controls select','RESERVED');await until(`document.querySelectorAll('table tbody tr').length===1`);
        await set('.production-controls select','');await fill('Search cards','');
        await evaluate(`document.querySelector('.production-lookup').open=true`);await fill('QR link or card code',card.canonicalUrl.replace(/\?source=nfc$/,'?source=qr'));await click('Find card');await until(`document.querySelector('.lookup-result-row')?.textContent.includes(${JSON.stringify(card.publicSlug)})`);
        adminReads.length=0;await evaluate(`document.querySelector('.header-tools button').click()`);await delay(600);
        assert.deepEqual([...new Set(adminReads)], ['/api/v1/admin/cards']);
        console.log('Inventory search/status/QR lookup, order-code guidance and scoped refresh PASS');
      }
      if(width===1440&&label==='Production batches'){
        await until(`document.querySelector('table')?.textContent.includes('ADMIN-UNPRINTED-QA')`);
        await set('.production-controls select','pending');await until(`document.querySelectorAll('table tbody tr').length===1&&document.querySelector('table').textContent.includes('ADMIN-UNPRINTED-QA')`);
        assert.equal(await evaluate(`document.querySelector('.button-reprint-pill').disabled`),true);
        await set('.production-controls select','confirmed');await until(`document.querySelectorAll('table tbody tr').length===1&&document.querySelector('table').textContent.includes('BROWSER-QA')&&!document.querySelector('.button-reprint-pill').disabled`);
        await click('Reprint');await until(`!!document.querySelector('.reprint-grid input')`);await click('Select all printable');assert.equal(await evaluate(`document.querySelectorAll('.reprint-grid input:checked').length`),1);await click('Clear selection');assert.equal(await evaluate(`document.querySelectorAll('.reprint-grid input:checked').length`),0);await click('Close reprint ×');
        await set('.production-controls select','all');console.log('Unconfirmed/confirmed batch filters and bulk reprint selection PASS');
      }
      if(width===1440&&label==='Stations'){
        await fill('Search stations','unmatched-station');await until(`document.querySelectorAll('.station-card-row').length===0`);await fill('Search stations','BROWSER-QA');await until(`document.querySelectorAll('.station-card-row').length===1`);
        assert.equal(await evaluate(`document.querySelectorAll('.button-station-recover').length`),0);
        await fill('Search stations','');console.log('Station search and safe idle-station controls PASS');
      }

      if(label==='Client profiles'){
        await evaluate(`document.querySelector('.list-toolbar button').focus();document.querySelector('.list-toolbar button').click()`);await inspect('admin-profile-editor-'+width);assert.equal(await evaluate(`document.querySelector('.editor-panel').contains(document.activeElement)`),true);
        if(width===1440){await uploadPhoto();await fill('Public slug','ui-created-profile');await fill('Display name','UI Created Profile');failProfileSave=true;await click('Save profile');await until(`!!document.querySelector('.profile-save-error')`);assert.equal(await evaluate(`document.querySelector('.editor-panel').contains(document.querySelector('[role=alert]'))`),true);failProfileSave=false;await click('Save profile');await until(`!document.querySelector('.editor-panel[open]')`);await evaluate(`document.querySelector('.list-toolbar button').focus();document.querySelector('.list-toolbar button').click()`);}
        await until(`document.querySelector('.editor-panel[open]')?.querySelector('[aria-label="Close profile editor"]')?.disabled===false&&document.querySelector('.editor-panel').contains(document.activeElement)`);
        await command('Input.dispatchKeyEvent',{type:'keyDown',key:'Escape',code:'Escape',windowsVirtualKeyCode:27});await until(`!document.querySelector('.editor-panel[open]')`);console.log('profile-editor-escape PASS');
        if (width === 1440) {
          const fixture = await api('/api/v1/profiles', {
            publicSlug: 'admin-link-editor-qa', displayName: 'Admin Link Editor QA',
            website: 'https://example.org/site', modeContent: { websiteLabel: 'Saved site' },
            links: [{ label: 'Project links', url: 'https://example.org/work', platform: 'portfolio' }],
          }, headers);
          const editButton = `Array.from(document.querySelectorAll('.client-profile-table tr')).find(row => row.textContent.includes('Admin Link Editor QA'))?.querySelector('button')`;
          await until(`!!(${editButton})`);
          await evaluate(`(${editButton}).click()`);
          await until(`!!document.querySelector('[aria-label="Link 1 platform: Portfolio / Work"]')`);
          await click('Add link');
          await until(`!!document.querySelector('[aria-label="Platform choices"]')`);
          assert.equal(await evaluate(`document.querySelector('[aria-label="Link 2 URL"]').value`), '');
          assert.equal(await evaluate(`document.querySelector('[aria-label="Link 2 label"]').value`), '');
          await command('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
          await until(`!!document.querySelector('.editor-panel[open]') && !document.querySelector('[aria-label="Platform choices"]')`);
          await set('[aria-label="Link 2 label"]', 'Contact directory');
          await set('[aria-label="Link 2 URL"]', 'https://example.org/directory');
          await evaluate(`document.querySelector('[aria-label="Link 2 platform: Select platform"]').click()`);
          await click('LinkedIn');
          assert.equal(await evaluate(`document.querySelector('[aria-label="Link 2 URL"]').value`), 'https://example.org/directory');
          await evaluate(`document.querySelector('.studio-link-order').open = true`);
          await set('[aria-label="Position of Contact directory"]', '0');
          await click('Save profile');
          await until(`!document.querySelector('.editor-panel[open]')`);
          const saved = await api(`/api/v1/profiles/${fixture.id}`, undefined, headers);
          assert.deepEqual(saved.links.map(link => link.label), ['Contact directory', 'Project links']);
          assert.equal(saved.modeContent.websiteSortOrder, 1);
          assert.deepEqual(saved.modeContent.linkPlatforms, [
            { linkId: saved.links[0].id, platform: 'linkedin' }, { linkId: saved.links[1].id, platform: 'portfolio' },
          ]);
          await evaluate(`(${editButton}).click()`);
          await until(`!!document.querySelector('[aria-label="Link 1 platform: LinkedIn"]')`);
          await evaluate(`document.querySelector('[aria-label="Close profile editor"]').click()`);
          console.log('Admin link editor preserves explicit platforms, URLs, legacy website and display order PASS');
        }
      }
      if(label==='Products'){const opened=await evaluate(`(()=>{const b=[...document.querySelectorAll('button')].find(b=>b.textContent.startsWith('Edit ')&&b.classList.contains('catalog-secondary'));if(!b)return false;b.click();return true})()`);if(opened){await delay(200);await inspect('admin-product-editor-'+width);for(const section of ['Details','Colours & prices','Media','Warranty','Publishing']){await evaluate(`(()=>{const b=[...document.querySelectorAll('.catalog-editor-nav button')].find(b=>b.textContent===${JSON.stringify(section)});b.click()})()`);assert.equal(await evaluate(`document.querySelectorAll('.catalog-section:not([hidden])').length`),1);}await command('Input.dispatchKeyEvent',{type:'keyDown',key:'Escape',code:'Escape',windowsVirtualKeyCode:27});}}
      if(label==='Orders'){
        await click('Settings');await until(`!!document.querySelector('.store-settings-dialog[open]')`);await inspect('admin-order-settings-'+width);
        if(width===1440){await until(`document.body.innerText.includes('Nagad receiving number')`);await click('Save payment settings');await until(`document.body.innerText.includes('Payment settings saved.')`);await click('Save rates');await until(`document.body.innerText.includes('Delivery rates saved.')`);await fill('Coupon code','UICHECK');await fill('Discount (%)','15');await click('Save coupon');await until(`document.body.innerText.includes('UICHECK saved.')`);}
        await command('Input.dispatchKeyEvent',{type:'keyDown',key:'Escape',code:'Escape',windowsVirtualKeyCode:27});await until(`!document.querySelector('.store-settings-dialog[open]')`);
        await until(`!!document.querySelector('.store-order[data-order-id="${uiOrder.id}"]')`);
        assert.deepEqual(await evaluate(`[...document.querySelectorAll('.orders-table th')].map(cell=>cell.textContent)`), ['Customer','Card type','Invoice','Placed','Status','Total']);
        assert.equal(await evaluate(`document.querySelector('.store-order[data-order-id="${uiOrder.id}"]').closest('tr').querySelector('.orders-table-card-types').innerText`), product.name.replace(/^Oneinfo\s+/i,''));
        assert.equal(await evaluate(`document.querySelector('.orders-table').scrollWidth <= document.querySelector('.orders-table-wrap').clientWidth`),true);
        assert.equal(await evaluate(`!!document.querySelector('.store-order-dialog[open]')`), false);
        await evaluate(`document.querySelector('.store-order[data-order-id="${uiOrder.id}"]').click()`);
        await until(`!!document.querySelector('.store-order-dialog[open] .order-items-block')`);
        assert.equal(await evaluate(`document.activeElement?.getAttribute('aria-label')`), 'Close order');
        assert.equal(await evaluate(`!!document.querySelector('.order-stage-nav')`), false);
        assert.deepEqual(await evaluate(`[...document.querySelectorAll('.order-info-card h3')].map(h=>h.textContent)`), ['Delivery details','Payment summary']);
        assert.equal(await evaluate(`document.querySelector('.order-tools .store-order-dialog-tools button').getClientRects().length > 0`),true);
        assert.equal(await evaluate(`!!document.querySelector('.store-order-dialog input[name=trackingId]')`), false);
        await inspect('admin-order-popup-'+width);
        if(width===1440){
          assert.equal(await evaluate(`!!document.querySelector('.store-order-content > .order-work-panels .order-packing')`),true);
        }else{
          assert.equal(await evaluate(`!!document.querySelector('.store-order-content > .order-work-panels')`),false);
          assert.equal(await evaluate(`document.querySelector('.order-tools .order-packing-actions button').getClientRects().length > 0`),true);
          assert.equal(await evaluate(`document.querySelector('.order-cod-settlement input').getClientRects().length > 0`),true);
        }
        assert.equal(await evaluate(`!!document.querySelector('.order-packing code')`),false);
        await click('Show secret codes');
        await until(`document.querySelector('.order-packing code')?.textContent.includes('-')`);
        await inspect('admin-order-secret-codes-'+width);
        if(width===1440){
          assert.equal(await evaluate(`[...document.querySelectorAll('.order-packing button')].find(b=>b.textContent==='Confirm package').disabled`),true);
          await evaluate(`window.__originalOpen=window.open;window.open=()=>({opener:null,document:{write(html){window.__activationSlipHtml=html},close(){},querySelector(){return {addEventListener(){}}}}})`);
          await click('Print activation slips');
          assert.equal(await evaluate(`window.__activationSlipHtml.includes(document.querySelector('.order-packing code').textContent)`),true);
          assert.equal(await evaluate(`(window.__activationSlipHtml.match(/<article>/g)||[]).length`),1);
          await evaluate(`window.open=()=>({opener:null,document:{body:{},write(html){window.__invoiceHtml=html},close(){},querySelector(){return {addEventListener(){}}}}})`);
          await click('Print invoice with activation codes');
          await until(`!!window.__invoiceHtml`);
          assert.equal(await evaluate(`window.__invoiceHtml.includes(document.querySelector('.order-packing code').textContent)&&window.__invoiceHtml.includes('class="invoice-logo"')&&window.__invoiceHtml.includes('Print or save PDF')`),true);
          await evaluate(`window.open=window.__originalOpen`);
          await evaluate(`document.querySelector('.order-packing input[type=checkbox]').click()`);await click('Confirm package');
          await until(`!!document.querySelector('.order-tools .order-packing') && !document.querySelector('.order-packing code')`);
          assert.equal((await connection.db.select().from(schema.orderCardAllocations)).length,0);
          console.log('Order temporary profile/secret slips/manual package confirmation without QR assignment PASS');
          await click('Start processing');
          await until(`!!document.querySelector('.store-order-content > .order-inline-action-form input[name=trackingId]')`);
          const [beforeShipping]=await connection.db.select().from(schema.storeOrders).where(eq(schema.storeOrders.id,uiOrder.id));
          assert.equal(beforeShipping.shippedAt,null);
          await set('.store-order-dialog[open] input[name=trackingId]','UI-STAGE-TRACKING');await click('Mark shipped');
          await until(`document.querySelector('.order-next-action button')?.textContent.includes('Mark delivered')`);
          assert.equal(await evaluate(`document.querySelector('.order-tools input[name=trackingId]').value`), 'UI-STAGE-TRACKING');
          await click('Mark delivered & invite review');
          await until(`document.querySelector('.store-order-content > [role=status]')?.textContent.includes('review email sent') && !document.querySelector('.order-next-action')`);
          const [delivered]=await connection.db.select().from(schema.storeOrders).where(eq(schema.storeOrders.id,uiOrder.id));
          assert.ok(delivered.shippedAt && delivered.deliveredAt);
          assert.equal(delivered.courierTrackingId,'UI-STAGE-TRACKING');
          assert.equal(await evaluate(`document.querySelector('.order-cod-settlement input').getClientRects().length > 0`),true);
          await inspect('admin-order-popup-delivered-'+width);
          await set('.store-order-dialog[open] input[name=collected]', '1');
          await set('.store-order-dialog[open] input[name=settled]', '2');
          await click('Save COD amounts');
          await until(`document.querySelector('.store-order-dialog[open] .order-tools [role=alert]')?.textContent.includes('Settlement cannot exceed collection')`);
          console.log('Order popup shows only the next action and validates COD settlement PASS');
        }
        await command('Input.dispatchKeyEvent',{type:'keyDown',key:'Escape',code:'Escape',windowsVirtualKeyCode:27});
        await until(`!document.querySelector('.store-order-dialog[open]') && document.activeElement?.dataset.orderId === '${uiOrder.id}'`);

      }
    }
    if(width===1440){
      await evaluate(`location.hash='cards'`);
      await until(`document.querySelector('.workspace-header h1')?.textContent==='Cards & inventory'`);
      delayInventory=true;
      await reload();
      await until(`document.querySelector('.admin-loading')?.textContent.includes('Loading cards & inventory')`);
      assert.equal(await evaluate(`!!document.querySelector('.table-panel')`),false);
      await until(`!!document.querySelector('.table-panel') && !document.querySelector('.admin-loading')`);
      delayInventory=false;
      failInventory=true;
      await click('Refresh');
      await until(`!!document.querySelector('.workspace-error')`);
      assert.equal(await evaluate(`!!document.querySelector('.table-panel')`),true);
      failInventory=false;
      await click('Retry connection');
      await until(`!document.querySelector('.workspace-error')`);
    }
    await command('Page.navigate',{url:'http://127.0.0.1:5173/'});await until(`!!document.querySelector('.workspace-nav')`);await delay(250);
    await until(`!![...document.querySelectorAll('.batch-toolbar select option')].find(o=>o.value===${JSON.stringify(batch.id)})`);
    await set('.batch-toolbar select',batch.id);await until(`!!document.querySelector('.selected-production-card')`);
    if(width===1440){
      const sharedPassword='Browser-only shared NFC password';
      await until(`!!document.querySelector('.nfc-protection input[type=password]')&&!document.querySelector('.nfc-protection fieldset').disabled`);
      await fill('Your custom password',sharedPassword);
      await evaluate(`document.querySelector('.nfc-protection input[type=checkbox]').click()`);
      await click('Save password for all cards');
      await until(`document.querySelector('.nfc-protection input[type=checkbox]')?.checked&&!document.querySelector('.nfc-protection input[type=password]')`);
      assert.equal(await evaluate(`JSON.stringify(localStorage).includes(${JSON.stringify(sharedPassword)})`),false);
      await reload();
      await until(`document.querySelector('.nfc-protection input[type=checkbox]')?.checked&&!document.querySelector('.nfc-protection input[type=password]')`);
      const scannedBatch=await api('/api/v1/production/batches',{batchCode:'PHONE-SCAN-QA',productVariantId:'ONEINFO-NFC-CARD',quantity:2},headers);
      await api(`/api/v1/production/batches/${scannedBatch.id}/generate-qr`,{},headers);
      const detail=await api(`/api/v1/production/batches/${scannedBatch.id}`,null,headers);
      const target=detail.cards[1];
      await set('.card-search input','no matching card');await set('.card-search select','passed');
      await evaluate(`location.hash='tools'`);await until(`!!document.querySelector('.tool-editor')`);
      const scannedQr=target.canonicalUrl.replace(/\?source=nfc$/,'?source=qr');
      await api('/api/v1/local-nfc/device/resolve-qr',{scanId:crypto.randomUUID(),scannedValue:scannedQr},deviceHeaders);
      await until(`location.hash==='#production'&&document.querySelector('.batch-toolbar select').value===${JSON.stringify(scannedBatch.id)}&&document.querySelector('.selected-production-card')?.textContent.includes(${JSON.stringify(target.publicSlug)})`);
      await until(`document.querySelector('.nfc-protection input[type=checkbox]')?.checked&&!document.querySelector('.nfc-protection input[type=password]')`);
      assert.equal(await evaluate(`document.querySelector('.card-search input').value`),'');
      assert.equal(await evaluate(`document.querySelector('.card-search select').value`),'all');
      await evaluate(`document.querySelector('.production-card-list button').click()`);await delay(2500);
      assert.equal(await evaluate(`document.querySelector('.selected-production-card').textContent.includes(${JSON.stringify(detail.cards[0].publicSlug)})`),true);
      await api('/api/v1/local-nfc/device/resolve-qr',{scanId:crypto.randomUUID(),scannedValue:scannedQr},deviceHeaders);
      await until(`document.querySelector('.selected-production-card')?.textContent.includes(${JSON.stringify(target.publicSlug)})`);
      await command('Page.navigate',{url:`http://127.0.0.1:5173/?batch=${batch.id}#tools`});
      await until(`document.querySelector('.batch-toolbar select')?.value===${JSON.stringify(batch.id)}&&document.querySelector('.selected-production-card')?.textContent.includes(${JSON.stringify(card.publicSlug)})`);
      await delay(2500);
      assert.equal(await evaluate(`location.hash`),'#tools');
      assert.equal(await evaluate(`document.querySelector('.batch-toolbar select').value`),batch.id);
      for(const item of detail.cards)await connection.db.delete(schema.cardEvents).where(eq(schema.cardEvents.cardId,item.id));
      await set('.batch-toolbar select',batch.id);await until(`document.querySelector('.selected-production-card')?.textContent.includes(${JSON.stringify(card.publicSlug)})`);
      console.log('Phone QR auto-selects batch/card, clears filters, opens Production, and preserves later manual selection PASS');
    }
    for(const label of ['Production','NFC tools','Connection','Backups']){
      await evaluate(`(()=>{const b=[...document.querySelectorAll('.workspace-nav button')].find(b=>b.textContent.endsWith(${JSON.stringify(label)}));b.click();})()`);await inspect('production-'+label.replaceAll(' ','-')+'-'+width);
      if(label==='Production'){
        await evaluate(`[...document.querySelectorAll('.batch-toolbar button')].find(b=>b.textContent==='Delete batch').focus()`);
        await click('Delete batch');await until(`!!document.querySelector('.stock-delete-dialog[open]')`);
        await inspect('production-delete-batch-dialog-'+width);
        await command('Input.dispatchKeyEvent',{type:'keyDown',key:'Escape',code:'Escape',windowsVirtualKeyCode:27});
        await until(`!document.querySelector('.stock-delete-dialog[open]')`);
        assert.equal(await evaluate(`document.activeElement.textContent.trim()`),'Delete batch');
      }
      if(label==='Production'&&width===1440){
        await fill('Batch code','Invalid / batch');await click('Create batch');
        await until(`document.querySelector('.production-desk [role=alert]')?.textContent.includes('Batch code can contain')`);
        console.log('Invalid batch name shows a specific validation error PASS');
        await fill('Batch code','UI BULK');await fill('Number of cards','3');await click('Create batch');await until(`document.querySelector('.batch-toolbar select')?.selectedOptions[0]?.textContent.includes('UI BULK')&&!!document.querySelector('.selected-production-card')`);
        const selectedBatch=await evaluate(`document.querySelector('.batch-toolbar select').value`);assert.equal(await evaluate(`new URL(location.href).searchParams.get('batch')`),selectedBatch);await reload();await until(`document.querySelector('.batch-toolbar select')?.value===${JSON.stringify(selectedBatch)}&&!!document.querySelector('.selected-production-card')`);
        assert.equal(await evaluate(`[...document.querySelectorAll('button')].find(b=>b.textContent==='Download all SVG + EPS (ZIP)').disabled`),true);
        await click('Generate all QR codes');await until(`document.querySelectorAll('.production-card-list button').length===3&&[...document.querySelectorAll('.production-card-list small')].every(e=>e.textContent.includes('QR ready'))`);
        await evaluate(`window.__qrArchive=null;window.__qrDownload='';const makeUrl=URL.createObjectURL.bind(URL);URL.createObjectURL=blob=>{window.__qrArchive=blob;return makeUrl(blob)};const nativeClick=HTMLAnchorElement.prototype.click;HTMLAnchorElement.prototype.click=function(){window.__qrDownload=this.download;return nativeClick.call(this)}`);
        await click('Download all SVG + EPS (ZIP)');await until(`!!window.__qrArchive&&window.__qrDownload==='UI_BULK-qr-svg-eps.zip'&&![...document.querySelectorAll('button')].find(b=>b.textContent==='Generate all QR codes').disabled`);
        assert.deepEqual(await evaluate(`window.__qrArchive.arrayBuffer().then(buffer=>{const v=new DataView(buffer);return [v.getUint32(0,true),v.getUint16(buffer.byteLength-12,true)]})`),[0x04034b50,6]);
        const vectorZip=(await app.inject({url:`/api/v1/production/batches/${selectedBatch}/qr-export.zip`,headers})).rawPayload;
        const svgStart=30+vectorZip.readUInt16LE(26),svgBytes=inflateRawSync(vectorZip.subarray(svgStart,svgStart+vectorZip.readUInt32LE(18)));
        const renderedSvg=await evaluate(`new Promise((resolve,reject)=>{const image=new Image();image.onload=()=>{const canvas=document.createElement('canvas');canvas.width=canvas.height=512;canvas.getContext('2d').drawImage(image,0,0);resolve(canvas.toDataURL('image/png').split(',')[1])};image.onerror=()=>reject(Error('SVG load failed'));image.src='data:image/svg+xml;base64,${svgBytes.toString('base64')}'})`);
        const svgPng=require('pngjs').PNG.sync.read(Buffer.from(renderedSvg,'base64'));
        const expectedSvg=(await app.inject({url:`/api/v1/production/batches/${selectedBatch}`,headers})).json().cards[0].canonicalUrl.replace(/\?source=nfc$/,'?source=qr');
        assert.equal(require('jsqr')(new Uint8ClampedArray(svgPng.data),512,512)?.data,expectedSvg);
        console.log('One-click full batch SVG/EPS ZIP download and browser-rendered SVG decoding PASS');
        await evaluate(`window.__printCalled=false;window.print=()=>{window.__printCalled=true}`);await click('Print selected QR');await until(`window.__printCalled`);assert.equal(await evaluate(`document.querySelectorAll('.print-label').length`),1);await click('Print full batch');await until(`document.querySelectorAll('.print-label').length===3`);
        await command('Emulation.setEmulatedMedia',{media:'print'});assert.equal(await evaluate(`getComputedStyle(document.querySelector('.production-print')).display`),'block');await screenshot('audit-print-qr');await command('Emulation.setEmulatedMedia',{media:''});
        await evaluate(`document.querySelector('.print-confirmation input').click()`);await click('Confirm printed batch');await until(`document.querySelector('.print-confirmation h2')?.textContent==='Printed stock confirmed'`);console.log('Bulk QR create/generate/single/full print/confirmation PASS');
        const bulkId=await evaluate(`document.querySelector('.batch-toolbar select').value`);
        const bulkRows=await connection.db.select().from(schema.cards).where(eq(schema.cards.batchId,bulkId));
        await click('Delete QR & link');await until(`!!document.querySelector('.stock-delete-dialog[open]')`);
        await inspect('production-delete-card-dialog-'+width);
        assert.equal(await evaluate(`[...document.querySelectorAll('.stock-delete-dialog button')].find(b=>b.textContent==='Delete permanently').disabled`),true);
        await fill('Type','wrong ID');assert.equal(await evaluate(`[...document.querySelectorAll('.stock-delete-dialog button')].find(b=>b.textContent==='Delete permanently').disabled`),true);
        await click('Cancel');assert.equal((await connection.db.select().from(schema.cards).where(eq(schema.cards.batchId,bulkId))).length,3);
        await click('Delete QR & link');await until(`!!document.querySelector('.stock-delete-dialog[open]')`);
        const deletionSlug=await evaluate(`document.querySelector('.stock-delete-dialog strong').textContent`);
        await fill('Type',deletionSlug);await click('Delete permanently');await until(`!document.querySelector('.stock-delete-dialog[open]')&&document.querySelectorAll('.production-card-list button').length===2`);
        assert.equal((await connection.db.select().from(schema.cards).where(eq(schema.cards.batchId,bulkId))).length,2);
        assert.equal((await app.inject('/api/v1/customer/cards/'+deletionSlug)).statusCode,404);
        const retained=(await connection.db.select().from(schema.cards).where(eq(schema.cards.batchId,bulkId)))[0];
        await connection.db.update(schema.cards).set({inventoryStatus:'RESERVED'}).where(eq(schema.cards.id,retained.id));
        await evaluate(`[...document.querySelectorAll('.production-card-list button')].find(button=>button.textContent.includes(${JSON.stringify(retained.publicSlug)})).click()`);
        await click('Delete batch');await until(`!!document.querySelector('.stock-delete-dialog[open]')`);
        assert.equal(await evaluate(`document.querySelector('#stock-delete-title').textContent`),'Delete unused cards from batch');
        await fill('Type',await evaluate(`document.querySelector('.stock-delete-dialog strong').textContent`));await click('Delete permanently');
        await until(`!document.querySelector('.stock-delete-dialog[open]')&&document.querySelectorAll('.production-card-list button').length===1&&document.body.innerText.includes('Kept 1 protected card.')`);
        assert.equal((await connection.db.select().from(schema.cards).where(eq(schema.cards.batchId,bulkId)))[0].id,retained.id);
        assert.equal(await evaluate(`document.querySelector('.selected-production-card').textContent.includes(${JSON.stringify(retained.publicSlug)})`),true);
        await click('Delete batch');await until(`!!document.querySelector('.stock-delete-dialog[open]')`);
        await fill('Type',await evaluate(`document.querySelector('.stock-delete-dialog strong').textContent`));await click('Delete permanently');
        await until(`document.querySelector('.stock-delete-error')?.textContent.includes('No unused cards')`);await click('Cancel');
        await connection.db.update(schema.cards).set({inventoryStatus:'NOT_READY'}).where(eq(schema.cards.id,retained.id));
        console.log('Mixed batch deletes unused cards, keeps reserved card/selection, and reports protected count PASS');

        await click('Delete batch');await until(`!!document.querySelector('.stock-delete-dialog[open]')`);
        await fill('Type',await evaluate(`document.querySelector('.stock-delete-dialog strong').textContent`));await click('Delete permanently');
        await until(`!document.querySelector('.stock-delete-dialog[open]')&&!document.querySelector('.selected-production-card')`);
        assert.equal((await connection.db.select().from(schema.cards).where(eq(schema.cards.batchId,bulkId))).length,0);
        assert.equal((await app.inject({url:'/api/v1/admin/batches/'+bulkId+'/reprint',headers})).statusCode,404);
        assert.equal(bulkRows.length,3);
        console.log('Production deletion confirmation/cancel, single QR removal, full confirmed batch removal and Admin sync PASS');
        const promoBatch=await api('/api/v1/production/batches',{batchCode:'PROMOTIONAL-UI-QA',productVariantId:'ONEINFO-NFC-CARD',quantity:1},headers);
        await api(`/api/v1/production/batches/${promoBatch.id}/generate-qr`,{},headers);
        await api(`/api/v1/production/batches/${promoBatch.id}/confirm-print`,{confirmed:true},headers);
        const [promoCard]=await connection.db.select().from(schema.cards).where(eq(schema.cards.batchId,promoBatch.id));
        await connection.db.update(schema.cards).set({nfcStatus:'WRITTEN',qcStatus:'PASSED',lifecycleStatus:'QC_PASSED',inventoryStatus:'SALEABLE'}).where(eq(schema.cards.id,promoCard.id));
        await command('Page.navigate',{url:`http://127.0.0.1:5173/?batch=${promoBatch.id}#production`});
        await until(`document.querySelector('.selected-production-card')?.textContent.includes(${JSON.stringify(promoCard.publicSlug)})`);
        await click('Mark as promotional');await until(`document.querySelector('.selected-production-card')?.textContent.includes('Marked as promotional')`);
        await reload();await until(`document.querySelector('.selected-production-card')?.textContent.includes('Marked as promotional')`);
        await inspect('production-promotional-card-'+width);
        await command('Page.navigate',{url:'http://127.0.0.1:5174/#cards'});
        await until(`!!document.querySelector('.production-controls select')`);await set('.production-controls select','PROMOTIONAL');
        await until(`document.querySelectorAll('table tbody tr').length===1&&document.querySelector('table')?.textContent.includes(${JSON.stringify(promoCard.publicSlug)})`);
        assert.equal(await evaluate(`document.querySelector('.production-controls select').selectedOptions[0].textContent`),'Promotional cards');
        await set('.production-controls select','NOT_READY');await until(`!!document.querySelector('table')&&!document.querySelector('table').textContent.includes(${JSON.stringify(promoCard.publicSlug)})`);
        await set('.production-controls select','');await until(`document.querySelectorAll('table tbody tr').length>1&&document.querySelector('table').textContent.includes(${JSON.stringify(promoCard.publicSlug)})`);
        await set('.production-controls select','PROMOTIONAL');await until(`document.querySelectorAll('table tbody tr').length===1&&document.querySelector('table').textContent.includes(${JSON.stringify(promoCard.publicSlug)})`);
        assert.equal(await evaluate(`!![...document.querySelectorAll('a')].find(a=>a.textContent==='Activate by email ↗')`),true);
        assert.equal(await evaluate(`!!document.querySelector('.activation-code-control')`),false);
        await inspect('admin-promotional-email-'+width);
        await command('Page.navigate',{url:`http://127.0.0.1:5174/c/${promoCard.publicSlug}`});await until(`!!document.querySelector('input[autocomplete=email]')`);
        assert.equal(await evaluate(`document.body.innerText.includes('Secret code')`),false);
        await fill('Email address','promo-browser@example.com');await click('Send verification code');await until(`!!document.querySelector('input[autocomplete=one-time-code]')`);
        const promoMail=emails.find(mail=>mail.subject==='Verify your Oneinfo promotional card'&&mail.to.includes('promo-browser@example.com'));
        assert.ok(promoMail,'Missing promotional verification email');
        await fill('Email verification code',promoMail.text.match(/code is (\d{6})/)[1]);await click('Verify email & continue');await until(`!!document.querySelector('input[autocomplete=new-password]')`);
        assert.equal(await evaluate(`document.querySelector('input[autocomplete=username]').readOnly`),true);
        await fill('Password','a secure browser test password');await fill('Full name','Promotional Email Client');await uploadPhoto();await click('Create account & save profile');await until(`document.querySelector('h1')?.textContent==='Promotional Email Client'`);
        assert.equal((await api(`/api/v1/customer/cards/${promoCard.publicSlug}`)).status,'PROFILE');await inspect('customer-promotional-email-'+width);
        await evaluate(`sessionStorage.removeItem('oneinfo.customer.token')`);
        console.log('Promotional designation, Admin filtering, email OTP, account/photo setup and public profile PASS');
        await command('Page.navigate',{url:`http://127.0.0.1:5173/?batch=${promoBatch.id}#production`});
        await until(`!!document.querySelector('.workspace-nav')`);

      }
      if(label==='Connection'){
        expirePairingSoon=width===1440;
        await click('Create connection QR');await until(`!!document.querySelector('.lan-pairing img')`);await inspect('production-lan-qr-'+width);
        assert.equal(await evaluate(`document.querySelector('.lan-pairing img').getAttribute('src').startsWith('data:image/png;base64,')`),true);
        assert.equal(await evaluate(`document.querySelector('.connection-details details').open`),false);
        if(width===1440){await until(`document.querySelector('.lan-pairing').textContent.includes('QR expired')&&!document.querySelector('.lan-pairing img')`);await click('New connection QR');await until(`!!document.querySelector('.lan-pairing img')`);console.log('Connection QR expiry and refresh PASS');}
      }
      if(label==='Backups'&&width===1440){
        await until(`![...document.querySelectorAll('button')].find(b=>b.textContent==='Back up database & download').disabled`);
        backupFailure=true;await click('Back up database & download');await until(`document.querySelector('.database-backups [role=alert]')?.textContent.includes('Backup tools unavailable')`);await delay(600);assert.equal(await evaluate(`!!document.querySelector('.database-backups [role=alert]')`),true);
        backupFailure=false;await evaluate(`window.__backupBlob=null;window.__backupFilename='';const create=URL.createObjectURL.bind(URL);URL.createObjectURL=blob=>{window.__backupBlob=blob;return create(blob)};const click=HTMLAnchorElement.prototype.click;HTMLAnchorElement.prototype.click=function(){window.__backupFilename=this.download;return click.call(this)}`);
        await click('Back up database & download');await until(`!!window.__backupBlob&&!!document.querySelector('.backup-record')&&!document.querySelector('.database-backups button').disabled`);assert.equal(await evaluate(`window.__backupFilename`),backupFixture.fileName);assert.equal(await evaluate(`window.__backupBlob.size`),backupFixture.bytes);
        await click('Refresh backups');await until(`!!document.querySelector('.backup-record')&&!document.querySelector('.database-backups button').disabled`);
        backupCorrupt=true;await click('Download backup');await until(`document.querySelector('.database-backups [role=alert]')?.textContent.includes('integrity check')`);assert.equal(await evaluate(`document.querySelectorAll('.backup-record').length`),1);backupCorrupt=false;
        console.log('Database backup create/download/history, persistent errors and corrupt download rejection PASS (browser fixture; no production dump invoked)');
      }
      if(label==='NFC tools'&&width!==1440){await set('.tool-editor select','VCARD');await set('input[name="vcard-name"]','Responsive Contact');await inspect('production-vcard-form-'+width);}
      if(label==='NFC tools'&&width===1440){
        const complete=async(operation,value)=>{const task=await api('/api/v1/local-nfc/device/read-tasks/next?vcard=1&format=1',undefined,deviceHeaders);assert.equal(task.utility.operation,operation);if(operation==='WRITE')assert.equal(task.utility.value,value);const records=['ERASE','FORMAT'].includes(operation)?[{tnf:0,type:'',payloadHex:''}]:task.utility.recordType==='VCARD'?[{tnf:2,type:'text/vcard',payloadHex:Buffer.from(value).toString('hex'),payloadText:value}]:[{tnf:1,type:'U',payloadHex:'00',uri:value}];await api(`/api/v1/local-nfc/device/read-tasks/${task.sessionId}/result`,{uid:'AABBCCDD',techList:['Ndef'],ndefFormatted:true,writable:true,maxSize:888,messageSize:42,records,deviceMetadata:operation==='FORMAT'?{operation,formattedUid:'AABBCCDD'}:{}},deviceHeaders);await until(`!!document.querySelector('.tag-facts')&&document.querySelector('.tag-facts').textContent.includes('AABBCCDD')`);};
        await click('Read NFC tag');await until(`!!document.querySelector('.waiting-banner')`);await complete('READ','https://example.com/read');
        await set('.tool-editor textarea','invalid URL');await evaluate(`document.querySelector('.overwrite-confirm input').click()`);await click('Write & verify tag');await until(`!!document.querySelector('.tool-error[role=alert]')`);await delay(1700);assert.equal(await evaluate(`!!document.querySelector('.tool-error[role=alert]')`),true);
        await set('.tool-editor textarea','https://example.com/write');assert.equal(await evaluate(`document.querySelector('.tool-editor form button').disabled`),true);await evaluate(`document.querySelector('.overwrite-confirm input').click()`);await click('Write & verify tag');await until(`!!document.querySelector('.waiting-banner')`);await complete('WRITE','https://example.com/write');await until(`!document.querySelector('.waiting-banner')`);
        await set('.tool-editor select','VCARD');assert.equal(await evaluate(`!!document.querySelector('input[name="vcard-name"]')&&!document.querySelector('.tool-editor textarea')`),true);
        await set('input[name="vcard-name"]','Form Contact');await set('input[name="vcard-phone"]','+8801712345678');await set('input[name="vcard-email"]','not-email');assert.equal(await evaluate(`document.querySelector('input[name="vcard-email"]').validity.valid`),false);
        await set('input[name="vcard-email"]','contact@example.com');await set('input[name="vcard-company"]','Oneinfo; Studio');await set('input[name="vcard-title"]','Engineer');await set('input[name="vcard-website"]','https://example.com');
        await evaluate(`document.querySelector('.overwrite-confirm input').click()`);await set('input[name="vcard-phone"]','+8801812345678');assert.equal(await evaluate(`document.querySelector('.overwrite-confirm input').checked`),false);
        const formCard='BEGIN:VCARD\r\nVERSION:3.0\r\nFN:Form Contact\r\nN:;Form Contact;;;\r\nORG:Oneinfo\\; Studio\r\nTITLE:Engineer\r\nTEL:+8801812345678\r\nEMAIL:contact@example.com\r\nURL:https://example.com\r\nEND:VCARD\r\n';
        await evaluate(`document.querySelector('.overwrite-confirm input').click()`);await click('Write & verify tag');await until(`!!document.querySelector('.waiting-banner')`);await complete('WRITE',formCard);await until(`!document.querySelector('.waiting-banner')`);await inspect('production-vcard-form-'+width);
        await set('.tool-editor select[name="vcard-entry"]','FILE');assert.equal(await evaluate(`!!document.querySelector('.tool-editor input[type=file]')&&!document.querySelector('input[name="vcard-name"]')`),true);
        await set('.tool-editor textarea','not a vcard');await evaluate(`document.querySelector('.overwrite-confirm input').click()`);await click('Write & verify tag');await until(`!!document.querySelector('.tool-error[role=alert]')`);
        const vcard='BEGIN:VCARD\r\nVERSION:3.0\r\nFN:Offline Contact\r\nTEL:+8801712345678\r\nEND:VCARD\r\n';
        await evaluate(`(()=>{const input=document.querySelector('.tool-editor input[type=file]');const files=new DataTransfer();files.items.add(new File([${JSON.stringify(vcard)}],'contact.vcf',{type:'text/vcard'}));input.files=files.files;input.dispatchEvent(new Event('change',{bubbles:true}));})()`);await until(`document.querySelector('.tool-editor textarea').value.includes('Offline Contact')`);assert.equal(await evaluate(`document.querySelector('.overwrite-confirm input').checked`),false);
        await set('.tool-editor textarea',vcard);await evaluate(`document.querySelector('.overwrite-confirm input').click()`);await click('Write & verify tag');await until(`!!document.querySelector('.waiting-banner')`);await complete('WRITE',vcard);await until(`!document.querySelector('.waiting-banner')`);assert.equal(await evaluate(`document.querySelector('.ndef-records').textContent.includes('Offline Contact')`),true);await inspect('production-vcard-'+width);
        await evaluate(`[...document.querySelectorAll('.overwrite-confirm input')].find(input=>input.closest('label').textContent.includes('Erase all NDEF')).click()`);await click('Erase NFC tag');await until(`!!document.querySelector('.waiting-banner')`);await complete('ERASE','');await until(`!document.querySelector('.waiting-banner')`);
        await evaluate(`[...document.querySelectorAll('.overwrite-confirm input')].find(input=>input.closest('label').textContent.includes('lose its content')).click()`);
        await click('Format card');await until(`!!document.querySelector('.waiting-banner')`);await complete('FORMAT','');await until(`!document.querySelector('.waiting-banner')`);
        assert.equal(await evaluate(`document.querySelector('.activity-row').textContent.includes('COMPLETED')`),true);
        await click('Read NFC tag');await until(`!!document.querySelector('.waiting-banner')`);await click('Stop waiting');await until(`!document.querySelector('.waiting-banner')`);console.log('NFC read/write/erase/format/cancel/error-persistence PASS (isolated bridge fixture)');
      }
    }
    await command('Page.navigate',{url:'http://127.0.0.1:5175/'});await until(`!!document.querySelector('.product-grid .product')`);await inspect('storefront-home-'+width);
    await evaluate(`document.querySelector('.product-link').click()`);await until(`!!document.querySelector('#product-title')`);await inspect('storefront-product-'+width);
    const added=await evaluate(`(()=>{const b=document.querySelector('#product-detail .add-to-cart');if(!b)return false;b.click();return true})()`);console.log('storefront-added',added);
    if(width===1440){
      await until(`JSON.parse(localStorage.getItem('oneinfo.storefront.cart')??'[]').length>0`);
      await evaluate(`document.querySelector('.cart-trigger').click()`);
      const originalSubtotal = await evaluate(`document.querySelector('.cart-total').textContent`);
      await evaluate(`document.querySelector('.cart-items [data-cart-quantity-step="1"]').click()`);
      await until(`document.querySelector('.cart-items output')?.textContent==='2' && !document.querySelector('.cart-items [data-cart-quantity-step="-1"]').disabled`);
      assert.notEqual(await evaluate(`document.querySelector('.cart-total').textContent`),originalSubtotal);
      await evaluate(`document.querySelector('.cart-items [data-cart-quantity-step="-1"]').click()`);
      await until(`document.querySelector('.cart-items output')?.textContent==='1' && document.querySelector('.cart-items [data-cart-quantity-step="-1"]').disabled`);
      assert.equal(await evaluate(`document.querySelector('.cart-total').textContent`),originalSubtotal);
      await evaluate(`document.querySelector('.cart-close').click()`);
      await evaluate(`location.hash='product/oneinfo-signature'`);
      await until(`!!document.querySelector('[data-design-file]') && !!document.querySelector('[data-custom-input="name"]')`);
      await evaluate(`new Promise(resolve=>{
        const canvas=document.createElement('canvas');canvas.width=200;canvas.height=60;
        const ctx=canvas.getContext('2d');ctx.fillStyle='#d8b26e';ctx.fillRect(0,0,200,60);
        canvas.toBlob(blob=>{
          const transfer=new DataTransfer();transfer.items.add(new File([blob],'logo.png',{type:'image/png'}));
          const input=document.querySelector('[data-custom-file="logo"]');input.files=transfer.files;
          input.dispatchEvent(new Event('change',{bubbles:true}));resolve(true);
        });
      })`);
      for(let i=0;i<100&&!customLogoUploaded;i++) await delay(100);
      assert.equal(customLogoUploaded,true);
      assert.equal(await evaluate(`document.querySelector('.signature-design-upload .signature-design-support')?.href.split('?')[0]`), 'https://wa.me/8801315774162');
      await set('[data-custom-input="name"]','Preview Roundtrip');
      await set('[data-custom-input="title"]','Design Lead');
      await evaluate(`document.querySelector('[data-custom-input="name"]').focus()`);
      await set('[data-custom-element-size-input="name"]','19');
      await set('[data-custom-font-select="name"]','serif');
      await set('[data-custom-rot-input="name"]','15');
      await evaluate(`document.querySelector('[data-custom-action="add-extra-line"]').click();document.querySelector('[data-custom-action="add-extra-line"]').click()`);
      await set('[data-custom-extra-line="1"]','Position preserved');
      await evaluate(`document.querySelector('[data-custom-set="layout"][data-value="column"]').click()`);
      await evaluate(`document.querySelector('[data-custom-action="add-divider-line"]').click()`);
      await set('[data-custom-rot-input="divider-0"]','30');
      await set('[data-custom-input="backSubtitle"]','preview.example');
      await evaluate(`document.querySelector('[data-custom-set="backQrStyle"][data-value="badge"]').click()`);
      await evaluate(`document.querySelector('[data-interactive-card] [data-drag-element="back-qr"]').dispatchEvent(new MouseEvent('mousedown',{bubbles:true,clientX:100,clientY:100}))`);
      await evaluate(`document.dispatchEvent(new MouseEvent('mouseup',{bubbles:true}))`);
      await set('[data-custom-element-size-input="back-qr"]','120');
      await set('[data-custom-rot-input="back-qr"]','-15');
      for (const [key, x, y] of [['name', 42, 60], ['extra-1', 56, 86], ['back-qr', 62, 40]]) {
        await evaluate(`(() => {
          const item=document.querySelector('[data-interactive-card] [data-drag-element="${key}"]');
          const rect=item.closest('[data-interactive-card]').getBoundingClientRect();
          item.dispatchEvent(new MouseEvent('mousedown',{bubbles:true,clientX:rect.x,clientY:rect.y}));
          document.dispatchEvent(new MouseEvent('mousemove',{bubbles:true,clientX:rect.x+rect.width*${x}/100,clientY:rect.y+rect.height*${y}/100}));
          document.dispatchEvent(new MouseEvent('mouseup',{bubbles:true}));
        })()`);
      }
      const fingerprintSource = `(root) => [...document.querySelectorAll(root+' .card-design-canvas')].map(canvas=>{
        const rect=canvas.getBoundingClientRect();
        const round=v=>Math.round(v*1000)/1000;
        return {face:canvas.dataset.cardFace,background:getComputedStyle(canvas).backgroundColor,
          elements:[...canvas.querySelectorAll('.card-design-element')].map(element=>{
            const r=element.getBoundingClientRect();const text=element.querySelector('.card-custom-name,.card-custom-title,.card-custom-extra-line,.card-back-subtitle');
            const style=getComputedStyle(text??element);
            return {key:element.dataset.dragElement??element.dataset.designElement,x:round((r.x-rect.x)/rect.width),y:round((r.y-rect.y)/rect.height),width:round(r.width/rect.width),height:round(r.height/rect.height),
              font:style.fontFamily,size:style.fontSize,weight:style.fontWeight,italic:style.fontStyle,text:text?.textContent??''};
          })};
      })`;
      await evaluate(`document.fonts.ready`);
      const expectedDesign=await evaluate(`(${fingerprintSource})('#product-detail')`);
      await inspect('signature-original-editor');
      await click('Add to cart');
      await until(`JSON.parse(localStorage.getItem('oneinfo.storefront.cart')??'[]').some(item=>item.customization?.name==='Preview Roundtrip')`);
      await evaluate(`document.querySelector('.cart-trigger').click()`);
      await delay(300);
      assert.deepEqual(await evaluate(`(${fingerprintSource})('.cart-items')`),expectedDesign);
      const customCartLine = '.cart-items .has-custom-design';
      const customProduct = catalog.items.find(item=>item.slug==='oneinfo-signature');
      const selectedCustomVariant = await evaluate(`document.querySelector('${customCartLine}').dataset.variantId`);
      await connection.db.update(schema.products).set({variants:customProduct.variants.map(variant=>
        variant.id===selectedCustomVariant?{...variant,stockQuantity:2}:variant)}).where(eq(schema.products.id,customProduct.id));
      await evaluate(`document.querySelector('${customCartLine} [data-cart-quantity-step="1"]').click()`);
      await until(`document.querySelector('${customCartLine} output')?.textContent==='2' && document.querySelector('${customCartLine} [data-cart-quantity-step="1"]').disabled`);
      assert.equal(await evaluate(`JSON.parse(localStorage.getItem('oneinfo.storefront.cart')).find(item=>item.customization?.name==='Preview Roundtrip').quantity`),2);
      assert.equal(await evaluate(`document.querySelector('.cart-items .cart-item:not(.has-custom-design) output').textContent`),'1');
      await delay(150);
      assert.deepEqual(await evaluate(`(${fingerprintSource})('.cart-items')`),expectedDesign);
      await inspect('cart-quantity-stock-limit');
      for (const quantityWidth of [320, 390]) {
        await command('Emulation.setDeviceMetricsOverride',{width:quantityWidth,height:900,deviceScaleFactor:1,mobile:true});
        await inspect('cart-quantity-'+quantityWidth);
        assert.equal(await evaluate(`[...document.querySelectorAll('.cart-quantity-control button')].every(button=>button.getBoundingClientRect().height>=44)`),true);
      }
      await command('Emulation.setDeviceMetricsOverride',{width,height:900,deviceScaleFactor:1,mobile:false});
      await evaluate(`document.querySelector('${customCartLine} [data-cart-quantity-step="-1"]').click()`);
      await until(`document.querySelector('${customCartLine} output')?.textContent==='1' && document.querySelector('${customCartLine} [data-cart-quantity-step="-1"]').disabled`);
      await connection.db.update(schema.products).set({variants:customProduct.variants}).where(eq(schema.products.id,customProduct.id));
      assert.equal(await evaluate(`document.querySelector('.cart-count').textContent`),'2');
      console.log('Cart quantity +/- preserves each design, saves quantity, enforces stock and stops at one PASS');
      await inspect('signature-original-cart');
      await evaluate(`document.querySelector('.cart-close').click()`);
      await reload();
      await until(`!!document.querySelector('[data-design-file]')`);
      await evaluate(`document.querySelector('.cart-trigger').click()`);
      await delay(200);
      assert.deepEqual(await evaluate(`(${fingerprintSource})('.cart-items')`),expectedDesign);
      await evaluate(`document.querySelector('.cart-close').click()`);
      globalThis.expectedCardFingerprint = expectedDesign;
      globalThis.cardFingerprintSource = fingerprintSource;
      const uploadArtwork = name => evaluate(`new Promise(resolve=>{
        const canvas=document.createElement('canvas');canvas.width=430;canvas.height=275;
        const context=canvas.getContext('2d');context.fillStyle='#12342c';context.fillRect(0,0,430,275);
        context.fillStyle='#fff';context.font='24px sans-serif';context.fillText('Sample card artwork',24,230);
        canvas.toBlob(blob=>{
          const file=new File([blob],${JSON.stringify(name)},{type:'image/png'});
          const transfer=new DataTransfer();transfer.items.add(file);
          const input=document.querySelector('[data-design-file]');input.files=transfer.files;input.dispatchEvent(new Event('change',{bubbles:true}));
          resolve(true);
        });
      })`);
      await uploadArtwork('wrong.pdf');
      await until(`document.querySelector('.signature-design-upload [role=alert]')?.textContent.includes('does not match')`);
      await uploadArtwork('UI Artwork.png');
      await until(`document.querySelector('.artwork-preview img')?.naturalWidth===430 && !document.querySelector('.studio-tabs-nav')`);
      await inspect('signature-upload-desktop');
      await command('Emulation.setDeviceMetricsOverride',{width:390,height:844,deviceScaleFactor:1,mobile:true});
      await inspect('signature-upload-mobile');
      assert.equal(await evaluate(`document.querySelector('.signature-design-support')?.getBoundingClientRect().height >= 44`), true);
      await command('Emulation.setDeviceMetricsOverride',{width,height:900,deviceScaleFactor:1,mobile:false});
      await evaluate(`document.querySelector('[data-remove-design]').click()`);
      await until(`!!document.querySelector('.studio-tabs-nav') && !!document.querySelector('[data-custom-input="name"]')`);
      await uploadArtwork('UI Artwork.png');
      await until(`!!document.querySelector('.artwork-preview img') && !document.querySelector('.add-to-cart').disabled`);
      await evaluate(`document.querySelector('[data-custom-branding="without-logo"]').click()`);
      await click('Add to cart');
      await until(`JSON.parse(localStorage.getItem('oneinfo.storefront.cart')??'[]').some(item=>item.designFile?.name==='UI Artwork.png'&&!item.customization)`);
    }
    await evaluate(`document.querySelector('.cart-trigger').click()`);await inspect('storefront-cart-'+width);
    await evaluate(`document.querySelector('.cart-close').click();location.hash='order-draft'`);await delay(250);await inspect('storefront-checkout-'+width);
    if(width===1440){
      await set('#order-form input[name=name]','UI Checkout Buyer');await set('#order-phone','01712345678');await set('#order-email','checkout-ui@example.com');await set('#order-form [name=addressLine]','UI test address, Dhaka');await set('#order-form [name=district]','Dhaka');
      await evaluate(`document.querySelector('.order-coupon-toggle').click()`);await set('#order-coupon-form [name=code]','UICHECK');await evaluate(`document.querySelector('#order-coupon-form').requestSubmit()`);await until(`document.querySelector('.order-coupon-status').textContent.includes('15')`);
      const { wallets } = await api('/api/v1/orders/admin/payment', undefined, headers);
      const savePaymentSettings = async (codAdvanceInsideDhaka, codAdvanceTaka = 100, configuredWallets = wallets) => {
        const response = await app.inject({ method:'PUT', url:'/api/v1/orders/admin/payment', headers,
          payload:{codAdvanceTaka,codAdvanceInsideDhaka,wallets:configuredWallets} });
        assert.equal(response.statusCode,200,response.body);
        await evaluate(`window.dispatchEvent(new Event('focus'))`);
      };
      await until(`!document.querySelector('[name=paymentMethod][value=BKASH]').disabled`);
      await evaluate(`document.querySelector('[name=paymentMethod][value=COD]').click()`);
      await savePaymentSettings(true);
      await until(`document.querySelector('.order-cod-status').textContent.includes('100') && !document.querySelector('.order-due-now').hidden && document.querySelector('.order-submit').disabled`);
      await savePaymentSettings(false);
      const directCod = `document.querySelector('[name=paymentMethod]:checked').value==='COD' && document.querySelector('.order-payment-details').hidden && document.querySelector('.order-due-now').hidden && document.querySelector('#order-transaction').disabled && !document.querySelector('#order-transaction').required && document.querySelector('.order-submit').textContent==='Place order'`;
      const visibleMethods = `[...document.querySelectorAll('.order-payment-option:not([hidden]) input')].map(input=>input.value).join()`;
      await until(`${directCod} && ${visibleMethods}==='BKASH,ROCKET,COD' && !document.querySelector('.order-submit').disabled`);
      await evaluate(`document.querySelector('[name=paymentMethod][value=BKASH]').click()`);
      await savePaymentSettings(false,0,{...wallets,BKASH:{...wallets.BKASH,enabled:false},NAGAD:{enabled:true,number:'01900000003'}});
      await until(`${directCod} && ${visibleMethods}==='ROCKET,NAGAD,COD'`);
      await evaluate(`document.querySelector('[name=paymentMethod][value=NAGAD]').click()`);
      await until(`!document.querySelector('[data-wallet=nagad]').hidden && document.querySelector('[data-wallet=nagad]').textContent.includes('01900000003') && document.querySelector('#order-transaction').required`);
      await evaluate(`document.querySelector('[name=paymentMethod][value=COD]').click()`);
      await set('#order-form [name=addressLine]','UI test address, Chattogram');
      await set('#order-form [name=district]','Chattogram');
      await until(`${directCod} && !document.querySelector('.order-submit').disabled`);
      await savePaymentSettings(false);
      await until(`${visibleMethods}==='BKASH,ROCKET,COD' && !document.querySelector('.order-payment-details').hidden && document.querySelector('.order-cod-status').textContent.includes('100')`);
      console.log('Checkout follows Admin wallet availability independently of COD advance, including Nagad PASS');
      await until(`!document.querySelector('[name=paymentMethod][value=ROCKET]').disabled`);
      await evaluate(`document.querySelector('[name=paymentMethod][value=ROCKET]').click()`);
      assert.equal(await evaluate(`document.querySelector('.order-submit').disabled`),true);
      await until(`location.hash==='#order-draft' && document.querySelector('.order-payment-instructions').textContent.includes('Rocket') && !document.querySelector('#order-transaction').disabled`);
      await inspect('storefront-payment-'+width);
      await set('#order-transaction','UICHECK123456');
      assert.equal(await evaluate(`document.querySelector('.order-submit').disabled`),true);
      await set('#order-payment-number','01900000001');
      await set('#order-transaction','SHORT');
      assert.equal(await evaluate(`document.querySelector('.order-submit').disabled`),true);
      await set('#order-transaction','UICHECK123456');await click('Pay');await until(`!document.querySelector('.order-saved').hidden && location.hash==='#order-draft'`);assert.ok(await evaluate(`document.querySelector('.order-receipt-activation').textContent.includes('private secret code')`));await inspect('storefront-order-receipt-'+width);console.log('Storefront coupon/Rocket inline validation/order receipt PASS (test transaction, no payment sent)');
      const [finalized]=await connection.db.select().from(schema.storeOrders).where(eq(schema.storeOrders.transactionId,'UICHECK123456')).limit(1);
      assert.ok(finalized,'Submitted order must be recorded in database');
      assert.equal(finalized.awaitingPayment,false);
      assert.equal(finalized.paymentMethod,'ROCKET');
      assert.equal(finalized.transactionId,'UICHECK123456');
      assert.equal(finalized.paymentSenderNumber,'01900000001');
      const customLine=finalized.items.find(item=>item.customization?.name==='Preview Roundtrip');
      assert.deepEqual(customLine.customization.extraLines,['','Position preserved']);
      assert.equal(customLine.customization.elementPositions.name.size,19);
      assert.equal(customLine.customization.elementPositions.name.rotate,15);
      assert.equal(customLine.customization.elementPositions.name.x,42);
      assert.equal(customLine.customization.elementPositions['extra-1'].x,56);
      assert.equal(customLine.customization.elementPositions['back-qr'].x,62);
      assert.equal(customLine.customization.elementPositions['back-qr'].size,120);
      assert.ok(customLine.customization.logoUrl.startsWith('/api/v1/product-media/'));
      const uploadedLine = finalized.items.find(item=>item.designFile);
      assert.equal(uploadedLine?.designFile.name,'UI Artwork.png');
      assert.equal(uploadedLine?.designFile.brandingMode,'without-logo');
      assert.equal(uploadedLine?.customization,undefined);
      const designPath = '/api/v1/product-media/design/'+uploadedLine.designFile.id;
      assert.ok((await app.inject({url:designPath})).statusCode>=400);
      const designDownload = await app.inject({url:designPath,headers});
      assert.equal(designDownload.statusCode,200,designDownload.body);
      assert.equal(designDownload.rawPayload.subarray(0,8).toString('hex'),'89504e470d0a1a0a');
      assert.match(designDownload.headers['content-disposition'],/^attachment/);
      const visibleOrders=await api('/api/v1/orders/admin',undefined,headers);
      assert.equal(visibleOrders.items.find(order=>order.id===finalized.id)?.paymentSenderNumber,'01900000001');
      assert.equal((await api(`/api/v1/orders/admin/${finalized.id}/verify-payment`,{},headers)).paymentStatus,'VERIFIED');
      await command('Page.navigate',{url:`http://127.0.0.1:5174/?order=${finalized.id}#orders`});
      await until(`document.querySelector('.order-design-download')?.textContent.includes('UI Artwork.png')`);
      assert.equal(await evaluate(`document.querySelector('.orders-table-custom-badge')?.textContent`),'Custom');
      await evaluate(`document.querySelector('.order-item-customization-details > summary').click()`);
      await until(`!!document.querySelector('.admin-card-design .card-design-canvas')`);
      await evaluate(`document.fonts.ready`);
      await delay(250);
      assert.deepEqual(await evaluate(`(${globalThis.cardFingerprintSource})('.admin-card-design')`),globalThis.expectedCardFingerprint);
      for (const face of ['Front', 'Back', 'Both sides']) {
        await evaluate(`[...document.querySelectorAll('.admin-card-design button')].find(button=>button.textContent.trim()===${JSON.stringify(face)}).click()`);
        await delay(150);
        const expected = globalThis.expectedCardFingerprint.filter(item=>face==='Both sides'||item.face===face.toLowerCase());
        assert.deepEqual(await evaluate(`(${globalThis.cardFingerprintSource})('.admin-card-design')`),expected);
      }
      await evaluate(`[...document.querySelectorAll('.admin-card-design button')].find(button=>button.textContent.trim()==='Zoom').click()`);
      await delay(150);
      assert.deepEqual(await evaluate(`(${globalThis.cardFingerprintSource})('.admin-card-design')`),globalThis.expectedCardFingerprint);
      await inspect('signature-original-admin');
      for(const checkWidth of [320,390,768]){
        await command('Emulation.setDeviceMetricsOverride',{width:checkWidth,height:900,deviceScaleFactor:1,mobile:checkWidth<600});
        await delay(200);
        assert.deepEqual(await evaluate(`(${globalThis.cardFingerprintSource})('.admin-card-design')`),globalThis.expectedCardFingerprint);
        await inspect('signature-original-admin-'+checkWidth);
      }
      console.log('Editor, cart, restored cart, order and Admin share identical front/back geometry and typography PASS');
      console.log('Signature upload validates artwork, bypasses manual fields and persists the private file through checkout to Orders PASS');
    }
  }
  await command('Emulation.setDeviceMetricsOverride',{width:390,height:844,deviceScaleFactor:1,mobile:true});
  for(const width of [1440,320]){
    await command('Emulation.setDeviceMetricsOverride',{width,height:900,deviceScaleFactor:1,mobile:width<600});
    await command('Page.navigate',{url:'http://127.0.0.1:5174/?ui-auth=1'});await until(`!!document.querySelector('.auth-card')`);await inspect('admin-auth-'+width);
    if(await evaluate(`!!document.querySelector('.admin-login')`)){await fill('Email','admin-ui@example.com');await fill('Password',adminTestPassword);await click('Sign in');}
    else await click('Enter development workspace');
    await until(`!!document.querySelector('.sidebar')`);
    await command('Page.navigate',{url:'http://127.0.0.1:5173/?ui-auth=1'});await until(`!!document.querySelector('.setup-panel')`);await inspect('production-setup-'+width);
    await fill('Station code','BROWSER-QA');await click('Register workstation');await until(`document.querySelector('.setup-error')?.textContent.includes('already registered')`);await inspect('production-duplicate-station-'+width);
    await fill('Station code','UI-REGISTER-'+width);await click('Register workstation');await until(`!!document.querySelector('.workspace-nav')`);assert.equal(await evaluate(`!!document.querySelector('.setup-error')`),false);
  }
  const bengaliName='বাংলা নাম',bengaliOldHandle='Oneinfo';
  const bengali=await api('/api/v1/profiles',{publicSlug:'bengali-link-check',displayName:bengaliName,published:true},headers);
  assert.equal(bengali.handle,'বাংলানাম');
  const nativeBatch=await api('/api/v1/production/batches',{batchCode:'BENGALI-URL-QA',productVariantId:'ONEINFO-NFC-CARD',quantity:1},headers);
  await api(`/api/v1/production/batches/${nativeBatch.id}/generate-qr`,{},headers);await api(`/api/v1/production/batches/${nativeBatch.id}/confirm-print`,{confirmed:true},headers);
  const [nativeCard]=await connection.db.select().from(schema.cards).where(eq(schema.cards.batchId,nativeBatch.id));
  await connection.db.update(schema.cards).set({qcStatus:'PASSED',nfcStatus:'WRITTEN',lifecycleStatus:'QC_PASSED',inventoryStatus:'SALEABLE'}).where(eq(schema.cards.id,nativeCard.id));
  await api(`/api/v1/profiles/${bengali.id}/assign-card`,{cardId:nativeCard.id},headers);
  await connection.db.update(schema.customerProfiles).set({handle:bengaliOldHandle}).where(eq(schema.customerProfiles.id,bengali.id));
  const {ensureProfileHandle}=await import(pathToFileURL(join(root,'apps/api/dist/domain/profile-handles.js')).href);
  await connection.db.transaction(tx=>ensureProfileHandle(tx,bengali.id,bengaliName));
  for(const handle of [bengali.handle,bengaliOldHandle]){
    await command('Page.navigate',{url:'http://127.0.0.1:5174/'+encodeURIComponent(handle)});await until(`document.querySelector('h1')?.textContent==='বাংলা নাম'`);
    await until(`decodeURIComponent(location.pathname)==='/বাংলানাম'`);
    await inspect('bengali-profile-'+(handle===bengaliOldHandle?'alias':'native'));
  }
  await command('Page.navigate',{url:'http://127.0.0.1:5174/not-a-profile-handle'});await until(`document.body.innerText.includes('Profile not found.')`);
  console.log('Native and legacy Bengali profile links and invalid handle rejection PASS');
  await command('Emulation.setDeviceMetricsOverride',{width:390,height:844,deviceScaleFactor:1,mobile:true});
  const flexBatch = await api('/api/v1/production/batches',{batchCode:'UI-ANY-CARD',productVariantId:'ONEINFO-NFC-CARD',quantity:1},headers);
  await api(`/api/v1/production/batches/${flexBatch.id}/generate-qr`,{},headers);
  await api(`/api/v1/production/batches/${flexBatch.id}/confirm-print`,{confirmed:true},headers);
  const [flexCard] = await connection.db.select().from(schema.cards).where(eq(schema.cards.batchId,flexBatch.id));
  await connection.db.update(schema.cards).set({qcStatus:'PASSED',nfcStatus:'WRITTEN',lifecycleStatus:'QC_PASSED',inventoryStatus:'SALEABLE'}).where(eq(schema.cards.id,flexCard.id));
  const orderCodes=(await api(`/api/v1/orders/admin/${uiOrder.id}/activation-codes`,{},headers)).items;
  await command('Page.navigate',{url:`http://127.0.0.1:5174/c/${flexCard.publicSlug}`});
  await until(`document.querySelector('h1')?.textContent==='Activate your card'`);
  await fill('Secret code',orderCodes[0].secretCode);await click('Activate & continue');
  await until(`document.querySelector('h1')?.textContent==='Create your account'`);
  await fill('Account email','flex-browser@example.com');await fill('Password','a secure browser test password');await fill('Full name','Flexible Card Client');
  await uploadPhoto();await click('Create account & save profile');await until(`document.querySelector('h1')?.textContent==='Flexible Card Client'`);
  assert.equal((await api(`/api/v1/customer/cards/${flexCard.publicSlug}`)).profile.id,orderCodes[0].profileId);
  await inspect('customer-order-secret-activation');
  await evaluate('sessionStorage.clear()');
  console.log('Any ready card + order secret → existing temporary profile → account/photo/public profile PASS');
  const url = `http://127.0.0.1:5174/c/${card.publicSlug}`;
  await command('Page.navigate', { url });
  await until(`document.querySelector('h1')?.textContent === 'Activate your card'`);
  await screenshot('customer-activation');
  await fill('Secret code', secret.secretCode); await click('Activate & continue');
  await until(`document.querySelector('h1')?.textContent === 'Create your account'`);
  await screenshot('customer-signup');
  await fill('Account email', 'browser-owner@example.com'); await fill('Password', 'a secure browser test password');
  await fill('Full name', 'Browser Test Owner'); await fill('Headline', 'Profile verified in browser');
  await uploadPhoto();
  await click('Create account & save profile');
  await until(`document.querySelector('h1')?.textContent === 'Browser Test Owner'`);
  await until(`location.pathname === '/BrowserTestOwner'`);
  await reload();
  await until(`document.querySelector('h1')?.textContent === 'Browser Test Owner'`);
  assert.equal(await evaluate(`document.body.innerText.includes('browser-owner@example.com')`), false);
  await until(`document.querySelector('.public-avatar img')?.naturalWidth === 600`);
  await screenshot('customer-public-profile');
  assert.equal(await evaluate(`document.querySelector('.share-contact').open`), false);
  await evaluate(`document.querySelector('.share-contact > summary').click()`);
  await until(`document.querySelector('.share-contact').open`);
  for(const width of [320,390,1440]){
    await command('Emulation.setDeviceMetricsOverride',{width,height:900,deviceScaleFactor:1,mobile:width<600});
    assert.equal(await evaluate(`document.querySelector('.share-contact-submit, .submit-lead-btn, .share-contact button[type=submit]').getBoundingClientRect().width > 0`),true);
    await inspect('customer-share-contact-'+width);
  }
  await command('Emulation.setDeviceMetricsOverride',{width:390,height:844,deviceScaleFactor:1,mobile:true});
  await fill('Full name','Browser Visitor');await fill('Email','');await click('Send my contact');
  await until(`document.querySelector('.share-contact [role=alert]')?.textContent.includes('email address or phone')`);assert.equal(contactAttempts.length,0);
  await fill('Email','visitor@example.com');contactFailure='before-save';await click('Send my contact');
  await until(`!!document.querySelector('.share-contact [role=alert]')`);await click('Send my contact');
  await until(`!!document.querySelector('.share-contact [role=alert]')`);assert.equal(contactAttempts.length,2);assert.equal(contactAttempts[0].requestId,contactAttempts[1].requestId);
  await fill('Phone','+8801712345678');contactFailure='after-save';await click('Send my contact');
  await until(`document.querySelector('.share-contact [role=alert]')?.textContent.includes('interrupted')`);assert.notEqual(contactAttempts[1].requestId,contactAttempts[2].requestId);
  contactFailure='none';await click('Send my contact');await until(`document.querySelector('.share-contact [role=status]')?.textContent.includes('private inbox')`);
  assert.equal(contactAttempts[2].requestId,contactAttempts[3].requestId);
  const savedContacts=await connection.db.select().from(schema.customerContactLeads);assert.equal(savedContacts.length,1);assert.equal(savedContacts[0].phone,'+8801712345678');
  assert.equal(savedContacts[0].crmAllowed,false);assert.equal(contactAttempts.every(item=>item.consent===true&&item.crmAllowed===false),true);assert.equal(crmForwards.length,0);
  await click('Manage this card');
  await until(`document.querySelector('h1')?.textContent.includes('Edit')`);
  await until(`[...document.querySelectorAll('button')].some(b => b.textContent.includes('Contacts'))`);
  await evaluate(`(()=>{[...document.querySelectorAll('button')].find(b=>b.textContent.includes('Contacts')).click()})()`);
  await until(`document.querySelector('.lead-inbox')?.textContent.includes('Browser Visitor')`);
  assert.equal(await evaluate(`document.querySelector('.lead-inbox').textContent.includes('visitor@example.com')`),true);
  console.log('Contact share consent/validation, retry recovery, duplicate prevention and private owner inbox PASS');
  await reload();await until(`document.querySelector('h1')?.textContent.includes('Edit')`);
  assert.equal(await evaluate(`document.querySelector('input[autocomplete=name]').value`),'Browser Test Owner');
  for (const width of [320, 768]) {
    await command('Emulation.setDeviceMetricsOverride', { width, height: 844, deviceScaleFactor: 1, mobile: true });
    await until(`innerWidth === ${width}`);
    const editor = await evaluate(`(() => {
      const tabs = [...document.querySelectorAll('.studio-tab-pill')];
      return {
        columns: getComputedStyle(document.querySelector('.studio-form-grid')).gridTemplateColumns.split(' ').length,
        tabsFit: tabs.length === 4 && tabs.every(tab => tab.getBoundingClientRect().height >= 44 &&
          tab.querySelector('svg').getBoundingClientRect().width > 0 && tab.lastElementChild.scrollWidth <= tab.lastElementChild.clientWidth),
      };
    })()`);
    assert.deepEqual(editor, { columns: width === 320 ? 1 : 2, tabsFit: true });
    await inspect('customer-profile-editor-' + width);
  }
  await command('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
  const previousPhoto=await evaluate(`document.querySelector('.photo-editor-avatar img').src`);await uploadPhoto();assert.notEqual(await evaluate(`document.querySelector('.photo-editor-avatar img').src`),previousPhoto);
  await click('Remove photo');assert.equal(await evaluate(`!!document.querySelector('.photo-editor-avatar img')`),false);
  const aboutText = '  Main bio\n\nTwo  spaces\n';
  const sectionText = '  First line\n\nSecond  line\n';
  await fill('About you', aboutText);
  await click('Add section');
  await set('[aria-label="About section 1"] input', 'Research interests');
  await set('[aria-label="About section 1"] textarea', sectionText);
  await click('Add section');
  await set('[aria-label="About section 2"] textarea', 'Text without a heading');
  await click('Add section');
  await evaluate(`document.querySelector('[aria-label="Remove section 3"]').click()`);
  await fill('Full name', 'Updated Browser Owner'); await click('Save profile');
  await until(`document.querySelector('h1')?.textContent === 'Updated Browser Owner'`);
  assert.deepEqual(await evaluate(`[...document.querySelectorAll('.profile-about-section, section.profile-about-card')].map(card => [
    card.querySelector('h2')?.textContent ?? '',
    card.querySelector('p')?.textContent ?? '',
    getComputedStyle(card.querySelector('p')).whiteSpace,
  ])`), [['About', aboutText, 'pre-wrap'], ['Research interests', sectionText, 'pre-wrap'], ['', 'Text without a heading', 'pre-wrap']]);
  assert.equal(await evaluate(`document.body.innerText.includes('visitor@example.com')`),false);
  assert.equal(await evaluate(`!!document.querySelector('.public-avatar img')`),false);
  await evaluate('sessionStorage.clear()'); await command('Page.navigate', { url });
  await until(`document.querySelector('h1')?.textContent === 'Updated Browser Owner'`);
  assert.equal(browserErrors.length, 0, browserErrors.join('\n'));
  console.log('PASS: Admin/activation/owner photo upload, public image, replacement/removal; signup → owner edit → fresh scan; private email hidden.');
  const socialTileLabels = ['Facebook', 'Instagram', 'LinkedIn', 'GitHub', 'Portfolio'];
  await api('/api/v1/profiles', {
    publicSlug: 'social-tile-layout-qa',
    displayName: 'Social Tile Layout',
    published: true,
    links: socialTileLabels.map((label, sortOrder) => ({ label, sortOrder, url: 'https://example.com/' + label.toLowerCase() })),
  }, headers);
  await command('Emulation.setDeviceMetricsOverride', { width: 352, height: 844, deviceScaleFactor: 1, mobile: true });
  await command('Page.navigate', { url: 'http://127.0.0.1:5174/?profile=social-tile-layout-qa' });
  await until(`document.querySelectorAll('.social-card-name').length === 5`);
  const labels = await evaluate(`[...document.querySelectorAll('.social-card-name')].map(label => {
    const range = document.createRange();
    range.selectNodeContents(label);
    return { text: label.textContent, lines: range.getClientRects().length };
  })`);
  assert.deepEqual(labels, socialTileLabels.map(text => ({ text, lines: 1 })));
  assert.equal(await evaluate(`new Set([...document.querySelectorAll('.social-card')].map(link => link.getBoundingClientRect().top)).size`), 1);
  console.log('PASS: Five social tiles stay on one row with complete platform labels at 352px.');
  await command('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
  await command('Page.navigate',{url:'http://127.0.0.1:5174/#cards'});await until(`!!document.querySelector('table[aria-label="Unassigned printed QR stock"]')`);
  await until(`!document.querySelector('table[aria-label="Unassigned printed QR stock"]').textContent.includes(${JSON.stringify(card.publicSlug)})`);
  await evaluate(`location.hash='assigned'`);await until(`document.querySelector('table[aria-label="Assigned client cards"]')?.textContent.includes(${JSON.stringify(card.publicSlug)})`);
  assert.equal(await evaluate(`document.querySelector('table[aria-label="Assigned client cards"]').textContent.includes('Updated Browser Owner')`),true);
  assert.equal(await evaluate(`document.querySelector('table[aria-label="Assigned client cards"]').textContent.includes('Generate secret code')`),false);
  await inspect('admin-assigned-client-cards');
  console.log('Activated client card moves from inventory to Assigned cards with owner and lifecycle status PASS');

  await command('Page.navigate',{url:'http://127.0.0.1:5173/?batch='+batch.id});
  await until(`document.querySelector('.selected-production-card')?.textContent.includes(${JSON.stringify(card.publicSlug)})`);
  await click('Delete QR & link');await until(`!!document.querySelector('.stock-delete-dialog[open]')`);
  await fill('Type',card.publicSlug);await click('Delete permanently');await until(`document.querySelector('.stock-delete-error')?.textContent.includes('assigned or reserved')`);
  assert.equal((await connection.db.select().from(schema.cards).where(eq(schema.cards.id,card.id))).length,1);
  await click('Cancel');console.log('Assigned client card remains protected with an inline deletion error PASS');
  const company=await api('/api/v1/company/admin',{name:'Browser Team',ownerEmail:'browser-owner@example.com',domain:'team-ui.example'},headers);
  await command('Page.navigate',{url:'http://127.0.0.1:5174/team?manage=1'});await until(`!!document.querySelector('input[name=email]')`);
  await fill('Account email','browser-owner@example.com');await fill('Password','a secure browser test password');await click('Sign in');
  await until(`document.body.innerText.includes('Branding and profile defaults')`);
  await fill('CSV contents','name,email,headline\nBrowser Employee,employee@example.com,Designer');await click('Import employees');
  await until(`document.querySelector('.team-list')?.textContent.includes('Browser Employee')`);
  await until(`document.querySelector('.team-list')?.textContent.includes('Welcome email queued')`);
  const companyBatch=await api('/api/v1/production/batches',{batchCode:'TEAM-BROWSER-QA',productVariantId:'ONEINFO-NFC-CARD',quantity:1},headers);
  await api(`/api/v1/production/batches/${companyBatch.id}/generate-qr`,{},headers);
  await api(`/api/v1/production/batches/${companyBatch.id}/confirm-print`,{confirmed:true},headers);
  const [companyCard]=await connection.db.select().from(schema.cards).where(eq(schema.cards.batchId,companyBatch.id));
  await connection.db.update(schema.cards).set({qcStatus:'PASSED',nfcStatus:'WRITTEN',lifecycleStatus:'QC_PASSED',inventoryStatus:'SALEABLE'}).where(eq(schema.cards.id,companyCard.id));
  await api(`/api/v1/company/admin/${company.id}/cards`,{cardSlug:companyCard.publicSlug},headers);
  await click('Refresh workspace');await until(`!!document.querySelector('.card-assign-form select')`);
  assert.equal(await evaluate(`document.querySelector('[href="#company-cards"] strong').textContent`),'0');
  await evaluate(`document.querySelector('[href="#company-cards"]').click()`);
  await until(`document.querySelector('#company-cards').parentElement.parentElement.textContent.includes('No cards match')`);
  await set('.studio-card select:has(option[value="unassigned"])','unassigned');
  await until(`!!document.querySelector('.card-assign-form select option[value]:not([value=""])')`);
  const employeeId=await evaluate(`document.querySelector('.card-assign-form select option[value]:not([value=""])').value`);
  await set('.card-assign-form select',employeeId);await click('Save assignment');
  await until(`document.querySelector('[href="#company-cards"] strong').textContent==='1'`);
  await evaluate(`document.querySelector('[href="#company-cards"]').click()`);
  await until(`document.querySelector('.card-live-links')?.textContent.includes('Copy public link')`);
  await api(`/api/v1/customer/cards/${companyCard.publicSlug}/contact-leads`,{requestId:crypto.randomUUID(),name:'Team Visitor',email:'team-visitor@example.com',consent:true,source:'QR'});
  await click('Open inbox');await until(`document.querySelector('.lead-inbox')?.textContent.includes('Team Visitor')`);
  await set('.lead-inbox input[type=search]','unmatched');await until(`document.querySelector('.lead-inbox')?.textContent.includes('No matching contacts')`);
  await click('Load analytics');await until(`!!document.querySelector('.lead-inbox select')`);
  await set('.lead-inbox select','NFC');await until(`document.body.innerText.includes('No activity from this source')`);
  await set('.lead-inbox select','QR');await until(`document.body.innerText.includes('Leads · 1')`);
  await evaluate(`document.querySelector('.studio-security-panel summary')?.click() || true`);
  await click('Refresh status');await until(`document.querySelector('.studio-security-panel')?.textContent.includes('Unverified')`);
  await evaluate(`document.querySelector('.team-check input').click()`);await click('Save settings');await until(`document.body.innerText.includes('Company settings saved.')`);
  const {drainEmployeeEmails}=await import(pathToFileURL(join(root,'apps/api/dist/domain/employee-email.js')).href);
  await drainEmployeeEmails();await click('Refresh workspace');
  await until(`document.querySelector('.team-list')?.textContent.includes('Welcome email sent')`);
  const welcomeEmail=emails.find(mail=>mail.subject==='Your Oneinfo employee profile is ready');
  assert.deepEqual(welcomeEmail?.to,['employee@example.com']);
  for(const width of [320,390,1440]){await command('Emulation.setDeviceMetricsOverride',{width,height:900,deviceScaleFactor:1,mobile:width<600});await inspect('company-workspace-'+width);}
  const employeeLink=welcomeEmail.text.match(/https?:\/\/\S+\/team#edit\/[\w-]+/)[0];
  await command('Page.navigate',{url:employeeLink});await until(`!!document.querySelector('input[name=displayName]')`);
  await fill('Name','Updated Employee');await click('Save public profile');await until(`document.body.innerText.includes('Public profile saved.')`);await inspect('company-employee-editor');
  await command('Page.navigate',{url:'http://127.0.0.1:5174/team'});await until(`document.querySelector('h1')?.textContent==='Browser Team'`);
  assert.equal(await evaluate(`document.body.innerText.includes('employee@example.com')`),false);
  await evaluate(`[...document.querySelectorAll('a')].find(a=>a.textContent==='Updated Employee').click()`);await until(`document.querySelector('h1')?.textContent==='Updated Employee'`);
  await command('Emulation.setDeviceMetricsOverride',{width:320,height:844,deviceScaleFactor:1,mobile:true});await inspect('company-public-profile-320');
  assert.equal(browserErrors.length,0,browserErrors.join('\n'));
  console.log('PASS: company setup, employee welcome email and edit link, card assignment, contact search, analytics, security, and public directory.');
} catch(error) { console.log('UI AUDIT FAILED:',error.cause?.code ? `Database error ${error.cause.code}: ${error.cause.message}` : error.stack??error.message); process.exitCode=1; } finally {
  closing=true;
  clearInterval(globalThis.uiHeartbeat);
  if(socket)socket.onmessage=null;
  chrome?.kill('SIGKILL'); await delay(300); socket?.close();
  await app?.close(); await connection?.closeDatabase();
  if (created) await admin.query(`drop database "${database}" with (force)`);
  await admin.end(); await delay(500); rmSync(chromeProfile, { recursive: true, force: true });
  console.log('UI audit cleanup complete: disposable database and browser profile removed.');
}

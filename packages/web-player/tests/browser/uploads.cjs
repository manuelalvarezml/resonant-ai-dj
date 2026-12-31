// Synthetic end-to-end protocol check. All I/O stays in the fixture. Run with
// Playwright and the serverless API's locked packages installed.
const assert=require('node:assert/strict');
const {randomUUID,createHash}=require('node:crypto');
const {createRequire}=require('node:module');
const path=require('node:path');
const {chromium}=require('playwright');
const root=path.resolve(__dirname,'../..');
const fromApi=createRequire(path.resolve(root,'../../deploy/serverless/api/package.json'));
const {S3Client}=fromApi('@aws-sdk/client-s3');
const user=randomUUID();
const host='https://resonant.test';
const bucket='resonant-uploads-browser';
const origin='https://'+bucket+'.s3.us-east-2.amazonaws.com';

async function fixture(){
 const {personalCatalog,personalView}=await import('../../../../deploy/serverless/api/personal.mjs');
 const {organize,overlay}=await import('../../../../deploy/serverless/api/folder-service.mjs');
 const {collectionAcceptance}=await import('../../../../deploy/serverless/api/accept.mjs');
 const {uploads}=await import('../../../../deploy/serverless/api/uploads.mjs');
 const {uploadStore}=await import('../../../../deploy/serverless/api/upload-store.mjs');
 const s3=new S3Client({region:'us-east-2',credentials:{accessKeyId:'fixture',secretAccessKey:'fixture'}});
 const signer=uploadStore(s3,null,{RESONANT_UPLOAD_BUCKET:bucket,RESONANT_PREPARE_ALIAS:'fixture'});
 const control={enabled:true,dispatch:true,audience:'trial',trialOnly:true,trialCreditsMicros:30000000,verifiedAt:Math.floor(Date.now()/1000),remainingMicros:30000000,heldMicros:0,expiry:3000000000};
 const rows=new Map([['UPLOAD#CONTROL',control]]),parts=new Set(),admissions=[];
 const db={
  get:pk=>structuredClone(rows.get(pk)),profilePage:async()=>({items:[]}),
  transact:ops=>{
   for(const {Put,Update} of ops){
    if(Put)rows.set(Put.Item.pk,structuredClone(Put.Item));
    if(Update)control.heldMicros+=Update.ExpressionAttributeValues[':delta']??Update.ExpressionAttributeValues[':minus'];
   }
  }
 };
 const store={origin,resultOrigin:'https://results.test',play:signer.play,readManifest:async()=>admissions[0],
  features:async row=>({sha256:row.id,policy:'maest-top6-v1',status:'complete',genres:[{genre:'House'}]}),
  grant:signer.grant,start:async()=>randomUUID(),abort:async()=>{},
  parts:async key=>parts.has(key)?[{PartNumber:1}]:[],
  finish:async key=>{assert(parts.has(key));return 'version';},
  prepare:async job=>{
   const pk='PREP#'+user+'#'+job.uploadId+'#'+job.sha256;
   const state=rows.get(pk);
   state.status=job.name==='Bad.aif'?'failed':'ready';
   const prefix='accepted/'+user+'/'+job.uploadId+'/';
   const sha256='b'.repeat(64);
   state.result={sha256,bytes:38,seconds:2,versionId:'version',originalVersionId:'original',encoder:'ffmpeg/fixture',
    sourceKey:prefix+sha256+'.mp3',originalKey:prefix+'originals/'+job.sha256};
  }};
 store.manifest=async(key,raw,digest)=>{
  admissions.push(JSON.parse(raw));
  return {key,versionId:'v1',sha256:digest};
 };
 const accept=collectionAcceptance(store,organize);
 const catalog=()=>personalCatalog({id:user,role:'listener'},rows.get('LIBRARY#'+user),{
  releaseId:'c'.repeat(64),libraries:[{id:'default',releaseId:'a'.repeat(64)}]
 },{libraryAccess:true});
 function publish(){
  const record=rows.get('LIBRARY#'+user),row=record.tracks[0];
  const release='f'.repeat(64);
  row.status='ready';row.featuresSha256='0'.repeat(64);
  row.featuresKey='catalogs/'+release+'/display/'+row.id+'.json';
  record.engineReleaseId=release;record.revision++;
  const job=rows.get('ANALYSIS#'+user+'#'+row.uploadId);
  job.progress.ready=1;job.state='complete';
 }
 return {serve:uploads({db,store,now:()=>Math.floor(Date.now()/1000),accept,preview:organize}),admissions,parts,publish,pause:value=>{control.enabled=!value;},
  descriptor:()=>catalog()?.descriptor,personal:p=>personalView(p,user,catalog(),store),lists:()=>overlay(admissions[0]?.organization,[])};
}
async function select(page,rows){
 await page.locator('#upload-files').evaluate((input,names)=>{
  const transfer=new DataTransfer();
  for(const [name,folder,frames] of names){
   const bytes=new Uint8Array(38),view=new DataView(bytes.buffer);
   bytes.set(new TextEncoder().encode('FORM'));bytes.set(new TextEncoder().encode('AIFFCOMM'),8);
   view.setUint32(16,18);view.setUint32(22,frames);view.setUint16(28,16398);view.setUint16(30,44100);
   const file=new File([bytes],name);
   Object.defineProperty(file,'webkitRelativePath',{value:folder+'/'+name});
   transfer.items.add(file);
  }
  input.files=transfer.files;
  input.dispatchEvent(new Event('change',{bubbles:true}));
 },rows);
}
(async()=>{
 const {serve,admissions,parts,publish,pause,descriptor,personal,lists}=await fixture();
 const errors=[],actions=[];
 let puts=0,plays=0;
 const browser=await chromium.launch({channel:'chrome'});
 try{
  const page=await browser.newPage({viewport:{width:320,height:740}});
  page.on('pageerror',e=>errors.push(e.message));
  page.setDefaultTimeout(6500);
  const releaseId='a'.repeat(64),basePath='/library/catalogs/'+releaseId+'/';
  const catalog={id:'default',releaseId,basePath,manifestPath:basePath+'current.json',mediaPath:basePath+'media/',trackCount:1};
  await page.route('**/*',async route=>{
   try{
    const request=route.request(),url=new URL(request.url()),p=url.pathname;
    if(url.origin===origin&&request.method()==='GET'){
     assert(p.startsWith('/accepted/'+user+'/'));
     assert.equal(url.searchParams.get('versionId'),'version');
     plays++;
     return route.fulfill({status:200,headers:{'Access-Control-Allow-Origin':host},body:Buffer.alloc(16)});
    }
    if(url.origin===origin){
     const bytes=request.postDataBuffer();
     const checksum=createHash('sha256').update(bytes).digest('base64');
     assert.equal(request.headers()['x-amz-checksum-sha256'],checksum);
     assert.equal(request.headers()['x-resonant-user'],undefined);
     assert.equal(request.headers().cookie,undefined);
     assert(url.searchParams.get('X-Amz-Signature'));
     parts.add(p.slice(1));puts++;
     return route.fulfill({status:200,headers:{'Access-Control-Allow-Origin':host}});
    }
    assert.equal(url.origin,host);
    if(p==='/')return route.fulfill({path:path.join(root,'public/index.html')});
    if(p.startsWith('/src/')||p.startsWith('/fonts/')||p==='/favicon.svg')return route.fulfill({path:path.join(root,p.startsWith('/src/')?'':'public',p)});
    if(p==='/config.json')return route.fulfill({json:{contract_version:'resonant-player/config/1',mode:'http',edition:'web',serverless:true}});
    if(p===catalog.manifestPath)return route.fulfill({json:{contract_version:'resonant-player/static-library/1',releaseId,trackCount:1,pages:[basePath+'page-0.json']}});
    if(p===basePath+'page-0.json')return route.fulfill({json:{releaseId,tracks:[{id:'default',fileHash:releaseId,title:'Fixture',artist:'Band',duration:30,status:'ready'}]}});
    if(p==='/api/session')return route.fulfill({json:{user:{id:user,role:'listener'},libraryId:'default',libraries:[catalog,descriptor()].filter(Boolean),libraryAccess:true,csrf:'test',expiresAt:Date.now()+86400000}});
    if(p.startsWith('/api/personal')){
     assert.equal(request.headers()['x-resonant-library'],'personal');
     return route.fulfill({json:await personal(p)});
    }
    if(p==='/api/profile'&&request.headers()['x-resonant-library']==='personal')return route.fulfill({json:{items:lists()}});
    if(p==='/api/events'||p==='/api/profile')return route.fulfill({json:{items:[]}});
    if(p==='/api/uploads'){
     const body=request.method()==='POST'?request.postDataJSON():{};
     if(body.action){
      assert.equal(request.headers()['x-resonant-csrf'],'test');
      actions.push(body.action);
     }
     const json=await serve(user,request.method(),body,Object.fromEntries(url.searchParams));
     return route.fulfill({json});
    }
    throw Error('Unexpected fixture request '+p);
   }catch(e){errors.push(e.message);await route.fulfill({status:400,json:{error:e.message}});}
  });
  await page.goto(host);
  await page.locator('#add-music').click();
  const rows=[['First.aif','Crate/Set',88000],['First.aif','Another/Set',88000],['Bad.aif','Crate/Late',88100]];
  await select(page,rows);
  const review=page.locator('#upload-review');
  await review.getByText(/originals and playback MP3s privately on AWS/).waitFor();
  assert.match(await review.innerText(),/cancel the entire upload until all files are prepared or skipped.*temporary copies on Google Cloud/);
  await review.getByText(/Estimated storage .* including playback MP3s/).waitFor();
  await review.getByText('Review 3 folder playlists').click();
  const folder=review.locator('[data-folder="Another/Set"]');
  await folder.fill('../outside');
  await page.locator('[name=playlist]').fill('Friday');
  await page.locator('[name=tags]').fill('warm,late');
  await page.locator('.upload-check input').check();
  await page.getByText('Start upload').click();
  await page.getByText(/Use a relative folder path/).waitFor();
  assert.deepEqual(actions,[]);
  await folder.fill('Renamed/Warm set');
  await page.locator('[data-action=close-dialog]').click();
  await page.locator('#add-music').click();
  assert.equal(await folder.inputValue(),'Renamed/Warm set');
  assert.equal(await page.locator('[name=playlist]').inputValue(),'Friday');
  assert(!await page.evaluate(()=>document.querySelector('dialog').scrollWidth>document.querySelector('dialog').clientWidth));
  await page.getByText('Start upload').click();
  await page.locator('[data-upload=skip]').waitFor();
  assert.equal(puts,2);
  assert.equal(admissions.length,0);
  assert.equal(await page.evaluate(()=>document.querySelector('dialog').scrollWidth>document.querySelector('dialog').clientWidth),false);
  await page.locator('[data-upload=skip]').click();
  await page.getByText(/0 of 1 ready/).waitFor();
  assert.equal(admissions.length,1);
  assert.deepEqual(admissions[0].files.map(row=>row.path),['Crate/Set','Renamed/Warm set']);
  assert.equal(admissions[0].files[0].playlist,'Friday');
  assert.deepEqual(admissions[0].files[0].tags,['warm','late']);
  assert.equal(actions.filter(a=>a==='accept').length,1);
  pause(true);
  await page.evaluate(()=>window.dispatchEvent(new Event('online')));
  await page.getByText(/New uploads are paused/).waitFor();
  assert.equal(await page.locator('[data-upload=files]').count(),0);
  await page.locator('[data-action=close-dialog]').click();
  assert.equal(await page.locator('#add-music').isVisible(),true);
  await page.locator('#add-music').click();
  await page.getByText(/0 of 1 ready/).waitFor();
  pause(false);
  await page.evaluate(()=>window.dispatchEvent(new Event('online')));
  await page.locator('[data-upload=files]').waitFor();
  await select(page,[rows[2]]);
  assert.equal(await page.locator('.upload-check input').isChecked(),false);
  await page.locator('.upload-check input').check();
  await page.getByText('Start upload').click();
  await page.locator('[data-upload=skip]').waitFor();
  await page.locator('[data-upload=cancel]').click();
  await page.locator('[data-upload=files]').waitFor();
  assert.equal(admissions.length,1);
  assert.equal(actions.at(-1),'cancel');
  await page.locator('[data-action=close-dialog]').click();
  await page.locator('#library-source').selectOption('personal');
  await page.getByText(/Analyzing · Playable now/).waitFor();
  const song=page.locator('.web-track-card');
  await page.locator('#search').fill('Renamed/Warm warm');
  assert.equal(await song.count(),1);
  await page.locator('#search').fill('other tag');
  assert.equal(await song.count(),0);
  await page.locator('#search').fill('');
  await song.click();
  await page.waitForFunction(()=>document.querySelector('audio').src.startsWith('https://resonant-uploads-'));
  assert.equal(await page.locator('audio').getAttribute('crossorigin'),'anonymous');
  await page.locator('#navigation [href="#playlists"]').click();
  await page.locator('#folder-search').fill('Crate/Set');
  assert.equal(await page.locator('[data-library-playlist]:visible').count(),1);
  await page.locator('#navigation [href="#playlistiq"]').click();
  await page.getByText(/after|first track finishes analysis/).first().waitFor();
  assert.equal(await page.locator('#playlistiq-form button').first().isDisabled(),true);
  publish();
  await page.evaluate(()=>window.dispatchEvent(new Event('online')));
  await page.waitForFunction(()=>!document.querySelector('#playlistiq-form button').disabled);
  assert(plays>0);
  assert(!await page.evaluate(()=>[JSON.stringify(localStorage),JSON.stringify(sessionStorage)].some(s=>s.includes('X-Amz-Signature'))));
  assert.deepEqual(errors,[]);
  console.log('Browser upload flow passed with real API handler, synthetic S3 grants, folder duplicates, failure, skip, single admission and cancellation.');
 }catch(error){console.error({errors,actions});throw error;}
 finally{await browser.close();}
})().catch(error=>{console.error(error);process.exitCode=1;});

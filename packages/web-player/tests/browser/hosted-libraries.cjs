// Run with Playwright installed. All traffic is fulfilled from synthetic data.
const {chromium}=require('playwright');
const assert=require('node:assert/strict');
const path=require('node:path');
const root=path.resolve(__dirname,'../..');

(async()=>{
 const browser=await chromium.launch({channel:'chrome'});
 try {
  const page=await browser.newPage();
  page.setDefaultTimeout(6000);
  const errors=[],requests=[];
  page.on('pageerror',e=>errors.push(e.message));
  let owner=true,enabled=false;
  const scoped=(id,key)=>{
   const releaseId=key.repeat(64),basePath=id==='personal'?'/library/':'/library/catalogs/'+releaseId+'/';
   return {id,releaseId,trackCount:1,basePath,manifestPath:basePath+'current.json',mediaPath:id==='personal'?'/media/':basePath+'media/'};
  };
  const shared=scoped('default','a'),mine=scoped('personal','b');
  await page.route('**/*',async route=>{
   const req=route.request(),url=new URL(req.url()),p=url.pathname;
   if(url.origin!=='https://resonant.test'){errors.push('Unexpected origin');return route.abort();}
   if(p==='/'||p==='/index.html')return route.fulfill({path:path.join(root,'public/index.html')});
   if(p.startsWith('/src/')||p.startsWith('/fonts/')||p==='/favicon.svg')return route.fulfill({path:path.join(root,p.startsWith('/src/')?'':'public',p)});
   if(p==='/config.json')return route.fulfill({json:{contract_version:'resonant-player/config/1',mode:'http',edition:'web',serverless:true,apiBase:'/api/',mediaOrigins:[]}});
   const libraries=owner?[shared,mine]:[shared];
   const scope=req.headers()['x-resonant-library'];
   requests.push({p,scope});
   if(p==='/api/session')return route.fulfill({json:{user:{id:owner?'owner':'guest',role:owner?'owner':'listener'},libraryAccess:true,libraryId:'default',libraries,csrf:'test',expiresAt:Date.now()+86400000}});
   if(p==='/api/uploads')return route.fulfill({json:{enabled}});
   if(p==='/api/events')return route.fulfill({json:{}});
   if(p==='/api/profile'){
    if(!libraries.some(row=>row.id===scope))errors.push('Invalid profile scope');
    if(req.method()==='POST')return route.fulfill({json:{saved:req.postDataJSON().operations.map(o=>o.id)}});
    return route.fulfill({json:{items:[{key:'state#playlist#'+scope,kind:'playlist',id:scope,name:scope+' list',trackIds:[scope]}],cursor:null}});
   }
   for(const lib of libraries){
    const prefix=lib===mine?'/library/releases/'+lib.releaseId+'/':lib.basePath;
    if(p===lib.manifestPath)return route.fulfill({json:{contract_version:'resonant-player/static-library/1',releaseId:lib.releaseId,trackCount:1,pages:[prefix+'page-0.json']}});
    if(p===prefix+'page-0.json')return route.fulfill({json:{releaseId:lib.releaseId,tracks:[{id:lib.id,fileHash:lib.releaseId,sourceVersion:lib.releaseId,title:lib.id+' track',artist:'Fixture',status:'ready',duration:60}]}});
   }
   errors.push('Unexpected path '+p);
   return route.abort();
  });
  await page.goto('https://resonant.test/');
  const picker=page.getByRole('combobox',{name:'Music library'});
  await page.getByRole('button',{name:'Play default track',exact:true}).waitFor();
  assert.equal(await picker.inputValue(),'default');
  assert.equal(await page.locator('#add-music').isVisible(),false);
  enabled=true;
  await page.reload();
  await page.locator('#add-music').waitFor();
  for(const width of [320,390,700,768,1024,1440]){
   await page.setViewportSize({width,height:844});
   const layout=await page.evaluate(()=>{
    const box=sel=>document.querySelector(sel).getBoundingClientRect();
    const nav=box('#navigation'),brand=box('.brand'),tools=box('.account-controls');
    return {brand:brand.right<=tools.left,edge:tools.right<=innerWidth,nav:nav.bottom<=tools.top||nav.top>=tools.bottom||nav.right<=tools.left,overflow:document.documentElement.scrollWidth>innerWidth};
   });
   assert.deepEqual(layout,{brand:true,edge:true,nav:true,overflow:false},'width '+width+' '+JSON.stringify(layout));
  }
  await picker.selectOption('personal');
  await page.getByRole('button',{name:'Play personal track',exact:true}).waitFor();
  await page.waitForFunction(()=>document.querySelector('#playlists-nav')?.textContent.includes('personal list'));
  assert(!(await page.textContent('body')).includes('default list'));
  await page.reload();
  assert.equal(await picker.inputValue(),'personal');
  await picker.selectOption('default');
  await page.getByRole('button',{name:'Play default track',exact:true}).waitFor();
  await page.waitForFunction(()=>document.querySelector('#playlists-nav')?.textContent.includes('default list'));
  assert(!(await page.textContent('body')).includes('personal list'));
  owner=false;
  requests.length=0;
  await page.reload();
  await page.getByRole('button',{name:'Play default track',exact:true}).waitFor();
  assert.equal(await picker.count(),0);
  assert(!requests.some(r=>r.p===mine.manifestPath||r.scope==='personal'));
  assert.deepEqual(errors,[]);
  console.log('Hosted Default and Personal switch and account isolation passed at six widths.');
 }finally{await browser.close();}
})().catch(error=>{console.error(error);process.exitCode=1;});

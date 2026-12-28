// Run with Node and Playwright installed. All requests stay in this fixture.
const { chromium } = require('playwright');
const assert = require('node:assert/strict');
const path = require('node:path');

(async () => {
  const browser = await chromium.launch({channel:'chrome'});
  try {
    const page = await browser.newPage({viewport:{width:390,height:844}});
    const requests = [],codes=[];
    let enabled=false,provider=false,collision=true,blocked=false;
    const failures=[];
    page.on('pageerror',e=>failures.push(e.message));
    await page.route('**/*', route => {
      const request = route.request();
      const url = new URL(request.url());
      if(url.hostname==='accounts.google.com'){
        if(blocked)return route.abort();
        return route.fulfill({contentType:'application/javascript',body:`
         let opts;
         window.google={accounts:{id:{
          initialize(o){opts=o;if(o.auto_select||!o.nonce)throw Error('Invalid Google configuration');},
          renderButton(target,o){
           const button=document.createElement('button');
           button.textContent='Continue with Google';
           button.style.width=o.width+'px';
           button.onclick=()=>opts.callback({credential:'fixture'});
           target.append(button);
          }
         }}};
        `});
      }
      if(url.pathname==='/api/session/google'){
        assert.deepEqual(request.postDataJSON(),{credential:'fixture'});
        if(collision)return route.fulfill({status:409,json:{code:'existing_account',email:'listener@example.org',error:'Sign in with your password first.'}});
        return route.fulfill({json:{user:{}}});
      }
      if(url.pathname==='/api/session/signup'){
        assert.deepEqual(Object.keys(request.postDataJSON()).sort(),['action','code','email','password']);
        return route.fulfill({json:{user:{}}});
      }
      if (url.pathname.startsWith('/login/')) {
        return route.fulfill({path:path.join(__dirname, '..', url.pathname)});
      }
      if (url.pathname === '/index.html') return route.fulfill({body:'Library'});
      requests.push(url.pathname);
      if (url.pathname === '/api/auth/config'){
        if(!requests.slice(0,-1).length)assert.equal(url.searchParams.get('landing'),'1');
        return route.fulfill({json:{passwordRecovery:enabled,emailCodes:enabled,googleClientId:provider?'fixture':null,nonce:'nonce'}});
      }
      if(request.method()==='POST'&&request.postDataJSON().action==='request-code'){
       assert.deepEqual(Object.keys(request.postDataJSON()).sort(),['action','email']);
       return route.fulfill({status:202,json:{resendIn:60}});
      }
      if(request.method()==='POST'&&request.postDataJSON().action==='verify-code'){
       const body=request.postDataJSON();
       codes.push(body.code);
       assert.deepEqual(Object.keys(body).sort(),['action','code','email']);
       if(body.code!=='012345')return route.fulfill({status:400,json:{error:'Incorrect code'}});
       return route.fulfill({json:{user:{}}});
      }
      if (request.method()==='POST' && request.postDataJSON().action) return route.fulfill({json:{}});
      if (url.pathname === '/api/session/login' && request.postDataJSON().password !== 'fixture-correct') {
        return route.fulfill({status:401,json:{error:'Invalid credentials'}});
      }
      // A session lookup and renewal would both succeed.
      return route.fulfill({json:{csrf:'fixture'}});
    });
    await page.goto('https://resonant.test/login/index.html',{waitUntil:'networkidle'});
    await page.click('#login button');
    await page.fill('#identifier','listener');
    await page.click('#login button');
    await page.click('#login summary');
    assert(await page.isVisible('#login details p'));
    assert.deepEqual(requests,['/api/auth/config']);
    await page.fill('#password','fixture-wrong');
    await page.click('#login button');
    await page.getByText('Invalid credentials').waitFor();
    await page.fill('#password','fixture-correct');
    await page.click('#login button');
    await page.waitForURL('https://resonant.test/index.html');
    assert.deepEqual(requests.slice(1),['/api/session/login','/api/session/login']);
    enabled = true;
    await page.goto('https://resonant.test/login/index.html');
    await page.click('#show-login');
    await page.click('#forgot');
    await page.fill('#recovery-email','listener@example.org');
    await page.click('#request button');
    await page.getByText(/check your inbox/).waitFor();
    await page.goto('https://resonant.test/index.html');
    await page.goto('https://resonant.test/login/index.html#reset='+'a'.repeat(43));
    await page.fill('#replacement','fixture-correct');
    assert(!page.url().includes('#'));
    await page.fill('#confirmation','fixture-incorrect');
    await page.click('#reset button');
    await page.getByText('Passwords do not match.').waitFor();
    await page.fill('#confirmation','fixture-correct');
    await page.click('#reset button');
    await page.getByText(/Password updated/).waitFor();
    assert(await page.isVisible('#login'));
    provider=true;
    await page.setViewportSize({width:320,height:667});
    const login='https://resonant.test/login/index.html';
    await page.goto(login);
    await page.waitForSelector('#google button');
    assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
    await page.click('#google button');
    await page.getByText('Sign in with your password first.').waitFor();
    assert.equal(await page.inputValue('#address'),'listener@example.org');
    collision=false;
    await page.click('#google button');
    await page.waitForURL('https://resonant.test/index.html');
    await page.goto(login);
    await page.fill('#address','new@example.org');
    await page.click('#send-code');
    await page.waitForSelector('#code');
    assert(await page.isDisabled('#resend'));
    assert.equal(await page.getAttribute('#code','autocomplete'),'one-time-code');
    assert(await page.evaluate(()=>document.activeElement.id==='code'));
    await page.fill('#code','123-456');
    await page.getByText('Incorrect code').waitFor();
    await page.fill('#code','012 345');
    await page.waitForURL('https://resonant.test/index.html');
    assert.deepEqual(codes,['123456','012345']);
    await page.goto(login);
    await page.click('#show-login');
    await page.click('#show-signup');
    await page.fill('#email','new@example.org');
    await page.fill('#new-password','long-test-password');
    await page.click('#signup button');
    await page.fill('#code','765432');
    await page.waitForURL('https://resonant.test/index.html');
    blocked=true;
    await page.goto(login);
    await page.getByText(/Google couldn’t load/).waitFor();
    assert(await page.isVisible('#start'));
    await page.fill('#address','new@example.org');
    await page.click('#send-code');
    await page.click('#show-start');
    assert.equal(await page.inputValue('#address'),'new@example.org');
    assert(!page.url().includes('example.org'));
    assert.deepEqual(failures,[]);
  } finally {
    await browser.close();
  }
})();

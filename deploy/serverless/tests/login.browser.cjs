// Run with Node and Playwright installed. All requests stay in this fixture.
const { chromium } = require('playwright');
const assert = require('node:assert/strict');
const path = require('node:path');

(async () => {
  const browser = await chromium.launch({channel:'chrome'});
  try {
    const page = await browser.newPage({viewport:{width:390,height:844}});
    const requests = [];
    let enabled = false;
    await page.route('**/*', route => {
      const request = route.request();
      const url = new URL(request.url());
      if (url.pathname.startsWith('/login/')) {
        return route.fulfill({path:path.join(__dirname, '..', url.pathname)});
      }
      if (url.pathname === '/index.html') return route.fulfill({body:'Library'});
      requests.push(url.pathname);
      if (url.pathname === '/api/auth/config') return route.fulfill({json:{passwordRecovery:enabled}});
      if (request.method()==='POST' && request.postDataJSON().action) return route.fulfill({json:{}});
      if (url.pathname === '/api/session/login' && request.postDataJSON().password !== 'fixture-correct') {
        return route.fulfill({status:401,json:{error:'Invalid credentials'}});
      }
      // A session lookup and renewal would both succeed.
      return route.fulfill({json:{csrf:'fixture'}});
    });
    await page.goto('https://resonant.test/login/index.html',{waitUntil:'networkidle'});
    await page.click('#show-login');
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
  } finally {
    await browser.close();
  }
})();

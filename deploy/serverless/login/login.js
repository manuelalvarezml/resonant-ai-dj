// Only explicit authentication may open the library from this page.
const $=s=>document.querySelector(s),message=$('#message');
async function send(path,body){const r=await fetch(path,{method:'POST',credentials:'same-origin',redirect:'error',cache:'no-store',headers:{'Content-Type':'application/json'},body:JSON.stringify(body),signal:AbortSignal.timeout(20000)});const result=await r.json();if(!r.ok)throw Object.assign(Error(result.error||'Could not sign in. Please retry.'),{code:result.code,email:result.email});return result;}
function finish(){try{localStorage.setItem('resonant:account-change',crypto.randomUUID());}catch{}location.replace('/index.html');}
let token=new URLSearchParams(location.hash.slice(1)).get('reset');
let resetPage=token!==null;
if(resetPage)history.replaceState(null,'',location.pathname);
let modeNow='login',googleReady=false,busy=false;
function show(mode){
 if(resetPage&&mode!=='reset'){
  token=null;
  resetPage=false;
  void configure();
 }
 modeNow=mode;
 for(const name of ['login','signup','request','reset'])$('#'+name).hidden=name!==mode;
 $('#title').textContent={login:'Sign in or join',signup:'Create account',request:'Reset password',reset:'New password'}[mode];
 $('#show-login').hidden=mode==='login';
 $('#show-signup').hidden=mode!=='login';
 $('#provider').hidden=!googleReady||!['login','signup'].includes(mode);
 $('#google-note').hidden=['request','reset'].includes(mode);
 message.textContent='';
}
if(resetPage){
 if(/^[A-Za-z0-9_-]{43}$/.test(token))show('reset');
 else message.textContent='Invalid link. Request a new one.';
}
$('#forgot').onclick=()=>{if(busy)return;show('request');if($('#identifier').value.includes('@'))$('#recovery-email').value=$('#identifier').value;$('#recovery-email').focus();};
for(const mode of ['request','reset']){
 $('#'+mode).onsubmit=async event=>{
  event.preventDefault();
  const form=event.currentTarget,button=form.querySelector('button');
  if(button.disabled||!form.reportValidity())return;
  const password=form.elements.password?.value;
  if(mode==='reset'&&password!==$('#confirmation').value){
   message.textContent='Passwords do not match.';
   return;
  }
  setBusy(true);
  message.textContent='Please wait…';
  try{
   if(mode==='request'){
    await send('/api/session/login',{action:'request-reset',email:form.elements.email.value});
    show('login');
    message.textContent='If the account uses a password, check your inbox and spam folder. The link expires in 15 minutes. Wait 5 minutes before requesting another.';
   }else{
    await send('/api/session/login',{action:'reset-password',token,password});
    token=null;
    $('#login').reset();
    show('login');
    message.textContent='Password updated. Sign in with your new password.';
   }
   form.reset();
  }catch(e){message.textContent=e.message;}
  finally{setBusy(false);}
 };
}
function setBusy(value){
 busy=value;
 for(const button of document.querySelectorAll('button'))button.disabled=value;
 $('#provider').inert=value;
}
async function authenticate(method,body){
 if(busy)return;
 setBusy(true);
 message.textContent='Opening your library…';
 try{
  await send('/api/session/'+method,body);
  finish();
 }catch(error){
  setBusy(false);
  if(error.code==='existing_account'){
   show('login');
   $('#identifier').value=error.email;
   $('#password').focus();
  }
  message.textContent=error.name==='TimeoutError'?'Sign-in timed out. Please try again.':error.message;
  if(method==='google')void configure();
 }
}
for(const mode of ['login','signup']){
 $('#show-'+mode).onclick=()=>{
  const source=mode==='signup'?$('#identifier'):$('#email');
  const destination=mode==='signup'?$('#email'):$('#identifier');
  if(source.value.includes('@'))destination.value=source.value;
  show(mode);
  destination.focus();
 };
 $('#'+mode).onsubmit=event=>{
  event.preventDefault();
  const form=event.currentTarget;
  if(!form.reportValidity())return;
  const f=form.elements;
  if(mode==='login'&&!f.username.value.trim()){
   message.textContent='Enter your email or username.';
   f.username.focus();
   return;
  }
  void authenticate(mode,mode==='login'
   ?{identifier:f.username.value,password:f.password.value}
   :{email:f.email.value,password:f.password.value});
 };
}
let sdk;
function loadGoogle(){
 if(globalThis.google?.accounts?.id)return Promise.resolve();
 return sdk??=new Promise((resolve,reject)=>{
  const script=document.createElement('script');
  script.src='https://accounts.google.com/gsi/client';
  script.async=true;
  script.onload=resolve;
  script.onerror=reject;
  document.head.append(script);
 });
}
async function configure(){
 const provider=$('#provider'),note=$('#google-note');
 googleReady=false;
 provider.hidden=true;
 try{
  const response=await fetch('/api/auth/config',{credentials:'same-origin',cache:'no-store',signal:AbortSignal.timeout(10000)});
  if(!response.ok)throw Error();
  const config=await response.json();
  $('#manual').hidden=!!config.passwordRecovery;
  $('#forgot').hidden=!config.passwordRecovery;
  if(resetPage||!config.googleClientId||location.hostname.endsWith('.cloudfront.net'))return;
  await loadGoogle();
  const target=$('#google');
  target.replaceChildren();
  google.accounts.id.initialize({
   client_id:config.googleClientId,nonce:config.nonce,auto_select:false,
   callback:({credential})=>{
    if(['login','signup'].includes(modeNow))void authenticate('google',{credential});
   }
  });
  googleReady=true;
  provider.hidden=!['login','signup'].includes(modeNow);
  google.accounts.id.renderButton(target,{theme:'outline',size:'large',text:'continue_with',
   width:Math.min(400,$('main').clientWidth-2*parseFloat(getComputedStyle($('main')).paddingLeft))});
 }catch{
  googleReady=false;
  provider.hidden=true;
  if(!resetPage)note.textContent='Google couldn’t load. Use email or refresh to try again.';
 }
}
void configure();

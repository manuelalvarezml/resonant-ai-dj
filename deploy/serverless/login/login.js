// Only an explicit sign-in opens the library. Secrets stay out of URL and storage.
const $=s=>document.querySelector(s),message=$('#message');
const titles={start:'Sign in or join',verify:'Check your email',login:'Sign in',signup:'Create account',request:'Reset password',reset:'New password'};
let mode='start',busy=false,googleReady=false,available=true,challenge=null,timer,sdk;
let token=new URLSearchParams(location.hash.slice(1)).get('reset');
let isReset=token!==null;
if(isReset)history.replaceState(null,'',location.pathname);

async function send(path,body){
 const response=await fetch('/api/session/'+path,{method:'POST',credentials:'same-origin',redirect:'error',
  cache:'no-store',headers:{'Content-Type':'application/json'},body:JSON.stringify(body),signal:AbortSignal.timeout(20000)});
 const result=await response.json();
 if(!response.ok)throw Object.assign(Error(result.error||'Please try again.'),{code:result.code,email:result.email});
 return result;
}
function status(text='',progress=false){
 message.dataset.progress=String(progress);
 message.textContent=text;
}
function cooldown(){
 const left=Math.ceil(((challenge?.resendAt??0)-Date.now())/1000);
 $('#resend').textContent=left>0?'Resend in '+left+'s':'Resend code';
 $('#resend').disabled=busy||left>0;
 if(left<=0)clearInterval(timer);
}
function setBusy(value){
 busy=value;
 for(const button of document.querySelectorAll('button'))button.disabled=value;
 for(const input of document.querySelectorAll('input'))input.readOnly=value;
 $('#provider').inert=value;
 cooldown();
}
function show(next,focus=true){
 if(isReset&&next!=='reset'&&mode==='reset'){
  isReset=false;
  token=null;
  if(next==='start'||next==='login')void configure();
 }
 mode=next;
 for(const name in titles)$('#'+name).hidden=name!==mode;
 $('#title').textContent=titles[mode];
 $('#show-start').hidden=mode==='start'||(!available&&mode==='login');
 $('#show-start').textContent=mode==='verify'?'Change email or sign-in method':'Back to sign in';
 $('#show-login').hidden=!['start','request','signup','reset'].includes(mode);
 $('#show-login').textContent=mode==='start'?'Use a password':'Sign in with a password';
 $('#show-signup').hidden=mode!=='login'||!available;
 $('#provider').hidden=!googleReady||!(mode==='start'||(!available&&mode==='login'));
 $('#google-note').hidden=mode!=='start';
 status();
 if(focus)$('#'+mode+' input').focus();
}
function move(next){
 if(busy)return;
 const source=$('#'+mode+' input');
 const address=challenge?.email??(source.type==='email'||source.id==='identifier'?source.value.trim():'');
 if(address.includes('@')&&['start','signup','login','request'].includes(next))$('#'+next+' input').value=address;
 if(mode==='verify'){
  challenge=null;
  clearInterval(timer);
  $('#new-password').value='';
  $('#code').value='';
 }
 if(next!=='reset')token=null;
 show(next);
}
for(const name of ['start','login','signup'])$('#show-'+name).onclick=()=>move(name);
$('#forgot').onclick=()=>move('request');

async function requestCode(){
 const email=challenge?.email??$(mode==='signup'?'#email':'#address').value.trim();
 const passwordSignup=challenge?.passwordSignup??(mode==='signup');
 const {resendIn,pending}=await send('login',{action:'request-code',email});
 challenge={email,passwordSignup,resendAt:Date.now()+resendIn*1000};
 $('#destination').textContent=(pending?'Use the code already sent to ':'We sent a code to ')+email+'.';
 $('#code').value='';
 show('verify');
 clearInterval(timer);
 timer=setInterval(cooldown,1000);
}
async function run(task,progress){
 if(busy)return;
 setBusy(true);
 status(progress,true);
 try{await task();}
 catch(error){
  if(error.code==='existing_account'){
   $('#address').value=$('#identifier').value=error.email;
   show(available?'start':'login');
  }
  status(error.name==='TimeoutError'?'That took too long. Please try again.':error.message);
  if(mode==='verify')$('#code').select();
 }finally{
  setBusy(false);
  if(mode==='verify')$('#code').focus();
 }
}
async function authenticate(method,body){
 const session=await send(method,body);
 try{localStorage.setItem('resonant:account-change',crypto.randomUUID());}catch{}
 if(session.libraryAccess===false){
  challenge=null;
  clearInterval(timer);
  $('#new-password').value=$('#password').value=$('#code').value='';
  show(available?'start':'login');
  status('Your account is ready. The current music library is private.');
  return;
 }
 location.replace('/index.html');
}
$('#resend').onclick=()=>void run(requestCode,'Sending a new code…');
$('#code').oninput=event=>{
 const input=event.target;
 input.value=input.value.replace(/\D/g,'').slice(0,6);
 if(!busy&&input.value.length===6)$('#verify').requestSubmit();
};
for(const name in titles)$('#'+name).onsubmit=event=>{
 event.preventDefault();
 const form=event.currentTarget;
 if(busy||!form.reportValidity())return;
 if(['start','signup'].includes(name))return void run(requestCode,'Sending your code…');
 if(name==='verify'){
  const {email,passwordSignup}=challenge;
  const body={action:'verify-code',email,code:$('#code').value};
  if(passwordSignup)body.password=$('#new-password').value;
  return void run(()=>authenticate(passwordSignup?'signup':'login',body),'Opening your library…');
 }
 if(name==='login'){
  const identifier=$('#identifier').value.trim();
  if(!identifier){status('Enter your email or username.');$('#identifier').focus();return;}
  return void run(()=>authenticate('login',{identifier,password:$('#password').value}),'Opening your library…');
 }
 void run(async()=>{
  if(name==='request'){
   await send('login',{action:'request-reset',email:$('#recovery-email').value});
   show('login');
   status('If the account uses a password, check your inbox and spam folder. The link expires in 15 minutes.',true);
  }else{
   const password=$('#replacement').value;
   if(password!==$('#confirmation').value)throw Error('Passwords do not match.');
   await send('login',{action:'reset-password',token,password});
   token=null;
   $('#login').reset();
   show('login');
   status('Password updated. Sign in with your new password.',true);
  }
  form.reset();
 },'Please wait…');
};

async function configure(){
 const provider=$('#provider'),note=$('#google-note');
 googleReady=false;
 try{
  const response=await fetch('/api/auth/config'+(isReset?'':'?landing=1'),{credentials:'same-origin',cache:'no-store',signal:AbortSignal.timeout(10000)});
  if(!response.ok)throw Error();
  const config=await response.json();
  available=!!config.emailCodes;
  $('#manual').hidden=!!config.passwordRecovery;
  $('#forgot').hidden=!config.passwordRecovery;
  if(!available&&mode==='start'&&!busy)move('login');
  if(isReset||!config.googleClientId||location.hostname.endsWith('.cloudfront.net')){provider.hidden=true;return;}
  sdk??=new Promise((resolve,reject)=>{
   const script=document.createElement('script');
   script.src='https://accounts.google.com/gsi/client';
   script.async=true;
   script.onload=resolve;
   script.onerror=reject;
   document.head.append(script);
  });
  await sdk;
  const target=$('#google');
  target.replaceChildren();
  google.accounts.id.initialize({
   client_id:config.googleClientId,nonce:config.nonce,auto_select:false,
   callback:({credential})=>{
    if(!['start','login'].includes(mode)||busy)return;
    void run(async()=>{
     try{await authenticate('google',{credential});}
     catch(error){void configure();throw error;}
    },'Opening your library…');
   }
  });
  googleReady=true;
  provider.hidden=!(mode==='start'||(!available&&mode==='login'));
  google.accounts.id.renderButton(target,{theme:'outline',size:'large',text:'continue_with',
   width:Math.min(400,$('main').clientWidth-2*parseFloat(getComputedStyle($('main')).paddingLeft))});
 }catch{
  provider.hidden=true;
  if(!isReset)note.textContent='Google couldn’t load. Use email or refresh to try again.';
 }
}
if(isReset){
 if(/^[A-Za-z0-9_-]{43}$/.test(token))show('reset');
 else{show('login');status('Invalid link. Request a new one.');}
}
void configure();

// Only explicit authentication may open the library from this page.
const $=s=>document.querySelector(s),message=$('#message');
async function send(path,body){const r=await fetch(path,{method:'POST',credentials:'same-origin',redirect:'error',cache:'no-store',headers:{'Content-Type':'application/json'},body:JSON.stringify(body),signal:AbortSignal.timeout(20000)});const result=await r.json();if(!r.ok)throw Error(result.error||'Could not sign in. Please retry.');return result;}
function finish(){try{localStorage.setItem('resonant:account-change',crypto.randomUUID());}catch{}location.replace('/index.html');}
let token=new URLSearchParams(location.hash.slice(1)).get('reset');
const resetPage=token!==null;
if(resetPage)history.replaceState(null,'',location.pathname);
function show(mode){
 for(const name of ['login','signup','request','reset']){
  $('#'+name).hidden=name!==mode;
  $('#show-'+name)?.setAttribute('aria-pressed',String(name===mode));
 }
 $('#google').hidden=$('#google-note').hidden=['request','reset'].includes(mode);
 message.textContent='';
}
if(resetPage){
 if(/^[A-Za-z0-9_-]{43}$/.test(token))show('reset');
 else message.textContent='Invalid link. Request a new one.';
}
$('#forgot').onclick=()=>{show('request');$('#recovery-email').focus();};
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
  button.disabled=true;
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
  finally{button.disabled=false;}
 };
}
for(const mode of ['login','signup']){
 $('#show-'+mode).onclick=()=>show(mode);
 $('#'+mode).addEventListener('submit',async event=>{event.preventDefault();const form=event.currentTarget,button=form.querySelector('button');if(button.disabled||!form.reportValidity())return;if(mode==='login'&&!form.elements.username.value.trim()){message.textContent='Enter your email or username.';form.elements.username.focus();return;}button.disabled=true;message.textContent='Opening your library…';try{const f=form.elements;await send('/api/session/'+mode,mode==='login'?{identifier:f.username.value,password:f.password.value}:{email:f.email.value,username:f.username.value,password:f.password.value});finish();}catch(e){message.textContent=e.message;}finally{button.disabled=false;}});
}
try{
 const r=await fetch('/api/auth/config',{credentials:'same-origin',cache:'no-store'}),config=await r.json();
 if(config.passwordRecovery){$('#manual').hidden=true;$('#forgot').hidden=false;}
 if(resetPage)$('#google-note').hidden=true;
 else if(config.googleClientId){const script=document.createElement('script');script.src='https://accounts.google.com/gsi/client';script.async=true;script.onload=()=>{google.accounts.id.initialize({client_id:config.googleClientId,nonce:config.nonce,auto_select:false,callback:async({credential})=>{message.textContent='Signing in with Google…';try{await send('/api/session/google',{credential,username:$('#signup').hidden?'':$('#username').value});finish();}catch(e){message.textContent=e.message+' Reload this page to try Google again.';}}});google.accounts.id.renderButton($('#google'),{theme:'outline',size:'large',text:'continue_with',width:280});};document.head.append(script);}
 else $('#google-note').textContent='Google sign-in will be available once connected by the owner.';
}catch{$('#google-note').textContent='Google sign-in could not load. Email sign-in is still available.';}

// The session is the only source of library grants. A saved preference can
// select an existing grant but cannot create one, or supply a media path.
const ids=['default','personal'];
const invalid=()=>{throw Error('Invalid music library access. Sign in again.');};
const selectionKey=userId=>'resonant:account:v1:'+userId+':selected-library';

export function authorizedLibraries(session){
 if(session.libraryAccess===false)throw Object.assign(Error('The current music library is private. Sign in with the owner account.'),{status:403});
 if(!session.user?.id)invalid();
 if(session.libraries===undefined){
  // Owner-only deployments predate the library selector.
  if(session.libraryId!==undefined || (session.user.role && session.user.role!=='owner'))invalid();
  return [];
 }
 const {libraries}=session;
 if(!Array.isArray(libraries)||libraries.length<1||libraries.length>2||
    !libraries.some(row=>row?.id==='default')||
    new Set(libraries.map(row=>row?.id)).size!==libraries.length||
    new Set(libraries.map(row=>row?.releaseId)).size!==libraries.length)invalid();
 return libraries.map(row=>{
  if(!row||!ids.includes(row.id)||!/^[a-f0-9]{64}$/.test(row.releaseId)||
     !Number.isInteger(row.trackCount)||row.trackCount<0||row.trackCount>5000)invalid();
  if(row.id==='personal'&&row.manifestPath==='/api/personal'){
   if(row.basePath!=='/api/personal/'||row.mediaPath!=='/api/personal/media/'||
      !Number.isSafeInteger(row.revision)||row.revision<0||
      !Number.isInteger(row.readyCount)||row.readyCount<0||row.readyCount>row.trackCount)invalid();
   return {...row,personalApi:true,legacy:false};
  }
  const legacy=row.id==='personal'&&session.user.role==='owner'&&row.basePath==='/library/';
  const basePath=legacy?'/library/':'/library/catalogs/'+row.releaseId+'/';
  const mediaPath=legacy?'/media/':basePath+'media/';
  if(row.basePath!==basePath || row.manifestPath!==basePath+'current.json' ||
     (row.mediaPath??mediaPath)!==mediaPath)invalid();
  return {...row,legacy,mediaPath};
 }).sort((a,b)=>ids.indexOf(a.id)-ids.indexOf(b.id));
}

export function chooseLibrary(libraries,session){
 let saved;
 try{saved=localStorage.getItem(selectionKey(session.user.id));}catch{}
 return libraries.find(row=>row.id===saved)??libraries.find(row=>row.id===session.libraryId)??libraries[0];
}

export function rememberLibrary(libraries,userId,id){
 if(!libraries.some(row=>row.id===id))invalid();
 localStorage.setItem(selectionKey(userId),id);
}

export function validateManifest(manifest,grant){
 const {contract_version,releaseId,pages,trackCount}=manifest??{};
 const scoped=grant&&!grant.legacy;
 const prefix=scoped?grant.basePath:'/library/releases/'+releaseId+'/';
 if(contract_version!=='resonant-player/static-library/1'||!/^[a-f0-9]{64}$/.test(releaseId)||
    (grant&&(releaseId!==grant.releaseId||trackCount!==grant.trackCount))||
    (grant?.personalApi&&manifest.revision!==grant.revision)||
    !Number.isInteger(trackCount)||trackCount<(grant?.id==='personal'?0:1)||trackCount>5000||
    !Array.isArray(pages)||pages.length>200||Boolean(trackCount)!==Boolean(pages.length)||
    new Set(pages).size!==pages.length||pages.some(path=>typeof path!=='string'||!path.startsWith(prefix)||!/^page-[0-9]+\.json$/.test(path.slice(prefix.length))))
   throw Error('Invalid published library.');
 return manifest;
}

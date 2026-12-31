// Only the private release package defines catalogs. A browser can select an
// admitted library, never its owner, membership, object prefix or revision.
const uuid=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const hash=/^[a-f0-9]{64}$/;
const invalid=()=>{throw Error('Invalid library release');};
const personalPaths=['/library/','/media/'];

function validateCatalog(catalog){
 if(!hash.test(catalog?.releaseId)||!Array.isArray(catalog.tracks)||!catalog.tracks.length||catalog.tracks.length>5000)invalid();
 const members=new Map();
 for(const track of catalog.tracks){
  if(typeof track?.id!=='string'||!/^[a-zA-Z0-9_-]{1,128}$/.test(track.id)||members.has(track.id)||!hash.test(track.sha256))invalid();
  members.set(track.id,track.sha256);
 }
 return members;
}

function describe({id,releaseId,tracks}){
 const basePath=id==='personal'?'/library/':'/library/catalogs/'+releaseId+'/';
 return {id,releaseId,trackCount:tracks.length,basePath,manifestPath:basePath+'current.json',
  mediaPath:id==='personal'?'/media/':basePath+'media/'};
}

export function libraryDirectory(config){
 if(config.dualLibrary!==true){
  // A partial promotion must not fall back to signing the entire origin.
  if(config.libraries!==undefined||config.personalUserId!==undefined||
     (config.dualLibrary!==undefined&&config.dualLibrary!==false))invalid();
  return {
   dual:false,configs:[config],paths:['/'],
   access:user=>({libraryAccess:user.role==='owner'}),
   grants:access=>access.libraryAccess?['/']:[]
  };
 }
 if(!uuid.test(config.personalUserId)||!Array.isArray(config.libraries)||config.libraries.length!==2)invalid();
 const common=config.libraries.find(c=>c?.id==='default'),personal=config.libraries.find(c=>c?.id==='personal');
 const original=validateCatalog(config),own=validateCatalog(personal),shared=validateCatalog(common);
 if(personal.releaseId!==config.releaseId||common.releaseId===personal.releaseId||
    original.size!==own.size||[...original].some(([id,digest])=>own.get(id)!==digest))invalid();
 const privateHashes=new Set(own.values());
 if([...shared.values()].some(digest=>privateHashes.has(digest)))invalid();
 const descriptors=[describe(common),{...describe(personal),aliases:config.aliases??[]}];
 const commonPath=descriptors[0].basePath;
 return {
  dual:true,paths:['/',...personalPaths,commonPath],
  configs:[common,personal].map(c=>({...config,libraryId:c.id,tracks:c.tracks,releaseId:c.releaseId})),
  access(user){
   if(!uuid.test(user.id)||!['listener','owner'].includes(user.role))return {libraryAccess:false,libraries:[]};
   const owner=user.id===config.personalUserId&&user.role==='owner';
   return {libraryAccess:true,libraryId:'default',libraries:owner?descriptors:descriptors.slice(0,1)};
  },
  // Only the owner can read both namespaces. Their paths are disjoint,
  // so a browser never sends two CloudFront policies on the same request.
  grants(access,user){
   if(!access.libraryAccess)return [];
   return user?.id===config.personalUserId&&user.role==='owner'?personalPaths:[commonPath];
  }
 };
}

// Existing Personal keys remain unchanged. This gives the verified owner their
// original history and leaves every listener's pre-isolation rows quarantined.
export function stateOwner(config,owner){
 if(config.libraryId==='default')return owner+'#default';
 return config.libraryId==='personal'&&config.personalUserId!==owner?owner+'#personal':owner;
}
export function jobScope(config){
 return config.dualLibrary?{libraryId:config.libraryId}:{};
}
export function ownsJob(config,job,owner){
 if(!job||job.owner!==owner)return false;
 if(!config.dualLibrary)return !job.libraryId;
 if(config.personalAccount){
  if(owner!==config.personalAccount)return false;
  if(job.libraryId===undefined)return owner===config.personalUserId&&job.releaseId===config.personalReleaseId;
  return job.libraryId==='personal'&&(job.releaseId===config.releaseId||config.personalHistory.has(job.releaseId));
 }
 if(job.releaseId!==config.releaseId)return false;
 if(config.libraryId==='personal'&&owner!==config.personalUserId)return false;
 return job.libraryId===config.libraryId||
  (config.libraryId==='personal'&&job.libraryId===undefined);
}

import {edited,overlay} from './folder-service.mjs';
import {createHash} from 'node:crypto';
import {PROFILE_KEY,validateProfileOperation,profileTargets,mutateProfileItem} from '../../../packages/web-player/src/profile-model.js';
export function createProfileStore(db,members,profileKey=PROFILE_KEY,imports=null){
 return {
  async list(kind='state',cursor=''){
   if(!['state','prompt'].includes(kind)||typeof cursor!=='string'||cursor.length>240||(cursor&&!cursor.startsWith(kind+'#')))throw Object.assign(Error('Invalid history view.'),{status:400});
   const page=await db.profilePage(profileKey,kind+'#',cursor,kind!=='prompt');
   if(!imports?.folders||kind!=='state')return page;
   const affected=new Set(imports.folders.playlists.map(p=>p.id));
   page.items=page.items.filter(r=>r.kind!=='playlist'||!affected.has(r.id));
   if(!cursor){
    const edits=[];let next;
    do{
     const part=await db.profilePage(profileKey,'state#playlist#',next,true);
     edits.push(...part.items.filter(p=>affected.has(p.id)));next=part.cursor;
    }while(next);
    page.items.push(...overlay(imports.folders,edits));
   }
   return page;
  },
  async apply(operations,onApplied=()=>{}){
   if(!Array.isArray(operations)||!operations.length||operations.length>20)throw Object.assign(Error('Invalid save batch.'),{status:400});
   operations.forEach(op=>validateProfileOperation(op,members));
   for(const op of operations){
    const marker='PROFILEOP#'+profileKey+'#'+op.id,digest=createHash('sha256').update(JSON.stringify(op)).digest('hex');
    for(let attempt=0;attempt<6;attempt++){
     const applied=await db.get(marker);if(applied){if(applied.digest!==digest)throw Object.assign(Error('This save ID was already used.'),{status:409});break;}
     const keys=profileTargets(op),previous=await Promise.all(keys.map(key=>db.profileGet(profileKey,key)));
     const guards=[];
     if(imports&&op.type==='playlist'){
      const row=imports.folders?.playlists.find(p=>p.id===op.playlistId);
      if(row&&previous[0]?.data?.importVersion!==imports.folders.uploadId){
       const data=overlay(imports.folders,[]).find(p=>p.id===row.id);
       previous[0]={...previous[0],data};
      }
      guards.push(edited(imports.owner),{ConditionCheck:{Key:{pk:'LIBRARY#'+imports.owner,sk:'META'},
       ...(imports.revision==null?{ConditionExpression:'attribute_not_exists(pk)'}:
        {ConditionExpression:'revision = :revision',ExpressionAttributeValues:{':revision':imports.revision}})}});
     }
     const writes=keys.map((key,i)=>({Put:{Item:{pk:profileKey,sk:key,revision:(previous[i]?.revision??0)+1,data:mutateProfileItem(previous[i]?.data,op,key)},ConditionExpression:previous[i]?.revision!=null?'revision = :r':'attribute_not_exists(pk)',...(previous[i]?.revision!=null?{ExpressionAttributeValues:{':r':previous[i].revision}}:{})}}));
     try{await db.transact([{Put:{Item:{pk:marker,sk:'META',digest},ConditionExpression:'attribute_not_exists(pk)'}},...writes,...guards]);
      if(op.type!=='playlist'||!previous[0])onApplied(op);
      break;}
     catch(e){if(!db.conditional(e))throw e;if(attempt===5)throw Object.assign(Error('Another save is finishing. Try again shortly.'),{status:409});}
    }
   }
   return{saved:operations.map(op=>op.id)};
  }
 };
}

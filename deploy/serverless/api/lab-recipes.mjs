// Match the worker's closed vocabulary. Never accept raw effects, cue times,
// user-facing names or FFmpeg fragments. Order keys before hashing a request.
const pitch='lock vinyl down2 down up up2';
const loop='off half beat two bar double';
const filter='off high low band';
const cue='start 1 2 4 8',trim='flat -6 -3 -1 +1 +3';
export const labTools={
  blend:'swap layer fade power beat cut dip', bars:'auto 8 16 32',
  tempo:'match a b push pull '+Array.from({length:141},(_,i)=>'bpm'+(i+60)).join(' '),
  bass:'center early late', eq:'classic highs mids',
  cueA:cue, cueB:cue, trimA:trim, trimB:trim,
  pitchA:pitch, pitchB:pitch, loopA:loop, loopB:loop, filterA:filter, filterB:filter,
  rhythm:'off gate chop pump pan', color:'off phase flange chorus crush',
  platter:'off reverse brake spin scratch', tail:'off echo half dotted dub ping room hall'
};

export function labRecipes(list,audition=false){
  const invalid=()=>{throw Object.assign(Error(audition?'Choose one recipe to audition.':'Choose three recipes with different settings.'),{status:400});};
  if(!Array.isArray(list)||list.length!==(audition?1:3)) invalid();
  const keys=Object.keys(labTools);
  const seen=new Set();
  return list.map(r=>{
    if(!audition&&r==='auto') return r;
    if(!r||typeof r!=='object'||Array.isArray(r)||Object.keys(r).length!==keys.length||
       !keys.every(k=>Object.hasOwn(r,k)&&labTools[k].split(' ').includes(r[k]))) invalid();
    const recipe=Object.fromEntries(keys.map(k=>[k,r[k]]));
    const key=JSON.stringify(recipe);
    if(seen.has(key)) invalid();
    seen.add(key);
    return recipe;
  });
}

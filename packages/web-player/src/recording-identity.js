// Only the active authenticated catalog may declare verified duplicate
// recordings. A title, artist or file name never determines identity.
let aliases=new Map();
export function recordingAliases(pairs=[]){
 if(!Array.isArray(pairs)||pairs.some(pair=>!Array.isArray(pair)||pair.length!==2||
    pair.some(hash=>typeof hash!=='string'||!/^[a-f0-9]{64}$/.test(hash))))throw Error('Invalid recording identities.');
 aliases=new Map(pairs);
}
export const canonicalAudioHash=hash=>aliases.get(hash)??hash;

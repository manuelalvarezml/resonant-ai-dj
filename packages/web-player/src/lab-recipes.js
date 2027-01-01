// The UI sends tool settings. Preset names stay local and can be renamed
// without invalidating a saved comparison or an outstanding submission.
const pitch={lock:'Key lock',vinyl:'Vinyl speed',down2:'−2 st',down:'−1 st',up:'+1 st',up2:'+2 st'};
const loop={off:'Off',half:'½ beat × 9',beat:'1 beat × 5',two:'2 beats × 3',bar:'1 bar × 2',double:'2 bars × 2'};
const filter={off:'Off',high:'High-pass',low:'Low-pass',band:'Band-pass'};
const cue={start:'Original',1:'+1 bar',2:'+2 bars',4:'+4 bars',8:'+8 bars'};
const trim={flat:'0 dB','-6':'−6 dB','-3':'−3 dB','-1':'−1 dB','+1':'+1 dB','+3':'+3 dB'};
const bpm=Object.fromEntries(Array.from({length:141},(_,i)=>['bpm'+(i+60),(i+60)+' BPM']));
export const tools={
  blend:['Faders',{swap:'Bass swap',layer:'Long blend',fade:'Crossfade',power:'Equal power',beat:'One beat',cut:'Quick cut',dip:'Fade through'}],
  bars:['Window',{auto:'Full phrase',8:'8 bars',16:'16 bars',32:'32 bars'}],
  tempo:['Tempo',{match:'Beatmatch',a:'Follow A',b:'Follow B',push:'Push +4%',pull:'Pull −4%',...bpm}],
  bass:['Bass switch',{center:'Center',early:'Early',late:'Late'}],
  eq:['EQ',{classic:'Two bands',highs:'Highs first',mids:'Mids first'}],
  cueA:['Cue A',cue],cueB:['Cue B',cue],trimA:['Trim A',trim],trimB:['Trim B',trim],
  pitchA:['Pitch A',pitch],loopA:['Loop A',loop],filterA:['Filter A',filter],
  pitchB:['Pitch B',pitch],loopB:['Loop B',loop],filterB:['Filter B',filter],
  rhythm:['Rhythm',{off:'Off',gate:'Beat gate',chop:'½-beat chop',pump:'Pump',pan:'Auto-pan'}],
  color:['Color',{off:'Off',phase:'Phaser',flange:'Flanger',chorus:'Chorus',crush:'Bit crush'}],
  platter:['Platter',{off:'Off',reverse:'Reverse',brake:'Brake',spin:'Backspin',scratch:'Scratch'}],
  tail:['Send',{off:'Off',echo:'Beat echo',half:'½-beat echo',dotted:'Dotted echo',dub:'Dub echo',ping:'Ping-pong',room:'Room reverb',hall:'Hall reverb'}]
};
const keys=Object.keys(tools);
const defaults=Object.fromEntries(keys.map(k=>[k,({bars:'auto',cueA:'start',cueB:'start'})[k]??Object.keys(tools[k][1])[0]]));
const make=(name,changes)=>({name,settings:{...defaults,...changes}});

// Each trio varies a shared idea. Every ingredient remains editable.
export const collections={
  'Essentials':[
    make('Bass swap',{}),
    make('Long blend',{blend:'layer'}),
    make('Crossfade',{blend:'fade'})
  ],
  'Quick switches':[
    make('Quick cut',{blend:'cut',bars:'8'}),
    make('One beat',{blend:'beat',bars:'8',bass:'early'}),
    make('Fade through',{blend:'dip',bars:'8'})
  ],
  'Tempo':[
    make('Hold A',{tempo:'a',eq:'highs'}),
    make('Meet B',{tempo:'b',blend:'power',filterB:'high'}),
    make('Vinyl ride',{tempo:'a',pitchB:'vinyl',blend:'layer',bass:'late'})
  ],
  'Three-band EQ':[
    make('Highs first',{blend:'layer',eq:'highs',bass:'late'}),
    make('Mid exchange',{eq:'mids',bass:'early',bars:'16'}),
    make('Soft swap',{blend:'power',eq:'highs',filterA:'low'})
  ],
  'Loop blends':[
    make('Loop out',{loopA:'bar',filterA:'high',blend:'power'}),
    make('Loop in',{loopB:'double',blend:'layer',eq:'highs'}),
    make('Double loop',{loopA:'double',loopB:'bar',eq:'mids',bass:'late'})
  ],
  'Beat rolls':[
    make('Stutter cut',{loopA:'half',blend:'cut',tail:'half'}),
    make('Beat build',{loopA:'beat',blend:'beat',filterA:'high',tempo:'push'}),
    make('Two-step',{loopA:'two',loopB:'two',blend:'power',rhythm:'pan'})
  ],
  'Filter sweeps':[
    make('Low sweep',{filterA:'low',blend:'power',bass:'early'}),
    make('High sweep',{filterA:'high',filterB:'high',blend:'fade'}),
    make('Radio dial',{filterA:'band',filterB:'low',color:'crush',blend:'beat'})
  ],
  'Delay':[
    make('Echo out',{tail:'echo',blend:'cut',filterA:'high'}),
    make('Dotted exit',{tail:'dotted',blend:'beat',loopA:'two'}),
    make('Dub throw',{tail:'dub',loopA:'bar',blend:'dip',filterA:'low'})
  ],
  'Space':[
    make('Room cut',{tail:'room',blend:'cut',color:'chorus'}),
    make('Hall wash',{tail:'hall',blend:'dip',filterA:'high'}),
    make('Stereo throw',{tail:'ping',rhythm:'pan',blend:'beat'})
  ],
  'Rhythm':[
    make('Gate out',{rhythm:'gate',blend:'fade',filterB:'low'}),
    make('Chopped loop',{rhythm:'chop',loopA:'beat',blend:'cut',color:'flange'}),
    make('Pumping blend',{rhythm:'pump',color:'phase',tempo:'push',eq:'highs'})
  ],
  'Turntablism':[
    make('Backspin',{platter:'spin',blend:'cut',tail:'half'}),
    make('Brake stop',{platter:'brake',blend:'cut',pitchA:'vinyl'}),
    make('Baby scratch',{platter:'scratch',blend:'beat',loopA:'beat'})
  ],
  'Pitch shifts':[
    make('Lift off',{pitchA:'up',tempo:'push',filterA:'high',blend:'beat'}),
    make('Slow burn',{pitchB:'down',tempo:'pull',blend:'layer',eq:'mids'}),
    make('Reverse drop',{pitchA:'down2',platter:'reverse',blend:'cut',tail:'echo'})
  ]
};
export const presets=Object.values(collections).flat();
const canonical=r=>keys.map(key=>r[key]).join('/');
const names=new Map(presets.map(({name,settings})=>[canonical(settings),name]));
export const recipeName=r=>r==='auto'?'Auto':names.get(canonical(r))??'Custom';
export const automatic=()=>['auto','auto','auto'];

export function recipeSummary(r){
  if(r==='auto') return 'The mixer chooses a transition from the measured timing, sections and keys.';
  return keys.filter(k=>k==='blend'||r[k]!==defaults[k]).map(k=>{
    const value=tools[k][1][r[k]];
    return /[AB]$/.test(k)||k==='bass'?tools[k][0]+' · '+value:value;
  }).join(' / ');
}

export function recipeRequest(recipes){
  if(!recipes || recipes.every(r=>r==='auto')) return {};
  const chosen=recipes.filter(r=>r!=='auto').map(canonical);
  if(new Set(chosen).size!==chosen.length) throw Error('Two recipes are identical. Change one setting or select Auto.');
  return {recipes:recipes.map(r=>r==='auto'?r:Object.fromEntries(keys.map(k=>[k,r[k]])))};
}

export function mountRecipes(root,state,onchange){
  root.innerHTML=`<div class="lab-recipe-row">
    <label class="lab-trio">Recipe trio<select aria-label="Load three recipes">
      <option value="" disabled>Mixed</option><option>Automatic</option>
      ${Object.keys(collections).map(name=>`<option>${name}</option>`).join('')}
    </select></label>
    ${[1,2,3].map(i=>`<div class="lab-slot"><b>${i}</b>
      <label><span></span><select aria-label="Recipe ${i}">
        <option>Auto</option><option hidden>Custom</option>
        ${Object.entries(collections).map(([name,set])=>`<optgroup label="${name}">
          ${set.map(p=>`<option>${p.name}</option>`).join('')}</optgroup>`).join('')}
      </select></label><button type="button" aria-label="Tools for recipe ${i}" aria-expanded="false">Tools</button>
    </div>`).join('')}
  </div><div class="lab-tools" hidden>
    <div class="lab-tool-head"><strong></strong><span></span><button type="button" data-reset>Reset to auto</button>
      <button type="button" data-close>Done</button></div>
    <div class="lab-rack">${[
      ['Transition',['blend','bars','tempo','bass','eq']],
      ['Outgoing A',['cueA','trimA','pitchA','loopA','filterA']],
      ['Incoming B',['cueB','trimB','pitchB','loopB','filterB']],
      ['Effects on A',['rhythm','color','platter','tail']]
    ].map(([label,group])=>`<fieldset><legend>${label}</legend>${group.map(k=>{
      const [text,options]=tools[k];
      const option=([value,name])=>`<option value="${value}">${name}</option>`;
      const entries=Object.entries(options);
      const list=k==='tempo'?entries.filter(([key])=>!key.startsWith('bpm')).map(option).join('')+
        '<optgroup label="Target BPM">'+Object.entries(bpm).map(option).join('')+'</optgroup>':
        entries.sort(([a],[b])=>Number(b===defaults[k])-Number(a===defaults[k])).map(option).join('');
      return `<label>${text}<select data-tool="${k}">${list}</select></label>`;
    }).join('')}</fieldset>`).join('')}</div>
    <p>Tempo stays within 7% of each track. Unsteady beats limit blends to one bar or less. Cues advance within the phrase. Pitch uses semitones. Loops include the first pass.</p>
  </div>`;
  const trio=root.querySelector('.lab-trio select'), panel=root.querySelector('.lab-tools');
  const slots=[...root.querySelectorAll('.lab-slot')];
  const controls=[...panel.querySelectorAll('[data-tool]')];
  let active=-1;
  function refresh(index=active){
    active=index;
    trio.value=state.recipes.every(r=>r==='auto')?'Automatic':Object.keys(collections).find(name=>
      collections[name].every((p,i)=>recipeName(state.recipes[i])===p.name))??'';
    slots.forEach((slot,i)=>{
      const select=slot.querySelector('select');
      select.value=recipeName(state.recipes[i]);
      slot.querySelector('span').textContent=select.value;
      select.title=recipeSummary(state.recipes[i]);
      slot.querySelector('button').setAttribute('aria-expanded',String(active===i));
    });
    panel.hidden=active<0;
    if(panel.hidden)return;
    const r=state.recipes[active];
    panel.querySelector('strong').textContent='Recipe '+(active+1)+' · '+recipeName(r);
    panel.querySelector('span').textContent=r==='auto'?'Change a tool to start from Bass swap.':recipeSummary(r);
    for(const control of controls) control.value=(r==='auto'?defaults:r)[control.dataset.tool];
  }
  function update(index,recipe){
    state.recipes[index]=recipe;
    refresh(active<0?-1:index);
    onchange();
  }
  trio.onchange=()=>{
    state.recipes=collections[trio.value]?.map(p=>p.settings)??automatic();
    refresh(-1);
    onchange();
  };
  slots.forEach((slot,i)=>{
    slot.querySelector('select').onchange=e=>update(i,presets.find(p=>p.name===e.target.value)?.settings??'auto');
    slot.querySelector('button').onclick=()=>refresh(active===i?-1:i);
  });
  for(const control of controls)control.onchange=()=>{
    const r=state.recipes[active];
    update(active,{...(r==='auto'?defaults:r),[control.dataset.tool]:control.value});
  };
  panel.querySelector('[data-reset]').onclick=()=>update(active,'auto');
  panel.querySelector('[data-close]').onclick=()=>{
    slots[active].querySelector('button').focus();
    refresh(-1);
  };
  refresh();
  return refresh;
}

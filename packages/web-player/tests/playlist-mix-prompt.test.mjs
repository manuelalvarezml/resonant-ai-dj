import test from 'node:test';
import assert from 'node:assert/strict';
import {mountPrompt} from '../src/mix-prompt.js';

const source={id:'source',parentId:'first',revision:2,editable:true,status:'complete'};
const sibling={...source,id:'other'};
const edit={id:'edited',revision:3,parentId:'source',transition:4,status:'complete'};
const jobs=[edit,sibling,source];
const prompt='  Loop the first 4 bars of the second song.\n<keep this as text>  ';
function setup(request) {
  const nodes=new Map();
  const find=selector=>{
    if (!nodes.has(selector)) nodes.set(selector,{hidden:true,textContent:''});
    return nodes.get(selector);
  };
  const panel={hidden:true,querySelector:find};
  const toggle={setAttribute(name,value){this[name]=value;}};
  const selected=[];
  const view=mountPrompt(panel,{request,choose:(...args)=>selected.push(args),toggle});
  view.update(edit,jobs);
  return {view,panel,toggle,selected,find};
}

test('wording is fetched only on demand and a retry uses the exact parent and transition',async()=>{
  const calls=[];
  const {toggle,selected,find,panel}=setup(async path=>{
    calls.push(path);
    return {prompt,original:true};
  });
  assert.deepEqual(calls,[]);
  await toggle.onclick();
  assert.deepEqual(calls,['/api/mixes/edited?view=prompt']);
  assert.equal(toggle['aria-expanded'],'true');
  assert.equal(find('[data-prompt-text]').textContent,prompt);
  assert.match(find('[data-prompt-label]').textContent,/Original prompt · Transition 4/);
  assert.deepEqual(selected,[]);
  find('[data-tweak]').onclick();
  assert.deepEqual(selected,[['source',{prompt,transition:4,parentId:'source',base:'Edit 2',from:'Edit 3'}]]);
  await toggle.onclick();
  assert.ok(panel.hidden);
  assert.equal(find('[data-prompt-text]').textContent,'');
});

test('legacy text remains copyable when the source expires or becomes playback only',async()=>{
  const {view,find,toggle}=setup(async()=>({prompt,original:false}));
  await toggle.onclick();
  assert.match(find('[data-prompt-label]').textContent,/Saved engine prompt/);
  for (const versions of [[edit,sibling],[edit,{...source,editable:false}],[edit,{...source,expiresAt:Date.now()+1000}]]) {
    view.update(edit,versions);
    assert.ok(find('[data-tweak]').hidden);
    assert.equal(find('[data-prompt-actions]').hidden,false);
    assert.equal(find('[data-prompt-text]').textContent,prompt);
  }
  view.update({...edit,pendingEdit:{}},jobs);
  assert.ok(toggle.hidden);
  assert.equal(find('[data-prompt-text]').textContent,'');
  view.update({id:'first',status:'complete'},[]);
  assert.ok(toggle.hidden);
});

test('a detached or closed panel ignores late responses and errors do not expose data', async()=>{
  for (const dispose of [true,false]) {
    const {promise,resolve}=Promise.withResolvers();
    const {view,toggle,find}=setup(()=>promise);
    const pending=toggle.onclick();
    if (dispose) view.dispose();
    else await toggle.onclick();
    resolve({prompt,original:true});
    await pending;
    assert.equal(find('[data-prompt-text]').textContent,'');
    assert.ok(find('[data-prompt-actions]').hidden);
  }
  const {toggle,find}=setup(async()=>{throw Error('private details');});
  await toggle.onclick();
  assert.match(find('[data-prompt-label]').textContent,/Could not load/);
  assert.ok(find('[data-prompt-actions]').hidden);
});

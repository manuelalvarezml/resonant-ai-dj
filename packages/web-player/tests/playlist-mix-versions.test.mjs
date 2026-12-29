import test from 'node:test';
import assert from 'node:assert/strict';
import {versionGroups, visibleVersion, versionName, versionOption} from '../src/mix-versions.js';

function recording(id,created,parentId,extra={}) {
  return {id,created,parentId,title:'Night',status:'complete',...extra};
}
const original=recording('a',1);
const edit=recording('b',2,'a',{title:'Night · Edit 1'});
const latest=recording('c',3,'b',{revision:2,transition:1});
const other=recording('d',4);

test('one card per mix, with legacy parent chains in any order and unrelated matching titles',()=>{
  const groups=versionGroups([latest,original,other,edit]);
  assert.deepEqual(groups.map(g=>visibleVersion(g).id),['d','c']);
  assert.deepEqual(groups[1].versions,[latest,edit,original]);
  assert.equal(versionName(original),'Original');
  assert.equal(versionName(edit),'Edit 1');
  assert.match(versionOption(latest,true),/^Edit 2 · Latest · Transition 1 · /);
  assert.doesNotMatch(versionOption(edit,false),/Latest/);
});

test('newest branch wins even with a lower revision, and selection is scoped to the group',()=>{
  const branch=recording('e',5,'a',{revision:1,rootId:'a'});
  const [group]=versionGroups([edit,latest,branch,original]);
  assert.equal(visibleVersion(group),branch);
  assert.equal(visibleVersion(group,{selected:latest.id}),latest);
  assert.equal(visibleVersion(group,{mixId:edit.id,selected:latest.id}),edit);
  assert.equal(visibleVersion(group,{mixId:other.id}),null);
  assert.equal(visibleVersion(group,{selected:other.id}),branch);
});

test('an active edit stays on the selected source, failed and cancelled edits never replace the last playable version',()=>{
  const pending=recording('p',7,'a',{status:'preparing'});
  const [group]=versionGroups([original,edit,pending,
    recording('x',6,'b',{status:'failed'}),recording('y',5,'b',{status:'cancelled'})]);
  assert.deepEqual(group.versions,[edit,original]);
  assert.equal(visibleVersion(group),edit);
  assert.equal(visibleVersion(group,{editingParent:'a',selected:edit.id}),original);
  assert.equal(visibleVersion(group,{mixId:'p'}),original);
  assert.equal(visibleVersion(versionGroups([{...original,status:'playable'}])[0]).id,'a');
});

test('remove only expired recordings, retain branches after ancestors disappear and fall back on selection expiry',()=>{
  const branch=recording('e',5,'a',{revision:1,rootId:'a',expiresAt:500});
  const newer={...latest,rootId:'a',expiresAt:300};
  const all=[{...original,expiresAt:100},{...edit,expiresAt:200},newer,branch];
  assert.equal(visibleVersion(versionGroups(all,99)[0],{selected:'a'}).id,'a');
  assert.equal(visibleVersion(versionGroups(all,100)[0],{selected:'a'}),branch);
  assert.deepEqual(versionGroups([newer,branch],200).map(g=>g.versions),[[branch,newer]]);
  assert.deepEqual(versionGroups(all,300)[0].versions,[branch]);
  assert.deepEqual(versionGroups(all,500),[]);
  assert.deepEqual(versionGroups([edit,recording('sibling',6,'a')])[0].versions.map(j=>j.id),['sibling','b']);
});

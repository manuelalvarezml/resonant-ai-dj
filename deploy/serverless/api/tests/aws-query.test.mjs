import test from 'node:test';
import assert from 'node:assert/strict';
import {DynamoDBDocumentClient} from '@aws-sdk/lib-dynamodb';
import {awsDependencies} from '../aws.mjs';
test('whole-partition user queries omit the empty sort-key value DynamoDB rejects',async t=>{
 const calls=[];t.mock.method(DynamoDBDocumentClient.prototype,'send',async command=>{calls.push(command.input);for(const v of Object.values(command.input.ExpressionAttributeValues))assert.notEqual(v,'','DynamoDB rejects empty key attributes');return{Items:[]};});
 const {db}=awsDependencies({RESONANT_STATE_TABLE:'fixture',RESONANT_STATE_BUCKET:'fixture'});
 await db.profilePage('USERS','','',false);assert.deepEqual(calls[0].ExpressionAttributeValues,{':pk':'USERS'});assert.equal(calls[0].KeyConditionExpression,'pk = :pk');
 await db.profilePage('PROFILE#listener','state#','state#playlist#same',true);assert.equal(calls[1].ExpressionAttributeValues[':pk'],'PROFILE#listener');assert.deepEqual(calls[1].ExclusiveStartKey,{pk:'PROFILE#listener',sk:'state#playlist#same'});
});
test('upload partitions use only the installed dedicated table including conditional profile edits',async t=>{
 const calls=[];
 t.mock.method(DynamoDBDocumentClient.prototype,'send',async c=>{calls.push(c.input);return {};});
 const env={RESONANT_STATE_TABLE:'runtime',RESONANT_UPLOAD_BUCKET:'resonant-uploads-fixture'};
 await awsDependencies(env).db.get('LIBRARY#fixture');
 const {db}=awsDependencies({...env,RESONANT_PREPARE_ALIAS:'prepare'});
 for(const kind of ['USER','SESSION','CONFIG','JOB','MIX','PROFILE'])await db.get(kind+'#fixture');
 assert.ok(calls.splice(0).every(c=>c.TableName==='runtime'));
 for(const kind of ['LIBRARY','PREP','UPLOAD','COLLECTION','ANALYSIS','PLAYLISTREV'])await db.get(kind+'#fixture');
 await db.put({pk:'UPLOAD#fixture',sk:'META'});
 await db.update({pk:'PREP#fixture',sk:'META'},'SET x = :x',null,{}, {':x':3});
 await db.delete('ANALYSIS#fixture');
 assert.ok(calls.splice(0).every(c=>c.TableName==='resonant-uploads'));
 await db.transact([{Put:{Item:{pk:'PROFILE#owner'}}},{Update:{Key:{pk:'PLAYLISTREV#owner'}}},
  {ConditionCheck:{Key:{pk:'LIBRARY#owner'}}},{Put:{Item:{pk:'ANALYSIS#QUEUE'}}}]);
 assert.deepEqual(calls[0].TransactItems.map(op=>Object.values(op)[0].TableName),
  ['runtime','resonant-uploads','resonant-uploads','resonant-uploads']);
});

import { agentId } from './fixtures/agent-id.mjs';
import {afterEach,beforeEach,expect,it} from 'vitest';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {claudeOptions,claudePermissions} from '../src/harness/claude-native-permissions.js';
import {codexOptions,codexPermissions} from '../src/harness/codex-native-permissions.js';
import {NativeConversation} from '../src/application/native-conversation.js';
import {claimClaudeDecision,claudeDecisionLine,readClaudeDecision,validPermissionReport} from '../src/application/native-claude-conversation.js';
import {codexApprovalResponse,codexChoices,codexOffered} from '../src/native-codex-approvals.js';

// Native permission choices: each choice the native request itself offers, labelled for its own effect and scope, and
// answered exactly as offered. Nothing richer is invented and a session approval is never called "always".

let root:string,directory:string,previous:string|undefined;
beforeEach(()=>{previous=process.env.OURS_FLEET_HOME;root=mkdtempSync(join(tmpdir(),'perm-choice-'));process.env.OURS_FLEET_HOME=root;directory=mkdtempSync(join(root,'conv-'));});
afterEach(()=>{if(previous===undefined)delete process.env.OURS_FLEET_HOME;else process.env.OURS_FLEET_HOME=previous;rmSync(root,{recursive:true,force:true});});

it('Claude: one choice per received suggestion, named for its effect and destination, plus Allow once, Deny with a note, Deny and stop',()=>{
 const options=claudeOptions({feedback:true,stop:true,suggestions:[
  {type:'addRules',items:['Bash(npm test:*)'],destination:'localSettings'},
  {type:'addRules',items:['Read','Grep'],destination:'session'},
  {type:'addRules',items:['WebFetch'],destination:'cliArg'},
  {type:'addRules',items:['Edit'],destination:'userSettings'},
  {type:'setMode',items:['acceptEdits'],destination:'session'},
  {type:'addDirectories',items:['/w/lib'],destination:'projectSettings'},
  {type:'update',change:'replaceRules',behavior:'deny',items:['Bash(rm:*)'],destination:'projectSettings'},
 ]});
 expect(options).toEqual([
  {optionId:'allow_once',name:'Allow once',kind:'allow_once'},
  {optionId:'suggest_0',kind:'allow_always',name:'Always allow · Bash(npm test:*)',scope:'Bash(npm test:*) · in this project, just you'},
  {optionId:'suggest_1',kind:'allow_always',name:'Allow for this session · Read +1 more',scope:'Read, Grep · for this session'},
  {optionId:'suggest_2',kind:'allow_always',name:'Allow for this run · WebFetch',scope:'WebFetch · for this run'},
  {optionId:'suggest_3',kind:'allow_always',name:'Always allow · Edit',scope:'Edit · in all your projects'},
  {optionId:'suggest_4',kind:'allow_always',name:'Allow and switch to Accept edits',scope:'for this session'},
  {optionId:'suggest_5',kind:'allow_always',name:'Allow access to /w/lib',scope:'/w/lib · in this project, shared'},
  {optionId:'suggest_6',kind:'allow_always',name:'Update permissions',scope:'Replace deny rules: Bash(rm:*) · in this project, shared'},
  {optionId:'reject_once',name:'Deny',kind:'reject_once',input:true},
  {optionId:'reject_stop',name:'Deny and stop',kind:'reject_once'},
 ]);
 // No suggestion, no note, no stop: exactly Allow once and Deny.
 expect(claudeOptions({})).toEqual([{optionId:'allow_once',name:'Allow once',kind:'allow_once'},{optionId:'reject_once',name:'Deny',kind:'reject_once'}]);
 // Each option maps to its one native variant.
 expect(claudePermissions.choice('suggest_5','allow_always',undefined)).toEqual({decision:'allow',choice:{suggestion:5}});
 expect(claudePermissions.choice('reject_once','reject_once',undefined,'use the test runner')).toEqual({decision:'deny',choice:{message:'use the test runner'}});
 expect(claudePermissions.choice('reject_stop','reject_once',undefined)).toEqual({decision:'deny',choice:{stop:true}});
 expect(claudePermissions.choice('allow_once','allow_once',undefined)).toEqual({decision:'allow',choice:{}});
});

it('Codex: exactly the offered decisions in order (an empty list offers none); absent, the pinned fallback, never the whole enum',()=>{
 const exec={acceptWithExecpolicyAmendment:{execpolicy_amendment:['npm','test']}};
 // Present: verbatim and in order, including an empty list.
 expect(codexOffered({availableDecisions:['decline','accept',exec,'cancel']})).toEqual({offered:['decline','accept',exec,'cancel'],from:'codex'});
 expect(codexOffered({availableDecisions:[]})).toEqual({offered:[],from:'codex'});
 expect(codexChoices('item/commandExecution/requestApproval',[])).toEqual([]);
 // Absent: network context, additional permissions, ordinary (with or without a proposed prefix).
 const allowHost={host:'registry.npmjs.org',action:'allow'},denyHost={host:'evil.example',action:'deny'};
 expect(codexOffered({networkApprovalContext:{host:'registry.npmjs.org'},proposedNetworkPolicyAmendments:[denyHost,allowHost]}).offered)
  .toEqual(['accept','acceptForSession',{applyNetworkPolicyAmendment:{network_policy_amendment:allowHost}},'cancel']);
 expect(codexOffered({additionalPermissions:{network:{enabled:true}}}).offered).toEqual(['accept','cancel']);
 expect(codexOffered({proposedExecpolicyAmendment:['npm','test']}).offered).toEqual(['accept',exec,'cancel']);
 expect(codexOffered({}).offered).toEqual(['accept','cancel']);
 // A decision this cannot describe exactly leaves the request to the terminal.
 expect(codexChoices('item/commandExecution/requestApproval',['accept',{somethingNew:{}}])).toBeUndefined();
 // Labels: a session approval is "for this session", cancel is "Deny and stop", a prefix rule shows its exact tokens.
 const choices=codexChoices('item/commandExecution/requestApproval',['accept','acceptForSession',exec,{applyNetworkPolicyAmendment:{network_policy_amendment:allowHost}},'decline','cancel'])!;
 expect(codexOptions({choices}).map(o=>[o.name,o.kind])).toEqual([
  ['Allow once','allow_once'],['Allow for this session','allow_always'],['Always allow · npm test','allow_always'],
  ['Allow network access · registry.npmjs.org','allow_always'],['Deny','reject_once'],['Deny and stop','reject_once']]);
 expect(codexOptions({choices:codexChoices('item/fileChange/requestApproval'),tool:'Apply patch'}).map(o=>o.name))
  .toEqual(['Allow once','Allow these files for this session','Stop and tell Codex instead']);
 expect(codexOptions({choices:codexChoices('item/permissions/requestApproval')}).map(o=>o.name)).toEqual(['Allow for this turn','Allow for this session','Deny']);
 expect(codexPermissions.choice('codex_1','allow_always',{choices:codexChoices('item/permissions/requestApproval')})).toEqual({decision:'allow',choice:{scope:'session'}});
 expect(codexPermissions.choice('codex_0','allow_once',{choices:codexChoices('item/permissions/requestApproval')})).toEqual({decision:'allow',choice:{}});
 expect(codexPermissions.choice('codex_2','allow_always',{choices})).toEqual({decision:'allow',choice:{offered:2}});
});

it('Codex answers with the exact offered entry, a file session approval, or a session grant',()=>{
 const exec={acceptWithExecpolicyAmendment:{execpolicy_amendment:['npm','test']}};
 const ask={method:'item/commandExecution/requestApproval' as const,offered:['accept',exec,'cancel']};
 expect(codexApprovalResponse(ask,'allow',{offered:1})).toEqual({decision:exec});
 expect(codexApprovalResponse(ask,'deny',{offered:2})).toEqual({decision:'cancel'});
 expect(codexApprovalResponse({method:'item/fileChange/requestApproval'},'allow',{offered:1})).toEqual({decision:'acceptForSession'});
 expect(codexApprovalResponse({method:'item/fileChange/requestApproval'},'deny',{offered:2})).toEqual({decision:'cancel'});
 expect(codexApprovalResponse({method:'item/permissions/requestApproval',permissions:{network:{enabled:true}}},'allow',{scope:'session'}))
  .toEqual({permissions:{network:{enabled:true}},scope:'session'});
 expect(codexApprovalResponse({method:'item/permissions/requestApproval',permissions:{network:{enabled:true}}},'allow'))
  .toEqual({permissions:{network:{enabled:true}},scope:'turn'});
});

it('a decision row carries only choices valid for its verdict, and the plugin line passes them on',()=>{
 expect(claimClaudeDecision(directory,{toolUseId:'perm-1',decision:'allow',by:'app',suggestion:2})).toBe(true);
 expect(readClaudeDecision(directory,'perm-1')).toMatchObject({decision:'allow',suggestion:2});
 expect(claudeDecisionLine(readClaudeDecision(directory,'perm-1')!)).toBe('decided {"toolUseId":"perm-1","decision":"allow","by":"app","suggestion":2}');
 expect(claimClaudeDecision(directory,{toolUseId:'perm-2',decision:'deny',by:'app',message:'use pnpm',stop:true})).toBe(true);
 expect(claudeDecisionLine(readClaudeDecision(directory,'perm-2')!)).toBe('decided {"toolUseId":"perm-2","decision":"deny","by":"app","message":"use pnpm","stop":true}');
 // A suggestion on a deny, a note or stop on an allow, a session scope on a deny: not a decision at all.
 for(const [id,row] of [['perm-3',{decision:'deny',suggestion:0}],['perm-4',{decision:'allow',message:'x'}],['perm-5',{decision:'allow',stop:true}],
  ['perm-6',{decision:'deny',scope:'session'}]] as const){
  claimClaudeDecision(directory,{toolUseId:id,by:'app',...row} as never);
  expect(readClaudeDecision(directory,id)).toBeUndefined();
 }
});

it.each(['claude','codex'] as const)('does not apply an old %s choice after the same offer index changes',async harness=>{
 const ask:any={toolUseId:'held',tool:'Bash',title:'Run test',at:1,answerable:true,
  ...(harness==='claude'?{suggestions:[{type:'addRules',items:['Bash(test)'],destination:'session'}]}:
    {choices:[{kind:'grantTurn'}]})};
 const snapshot:any={status:'waiting',messages:[],queued:[],permissions:{asks:[ask],outcomes:[],answers:true}};
 const sent:string[]=[];
 const c=new NativeConversation({id:'worker',cid:agentId('worker') + '@'+'a'.repeat(64),harness,directory,
  connected:()=>true,permissionStatuses:true,permissionsHosted:()=>false,
  native:{read:async()=>snapshot,submit:async()=>{},decide:async id=>{sent.push(id);}}});
 try{
  const {snapshot:page}=await c.conversationPage({limit:1000});
  if(harness==='claude')ask.suggestions[0].destination='projectSettings';
  else ask.choices[0].kind='grantSession';
  await c.conversationPage({limit:1000});
  await expect(c.respondPermissionV2({commandId:'old',permissionId:harness+'-held',
    optionId:harness==='claude'?'suggest_0':'codex_0',sessionGeneration:page.sessionGeneration}))
    .rejects.toMatchObject({code:'stale_state'});
  expect(sent).toEqual([]);
 }finally{c.close();}
});

it('admits only one concurrent answer to a held request and allows retry after a refused write',async()=>{
 const snapshot:any={status:'waiting',messages:[],queued:[],permissions:{answers:true,outcomes:[],
  asks:[{toolUseId:'held',tool:'Write',title:'Write',at:1,answerable:true}]}};
 let calls=0,release!:()=>void;
 const wait=new Promise<void>(resolve=>{release=resolve;});
 const c=new NativeConversation({id:'worker',cid:agentId('worker') + '@'+'a'.repeat(64),harness:'claude',directory,
  connected:()=>true,permissionStatuses:true,permissionsHosted:()=>false,
  native:{read:async()=>snapshot,submit:async()=>{},decide:async()=>{
    if(++calls===1){await wait;throw Error('refused');}
  }}});
 try{
  const {snapshot:page}=await c.conversationPage({limit:1000});
  const request={commandId:'first',permissionId:'claude-held',optionId:'allow_once',sessionGeneration:page.sessionGeneration};
  const first=expect(c.respondPermissionV2(request)).rejects.toThrow('refused');
  const second=c.respondPermissionV2({...request,commandId:'second',optionId:'reject_once'});
  release();
  await expect(second).rejects.toMatchObject({code:'stale_state'});
  await first;
  expect(calls).toBe(1);
  await expect(c.respondPermissionV2({...request,commandId:'retry'})).resolves.toMatchObject({accepted:true});
  expect(calls).toBe(2);
 }finally{release();c.close();}
});

it('the App answers with a received suggestion or a note, only where this exact request offers it',async()=>{
 const cid=agentId('session-abc') + '@'+'f'.repeat(64);
 const snapshot:any={status:'waiting',messages:[],queued:[],finished:[],permissions:{asks:[],outcomes:[],answers:true}};
 const decided:any[]=[];
 const c=new NativeConversation({id:'session-abc',cid,harness:'claude',activationGeneration:'0b6f6a0e-5f5e-4a57-9d3b-2c1f7e9c1a11',directory,
  connected:()=>true,permissionStatuses:true,permissionsHosted:()=>false,
  native:{read:async()=>snapshot,submit:async()=>{},decide:async(id,decision,choice)=>{decided.push([id,decision,choice]);}}});
 try{
  snapshot.permissions.asks=[
   {toolUseId:'toolu_S',tool:'Bash',title:'Claude wants to use Bash: npm test',at:1,answerable:true,feedback:true,more:true,
    suggestions:[{type:'addRules',items:['Bash(npm test:*)'],destination:'localSettings'}]},
   {toolUseId:'toolu_P',tool:'Bash',title:'Claude wants to use Bash: ls',at:2,answerable:true}];
  const page=await c.conversationPage({limit:1000});
  const generation=page.snapshot.sessionGeneration;
  const card=page.snapshot.pendingPermissions.find((p:any)=>p.permissionId==='claude-toolu_S');
  expect(card).toMatchObject({more:true,options:[{optionId:'allow_once'},{optionId:'suggest_0',name:'Always allow · Bash(npm test:*)'},{optionId:'reject_once',input:true}]});
  // A note on a choice that takes none, or a suggestion this request does not offer, is refused; nothing is delivered.
  await expect(c.respondPermissionV2({commandId:'a',permissionId:'claude-toolu_P',optionId:'reject_once',sessionGeneration:generation,feedback:'no'})).rejects.toMatchObject({code:'invalid_request'});
  await expect(c.respondPermissionV2({commandId:'b',permissionId:'claude-toolu_P',optionId:'suggest_0',sessionGeneration:generation})).rejects.toMatchObject({code:'stale_state'});
  expect(decided).toEqual([]);
  await c.respondPermissionV2({commandId:'c',permissionId:'claude-toolu_S',optionId:'suggest_0',sessionGeneration:generation});
  await c.respondPermissionV2({commandId:'d',permissionId:'claude-toolu_P',optionId:'reject_once',sessionGeneration:generation});
  expect(decided).toEqual([['toolu_S','allow',{suggestion:0}],['toolu_P','deny',{}]]);
 }finally{c.close();}
});

it('a saved-rule readback is accepted only on an approved outcome with the destination it was read from',()=>{
 const report=(o:object)=>validPermissionReport({observesPermissions:true,permissions:[],permissionOutcomes:[{toolUseId:'perm-1',outcome:'approved',decidedBy:'app',...o}]} as any);
 expect(report({saved:'confirmed',where:'localSettings'})).toBe(true);
 expect(report({saved:'session',where:'session'})).toBe(true);
 expect(report({saved:'confirmed'})).toBe(false);
 expect(report({where:'localSettings'})).toBe(false);
 expect(report({saved:'stored',where:'localSettings'})).toBe(false);
 expect(validPermissionReport({observesPermissions:true,permissions:[],permissionOutcomes:[{toolUseId:'perm-1',outcome:'denied',saved:'confirmed',where:'localSettings'}]} as any)).toBe(false);
});

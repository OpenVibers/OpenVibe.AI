'use strict';
const assert=require('assert');
const {boot,request,token,suite,tmpDir,ALL}=require('./helpers');
const {createChoices,choice}=require('../server/choices');
const {executeChoice}=require('../server/choices/execute');
const t=suite('task choices');let h;
const svc=token('design',ALL);
const subject='usr_01ARZ3NDEKTSV4RRFFQ69G5FAV';
const user=role=>token('person',[],{actorType:'user',sub:subject,extra:{subject_id:subject,role}});
const c=model=>({model,source:'openvibe'});
t.test('catalogue, personal isolation and admin role gate',async()=>{
 h=await boot({dir:tmpDir(),fetchImpl:async()=>({ok:false})});
 let r=await request(h.base,'GET','/api/v1/tasks');assert.equal(r.status,200,r.text);assert(r.body.tasks.some(t=>t.name==='design.icon'));assert(r.body.tasks.some(t=>t.name==='design.name_effect'&&t.kind==='code'),'the name effect maker has its task');
 const changelogTask=r.body.tasks.find(t=>t.name==='blog.changelog.tag');assert.equal(changelogTask.workflow,'blog.changelog.tag');
 // 12-13: a member's blog draft runs on the model they choose (Blog plan B4).
 const draftTask=r.body.tasks.find(t=>t.name==='blog.draft_post');assert.equal(draftTask&&draftTask.workflow,'blog.draft_post');assert.equal(draftTask.kind,'text');
 r=await request(h.base,'PUT','/api/v1/me/choices/design.icon',{tok:svc,body:c('a/b')});assert.equal(r.status,403);
 r=await request(h.base,'PUT','/api/v1/me/choices/design.icon',{tok:user('user'),body:c('a/b')});assert.equal(r.status,200,r.text);
 r=await request(h.base,'GET','/api/v1/admin/task-defaults',{tok:user('user')});assert.equal(r.status,403);
 r=await request(h.base,'GET','/api/v1/admin/task-defaults',{tok:svc});assert.equal(r.status,403);
 r=await request(h.base,'GET','/api/v1/admin/task-defaults',{tok:user('admin')});assert.equal(r.status,200,r.text);assert.equal(r.body.defaults['design.icon'].signed_in.model,'anthropic/claude-opus-5-5');
 assert.equal(r.body.defaults['blog.changelog.tag'].signed_out.model,'openvibe/cheapest');assert.equal(r.body.defaults['blog.changelog.tag'].signed_in.model,'openvibe/cheapest');
 r=await request(h.base,'POST','/api/v1/tasks',{tok:svc,body:{name:'wiki.foreign',kind:'text',sentence:'No.',default:c('a/b')}});assert.equal(r.status,422);
});
t.test('a site session saves a choice only from a first-party origin, and search preferences are kept',async()=>{
 const site=token('person',[],{aud:'openvibe.network',actorType:'user',sub:subject,extra:{subject_id:subject,role:'user'}});
 let r=await request(h.base,'PUT','/api/v1/me/choices/design.icon',{tok:site,headers:{Origin:'https://openvibe.blog','Sec-Fetch-Site':'same-origin'},body:c('a/blog')});
 assert.equal(r.status,200,r.text);
 r=await request(h.base,'PUT','/api/v1/me/choices/design.icon',{tok:site,headers:{Origin:'https://evil.example','Sec-Fetch-Site':'same-origin'},body:c('a/bad')});
 assert.deepEqual([r.status,r.body.code],[403,'capability.denied']);
 const prefs={only_my_keys:false,free_first:true,price_ceiling_usd_per_mtok:null,defaults:{text:'auto',code:'auto',vision:'auto',image:'auto',search:'search/commons'}};
 r=await request(h.base,'PUT','/api/v1/me/ai/preferences',{tok:user('user'),body:prefs});assert.equal(r.status,200,r.text);
 assert.equal(r.body.defaults.search,'search/commons');
 r=await request(h.base,'PUT','/api/v1/me/ai/preferences',{tok:user('user'),body:{...prefs,defaults:{...prefs.defaults,search:7}}});assert.equal(r.status,422,r.text);
});
t.test('the seeded search tasks resolve to an engine and refuse a model',async()=>{
 const store=createChoices({db:h.db,registry:h.registry,clock:{now:()=>Date.now()},preferences:{get:async()=>null}});
 let r=await store.resolve('search.web');assert.equal(r.task.kind,'search');assert.equal(r.why,'builtin');assert.equal(r.choice.model,'search/wikipedia');
 const view=await request(h.base,'GET','/api/v1/choices?task=search.web');
 assert.equal(view.status,200,view.text);assert.deepEqual(view.body.picked,r.choice);
 assert.deepEqual(view.body.recommended_pick,r.choice);assert.strictEqual(view.body.catalog_estimate,null);
 r=await store.resolve('wiki.article.images');assert.equal(r.choice.model,'search/commons');
 await assert.rejects(()=>store.save(subject,'search.web',c('anthropic/claude-opus-5-5')),e=>e.code==='choice.invalid');
 const value={signed_out:c('search/openverse'),signed_in:c('openverse/model'),fallbacks:[],image_model:null,search_engines:[],max_cost_usd:null};
 await assert.rejects(()=>store.putDefaults({defaults:[{task:'search.web',value}]},subject),e=>e.code==='choice.invalid');
});
t.test('a search task records a contract-valid run and the engines it considered',async()=>{
 const r=await request(h.base,'POST','/api/v1/runs?wait=10000',{tok:svc,body:{task:'search.web',input:{query:'SQLite'}}});
 assert.equal(r.status,201,r.text);
 assert.equal(r.body.run.status,'succeeded',r.text);
 for(const field of ['objective','reasons','selected','candidates']) assert(Object.hasOwn(r.body.run.explain,field),field);
 assert.equal(r.body.run.explain.selected,'search/wikipedia');
 assert.deepEqual(r.body.run.explain.candidates.map(c=>c.provider),['wikipedia']);
});
t.test('model choices reject extra fields and require machine identity',()=>{assert.throws(()=>choice({model:'x',source:'machines'}));assert.throws(()=>choice({...c('a/b'),api_key:'no'}));});
t.test('precedence, cache expires in 60s, audit and only-my-keys',async()=>{
 let now=100000,prefs={defaults:{code:'kind/model'}};
 const store=createChoices({db:h.db,registry:h.registry,clock:{now:()=>now},preferences:{get:async()=>prefs}});
 let r=await store.resolve('design.icon',{subject,choice:c('run/model')});assert.equal(r.why,'run');
 r=await store.resolve('design.icon',{subject});assert.equal(r.why,'saved');
 const second='usr_01ARZ3NDEKTSV4RRFFQ69G5FAW';r=await store.resolve('design.icon',{subject:second});assert.equal(r.why,'kind');
 prefs={defaults:{}};r=await store.resolve('design.icon',{subject:second});assert.equal(r.why,'owner');assert.equal(r.choice.model,'anthropic/claude-opus-5-5');
 r=await store.resolve('design.icon');assert.equal(r.choice.model,'openvibe/cheapest');
 r=await store.resolve('chat.reply');assert.equal(r.why,'builtin');
 await store.defaults();await h.db.prepare('UPDATE ai_task_defaults SET value = ? WHERE task = ?').run(JSON.stringify({signed_out:c('new/model'),signed_in:c('new/model'),fallbacks:[],max_cost_usd:0.1,search_engines:[]}), 'design.icon');
 assert.equal((await store.resolve('design.icon')).choice.model,'openvibe/cheapest');now+=60000;assert.equal((await store.resolve('design.icon')).choice.model,'new/model');
 prefs={only_my_keys:true,defaults:{}};await assert.rejects(()=>store.resolve('design.icon',{subject:second}),e=>e.code==='ai.needs_key');
 const value={signed_out:c('a/b'),signed_in:c('a/c'),fallbacks:[c('a/d')],image_model:null,search_engines:[],max_cost_usd:0.2};
 await store.putDefaults({defaults:[{task:'design.icon',value}]},subject);
 assert(await h.db.prepare("SELECT * FROM audit_log WHERE action = 'task.defaults'").get());
});
t.test('exact source routing, ordered fallback and no fallback after a delta',async()=>{
 const calls=[];const registry={listModels:async()=>[{provider_key:'a',model_key:'one',status:'active',type:'chat'},{provider_key:'a',model_key:'two',status:'active',type:'chat'}],listProviders:async()=>[{key:'a',status:'active'}]};
 const plan={task:{name:'test.run'},choice:c('a/one'),fallbacks:[c('a/two')],why:'owner',max_cost_usd:null};
 const args={registry,route:{},operation:'chat',req:{},ctx:{taskChoice:plan,choiceBudget:{used:0}},execute:async(route,op,req,ctx)=>{calls.push(ctx.exact.offers[0].model);if(calls.length===1)throw new Error('unavailable');return {model:'two'};}};
 const result=await executeChoice(args);assert.deepEqual(calls,['one','two']);assert.equal(result.explain.task_choice.fallback_index,1);
 calls.length=0;await assert.rejects(()=>executeChoice({...args,ctx:{...args.ctx,onDelta:()=>{}},execute:async(r,o,q,ctx)=>{calls.push('called');ctx.onDelta('hello');throw new Error('broken');}}));assert.equal(calls.length,1);
});
t.test('task run enforces an explicit model and records its source without caching',async()=>{
 await h.registry.upsertProvider({key:'choice-stub',kind:'stub',auth_mode:'none',capabilities:['chat','generate','complete'],default_model:'choice-one'});
 await h.registry.upsertModel({provider_key:'choice-stub',model_key:'choice-one',type:'chat',supports:{streaming:true,vision:true,json:true,tools:true}});
 let r=await request(h.base,'POST','/api/v1/runs?wait=5000',{tok:svc,body:{task:'design.icon',choice:c('choice-stub/choice-one'),input:{messages:[{role:'user',content:'Draw an icon'}]}}});
 assert.equal(r.status,201,r.text);assert.equal(r.body.run.status,'succeeded',r.text);assert.equal(r.body.run.provenance.model,'choice-one');assert.equal(r.body.run.answered.source,'openvibe');assert.equal(r.body.run.answered.model,'choice-one');assert.equal(r.body.run.choice.model,'choice-stub/choice-one');
 r=await request(h.base,'POST','/api/v1/runs?wait=5000',{tok:svc,body:{workflow:'ai.generate',choice:c('choice-stub/choice-one'),input:{prompt:'Every workflow accepts choice'}}});assert.equal(r.body.run.status,'succeeded',r.text);
});
t.test('missing price under a cost ceiling never dispatches',async()=>{
 let dispatched=false;
 await assert.rejects(()=>executeChoice({execute:async()=>{dispatched=true;},registry:{listModels:async()=>[{provider_key:'a',model_key:'one',type:'chat',status:'active'}],listProviders:async()=>[{key:'a',status:'active'}],getProvider:async()=>({kind:'openai'})},poolRates:async()=>null,route:{},operation:'chat',req:{maxTokens:100},ctx:{taskChoice:{task:{name:'test'},choice:c('a/one'),fallbacks:[],max_cost_usd:0.01},choiceBudget:{used:0}}}),e=>e.code==='choice.cost_ceiling');
 assert.equal(dispatched,false);
});
t.test('the cheapest is never the stub: a dynamic choice answers with a real model, the stub only last (11-15: 690 synthetic changelog tags)',async()=>{
 const card=(p)=>({in:{unit_price_usd:p},out:{unit_price_usd:p},cached:{unit_price_usd:0}});
 const registry={listModels:async()=>[{provider_key:'stub',model_key:'stub-1',type:'chat',status:'active'},{provider_key:'pricey',model_key:'big',type:'chat',status:'active'},{provider_key:'cheap',model_key:'small',type:'chat',status:'active'}],
  listProviders:async()=>[{key:'stub',kind:'stub',status:'active'},{key:'pricey',kind:'openai',status:'active'},{key:'cheap',kind:'openai',status:'active'}],getProvider:async(k)=>({key:k,kind:k==='stub'?'stub':'openai'})};
 const rates={stub:card(0),pricey:card(5),cheap:card(0.1)};
 let seen=null;
 const plan={task:{name:'blog.changelog.tag'},choice:c('openvibe/cheapest'),fallbacks:[],why:'owner',max_cost_usd:null};
 await executeChoice({registry,poolRates:async(p)=>rates[p]||null,route:{},operation:'chat',req:{},ctx:{taskChoice:plan,choiceBudget:{used:0}},execute:async(r,o,q,ctx)=>{seen=ctx.exact.offers.map(x=>x.provider);return {model:'small'};}});
 assert.deepEqual(seen,['cheap','pricey','stub'],'the cheapest real one first, the stub only after every real offer');
 const ceiling={...plan,max_cost_usd:0.1};
 await executeChoice({registry,poolRates:async(p)=>rates[p]||null,route:{},operation:'chat',req:{maxTokens:100},ctx:{taskChoice:ceiling,choiceBudget:{used:0}},execute:async(r,o,q,ctx)=>{seen=ctx.exact.offers.map(x=>x.provider);return {model:'small'};}});
 assert.equal(seen[0],'cheap','under a cost ceiling the stub (cost 0) still comes after the real offers');assert.equal(seen[seen.length-1],'stub');
 const named={...plan,choice:c('stub/stub-1')};
 await executeChoice({registry,poolRates:async(p)=>rates[p]||null,route:{},operation:'chat',req:{},ctx:{taskChoice:named,choiceBudget:{used:0}},execute:async(r,o,q,ctx)=>{seen=ctx.exact.offers.map(x=>x.provider);return {model:'stub-1'};}});
 assert.deepEqual(seen,['stub'],'a choice that names the stub still gets it');
});
t.test('the OpenVibe group lists only what managed routing can run (12-11: Free Gemma from an UNVERIFIED provider)',async()=>{
 const offer=(provider,price,access=provider==='gem'?'UNVERIFIED':'AUTHORIZED_WHOLESALE')=>({provider,access,price:{in:price,out:price}});
 const catalog={models:async()=>({models:[
  {canonical:'google/gemma-4-26b-a4b-it',name:'Gemma 4 26B',offers:[offer('gem',0)]},
  {canonical:'deepseek/deepseek-chat',name:'DeepSeek Chat',offers:[offer('ds',0.3),offer('gem',0.1)]},
 ]})};
 const registry={...h.registry,listProviders:async()=>[
  {key:'gem',status:'active',provider_access:'UNVERIFIED',metadata:{}},
  {key:'ds',status:'active',provider_access:'AUTHORIZED_WHOLESALE',metadata:{}},
 ]};
 const store=createChoices({db:h.db,registry,clock:{now:()=>Date.now()},preferences:{get:async()=>null},catalog,ratings:async()=>[]});
 const out=await store.get('chat.reply');
 assert.deepEqual(out.options.openvibe.map((o)=>o.model),['deepseek/deepseek-chat'],'the Gemma no managed offer can run is not offered');
 assert.equal(out.options.openvibe[0].price_estimate_usd,0.0006,'priced from the offers routing may use (not the UNVERIFIED one)');
 assert.deepEqual([out.choice,out.recommended],[c('openvibe/auto'),c('openvibe/auto')],'choice and recommended stay Auto, never the catalogue example');
 assert.deepEqual(out.picked,c('openvibe/auto'));
 assert.deepEqual(out.recommended_pick,c('openvibe/auto'));
 assert.deepEqual(out.catalog_estimate,{basis:'lowest_priced_standard_offer',model:'deepseek/deepseek-chat',price_estimate_usd:0.0006});
});
t.test('a saved mode, a catalogue price example and the model that answered are separate facts',async()=>{
 const registry={
  listProviders:async()=>[{key:'ds',kind:'openai',status:'active',provider_access:'AUTHORIZED_WHOLESALE',metadata:{}}],
  listModels:async()=>['small','large'].map(model_key=>({model_key,provider_key:'ds',status:'active',type:'chat'})),
 };
 const catalog={models:async()=>({models:['large','small'].map((name,i)=>({
  name,canonical:'ds/'+name,offers:[{provider:'ds',access:'AUTHORIZED_WHOLESALE',price:{in:1-i,out:1-i}}],
 }))})};
 const store=createChoices({db:h.db,registry,catalog});
 const person='usr_01ARZ3NDEKTSV4RRFFQ69G5FAX';
 const sheet=async pick=>{await store.save(person,'chat.reply',pick);return store.get('chat.reply',{subject:person});};
 const auto=await sheet(c('openvibe/auto'));
 assert.equal(auto.why,'saved');assert.deepEqual(auto.picked,c('openvibe/auto'));
 // Network's Frame reads choice (review point 4 on 44254c94): a person who saved Auto must read Auto there,
 // and the example model lives only in catalog_estimate.
 assert.deepEqual([auto.choice,auto.recommended],[c('openvibe/auto'),auto.recommended_pick]);
 assert.equal(auto.catalog_estimate.model,'ds/small');
 assert.equal(auto.catalog_estimate.price_estimate_usd,0,'zero is a measured price');
 const plan=await store.resolve('chat.reply',{subject:person});
 const result=await executeChoice({registry,route:{},operation:'chat',req:{},ctx:{taskChoice:plan},execute:async(r,o,q,ctx)=>{
  assert.equal(ctx.exact,undefined,'an unconstrained Auto run is not pinned to the example');
  return {model:'large'};
 }});
 assert.deepEqual(result.explain.task_choice.requested,auto.picked);
 assert.deepEqual(result.explain.task_choice.answered,c('large'));
 const cheapest=await sheet(c('openvibe/cheapest'));
 assert.deepEqual([cheapest.picked,cheapest.choice],[c('openvibe/cheapest'),c('openvibe/cheapest')]);assert.equal(cheapest.catalog_estimate.model,'ds/small');
 for(const pick of [c('ds/large'),{source:'machines',model:'openvibe/local',machine:'any'}]){
  const pinned=await sheet(pick);
  assert.deepEqual(pinned.choice,pick);assert.deepEqual(pinned.picked,pick);assert.strictEqual(pinned.catalog_estimate,null);
 }
 const empty=createChoices({db:h.db,registry,catalog:{models:async()=>({models:[]})}});
 const unpriced=await empty.get('chat.reply');
 assert.deepEqual(unpriced.choice,unpriced.picked);assert.strictEqual(unpriced.catalog_estimate,null);
});
t.test('the model sheet keeps its catalogue 30 s and reads Report behind a stale answer (11-18: 4.8 s at p95)',async()=>{
 let now=500000,builds=0,reads=0,slow=null;
 const catalog={models:async()=>{builds++;return {models:[]};}};
 const {createRatings}=require('../server/choices/ratings');
 const ratings=createRatings({clock:{now:()=>now},fetchImpl:async()=>{reads++;if(slow)await slow;return {ok:true,json:async()=>({rows:[{id:'a/b',rating:{value:reads}}]})};}});
 const store=createChoices({db:h.db,registry:h.registry,clock:{now:()=>now},preferences:{get:async()=>null},catalog,ratings});
 await store.get('chat.reply');await store.get('chat.reply');
 assert.equal(builds,1,'two sheets inside 30 s build the catalogue once');
 now+=31000;await store.get('chat.reply');await new Promise((r)=>setImmediate(r));
 assert.equal(builds,2,'past 30 s one rebuild runs behind the answer');
 assert.equal(reads,1,'Report was read once');
 now+=130000;let release;slow=new Promise((r)=>{release=r;});
 const t0=Date.now();const rows=await ratings();
 assert.ok(Date.now()-t0<200,'a stale read answers at once');
 assert.equal(rows[0].rating.value,1,'with the rows it had');
 release();await new Promise((r)=>setTimeout(r,20));
 assert.equal((await ratings())[0].rating.value,2,'and the new rows once Report answers');
});
t.test('a Report that never answers in time holds no sheet up: 300 ms at most once, then nothing (11-18: 3 s on every sheet)',async()=>{
 const {createRatings}=require('../server/choices/ratings');
 let now=900000,reads=0;
 const never=createRatings({clock:{now:()=>now},firstWaitMs:100,fetchImpl:async()=>{reads++;await new Promise((r)=>setTimeout(r,400));throw new Error('timeout');}});
 let t0=Date.now();assert.deepEqual(await never(),[],'the first sheet waits a moment and goes on without ratings');
 assert.ok(Date.now()-t0<300,`at most the first wait (${Date.now()-t0} ms)`);
 await new Promise((r)=>setTimeout(r,450));
 t0=Date.now();await never();await never();
 assert.ok(Date.now()-t0<50,'a failed read is kept: the next sheets do not wait');
 assert.equal(reads,1,'and Report is not asked again for two minutes');
 now+=121000;t0=Date.now();await never();
 assert.ok(Date.now()-t0<50,'past two minutes it answers at once and asks again behind');
 const ok=createRatings({clock:{now:()=>now},firstWaitMs:300,fetchImpl:async()=>({ok:true,json:async()=>({rows:[{id:'a/b'}]})})});
 assert.deepEqual((await ok()).map((r)=>r.id),['a/b'],'a quick Report is used at once');
});

t.test('search recommendations are owner or built-in defaults, never a person’s pick',async()=>{
 const person='usr_01ARZ3NDEKTSV4RRFFQ69G5FAY';
 const store=createChoices({db:h.db,registry:h.registry,preferences:{get:async()=>({defaults:{search:'search/deepseek'}})}});
 const saved=c('search/openverse'), personal=c('search/deepseek');
 await store.save(person,'search.web',saved);
 for(const [name,builtin,pick] of [
  ['search.web','search/wikipedia',saved],['search.images','search/commons',personal],
  ['wiki.article.images','search/commons',personal],
 ]){
  const sheet=await store.get(name,{subject:person}), base=c(builtin);
  assert.deepEqual(sheet.picked,pick,name);
  assert.deepEqual(sheet.recommended_pick,base,name);
  assert.deepEqual(sheet.recommended,base,name);
  assert.equal(sheet.catalog_estimate,null,name);
 }
 const signedIn=c('search/commons'), signedOut=c('search/wikipedia');
 await store.putDefaults({defaults:[{task:'search.web', value:{signed_in:signedIn,signed_out:signedOut}}]},subject);
 const userSheet=await store.get('search.web',{subject:person}), guestSheet=await store.get('search.web');
 assert.deepEqual(userSheet.picked,saved);
 assert.deepEqual(userSheet.recommended_pick,signedIn);
 assert.deepEqual(guestSheet.picked,signedOut);
 assert.deepEqual(guestSheet.recommended_pick,signedOut);
 // The harness database is shared: leave search.web without an owner default for the tests after this one.
 await h.db.prepare('DELETE FROM ai_task_defaults WHERE task = ?').run('search.web');
});

t.test('registered and general image-task recommendations use the configured image model, without pinning the pick',async()=>{
 const catalog={models:async()=>({models:[]})};
 const store=createChoices({db:h.db,registry:h.registry,catalog});
 const person='usr_01ARZ3NDEKTSV4RRFFQ69G5FAZ';
 const pinned=c('fixture/selected'), preferred=c('fixture/preferred');
 await store.register({name:'design.image-test',kind:'image',sentence:'Make an image.',default:c('openvibe/auto'),workflow:'ai.image'},'design');
 const names=['design.image-test','image.generate','image.picture'];
 await store.putDefaults({defaults:names.map(task=>({task,value:{
  signed_in:c('fixture/fallback-signed-in'), signed_out:c('fixture/fallback-signed-out'), image_model:preferred,
 }}))},subject);
 for(const name of names){
  await store.save(person,name,pinned);
  const userSheet=await store.get(name,{subject:person}), guestSheet=await store.get(name);
  assert.deepEqual(userSheet.picked,pinned,name);
  assert.deepEqual(userSheet.recommended_pick,preferred,name);
  assert.deepEqual(guestSheet.picked,preferred,name);
  assert.deepEqual(guestSheet.recommended_pick,preferred,name);
  assert.deepEqual(guestSheet.recommended,preferred,name);
  assert.deepEqual((await store.resolve(name,{subject:person,choice:c('fixture/run-override')})).choice,c('fixture/run-override'));
 }
 await store.putDefaults({defaults:[{task:'design.image-test',value:{
  signed_in:c('fixture/fallback-signed-in'),signed_out:c('fixture/fallback-signed-out'),image_model:null,
 }}]},subject);
 assert.deepEqual((await store.get('design.image-test',{subject:person})).recommended_pick,c('fixture/fallback-signed-in'));
 assert.deepEqual((await store.get('design.image-test')).recommended_pick,c('fixture/fallback-signed-out'));
});

t.test('image examples use real per-picture cards, not token rates, without exposing catalog internals',async()=>{
 const {createCatalog}=require('../server/exchange/catalog');
 const provider=(key,access='AUTHORIZED_WHOLESALE')=>({key,kind:'openai',status:'active',auth_mode:'none',provider_access:access,metadata:{}});
 const providers=[provider('art-a'),provider('art-b'),provider('art-unverified','UNVERIFIED')];
 const row=(provider_key,name,usd)=>({provider_key,model_key:'fixture/'+name,status:'active',type:'image',
  metadata:usd===undefined?{}:{price_per_image_usd:usd},supports:{},cost:{}});
 const rows=[row('art-a','secondary',0.04),row('art-b','secondary',0.03),row('art-unverified','secondary',0),
  row('art-b','primary',0.02),row('art-b','unknown',null),row('art-b','bare'),row('art-b','free',0)];
 const card=(price)=>({in:{unit_price_usd:price},out:{unit_price_usd:price},cached:{unit_price_usd:0}});
 const read=async(provider,name)=>card(name.endsWith('/secondary')?0.001:2);
 const registry={...h.registry,listProviders:async()=>providers,listModels:async()=>rows};
 const catalog=createCatalog({db:h.db,registry,pool:{rateCardsFor:read},env:{}});
 const publicCatalog=await catalog.models({kind:'image'});
 assert(publicCatalog.models.every(m=>m.offers.every(o=>!Object.hasOwn(o,'price_per_image_usd'))));
 const store=createChoices({db:h.db,registry,catalog});
 const task='design.image-price-fixture';
 await store.register({name:task,kind:'image',sentence:'Make an image.',default:c('openvibe/auto'),workflow:'ai.image'},'design');
 const sheet=await store.get(task);
 const estimates=Object.fromEntries(sheet.options.openvibe.map(o=>[o.model,o.price_estimate_usd]));
 assert.deepEqual(estimates,{'fixture/bare':null,'fixture/free':0,'fixture/primary':0.02,'fixture/secondary':0.03,'fixture/unknown':null});
 assert.deepEqual(sheet.picked,c('openvibe/auto'));
 assert.deepEqual(sheet.catalog_estimate,{basis:'lowest_priced_standard_offer',model:'fixture/free',price_estimate_usd:0});
 const filtered=(keep)=>createCatalog({db:h.db,registry:{...registry,listModels:async()=>rows.filter(keep)},pool:{rateCardsFor:read},env:{}});
 const paid=await createChoices({db:h.db,registry,catalog:filtered(r=>!r.model_key.endsWith('/free'))}).get(task);
 assert.equal(paid.catalog_estimate.model,'fixture/primary','cheap token price or an unverified offer cannot win');
 const unpriced=await createChoices({db:h.db,registry,catalog:filtered(r=>['fixture/unknown','fixture/bare'].includes(r.model_key))}).get(task);
 assert.equal(unpriced.catalog_estimate,null,'an unpriced image cannot fall back to a token price');
 assert.deepEqual(unpriced.choice,unpriced.picked);
});
t.test('writing categories route from measured evidence, owner settings, then task built-ins', async () => {
 let measured = 'test/measured-writing';
 let now = 100000;
 let prefs = null;
 const owner = user('owner'), route = '/api/v1/admin/category-defaults';
 for (const [tok, status] of [[undefined,401],[user('user'),403],[svc,403]]) {
  const denied = await request(h.base,'PUT',route,{tok,headers:{'Sec-Fetch-Site':'same-origin'},body:{defaults:{writing:{model:'test/owner',quality:'max'}}}});
  assert.equal(denied.status,status,denied.text);
 }
 const saved = await request(h.base,'PUT',route,{tok:owner,body:{defaults:{writing:{model:'test/owner',quality:'max'}}}});
 assert.equal(saved.status,200,saved.text);
 const own = await request(h.base,'GET',route,{tok:owner});
 assert.equal(own.body.defaults.writing.model,'test/owner');
 const publicBoard=await request(h.base,'GET','/api/v1/task-categories');
 const writing=publicBoard.body.categories.find((row)=>row.category==='writing');
 assert.deepEqual([writing.model,writing.quality,writing.source],['test/owner','max','owner']);
 assert(writing.tasks.includes('blog.draft_post'));
 assert(!Object.hasOwn(writing,'updated_by'));
 const store = createChoices({
  db:h.db, registry:h.registry, catalog:{models:async()=>({models:[]})},
  preferences:{get:async()=>prefs}, clock:{now:()=>now},
  categoryModel:async(category)=>category==='writing' && measured?{model:measured,elo:1600,games:20}:null,
 });
 const name = 'blog.draft_post';
 const r = await store.resolve(name);
 assert.deepEqual([r.task.category,r.why,r.choice.model,r.quality],['writing','category','test/measured-writing','max']);
 const measuredView = await store.get(name);
 assert.deepEqual([measuredView.why, measuredView.category_source, measuredView.quality], ['category','measurement','max']);
 assert.deepEqual(measuredView.picked,c('test/measured-writing'));
 assert.deepEqual(measuredView.recommended_pick,measuredView.picked);
 assert.deepEqual(measuredView.recommended,measuredView.picked);
 assert.equal(measuredView.catalog_estimate,null);
 assert.equal((await store.resolve('blog.devblog.write')).task.category,'writing');
 assert.equal((await store.resolve('content.devblog')).task.category,'writing');
 measured = null;
 assert.equal((await store.resolve(name)).choice.model,'test/owner');
 const categoryView = await request(h.base,'GET','/api/v1/choices?task='+name);
 assert.equal(categoryView.status,200,categoryView.text);
 assert.deepEqual([categoryView.body.why,categoryView.body.category_source,categoryView.body.quality],['category','owner','max']);
 assert.deepEqual(categoryView.body.picked,c('test/owner'));
 assert.deepEqual(categoryView.body.recommended_pick,c('test/owner'));
 assert.equal(categoryView.body.catalog_estimate,null);
 const apiDocs=await request(h.base,'GET','/openapi.json');
 assert.equal(apiDocs.status,200,apiDocs.text);
 const viewSchema=apiDocs.body.components.schemas.ChoiceView.properties;
 assert(viewSchema.why.enum.includes('category'));
 assert(viewSchema.category_source.enum.includes('owner'));
 assert(viewSchema.quality);
 assert.equal(viewSchema.picked.$ref,'#/components/schemas/Choice');
 assert.equal(viewSchema.recommended_pick.$ref,'#/components/schemas/Choice');
 assert(viewSchema.catalog_estimate.required.includes('basis'));
 assert.equal((await store.resolve(name,{choice:c('run/model')})).why,'run');
 await store.save(subject,name,c('personal/model'));
 assert.equal((await store.resolve(name,{subject})).choice.model,'personal/model');
 const next = await request(h.base,'PUT',route,{tok:owner,body:{defaults:{writing:{model:'test/new',quality:'high'}}}});
 assert.equal(next.status,200,next.text);
 assert.equal((await store.resolve(name)).choice.model,'test/owner');
 now += 60000;
 assert.equal((await store.resolve(name)).choice.model,'test/new');
 const row = await h.db.prepare("SELECT metadata FROM audit_log WHERE action = 'category.defaults' AND target_id = 'writing' ORDER BY id DESC LIMIT 1").get();
 const {before,after} = typeof row.metadata==='string'?JSON.parse(row.metadata):row.metadata;
 assert.deepEqual([before.model,after.model],['test/owner','test/new']);
 const updated = await request(h.base,'POST','/api/v1/tasks',{tok:svc,body:{name:'design.review',kind:'code',category:'coding',tags:['review'],sentence:'Review a code diff.',default:c('openvibe/auto')}});
 assert.deepEqual([updated.body.task.category,updated.body.task.tags],['coding',['review']]);
 const ownerTask={signed_in:c('task/owner'),signed_out:c('task/guest')};
 await store.putDefaults({defaults:[{task:name,value:ownerTask}]},subject);
 const second='usr_01ARZ3NDEKTSV4RRFFQ69G5FAW';
 assert.equal((await store.resolve(name,{subject:second})).choice.model,'task/owner');
 prefs={defaults:{text:'personal/kind'}};
 assert.equal((await store.resolve(name,{subject:second})).choice.model,'personal/kind');
 assert.equal((await store.resolve(name,{subject})).choice.model,'personal/model');
});
// The catalog groups public labels, not credentials. Exercise the real projection from
// registry rows before Choices computes a price example.
for (const kind of ['image','text','code','vision']) {
 t.test(kind+' choices price the actual offer, not the public provider label',async()=>{
  const {createCatalog}=require('../server/exchange/catalog');
  const yes='AUTHORIZED_WHOLESALE', own='OWN_DEPLOYMENT', no='UNVERIFIED';
  const provider=(key,access,metadata={})=>({key,kind:'openai',status:'active',auth_mode:'none',provider_access:access,metadata});
  const person='usr_01ARZ3NDEKTSV4RRFFQ69G5FAX';
  const name='design.access-fixture-'+kind;
  const type=kind==='image'?'image':kind==='vision'?'vision':'chat';
  const key=label=>'offer-fixture/'+label;
  const per=price=>kind==='image'?price/100:price*2/1000;
  const view=sheet=>Object.fromEntries(sheet.options.openvibe.map(o=>[o.model,o.price_estimate_usd]));
  const table={};
  // OpenRouter is a gateway: its access is per model (plan 37), so each fixture row carries its own evidence, and the
  // last case shows that without it neither OpenRouter offer is priced, whatever the record's agreement says.
  const evidence={source:'https://example.com/terms/offer-fixture',checked:'2026-12-01'};
  for(const [label,poolAccess,displayAccess,proven=true] of [
   ['missing display record',yes,null],
   ['unverified display record',yes,no],
   ['unverified pool with verified display',no,yes],
   ['unknown pool with verified display',undefined,yes],
   ['both verified',yes,own],
   ['both verified, no model evidence',yes,own,false],
  ]){
   const providers=[provider('shared',poolAccess,{provider_name:'openrouter'}),provider('own-fixture',own)];
   if(displayAccess) providers.push(provider('openrouter',displayAccess));
   const costs=[['shared','pooled',1],['shared','paired',1],['own-fixture','direct',4]];
   if(displayAccess) costs.push(['openrouter','paired',3],['openrouter','label-only',3]);
   const prices=new Map(costs.map(([source,model,price])=>[source+'/'+key(model),price]));
   const rows=costs.map(([provider_key,model,price])=>({provider_key,model_key:key(model),status:'active',type,
    metadata:{price_per_image_usd:price/100,...(proven?{access_evidence:evidence}:{})},supports:{},cost:{}}));
   const registry={...h.registry,listProviders:async()=>providers,listModels:async()=>rows};
   const rateCardsFor=async(source,model)=>{
    const price=prices.get(source+'/'+model);
    return {in:{unit_price_usd:price},out:{unit_price_usd:price},cached:{unit_price_usd:0}};
   };
   const catalog=createCatalog({db:h.db,registry,pool:{rateCardsFor},env:{}});
   const store=createChoices({db:h.db,registry,catalog});
   await store.register({name,kind,sentence:'Choose an offer.',default:c('openvibe/auto'),workflow:'ai.generate'},'design');
   const raw=await catalog.models({kind:kind==='image'?'image':'chat'});
   const paired=raw.models.find(m=>m.canonical===key('paired')).offers;
   assert.deepEqual(paired.map(o=>[o.provider,o.access]),[
    ['openrouter',proven?poolAccess||no:no],...(displayAccess?[['openrouter',proven?displayAccess:no]]:[]),
   ],'the exact catalog keeps access distinct on offers with an identical public label');
   assert(paired.every(o=>!Object.hasOwn(o,'provider_key')),'do not expose the private registry key');

   const auto=await store.get(name);
   await store.save(person,name,c('openvibe/cheapest'));
   const cheapest=await store.get(name,{subject:person});
   assert.deepEqual([auto.picked,cheapest.picked],[c('openvibe/auto'),c('openvibe/cheapest')]);
   await store.save(person,name,c(key('direct')));
   const pinned=await store.get(name,{subject:person});
   assert.deepEqual([pinned.choice,pinned.picked,pinned.catalog_estimate],[c(key('direct')),c(key('direct')),null]);
   table[label]=[view(auto),auto.catalog_estimate?.price_estimate_usd,cheapest.catalog_estimate?.price_estimate_usd];
  }
  const ownOnly={ [key('direct')]:per(4) };
  const pooled={ ...ownOnly,[key('paired')]:per(1),[key('pooled')]:per(1) };
  const labelOnly={ ...ownOnly,[key('paired')]:per(3),[key('label-only')]:per(3) };
  assert.deepEqual(table,{
   'missing display record':[pooled,per(1),per(1)],
   'unverified display record':[pooled,per(1),per(1)],
   'unverified pool with verified display':[labelOnly,per(3),per(3)],
   'unknown pool with verified display':[labelOnly,per(3),per(3)],
   'both verified':[{...pooled,[key('label-only')]:per(3)},per(1),per(1)],
   'both verified, no model evidence':[ownOnly,per(4),per(4)],
  });
 });
}

// The picker lists a pooled deployment under its real upstream (openai/dall-e-3 for `shared`); saving that
// option and running it must reach the same deployment, through a task run and through the picture task.
t.test('a pooled-only pin saved from the picker runs on its deployment',async()=>{
 const {createCatalog}=require('../server/exchange/catalog');
 const {createPictures}=require('../server/workflows/pictures');
 const person='usr_01ARZ3NDEKTSV4RRFFQ69G5FAY';
 const providers=[{key:'shared',kind:'openai',status:'active',auth_mode:'none',provider_access:'AUTHORIZED_WHOLESALE',metadata:{provider_name:'openai'}}];
 const rows=[{provider_key:'shared',model_key:'dall-e-3',status:'active',type:'image',metadata:{price_per_image_usd:0.04},supports:{},cost:{}}];
 const registry={...h.registry,listProviders:async()=>providers,listModels:async()=>rows,getProvider:async(k)=>providers.find(p=>p.key===k)||null};
 const catalog=createCatalog({db:h.db,registry,pool:{rateCardsFor:async()=>null},env:{}});
 const store=createChoices({db:h.db,registry,catalog});
 const name='design.pooled-image-pin';
 await store.register({name,kind:'image',sentence:'Make a picture.',default:c('openvibe/auto'),workflow:'ai.generate'},'design');
 const sheet=await store.get(name);
 assert.deepEqual(sheet.options.openvibe.map(o=>[o.model,o.price_estimate_usd]),[['openai/dall-e-3',0.04]]);
 await store.save(person,name,c(sheet.options.openvibe[0].model));
 const plan=await store.resolve(name,{subject:person});
 assert.deepEqual([plan.why,plan.choice],['saved',c('openai/dall-e-3')]);
 const seen=[];
 const answer=await executeChoice({registry,poolRates:async()=>null,route:{},operation:'image',req:{prompt:'a goose'},
  ctx:{taskChoice:plan,choiceBudget:{used:0}},execute:async(route,op,req,ctx)=>{seen.push(ctx.exact);return {model:'dall-e-3'};}});
 assert.deepEqual(seen,[{id:'openai/dall-e-3',offers:[{provider:'shared',model:'dall-e-3'}]}]);
 assert.deepEqual(answer.explain.task_choice.requested,c('openai/dall-e-3'));
 const pictures=createPictures({registry,pool:{execute:async()=>{throw new Error('a dry run never calls the provider');}},
  config:{pictures:{defaultDailyCap:24}},db:{prepare:()=>({get:async()=>({n:0})})}});
 const quote=await pictures.step({},{mode:'make',prompt:'a goose',dry_run:true},{},{},
  {taskChoice:{...plan,image_model:null,daily_cap:null},onBehalfOf:{type:'user',id:person}});
 assert.deepEqual(quote.output.estimate,{model:'openai/dall-e-3',source:'openvibe',images:1,per_image_usd:0.04,price_usd:0.04});
});

// Review point 2 on 44254c94: a pin can name a verified direct offer ($0.04) and an unverified pool ($0.01) of
// openai/dall-e-3. With the catalog on, a person on their own AI token may run only the direct one, so the picture is
// quoted, sent and answered there, through the real pool; a task run under a cost ceiling reserves it, not the pool.
t.test('a pin with a verified direct offer and a cheaper unverified pool runs on the direct offer',async()=>{
 const {createCatalog}=require('../server/exchange/catalog');
 const {createPictures}=require('../server/workflows/pictures');
 const {createProviderPool}=require('../server/providers');
 const {load}=require('../server/config');
 const person='usr_01ARZ3NDEKTSV4RRFFQ69G5FB0';
 const providers=[
  {key:'openai',display_name:'OpenAI',kind:'openai',status:'active',auth_mode:'none',provider_access:'AUTHORIZED_WHOLESALE',
   base_url:'https://direct.fixture.invalid/v1',capabilities:['image','chat'],timeout_ms:5000,metadata:{}},
  {key:'shared',kind:'openai',status:'active',auth_mode:'none',provider_access:'UNVERIFIED',
   base_url:'https://pool.fixture.invalid/v1',capabilities:['image','chat'],timeout_ms:5000,metadata:{provider_name:'openai'}},
 ];
 // The pool's row comes first, as the cheaper one: neither order nor price may let it displace the direct offer.
 const rows=[
  {provider_key:'shared',model_key:'dall-e-3',status:'active',type:'image',metadata:{price_per_image_usd:0.01},supports:{},cost:{}},
  {provider_key:'openai',model_key:'dall-e-3',status:'active',type:'image',metadata:{price_per_image_usd:0.04},supports:{},cost:{}},
  {provider_key:'shared',model_key:'gpt-4o-mini',status:'active',type:'chat',metadata:{},supports:{},cost:{}},
  {provider_key:'openai',model_key:'gpt-4o-mini',status:'active',type:'chat',metadata:{},supports:{},cost:{}},
 ];
 const route={key:'default.image',version:1,capability:'image',timeout_ms:5000};
 const registry={...h.registry,listProviders:async()=>providers,listModels:async()=>rows,
  getProvider:async(k)=>providers.find(p=>p.key===k)||null,
  getModel:async(p,m)=>rows.find(r=>r.provider_key===p&&r.model_key===m)||null,
  getRoute:async()=>route,resolveRoute:async()=>route,audit:async()=>{}};
 const PNG='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk';
 const hosts=[];
 const env={NODE_ENV:'test',AI_MODEL_CATALOG:'1',AI_STUB_FALLBACK:'false',AI_PROVIDER_RETRIES:'0',AI_PROVIDER_RETRY_DELAY_MS:'0'};
 const noop={get:async()=>undefined,all:async()=>[],run:async()=>({changes:1})};
 const pool=createProviderPool({db:{prepare:()=>noop},registry,env,config:load(env),log:{warn(){},error(){},info(){}},
  fetchImpl:async(url)=>{hosts.push(new URL(url).host);return new Response(JSON.stringify({created:1,data:[{b64_json:PNG}]}),{status:200,headers:{'content-type':'application/json'}});}});
 const catalog=createCatalog({db:h.db,registry,pool:{rateCardsFor:async()=>null},env:{}});
 const store=createChoices({db:h.db,registry,catalog});
 const name='design.mixed-image-pin';
 await store.register({name,kind:'image',sentence:'Make a picture.',default:c('openvibe/auto'),workflow:'ai.generate'},'design');
 const sheet=await store.get(name);
 assert.deepEqual(sheet.options.openvibe.map(o=>[o.model,o.price_estimate_usd]),[['openai/dall-e-3',0.04]],'the sheet prices the offer that may run');
 await store.save(person,name,c('openai/dall-e-3'));
 const plan=await store.resolve(name,{subject:person});
 const ctx={requesterType:'user',onBehalfOf:{type:'user',id:person},taskChoice:{...plan,image_model:null,daily_cap:null}};
 const stored=[];
 const pictures=createPictures({registry,pool,routeFor:async()=>route,config:{pictures:{defaultDailyCap:24}},
  db:{prepare:()=>({get:async()=>({n:0})})},
  mediaStore:{put:async(m)=>{stored.push(m.metadata.model);return {media_id:'med_fixture',url:'https://media.fixture.invalid/med_fixture'};},publicUrl:id=>id}});
 const quote=await pictures.step({},{mode:'make',prompt:'a goose',dry_run:true},{},{},ctx);
 assert.deepEqual(quote.output.estimate,{model:'openai/dall-e-3',source:'openvibe',images:1,per_image_usd:0.04,price_usd:0.04},'quoted at the direct offer, not the pool card');
 const made=await pictures.step({},{mode:'make',prompt:'a goose'},{},{},ctx);
 assert.deepEqual([made.exec.provider,made.output.count,hosts],['openai',1,['direct.fixture.invalid']],'the direct offer answers; the pool is never called');
 assert.deepEqual(made.output.estimate.per_image_usd,0.04);
 // A task run (image or text) through the pool's task-choice path: the pool's offer the catalog refuses never takes
 // the cost ceiling's reservation, so the direct one is reserved and answers.
 hosts.length=0;
 const imageRun=await pool.execute(route,'image',{prompt:'a goose',n:1,timeoutMs:5000},{...ctx,choiceBudget:{used:0}});
 assert.deepEqual([imageRun.provider,hosts],['openai',['direct.fixture.invalid']]);
 const seen=[];
 const textPlan={...plan,choice:c('openai/gpt-4o-mini'),fallbacks:[],max_cost_usd:0.01};
 const card={in:{unit_price_usd:1},out:{unit_price_usd:1},cached:{unit_price_usd:0}};
 await executeChoice({registry,poolRates:async()=>card,recordSkip:pool.compatRecordSkip,route:{},operation:'chat',req:{maxTokens:3000},
  ctx:{...ctx,taskChoice:textPlan,choiceBudget:{used:0}},execute:async(r,o,q,next)=>{seen.push(next.exact);return {model:'gpt-4o-mini'};}});
 assert.deepEqual(seen,[{id:'openai/gpt-4o-mini',offers:[{provider:'openai',model:'gpt-4o-mini'}]}],'the ceiling fits one offer, and it is the one that may run');
});

// Vision and managed access must hold on the same deployment: a verified text-only deployment does not make an
// unverified vision one usable, and its price is never the vision task's price.
t.test('a vision task prices only deployments that both see images and may be resold',async()=>{
 const {createCatalog}=require('../server/exchange/catalog');
 const person='usr_01ARZ3NDEKTSV4RRFFQ69G5FAZ';
 const providers=[
  {key:'shared',kind:'openai',status:'active',auth_mode:'none',provider_access:'UNVERIFIED',metadata:{provider_name:'openrouter'}},
  {key:'own-fixture',kind:'openai',status:'active',auth_mode:'none',provider_access:'OWN_DEPLOYMENT',metadata:{}},
 ];
 const key=label=>'vision-fixture/'+label;
 // [provider, registry model, public id, type, price]; 'both' has a text-only and a vision deployment on one provider.
 const costs=[['shared','seeing','seeing','vision',1],['own-fixture','seeing','seeing','chat',2],
  ['own-fixture','both-text','both','chat',1],['own-fixture','both-vision','both','vision',3],['own-fixture','eyes','eyes','vision',5]];
 const rows=costs.map(([provider_key,model,label,type])=>({provider_key,model_key:model,status:'active',type,metadata:{id:key(label)},supports:{},cost:{}}));
 const prices=new Map(costs.map(([source,model,,,price])=>[source+'/'+model,price]));
 const registry={...h.registry,listProviders:async()=>providers,listModels:async()=>rows};
 const rateCardsFor=async(source,model)=>{const price=prices.get(source+'/'+model);return {in:{unit_price_usd:price},out:{unit_price_usd:price},cached:{unit_price_usd:0}};};
 const catalog=createCatalog({db:h.db,registry,pool:{rateCardsFor},env:{}});
 const store=createChoices({db:h.db,registry,catalog,credentials:{listSelf:async()=>[{provider:'own-fixture'}]}});
 const per=price=>price*2/1000;
 const view=sheet=>Object.fromEntries(sheet.options.openvibe.map(o=>[o.model,o.price_estimate_usd]));
 for(const kind of ['vision','text']) await store.register({name:'design.vision-access-'+kind,kind,sentence:'Look.',default:c('openvibe/auto'),workflow:'ai.generate'},'design');
 const text=await store.get('design.vision-access-text');
 assert.deepEqual(view(text),{[key('seeing')]:per(2),[key('both')]:per(1),[key('eyes')]:per(5)});
 const auto=await store.get('design.vision-access-vision');
 assert.deepEqual(view(auto),{[key('both')]:per(3),[key('eyes')]:per(5)},'the text-only deployment neither lists nor prices a vision model');
 assert.deepEqual(auto.catalog_estimate,{basis:'lowest_priced_standard_offer',model:key('both'),price_estimate_usd:per(3)});
 await store.save(person,'design.vision-access-vision',c('openvibe/cheapest'));
 const cheapest=await store.get('design.vision-access-vision',{subject:person});
 assert.deepEqual(cheapest.catalog_estimate,{basis:'lowest_priced_standard_offer',model:key('both'),price_estimate_usd:per(3)});
 assert.deepEqual(cheapest.options.keys.map(o=>o.model).sort(),[key('both'),key('eyes')],'a key reaches a vision model only through a deployment that sees');
});

t.test('missing access never qualifies via a matching display record, including category ratings',async()=>{
 const {createCategoryModel}=require('../server/choices/ratings');
 const yes='AUTHORIZED_WHOLESALE', no='UNVERIFIED';
 const registry={...h.registry,listProviders:async()=>[
  {key:'matched',kind:'openai',status:'active',provider_access:yes},
  {key:'shared',kind:'openai',status:'active',provider_access:yes},
 ]};
 const by=(name,provider,access,status='up')=>({canonical:'offer-fixture/'+name,offers:[{provider,access,status,price:{in:1,out:1}}]});
 const rows=[by('missing','matched',undefined),by('unverified','matched',no),
  by('pooled','not-in-registry',yes),by('unavailable','matched',yes,'down')];
 const catalog={models:async()=>({models:rows})};
 const getCategory=createCategoryModel({registry,catalog,clock:{now:()=>10000},fetchImpl:async()=>({
  ok:true,json:async()=>({board:{rows:rows.map((m,i)=>({subject:m.canonical,category:'writing',games:20,elo:[2600,2500,1700,2400][i]}))}}),
 })});
 const recommended=await getCategory('writing');
 const sheet=await createChoices({db:h.db,registry,catalog}).get('chat.reply');
 assert(!sheet.options.openvibe.some(o=>['offer-fixture/missing','offer-fixture/unverified'].includes(o.model)));
 assert(sheet.options.openvibe.some(o=>o.model==='offer-fixture/pooled'));
 assert.deepEqual(recommended,{model:'offer-fixture/pooled',elo:1700,games:20});
});

t.test('category ratings require category evidence and an eligible managed deployment', async () => {
 const {createCategoryModel}=require('../server/choices/ratings');
 const asked=[];
 const model=createCategoryModel({
  clock:{now:()=>100000},
  registry:{listProviders:async()=>[{key:'managed',status:'active',provider_access:'AUTHORIZED_WHOLESALE',metadata:{}}]},
  catalog:{models:async()=>({models:[
   {canonical:'test/writer',offers:[{provider:'managed',access:'AUTHORIZED_WHOLESALE',status:'up'}]},
   {canonical:'test/coder',offers:[{provider:'managed',access:'AUTHORIZED_WHOLESALE',status:'up'}]},
  ]})},
  fetchImpl:async(url)=>{
   const category=new URL(url).searchParams.get('category');asked.push(category);
   return {ok:true,json:async()=>({board:{rows:[
    {category:'all',subject:'test/writer',games:100,elo:2200},
    {category,subject:'test/unavailable',games:100,elo:2100},
    {category,subject:'test/writer',games:8,elo:2050},
    {category,subject:category==='writing'?'test/writer':'test/coder',games:20,elo:1600},
   ]}})};
  },
 });
 assert.deepEqual(await model('writing'),{model:'test/writer',elo:1600,games:20});
 assert.deepEqual(await model('writing'),{model:'test/writer',elo:1600,games:20});
 assert.deepEqual(await model('coding'),{model:'test/coder',elo:1600,games:20});
 assert.equal(await model('image'),null);
 assert.deepEqual(asked,['writing','code']);
});
t.test('tag-only registration retains an explicit category until the caller changes it', async () => {
 const route='/api/v1/tasks';
 const spec={name:'design.color_notes',kind:'text',sentence:'Describe the selected colors.',default:c('openvibe/auto')};
 const created=await request(h.base,'POST',route,{tok:svc,body:{...spec,category:'reasoning',tags:['initial']}});
 assert.equal(created.status,200,created.text);
 const updated=await request(h.base,'POST',route,{tok:svc,body:{...spec,tags:['accessible']}});
 assert.equal(updated.status,200,updated.text);
 assert.deepEqual([updated.body.task.category,updated.body.task.tags],['reasoning',['accessible']]);
 const recategorized=await request(h.base,'POST',route,{tok:svc,body:{...spec,category:'chat'}});
 assert.equal(recategorized.status,200,recategorized.text);
 assert.deepEqual([recategorized.body.task.category,recategorized.body.task.tags],['chat',['accessible']]);
 const inferred={...spec,name:'design.inferred_notes'};
 const inferredCreate=await request(h.base,'POST',route,{tok:svc,body:{...inferred,tags:['chat']}});
 assert.equal(inferredCreate.body.task.category,'chat');
 const inferredUpdate=await request(h.base,'POST',route,{tok:svc,body:{...inferred,tags:['reasoning']}});
 assert.equal(inferredUpdate.body.task.category,'reasoning');
});
t.test('failed Bench refreshes cannot extend the useful life of a rating', async () => {
 const {createCategoryModel}=require('../server/choices/ratings');
 let now=100000, state='first', reads=0;
 const model=createCategoryModel({
  clock:{now:()=>now},
  registry:{listProviders:async()=>[{key:'managed',status:'active',provider_access:'AUTHORIZED_WHOLESALE',metadata:{}}]},
  catalog:{models:async()=>({models:['first','second'].map(id=>({canonical:'test/'+id,offers:[{provider:'managed',access:'AUTHORIZED_WHOLESALE',status:'up'}]}))})},
  fetchImpl:async()=>{
   reads++;
   if (state==='offline') throw new Error('Bench is unavailable');
   if (state==='malformed') return {ok:true,json:async()=>({board:{rows:null}})};
   return {ok:true,json:async()=>({board:{rows:[{category:'writing',subject:'test/'+state,games:40,elo:1600}]}})};
  },
 });
 const flush=()=>new Promise(resolve=>setImmediate(resolve));
 assert.equal((await model('writing')).model,'test/first');
 state='offline';
 for (let i=0;i<14;i++) {
  now+=60000;
  assert.equal((await model('writing')).model,'test/first','a recent measurement survives a transient outage');
  await flush();
 }
 state='malformed';
 now+=60000;
 assert.equal(await model('writing'),null,'the last successful measurement has expired');
 await flush();
 assert.equal(await model('writing'),null,'malformed success does not extend the age');
 await model('writing');
 assert.equal(reads,16,'an unavailable board still backs off between reads');
 state='second';
 now+=60000;
 assert.equal(await model('writing'),null,'a refresh does not serve stale measurements while it runs');
 await flush();
 assert.equal((await model('writing')).model,'test/second','the next measured result restores routing');
});

t.test('max effort preserves Wiki and classifier caps while extending Blog draft defaults', async () => {
 const {wrapPool}=require('../server/effort/pool');
 const {llmOutputLimit}=require('../server/workflows/engine');
 const sent=[];
 const pool=wrapPool({execute:async(route,operation,req)=>{sent.push(req);return {}; }});
 const store=createChoices({db:h.db,registry:h.registry});
 const classifier=await store.resolve('blog.changelog.tag');
 assert.equal(classifier.max_cost_usd,0.1);
 const context={taskChoice:{...(await store.resolve('blog.draft_post')),quality:'max'},effortPolicy:{effort_resolved:'max'}};
 const wiki={...context,taskChoice:{...(await store.resolve('wiki.article.write')),quality:'max'}};
 await pool.execute({},'generate',{maxTokens:64},wiki);
 await pool.execute({},'generate',{maxTokens:800},wiki);
 await pool.execute({},'generate',{maxTokens:2200},{...context,taskChoice:{...classifier,quality:'max'}});
 assert.deepEqual(sent.map(({effort,maxTokens})=>[effort,maxTokens]),[['max',64],['max',800],['max',2200]]);
 const limit=(workflow,input={},prepared={},ctx=context)=>llmOutputLimit(workflow,input,prepared,{max_tokens:6000},{},ctx);
 for(const workflow of ['blog.draft_post','content.devblog']){
    assert.equal(limit(workflow),16000);
    assert.equal(limit(workflow,{max_tokens:64}),64);
    assert.equal(limit(workflow,{max_tokens:64},{max_tokens:500}),64);
    assert.equal(limit(workflow,{},{max_tokens:500}),500);
    assert.equal(limit(workflow,{},{},{...context,effortPolicy:{effort_resolved:'low'}}),6000);
 }
 assert.equal(classifier.task.category,'chat');
});
t.test('the sheet keeps recommending the category model after a person saves their own choice', async () => {
 const offer=(provider,price)=>({provider,access:'AUTHORIZED_WHOLESALE',price:{in:price,out:price}});
 const catalog={models:async()=>({models:[
  {canonical:'test/cheap',name:'Cheap',offers:[offer('managed',0.01)]},
  {canonical:'test/writer',name:'Writer',offers:[offer('managed',3)]},
  {canonical:'test/mine',name:'Mine',offers:[offer('managed',1)]},
 ]})};
 const registry={...h.registry,listProviders:async()=>[{key:'managed',status:'active',provider_access:'AUTHORIZED_WHOLESALE',metadata:{}}]};
 let prefs=null;
 const store=createChoices({db:h.db,registry,catalog,ratings:async()=>[],preferences:{get:async()=>prefs},
  categoryModel:async(category)=>category==='writing'?{model:'test/writer',elo:1700,games:40}:null});
 const person='usr_01ARZ3NDEKTSV4RRFFQ69G5FAX', name='wiki.article.write';
 const fresh=await store.get(name,{subject:person});
 assert.deepEqual([fresh.why,fresh.recommended.model],['category','test/writer']);
 await store.save(person,name,c('test/mine'));
 const saved=await store.get(name,{subject:person});
 assert.deepEqual([saved.why,saved.choice.model,saved.recommended.model],['saved','test/mine','test/writer'],'Recommended stays on the writing model, not the cheapest');
 assert.deepEqual(saved.options.openvibe.map(o=>o.model).sort(),['test/cheap','test/mine','test/writer'],'the cheapest model is on the sheet, so the check above means something');
 assert.deepEqual([saved.picked.model,saved.recommended_pick.model,saved.catalog_estimate],['test/mine','test/writer',null],'the configured recommendation and no estimate for a concrete pick');
 const other='usr_01ARZ3NDEKTSV4RRFFQ69G5FAY';
 prefs={defaults:{text:'test/mine'}};
 const kind=await store.get(name,{subject:other});
 assert.deepEqual([kind.why,kind.recommended.model,kind.recommended_pick.model],['kind','test/writer','test/writer']);
});
t.test('an image task recommends the owner image model it runs on, before and after a personal choice', async () => {
 const offer=(provider,price)=>({provider,access:'AUTHORIZED_WHOLESALE',price_per_image_usd:price});
 const catalog={models:async()=>({models:[
  {canonical:'test/cheap-img',name:'Cheap image',offers:[offer('managed',0.01)]},
  {canonical:'test/painter',name:'Painter',offers:[offer('managed',2)]},
 ]})};
 const registry={...h.registry,listProviders:async()=>[{key:'managed',status:'active',provider_access:'AUTHORIZED_WHOLESALE',metadata:{}}]};
 const store=createChoices({db:h.db,registry,catalog,ratings:async()=>[],preferences:{get:async()=>null}});
 const name='blog.post.cover', person='usr_01ARZ3NDEKTSV4RRFFQ69G5FAZ';
 await store.putDefaults({defaults:[{task:name,value:{signed_out:c('openvibe/auto'),signed_in:c('openvibe/auto'),fallbacks:[],image_model:c('test/painter'),search_engines:[],max_cost_usd:null}}]},'usr_admin');
 const fresh=await store.get(name,{subject:person});
 assert.deepEqual([fresh.why,fresh.choice.model,fresh.recommended.model],['owner','test/painter','test/painter'],'Recommended is the model the task runs on');
 const out=await store.get(name);
 assert.deepEqual([out.choice.model,out.recommended.model],['test/painter','test/painter'],'signed out too');
 await store.save(person,name,c('test/cheap-img'));
 const saved=await store.get(name,{subject:person});
 assert.deepEqual([saved.why,saved.choice.model,saved.recommended.model],['saved','test/cheap-img','test/painter']);
 assert.deepEqual([saved.recommended_pick.model,saved.options.openvibe.map(o=>o.price_estimate_usd).sort()],['test/painter',[0.01,2]],'priced per picture, the cheap image is listed');
});
t.test('a search task keeps recommending the network engine after a personal choice', async () => {
 let prefs=null;
 const store=createChoices({db:h.db,registry:h.registry,ratings:async()=>[],preferences:{get:async()=>prefs}});
 const person='usr_01ARZ3NDEKTSV4RRFFQ69G5FB0';
 const fresh=await store.get('search.web',{subject:person});
 assert.deepEqual([fresh.why,fresh.recommended.model],['builtin','search/wikipedia']);
 await store.save(person,'search.web',c('search/openverse'));
 const saved=await store.get('search.web',{subject:person});
 assert.deepEqual([saved.why,saved.choice.model,saved.recommended.model],['saved','search/openverse','search/wikipedia'],'Recommended is not the person’s own pick');
 assert.deepEqual([saved.picked.model,saved.recommended_pick.model,saved.catalog_estimate],['search/openverse','search/wikipedia',null]);
 prefs={defaults:{search:'search/commons'}};
 const kind=await store.get('search.web',{subject:'usr_01ARZ3NDEKTSV4RRFFQ69G5FB1'});
 assert.deepEqual([kind.why,kind.choice.model,kind.recommended.model],['kind','search/commons','search/wikipedia']);
});

t.test('finish',async()=>h.stop());
t.run();

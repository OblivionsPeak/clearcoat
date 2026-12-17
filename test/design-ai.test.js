import test from 'node:test';
import assert from 'node:assert/strict';
globalThis.document={createElement:()=>({})};
const {buildAI,generate}=await import('../js/design-ai.js');
const plan={name:'Nova',base:'#1f3322',finish:'glaze',layers:
  ['sweep','polygon','chevrons','rays'].map(kind=>({kind,color:kind==='polygon'?'#00aaf0':'#fdb324',name:kind,finish:'metallic',
    points:kind==='polygon'?[100,100,430,45,900,200,500,245]:[100,50,900,300,12,240,30,150]}))};
const params={source:'browser',model:'qwen2.5:3b',brief:'Solar',layout:'p217',progress:()=>{}};
test('prompt designs use model coordinates and strictly bounded fills',()=>{
  const d=buildAI(plan,'p217');
  assert.equal(d.layers.length,4);
  assert.notEqual(d.layers[0].artwork.path,buildAI(plan,'sheet').layers[0].artwork.path);
  for (const invalid of [{base:'url(x)'},{layers:[]},{finish:'anything'},
    {layers:[...plan.layers,{...plan.layers[0],points:Array(8).fill(99999)}]}]){
    assert.throws(()=>buildAI({...plan,...invalid},'p217'));
  }
});
test('browser adapter retries invalid geometry and frees the session',async()=>{
  let calls=0,closed=false;
  globalThis.LanguageModel={availability:async()=>'available',create:async()=>({
    prompt:async()=>++calls===1?'{}':JSON.stringify(plan),destroy(){closed=true;}
  })};
  const result=await generate(params);
  assert.equal(result.design.layers.length,4);
  assert.equal(calls,2);assert.ok(closed);
  delete globalThis.LanguageModel;
  await assert.rejects(generate(params),/unavailable/);
});
test('Ollama adapter uses loopback and unloads the model',async t=>{
  t.mock.method(globalThis,'fetch',async (url,options)=>{
    assert.equal(url,'http://127.0.0.1:11434/api/generate');
    const body=JSON.parse(options.body);
    assert.equal(body.keep_alive,0);
    assert.ok(body.format.properties.layers);
    return {ok:true,json:async()=>({response:JSON.stringify(plan)})};
  });
  await generate({...params,source:'ollama'});
  await assert.rejects(generate({...params,source:'ollama',model:'model:cloud'}));
});
test('foil adds two independently editable borders and empty motifs drop out',()=>{
  const parts={...plan,layers:[...plan.layers,{...plan.layers[0],points:Array(8).fill(0)}]};
  const userPlan=JSON.stringify(parts);
  const design=buildAI(parts,'p217',true);
  assert.equal(design.layers.length,6);
  assert.equal(design.layers[0].material,'metallic');
  assert.ok(design.layers[0].rh>design.layers[2].rh);
  assert.equal(JSON.stringify(parts),userPlan);
});
test('model-driven coverage and geometry lock survive a palette revision',async()=>{
  const {recolor}=await import('../js/design-ai.js');
  const original={...plan,lead:{ink:'#eeeefe',accent:'#ae5544',finish:'glaze',tail:95,nose:8,width:75,bend:46}};
  const edited=recolor(original,{...plan,base:'#123456',lead:{...original.lead,bend:0,ink:'#00ddfe'},layers:[]});
  const a=buildAI(original,'p217',true),b=buildAI(edited,'p217',true);
  assert.ok(a.layers.some(l=>l.rw===2048 && l.name==='Body sweep'));
  assert.deepEqual(a.layers.map(l=>l.artwork.path),b.layers.map(l=>l.artwork.path));
  assert.equal(b.layers.find(l=>l.name==='Body sweep').color,'#00ddfe');
});

test('star rows are editable, mirrored and keep their aspect ratio on the P217',()=>{
  const stars={kind:'stars',name:'Stars',color:'#ffffff',finish:'gloss',points:[200,100,500,300,3,0,0,0]};
  const design=buildAI({...plan,layers:[...plan.layers,stars]},'p217');
  const row=design.layers.at(-1);
  assert.equal(row.name,'Stars');
  assert.equal(row.shape,'artwork');
  assert.equal(row.artwork.path.split('M').length-1,6);
  assert.equal(row.artwork.path.split('L').length-1,54);
  assert.equal(row.ry*2+row.rh,2048);
  assert.notEqual(row.artwork.path,buildAI({...plan,layers:[...plan.layers,stars]},'sheet').layers.at(-1).artwork.path);
});

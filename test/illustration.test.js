import test from 'node:test';
import assert from 'node:assert/strict';
globalThis.document={createElement:()=>({})};
globalThis.Image=class {set src(s){queueMicrotask(()=>this.onload());}};
const {workflow,illustrationDesign,releaseGPU,sections}=await import('../js/illustration.js');
const {serializeDoc,deserializeDoc,createDoc}=await import('../js/engine.js');

test('built-in SDXL graph renders transient images at the requested aspect',()=>{
  const wf=workflow('lava',true,42,'foo.safetensors');
  assert.equal(wf[1].inputs.ckpt_name,'foo.safetensors');
  assert.equal(wf[4].inputs.width,1344);
  assert.equal(wf[5].inputs.seed,42);
  assert.equal(wf[7].class_type,'PreviewImage');
});
test('artwork stays in separate mirrored pairs through project save',async()=>{
  const images=sections.map((s,i)=>({img:{width:s.w,height:s.h},src:'data:image/png;base64,test'+i}));
  const d=illustrationDesign(images,'p217');
  assert.equal(d.layers.length,8);
  const doc=await deserializeDoc(JSON.parse(JSON.stringify(serializeDoc({...createDoc(),...d}))));
  assert.equal(doc.layers.length,8);
  for(let i=0;i<8;i+=2){
    const [a,b]=doc.layers.slice(i,i+2);
    assert.notEqual(a.id,b.id);
    assert.equal(a.src,b.src);
    assert.equal(a.y+b.y,2048);
    assert.equal(b.flipV,true);
    assert.equal(a.material,sections[i/2].material);
  }
  assert.equal(illustrationDesign([images[0]],'sheet').layers[0].rotation,-90);
});
test('GPU cleanup waits for an idle queue and never interrupts jobs',async t=>{
  const calls=[];
  let busy=true;
  t.mock.method(globalThis,'fetch',async(url,opts)=>{
    calls.push({url,opts});
    return {ok:true,json:()=>({queue_running:busy?[1]:[],queue_pending:[]})};
  });
  assert.equal(await releaseGPU(),false);
  assert.equal(calls.length,1);
  busy=false;
  assert.equal(await releaseGPU(),true);
  assert.ok(calls[2].url.endsWith('/free'));
  assert.deepEqual(JSON.parse(calls[2].opts.body),{unload_models:true,free_memory:true});
});

test('feedback keeps proper names and steers the image model without scenery labels',async t=>{
  const {planIllustration,preserveNames}=await import('../js/illustration.js');
  const brief='Generate a Dungeon Crawler Carl inspired livery for me that focuses on Prepotente';
  assert.equal(preserveNames('A red car',brief),'A red car');
  assert.equal(preserveNames('dungeon crawler car',brief),'dungeon crawler Carl');
  t.mock.method(globalThis,'fetch',async(url,opts)=>{
    const body=JSON.parse(opts.body);
    assert.equal(body.keep_alive,0);
    assert.deepEqual(body.format.required,['scene1','scene2','scene3','scene4']);
    assert.ok(body.prompt.includes('green flames'));
    assert.ok(body.prompt.includes('prior scene'));
    const scenes=Object.fromEntries(body.format.required.map(key=>[key,'Dungeon Crawler Car with magic']));
    return {ok:true,json:async()=>({response:JSON.stringify(scenes)})};
  });
  const prompts=await planIllustration(brief,'qwen2.5:3b',undefined,{feedback:'green flames',previous:['prior scene']});
  for(const scene of prompts){
    assert.match(scene,/goat/);
    assert.match(scene,/Dungeon Crawler Carl/);
  }
  const graph=workflow(prompts[0],true,42,'test','ocean, reef');
  assert.match(graph[3].inputs.text,/ocean, reef/);
  assert.doesNotMatch(graph[2].inputs.text,/ocean, reef/);
});

test('graphic planning shares ink and motif instructions across four sections',async t=>{
  const {planIllustration,graphicSections}=await import('../js/illustration.js');
  const inks={baseInk:'navy',stripeInk:'scarlet',trimInk:'white',emblem:'star',pattern:'digital camouflage',stripeStyle:'angular'};
  t.mock.method(globalThis,'fetch',async(url,opts)=>{
    const body=JSON.parse(opts.body);
    assert.deepEqual(body.format.required,Object.keys(inks));
    assert.ok(body.prompt.includes('fine chevrons'));
    assert.equal(body.keep_alive,0);
    return {ok:true,json:async()=>({response:JSON.stringify(inks)})};
  });
  const prompts=await planIllustration('US Army','qwen2.5:3b',undefined,{graphic:true,feedback:'fine chevrons'});
  assert.equal(prompts.length,4);
  assert.ok(prompts.every(s=>s.includes('navy, scarlet, white')));
  assert.match(prompts[3],/star/);
  assert.throws(()=>graphicSections({...inks,emblem:''}));
  const graphic=workflow(prompts[0],false,1,'model','ocean',true);
  assert.match(graphic[2].inputs.text,/flat vector/);
  assert.match(graphic[3].inputs.text,/ocean, scenery/);
  const mural=workflow('volcano',true,2,'model');
  assert.match(mural[2].inputs.text,/fine art mural/);
  assert.doesNotMatch(mural[3].inputs.text,/scenery/);
});

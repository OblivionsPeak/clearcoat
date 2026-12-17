import test from 'node:test';
import assert from 'node:assert/strict';
import {readRecipe,weight,validateView,matchesArt,inspectView} from '../js/seams.js';
globalThis.document={createElement:()=>({})};
const {sections,illustrationDesign}=await import('../js/illustration.js');

test('recipe round trip excludes screenshots and validates boundaries',()=>{
  const r={format:'clearcoat-p217-illustrated/1',zones:['coast'],protect:[[1,2048]],strength:55};
  assert.deepEqual(readRecipe({...r,images:['private']}),r);
  for(const changes of [{zones:['constructor']},{zones:[]},{strength:101},{protect:[[1,-1]]},{format:'other'}]){
    assert.throws(()=>readRecipe({...r,...changes}));
  }
});

test('only original P217 artwork pairs qualify',()=>{
  const images=sections.map(s=>({img:{width:s.w,height:s.h},src:'test'}));
  const {layers}=illustrationDesign(images,'p217');
  assert.ok(matchesArt(layers,sections));
  assert.ok(!matchesArt(layers.slice(0,6),sections));
  assert.ok(!matchesArt(illustrationDesign(images,'other').layers,sections));
  layers[3].x++;
  assert.ok(!matchesArt(layers,sections));
});

test('repair cannot cover opaque areas, fin subject or nose outside the center strip',()=>{
  assert.equal(weight('rear',128,700,1024),0);
  assert.ok(weight('rear',128,700,1600)>.99);
  for(const a of [0,24,231,255])assert.equal(weight('coast',a,1234,1678),0);
  assert.equal(weight('center',255,1300,1024),0);
  assert.equal(weight('center',255,1800,1054),0);
  assert.ok(weight('center',255,1800,1024)>.9);
});

test('exclude unsupported camera angles and uninformative replies',()=>{
  const result={angle:'front',zone:'fin',evidence:'An orange edge breaks into black.'};
  assert.equal(validateView(result).zone,'none');
  assert.equal(validateView({...result,angle:'side'}).zone,'fin');
  assert.equal(validateView({...result,angle:'side',evidence:'fin'}).zone,'none');
});

test('only loopback Ollama receives the view, unload after inspection',async t=>{
  t.mock.method(globalThis,'fetch',async(url,opts)=>{
    assert.equal(url,'http://127.0.0.1:11434/api/generate');
    assert.equal(opts.redirect,'error');
    assert.equal(JSON.parse(opts.body).keep_alive,0);
    return {ok:true,json:async()=>({response:'{"zone":"none","angle":"front"}'})};
  });
  assert.equal((await inspectView('test')).zone,'none');
});

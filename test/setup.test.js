import test from 'node:test';
import assert from 'node:assert/strict';
import {inspectSetup,deviceInfo} from '../js/setup.js';
globalThis.document={createElement:()=>({})};
const {PEARL_PRESETS,defaultParams,createDoc,serializeDoc,deserializeDoc,resolveParams}=await import('../js/engine.js');

test('vision requires the installed local vision model and ignores cloud tags',async t=>{
  const models=[{name:'qwen2.5:3b'},{name:'other:cloud'},{name:'remote',remote_host:'example'}];
  t.mock.method(globalThis,'fetch',async(url,opts)=>{
    assert.equal(url,'http://127.0.0.1:11434/api/tags');
    assert.equal(opts.redirect,'error');
    assert.equal(opts.cache,'no-store');
    return {ok:true,json:async()=>({models})};
  });
  assert.deepEqual((await inspectSetup('plan')).models,['qwen2.5:3b']);
  assert.deepEqual((await inspectSetup('vision')).models,[]);
  models.push({name:'qwen2.5vl:3b'});
  assert.deepEqual((await inspectSetup('vision')).models,['qwen2.5vl:3b']);
});

test('ComfyUI lists checkpoints and device memory without submitting jobs',async t=>{
  const devices=[{type:'cuda',name:'GPU',vram_free:2**30,vram_total:2**32}];
  const names=['custom/model.safetensors'];
  t.mock.method(globalThis,'fetch',async(url,opts)=>{
    assert.equal(opts.method,undefined);
    assert.ok(url.startsWith('http://127.0.0.1:8188/'));
    return {ok:true,json:async()=>url.endsWith('system_stats')?{devices}:
      {CheckpointLoaderSimple:{input:{required:{ckpt_name:[names]}}}}};
  });
  const result=await inspectSetup('art');
  assert.match(result.info,/1.0 of 4.0 GiB/);
  assert.deepEqual(result.models,names);
  names.length=0;
  assert.deepEqual((await inspectSetup('art')).models,[]);
  assert.match(deviceInfo([{type:'cpu'}]),/No GPU/);
});

test('a failed service check does not report success',async t=>{
  t.mock.method(globalThis,'fetch',async()=>({ok:false}));
  await assert.rejects(inspectSetup('art'));
  await assert.rejects(inspectSetup('plan'));
});

test('Pearl keeps legacy defaults and saves alternate spec values without changing tint',async()=>{
  assert.deepEqual(defaultParams('pearl'),{met:190,rough:60,clear:255});
  assert.deepEqual(PEARL_PRESETS.classic,defaultParams('pearl'));
  for(const preset of [PEARL_PRESETS.deep,PEARL_PRESETS.soft]){
    const doc=createDoc();
    doc.baseMaterial='pearl';
    doc.baseMatParams={tint:'#553399',tintAmt:12,...preset};
    const restored=await deserializeDoc(serializeDoc(doc));
    assert.deepEqual(resolveParams(restored.baseMaterial,restored.baseMatParams),doc.baseMatParams);
    assert.ok(preset.clear<255);
    assert.equal(restored.baseColor,doc.baseColor);
  }
});

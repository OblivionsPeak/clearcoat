import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {parseEntry,validateIndex} from '../js/community.js';
import {mirrorPointKind} from '../js/regions.js';

const read=file=>readFileSync(new URL('../'+file,import.meta.url),'utf8');
const catalog=validateIndex(JSON.parse(read('maps/index.json')));

test('shipped catalog matches its payloads and offline shell',()=>{
  const sw=read('sw.js');
  assert.ok(sw.includes('./maps/index.json'));
  for(const meta of catalog){
    const entry=parseEntry(JSON.parse(read('maps/'+meta.file)));
    assert.equal(entry.kind,meta.kind);
    assert.equal(entry.car,meta.car);
    assert.ok(sw.includes('./maps/'+meta.file));
    assert.deepEqual(parseEntry(JSON.parse(JSON.stringify(entry.data))),entry);
  }
});

test('Livery Kit pairs preserve axes and round-trip points for all six cars',()=>{
  const maps=catalog.filter(e=>e.source==='Livery Kit');
  assert.ok(maps.length>=6);
  for(const meta of maps){
    const {regions}=parseEntry(JSON.parse(read('maps/'+meta.file))).data;
    for(const a of regions.filter(r=>r.mirror)){
      const b=regions.find(r=>r.id===a.mirror);
      assert.equal(b.mirror,a.id);
      assert.equal(b.mirrorKind,'flipV');
      assert.equal(b.x,a.x);
      assert.equal(b.h,a.h);
      assert.equal(b.w,a.w);
      const x=a.x+a.w/3,y=a.y+a.h/4;
      const p=mirrorPointKind(a,b,x,y,a.mirrorKind);
      const q=mirrorPointKind(b,a,p.x,p.y,b.mirrorKind);
      assert.ok(Math.abs(q.x-x)<.001&&Math.abs(q.y-y)<.001);
    }
  }
});

const region={id:'deck',x:10,y:30,w:200,h:150};
const tag={id:0,quad:[[1,1],[8,1],[8,8],[1,8]],uv:[100,500],panel:'deck',art:'private'};
const view={width:20,height:20,tags:[tag],screenshot:'private'};
const sample={format:'clearcoat-measurements/1',size:2048,car:'Test',regions:[region],views:[view],layers:['private']};

test('view imports reconstruct marker centers and remove unrelated fields',()=>{
  const {data}=parseEntry(sample);
  assert.deepEqual(data.views[0].tags[0].uv,[32,32]);
  assert.equal(data.views[0].tags[0].panel,'deck');
  assert.ok(!JSON.stringify(data).includes('private'));
  assert.equal(parseEntry({...sample,format:'clearcoat-regions/1'}).kind,'map');
});

test('catalog paths and invalid calibration data fail closed',()=>{
  for(const file of ['../private.json','https://example.org/file.json','file.json?token=x']){
    assert.throws(()=>validateIndex([{...catalog[0],file}]));
  }
  assert.throws(()=>validateIndex([catalog[0],catalog[0]]));
  for(const fields of [{size:512},{regions:[{...region,x:2047}]},{views:[{...view,tags:[tag,tag]}]},
    {views:[{...view,width:4}]},{regions:[{...region,mirror:'missing'}]},{format:'project'}]){
    assert.throws(()=>parseEntry({...sample,...fields}));
  }
});

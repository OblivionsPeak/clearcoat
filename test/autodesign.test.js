import test from 'node:test';
import assert from 'node:assert/strict';
globalThis.document = {createElement:()=>({})};
const {composeDesign,collections} = await import('../js/autodesign.js');
const {createDoc,serializeDoc,deserializeDoc} = await import('../js/engine.js');
for (const [i,collection] of collections.entries()) {
  for (const layout of ['p217','sheet']) test(collection.name+' / '+layout,async()=>{
    const build = seed => composeDesign(i,seed,collection.colors,layout);
    const design = build(103);
    const paths = d => d.layers.map(l=>l.artwork.path);
    assert.deepEqual(paths(design),paths(build(103)));
    assert.notDeepEqual(paths(design),paths(build(104)));
    assert.ok(design.layers.length>=6);
    for(const l of design.layers){
      assert.equal(l.type,'fill');
      assert.ok(l.rw>0 && l.rh>0);
      assert.doesNotMatch(l.artwork.path,/NaN|Infinity/);
    }
    design.layers[1].color='#112233';
    design.layers[1].material='pearl';
    design.layers[1].rx+=24;
    const saved=JSON.parse(JSON.stringify(serializeDoc({...createDoc(),...design})));
    const restored=await deserializeDoc(saved);
    assert.deepEqual(paths(restored),paths(design));
    assert.equal(restored.layers[1].color,'#112233');
    assert.equal(restored.layers[1].material,'pearl');
    assert.equal(restored.layers[1].rx,design.layers[1].rx);
    assert.deepEqual(restored.layers[1].artwork.box,design.layers[1].artwork.box);
  });
}

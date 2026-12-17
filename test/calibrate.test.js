import test from 'node:test';
import assert from 'node:assert/strict';
import {panels,scan,drawGrid,center} from '../js/calibrate.js';
function bitmap(width,height) {
  return {width,height,data:new Uint8ClampedArray(width*height*4)};
}
function grid(){
  const img=bitmap(2048,2048);
  drawGrid({fillRect(x,y,w,h) {
    const c=this.fillStyle==='white'?[255,255,255]:this.fillStyle==='#ff00cf'?[255,0,207]:[0,0,0];
    for(let v=y;v<y+h;v++) for(let u=x;u<x+w;u++) img.data.set(c,4*(v*img.width+u));
  }});
  return img;
}
test('all addresses survive generated grid round trip',()=>{
  const tags=scan(grid());
  assert.equal(tags.length,1024);
  assert.deepEqual(center(1023),[2016,2016]);
});
test('dim, rotated, mirrored and reduced tags preserve address and orientation',()=>{
  const src=grid();
  for(const sign of [-1,1]) for(let r=0;r<4;r++){
    const dst=bitmap(40,40);
    for(let i=0;i<32;i++) for(let j=0;j<32;j++){
      let x=sign===1?i:31-i,y=j;
      for(let k=0;k<r;k++) [x,y]=[31-y,x];
      const p=4*((j*2+128)*2048+64+i*2);
      for(let k=0;k<3;k++) dst.data[4*((y+4)*40+x+4)+k]=20+.44*src.data[p+k];
    }
    const tags=scan(dst);
    assert.equal(tags.length,1);
    assert.equal(tags[0].id,65);
    const [a,b]=tags[0].quad;
    const expected=[[1,0],[0,1],[-1,0],[0,-1]][r];
    assert.ok((b[0]-a[0])*expected[0]*sign+(b[1]-a[1])*expected[1]*sign>24);
  }
});
test('mask finds mirrored panels, ignores small fragments and blank fields',()=>{
  const m=bitmap(256,256);
  for(const t of [10,216]) for(let y=t;y<t+30;y++) for(let x=10;x<100;x++) m.data[4*(y*256+x)]=255;
  m.data[0]=255;
  const result=panels(m);
  assert.equal(result.regions.length,2);
  assert.equal(result.pairs.length,1);
  assert.equal(result.at(140,100).mirror,result.at(140,1900).id);
  assert.equal(result.at(100,1000),undefined);
  m.data.fill(255);
  assert.equal(panels(m).regions.length,0);
});
test('wireframe separates disconnected shells and fills enclosed cells',async()=>{
  const {wirePanels}=await import('../js/calibrate.js');
  const m=bitmap(256,256);
  m.data.fill(255);
  for(const t of [10,216]) for(let y=0;y<30;y++) for(let x=0;x<90;x++){
    if(y===0||y===29||x===0||x===89) m.data[4*((t+y)*256+x+10)]=0;
  }
  const result=wirePanels(m);
  assert.equal(result.pairs.length,1);
  assert.equal(result.at(140,130).mirror,result.at(140,1900).id);
});

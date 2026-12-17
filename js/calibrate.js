// A 32 x 32 grid of indexed tags. Each tag spans 56 sheet pixels.
// A magenta rim locates it. The inner binary pattern identifies its
// position and orientation even on a rotated or mirrored panel.
import { detectMirrorAxis, pairTwins } from './zones.js';
const N=2048, STEP=64;
export function center(id) { return [32+STEP*(id%32),32+STEP*Math.floor(id/32)]; }

export function panels(mask) {
  const {width:w,height:h,data}=mask;
  const labels=new Uint32Array(w*h), queue=new Uint32Array(w*h);
  const pieces=[];
  let label=0;
  for(let i=0;i<w*h;i++) {
    if(labels[i] || data[4*i]<128) continue;
    labels[i]=++label;
    let n=1,x0=w,y0=h,x1=0,y1=0;
    queue[0]=i;
    function add(p) {
      if(!labels[p] && data[p*4]>=128) { labels[p]=label; queue[n++]=p; }
    }
    for(let k=0;k<n;k++){
      const p=queue[k],x=p%w,y=Math.floor(p/w);
      x0=Math.min(x0,x); y0=Math.min(y0,y); x1=Math.max(x1,x); y1=Math.max(y1,y);
      if(x) add(p-1);
      if(x<w-1) add(p+1);
      if(y) add(p-w);
      if(y<h-1) add(p+w);
    }
    const area=n*N*N/(w*h);
    if(area>=3200 && area<N*N*.92) pieces.push({label,area,x:x0*N/w,y:y0*N/h,w:(x1+1-x0)*N/w,h:(y1+1-y0)*N/h});
  }
  const regions=pieces.sort((a,b)=>b.area-a.area).slice(0,80);
  const axis=detectMirrorAxis(regions);
  const pairs=pairTwins(regions,axis).filter(([i,j])=>Math.min(regions[i].area,regions[j].area)>.85*Math.max(regions[i].area,regions[j].area));
  regions.forEach((r,i)=>{r.id='uv_'+r.label; r.name='Panel '+(i+1);});
  for(const [i,j] of pairs) for(const [a,b] of [[i,j],[j,i]]) {
    regions[a].mirror=regions[b].id;
    regions[a].mirrorKind='flipV';
  }
  const at=(x,y)=>regions.find(r=>r.label===labels[Math.floor(y*h/N)*w+Math.floor(x*w/N)]);
  return {regions,at,axis,pairs};
}

// Ten address bits plus a deterministic 26-bit check sequence.
export function bits(id) {
  let h=Math.imul(id+1,0x9e3779b1);
  const out=[];
  for(let i=0;i<36;i++){
    h^=h<<13; h^=h>>>17; h^=h<<5;
    out.push(i<10 ? (id>>>i)&1 : h&1);
  }
  return out;
}

export function drawGrid(ctx) {
  ctx.fillStyle='#0a4552'; ctx.fillRect(0,0,N,N);
  for(let id=0;id<1024;id++){
    const [x,y]=center(id);
    ctx.fillStyle='#ff00cf'; ctx.fillRect(x-28,y-28,56,56);
    bits(id).forEach((v,i)=>{
      ctx.fillStyle=v?'white':'black';
      ctx.fillRect(x-21+(i%6)*7,y-21+Math.floor(i/6)*7,7,7);
    });
  }
}

function decode(corners, image) {
  const {width,height,data}=image;
  // Test all eight rotations/reflections. Bilinear sampling tolerates
  // moderate foreshortening without inventing points across panel seams.
  const samples=[];
  for(let i=0;i<36;i++){
    const u=(i%6+1.5)/8,v=(Math.floor(i/6)+1.5)/8;
    const weights=[(1-u)*(1-v),u*(1-v),u*v,(1-u)*v];
    const xy=[0,1].map(k=>Math.floor(corners.reduce((s,p,j)=>s+p[k]*weights[j],0)));
    if(xy[0]<0||xy[0]>=width||xy[1]<0||xy[1]>=height) return;
    samples.push(data[4*(xy[1]*width+xy[0])+1]);
  }
  const low=Math.min(...samples), high=Math.max(...samples);
  if(high-low<48) return;
  const binary=samples.map(n=>Number(n>(low+high)/2));
  for(const dir of [1,-1]) for(let rot=0;rot<4;rot++){
    const read=binary.map((_,i)=>{
      let x=i%6,y=Math.floor(i/6);
      if(dir<0) [x,y]=[y,x];
      for(let j=0;j<rot;j++) [x,y]=[5-y,x];
      return binary[y*6+x];
    });
    const id=read.slice(0,10).reduce((s,b,i)=>s+(b<<i),0);
    if(bits(id).every((b,i)=>b===read[i])) {
      return {id,quad:[0,1,2,3].map(i=>corners[(rot+dir*i+4)%4])};
    }
  }
}

export function scan(image) {
  const {width:w,height:h,data}=image;
  const rim=new Uint8Array(w*h), found=new Map();
  for(let p=0;p<rim.length;p++){
    const i=p*4,g=data[i+1];
    if(data[i]>g*1.35+28 && data[i+2]>g*1.25+20) rim[p]=1;
  }
  for(let p=0;p<rim.length;p++){
    if(!rim[p]) continue;
    const q=[p];rim[p]=0;
    for(let i=0;i<q.length;i++){
      const t=q[i];
      for(const u of [t-1,t+1,t-w,t+w]){
        if(rim[u] && Math.abs(u%w-t%w)<=1){ rim[u]=0; q.push(u); }
      }
    }
    if(q.length<34 || q.length>250000) continue;
    const xy=t=>[t%w+.5,Math.floor(t/w)+.5];
    function extreme(score) {
      let best=-Infinity,point;
      for(const t of q) {
        const pt=xy(t), s=score(...pt);
        if(s>best) {point=pt;best=s;}
      }
      return point;
    }
    const far=([a,b])=>extreme((x,y)=>(x-a)**2+(y-b)**2);
    const a=far(xy(p)), c=far(a);
    const cross=(x,y)=>(x-a[0])*(c[1]-a[1])-(y-a[1])*(c[0]-a[0]);
    const b=extreme(cross), d=extreme((x,y)=>-cross(x,y));
    if(cross(...b)<175||cross(...d)>-175) continue;
    const tag=decode([a,b,c,d],image);
    if(tag) found.set(tag.id,tag);
  }
  return [...found.values()];
}

// The mask can join separate islands with broad bleed margins. Bridge
// one-pixel breaks in dark wire lines, then fill enclosed mesh cells.
export function wirePanels(image) {
  const {width:w,height:h,data}=image;
  const ink=new Uint8Array(w*h);
  const filled=new Uint8ClampedArray(w*h*4);
  for(let p=0;p<ink.length;p++) {
    if(data[p*4+3]>0 && Math.min(data[p*4],data[p*4+1],data[p*4+2])<255) ink[p]=1;
  }
  for(let p=0;p<ink.length;p++) {
    if(ink[p]||ink[p-w]||ink[p+w]||(p%w&&ink[p-1])||(p%w<w-1&&ink[p+1])) filled[p*4]=255;
  }
  // Discard the exterior, starting at every free boundary pixel.
  const queue=new Uint32Array(w*h);
  let tail=0;
  function visit(p){ if(!filled[4*p]) {filled[4*p]=1;queue[tail++]=p;} }
  for(let x=0;x<w;x++){visit(x);visit((h-1)*w+x);}
  for(let y=0;y<h;y++){visit(y*w);visit(y*w+w-1);}
  for(let k=0;k<tail;k++){
    const p=queue[k];
    if(p>=w)visit(p-w);
    if(p<w*(h-1))visit(p+w);
    if(p%w)visit(p-1);
    if(p%w<w-1)visit(p+1);
  }
  for(let p=0;p<ink.length;p++) if(!filled[p*4]) filled[p*4]=255;
  return panels({width:w,height:h,data:filled});
}

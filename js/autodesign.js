// Draw in sheet coordinates, from the centreline out to the right flank.
// Each ink pass is a regular fill. Paths travel with the project, so later
// changes to recipes cannot alter a saved design.
import { createFillLayer, mixHex, SIZE } from './engine.js';

export const collections = [
  { name: 'Sun court', colors: ['#102351','#087368','#da3937','#efc575'] },
  { name: 'Caldera', colors: ['#092353','#00b9c7','#244b38','#ff5726'] },
  { name: 'Night patrol', colors: ['#121d36','#53623a','#222e23','#e73835'] },
];

export function composeDesign(index, seed, colors = collections[index].colors, layout = 'p217') {
  let state = (Math.imul(seed, 2654435761) ^ 0x89add1) >>> 0;
  const random = () => ((state = (Math.imul(state, 1664525) + 1013904223) >>> 0) / 4294967296);
  const [base, second, third, trim] = colors;
  const layers = [];
  const mid = SIZE / 2;
  // P217 nose points right. The alternative is an abstract longitudinal
  // sheet with a centred spine for cars without a calibrated profile.
  const project = (x, y) => layout === 'p217' ? [x, mid + y] : [mid + y, SIZE - x];
  let parts = [], left, top, right, bottom;
  function polygon(points) {
    for (const side of [1,-1]) {
      const coords = points.map(([x,y]) => {
        const [u,v] = project(x, side*y);
        if (left == null) { left = right = u; top = bottom = v; }
        left = Math.min(left,u); top = Math.min(top,v);
        right = Math.max(right,u); bottom = Math.max(bottom,v);
        return Math.round(u*10)/10 + ' ' + Math.round(v*10)/10;
      });
      parts.push('M' + coords.join('L') + 'Z');
    }
  }
  function ink(name, color, material = 'gloss', end = null) {
    if (!parts.length) return;
    const rw = right-left, rh = bottom-top;
    const layer = Object.assign(createFillLayer(color), {
      name, material, shape: 'artwork', rx:left, ry:top, rw, rh,
      artwork: { path:parts.join(''), box:[left,top,rw,rh] },
    });
    if (end) Object.assign(layer, {fillType:'linear', color2:end, gradAngle:layout === 'p217' ? 0 : -90});
    layers.push(layer);
    parts = []; left = null;
  }
  function strip(a,b,outer,inner,n=48) {
    const xs = Array.from({length:n+1}, (_,i)=>a+(b-a)*i/n);
    polygon([...xs.map(x=>[x,outer(x)]), ...xs.reverse().map(x=>[x,inner(x)])]);
  }
  function line(a,b,curve,width) {
    strip(a,b,x=>curve(x)+width/2,x=>curve(x)-width/2);
  }
  function box(x,y,w,h) { polygon([[x,y],[x+w,y],[x+w,y+h],[x,y+h]]); }
  const pivot = 595 + random()*260;
  const lean = .24 + random()*.46;
  const wave = random()*6.28;
  const boundary = y => pivot + lean*y + 62*Math.sin(y/152+wave);
  const band = (edge,a,b) => {
    const ys = Array.from({length:65},(_,i)=>i*16);
    polygon([...ys.map(y=>[edge(y)+a,y]), ...ys.reverse().map(y=>[edge(y)+b,y])]);
  };
  const width = 74 + random()*48;
  const nose = x => 14 + (2050-x)*width/410;
  const deck = x => 360 + (x-290)*.129 + 14*Math.sin(x/130+wave);
  const fender = x => 310 + 30*Math.sin((x-1450)/205+wave*.35);
  if (index === 0) {
    // A stepped border runs through the shoulders, with a separate
    // tapered inset on the nose and sun rays on the engine cover.
    band(boundary,-1900,0); ink('Jade sweep',second,'glaze',mixHex(second,base,.42));
    for(let y=0;y<900;y+=48) for(let x=0;x<boundary(y)-110;x+=64) {
      polygon([[x,y+20],[x+24,y],[x+48,y+20],[x+24,y+40]]);
    }
    ink('Woven field',mixHex(second,base,.32),'satin');
    for(let i=0;i<22;i++){
      const angle = i*Math.PI/22;
      const ray = (r,a)=>[480+r*Math.cos(a),r*Math.sin(a)];
      polygon([ray(44,angle),ray(238,angle),ray(238,angle+.012)]);
    }
    ink('Solar engraving',trim,'metallic');
    band(boundary,-65,46);
    strip(1390,2050,nose,()=>0);
    ink('Enamel borders',trim,'metallic');
    band(boundary,-59,40);
    strip(1390,2050,x=>nose(x)-6,()=>0);
    line(1440,2010,fender,28);
    ink('Vermilion sash',third,'glaze');
    band(boundary,-42,23);
    strip(1390,2050,x=>nose(x)*.62,()=>0);
    line(280,1430,deck,46);
    ink('Inlaid ribbon',base);
    for(let y=0;y<1000;y+=54){
      polygon([[-33,0],[13,0],[13,40],[-16,40],[-16,19],[1,19],[1,26],[-9,26],[-9,33],[6,33],[6,7],[-26,7],[-26,54],[-33,54]].map(([u,v])=>[boundary(y+v)+u,y+v]));
    }
    for(let x=1415;x<2010;x+=32){
      const h=nose(x)*.49;
      polygon([[x,0],[x-16,h],[x-8,h],[x+9,0]]);
    }
    for(let x=310;x<1410;x+=36){
      const y=deck(x);
      polygon([[x,y],[x+14,y-13],[x+28,y],[x+14,y+13]]);
    }
    line(1440,2010,x=>fender(x)-19,4);
    line(1440,2010,x=>fender(x)+19,4);
    ink('Gilt fretwork',trim,'metallic');
  } else if(index === 1) {
    const shore = y => 1120+100*Math.sin(y/130+wave)+.19*y+17*Math.sin(y/19);
    band(shore,-1600,1250); ink('Lagoon',second,'glaze',base);
    Object.assign(layers.at(-1), {colorMid:second, midPos:.62});
    for(let i=0;i<26;i++){
      const edge=y=>shore(y)+140+i*32+23*Math.sin(y/46+i*.35);
      band(edge,0,1+random()*4);
    }
    ink('Tidal contours',mixHex(second,'#d0fffa',.39),'satin');
    for(let i=0;i<650;i++){
      const y=random()*900, x=shore(y)+78+random()**3*95;
      box(x,y,1+random()*7,2+random()*10);
    }
    band(shore,34,83); ink('Sea foam','#e5f8ea','gloss');
    band(shore,-94,40); ink('Sandbar','#ebc58a','satin');
    band(shore,-1350,-74); ink('Rainforest',base,'gloss',third);
    for(let i=0;i<265;i++){
      const y=random()*920,x=shore(y)-125-random()*440;
      if(i===150) ink('Deep foliage',mixHex(third,'#051b15',.48),'satin');
      const angle=random()*6.28;
      for(let j=0;j<7;j++){
        const a=angle+j*.898,r=18+random()*42;
        const leaf=(u,v)=>[x+r*(u*Math.cos(a)-v*Math.sin(a)),y+r*(u*Math.sin(a)+v*Math.cos(a))];
        polygon([leaf(0,0),leaf(.44,-.12),leaf(1,.22),leaf(.42,.1)]);
      }
    }
    ink('Palm canopy',mixHex(third,'#b1cd42',.32),'satin');
    const ridge=y=>Math.min(pivot,700)-78+104*Math.sin(y/104+wave)+28*Math.sin(y/17);
    band(ridge,-1200,0); ink('Basalt','#101421','satin','#402232');
    // A backlit crater on the fin. Layer the slopes, glow and branching flows.
    for (let i=0;i<3;i++) {
      const r = 154-i*34;
      polygon(Array.from({length:48},(_,j)=>[510+r*Math.cos(j*Math.PI/24),142+r*.84*Math.sin(j*Math.PI/24)]));
      ink('Afterglow '+(3-i),mixHex('#722631',trim,i*.33),'gloss');
    }
    polygon([[214,312],[402,175],[480,81],[535,81],[569,143],[815,312]]);
    ink('Volcanic ridge','#201627','satin','#0c1822');
    for(let i=0;i<18;i++){
      const u=242+i*29;
      polygon([[510,89],[u,303],[u+random()*30,298]]);
    }
    ink('Basalt facets','#372231','satin');
    for(let i=0;i<11;i++){
      const end=300+random()*433;
      let x=480+random()*54;
      for(let j=0;j<15;j++){
        const y=84+14*j, nx=x+(end-x)/(15-j)+random()*19-9;
        polygon([[x,y],[x+12-j*.7,y],[nx+10-j*.6,y+15],[nx,y+15]]);
        x=nx;
      }
    }
    ink('Lava channels',trim,'glaze','#ffab45');
    for(let i=0;i<36;i++){
      let x=random()*500,y=random()*850;
      for(let j=0;j<12;j++){
        const u=x+random()*27,v=y+random()*48-24;
        if(u<ridge(v)) polygon([[x,y],[u,v],[u,v+1],[x,y+4-j*.28]]);
        x=u;y=v;
      }
    }
    polygon([[470,83],[488,75],[538,76],[546,88],[510,91]]);
    ink('Lava fissures',trim,'glaze','#ffae30');
    for(let i=0;i<140;i++) box(442+random()*138,random()*79,1+random()*5,random()*10);
    line(1450,2010,fender,6);
    ink('Embers & spray','#ffe2a2','metallic');
  } else {
    const rear=y=>pivot-160+lean*y*.5;
    const front=y=>1530-.31*y;
    for(const edge of [rear,front]) band(edge,edge===rear?-1200:0,edge===rear?0:1200);
    ink('Patrol panels',second,'satin');
    const unit = 8+Math.floor(random()*7);
    const cells=[[],[],[]];
    // Blend three scales of random fields so pixels cluster without repeating.
    function field(span) {
      const stride=Math.ceil(SIZE/span)+2;
      const grid=Array.from({length:stride*stride},()=>random()*2-1);
      return (x,y)=>{
        const u=x/span, v=y/span, k=Math.floor(v)*stride+Math.floor(u);
        const row=i=>grid[i]+(grid[i+1]-grid[i])*(u%1);
        return row(k)+(row(k+stride)-row(k))*(v%1);
      };
    }
    const broad=field(91), patch=field(37), grain=field(18);
    for(let y=0;y<1024;y+=unit) for(let x=0;x<2048;x+=unit){
      if(x>rear(y)-8 && x<front(y)+8) continue;
      const value = 2*broad(x,y)+1.7*patch(x,y)+grain(x,y)+random()-.5;
      if(value<-.7) cells[0].push([x,y]);
      else if(value>1.6) cells[1].push([x,y]);
      else if(value>.65) cells[2].push([x,y]);
    }
    for(const [i,tiles] of cells.entries()){
      for(const [x,y] of tiles) box(x,y,unit+.25,unit+.25);
      ink(['Shadow pixels','Lichen pixels','Earth pixels'][i],[third,mixHex(second,'#cfc177',.46),mixHex(second,'#603a30',.64)][i],'satin');
    }
    strip(1370,2050,nose,()=>0);
    band(rear,-54,65); band(front,-42,42);
    ink('Midnight spine',base,'glaze');
    band(rear,-29,-7); band(front,0,12);
    line(1540,2030,x=>nose(x)-10,7);
    ink('Identification stripe',trim,'gloss');
    band(rear,2,16); band(front,19,26);
    line(1540,2030,x=>nose(x)-19,3);
    ink('Porcelain edge','#eeeade','gloss');
    for(let x=800;x<1240;x+=18) for(let y=20;y<310;y+=18){
      if(random()<(x-790)/830) box(x,y,16,16);
    }
    ink('Tone-on-tone pixels',mixHex(base,'#ffffff',.07),'satin');
  }
  return {baseColor:base,baseMaterial:'glaze',baseMatParams:null,layers};
}

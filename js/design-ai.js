// The model specifies the geometry. No generated script, HTML, SVG or URLs
// are evaluated. Convert the bounded numeric plan into native vector fills.
import {createFillLayer,mixHex} from './engine.js';
const finishes=['gloss','satin','matte','glaze','pearl','metallic','candy','chrome'];
const string={type:'string'}, finish={type:'string',enum:finishes};
const color={type:'string',pattern:'^#[0-9a-fA-F]{6}$'};
const record=properties=>({type:'object',properties,required:Object.keys(properties),additionalProperties:false});
const percent={type:'integer',minimum:0,maximum:100};
const lead=record({ink:color,accent:color,finish,tail:percent,nose:percent,bend:percent,width:percent});
export const schema=record({name:string,base:color,finish,lead,layers:{type:'array',minItems:4,maxItems:7,
  items:record({name:string,color,finish,kind:{type:'string',enum:['sweep','polygon','chevrons','rays','stars']},
    points:{type:'array',minItems:8,maxItems:8,items:{type:'integer',minimum:0,maximum:1000}}})}});

function requirePlan(value) { if(!value) throw Error('Invalid design geometry or palette. Try a simpler prompt.'); }
function validColor(c) {return typeof c==='string' && /^#[a-f0-9]{6}$/i.test(c);}
export function buildAI(plan, layout, trim=false) {
  requirePlan(plan && validColor(plan.base) && finishes.includes(plan.finish) &&
    Array.isArray(plan.layers) && plan.layers.length>=3 && plan.layers.length<=14);
  const seen=new Set();
  function renderGraphic(item){
    requirePlan(item && validColor(item.color) && finishes.includes(item.finish) &&
      Array.isArray(item.points) && item.points.length===8 && item.points.every(v=>Number.isInteger(v)&&v>=0&&v<=1000));
    const [a,b,c,d,e,f,g,h]=item.points;
    const paths=[];
    if(item.kind==='polygon') paths.push([[a,b],[c,d],[e,f],[g,h]]);
    else if(item.kind==='sweep'){
      const upper=[],lower=[];
      for(let i=0;i<=48;i++){
        const t=i/48,s=1-t,x=a*s+c*t,y=s**3*b+3*s*s*t*e+3*s*t*t*f+t**3*d;
        const width=(g*s+h*t)/2;
        upper.push([x,y+width]); lower.unshift([x,Math.max(0,y-width)]);
      }
      paths.push([...upper,...lower]);
    } else if(item.kind==='stars'){
      // X spans twice as many sheet pixels as Y. Keep the emblems circular.
      const n=Math.max(1,Math.min(16,e));
      const step=(c-a)/n;
      const radius=Math.min(Math.abs(step)*.88,Math.abs(d-b)*.48);
      for(let i=0;i<n;i++){
        const x=a+step*(i+.5), y=(b+d)/2;
        paths.push(Array.from({length:10},(_,j)=>{
          const angle=j*Math.PI/5-Math.PI/2, r=j%2?radius*.405:radius;
          return [x+Math.cos(angle)*r/2,y+Math.sin(angle)*r];
        }));
      }
    } else if(item.kind==='chevrons'||item.kind==='rays'){
      const n=Math.max(3,Math.min(36,e)), step=(c-a)/n;
      for(let i=0;i<n;i++){
        const x=a+step*i, tip=x+(d-b)*.24;
        if(item.kind==='rays') paths.push([[g,h],[x,d],[x+step*.48,d]]);
        else paths.push([[x,b],[tip,d],[tip+step*.45,d],[x+step*.45,b]]);
      }
    } else requirePlan(false);
    const all=paths.flatMap(path=>[1,-1].map(sign=>path.map(([x,y])=>{
      const u=Math.round(x*2.048), v=Math.round(1024+sign*y*1.024);
      return layout==='p217'?[u,v]:[v,2048-u];
    })));
    const xs=all.flat().map(p=>p[0]),ys=all.flat().map(p=>p[1]);
    const rx=Math.min(...xs),ry=Math.min(...ys),rw=Math.max(...xs)-rx,rh=Math.max(...ys)-ry;
    if(!rw || !rh || !paths.some(p=>Math.abs(p.reduce((area,[x,y],j)=>{
      const [u,v]=p[(j+1)%p.length];return area+x*v-y*u;
    },0))>1)) return null;
    const path=all.map(p=>'M'+p.map(pt=>pt.join(' ')).join('L')+'Z').join('');
    return Object.assign(createFillLayer(item.color),{name:String(item.name).slice(0,56), material:item.finish,
      shape:'artwork',artwork:{path,box:[rx,ry,rw,rh]},rx,ry,rw,rh});
  }
  // Give a small model a bounded, continuous main gesture. It can choose
  // the bend and taper without collapsing an entire side into a tiny decal.
  const gestures=[];
  if(plan.lead) {
    const {ink,accent,finish,tail,nose,bend,width}=plan.lead;
    requirePlan(validColor(ink)&&validColor(accent)&&finishes.includes(finish)&&
      [tail,nose,bend,width].every(n=>Number.isInteger(n)&&n>=0&&n<=100));
    const y0=180+tail*5, y1=55+nose*2;
    const b1=740-bend*4, b2=115+bend*4;
    const band=(name,color,material,offset,w0,w1)=>({
      kind:'sweep',name,color,finish:material,
      points:[0,y0+offset,1000,y1+offset,b1+offset,b2+offset,w0,w1]});
    const main=ink.toLowerCase()===plan.base.toLowerCase()?accent:ink;
    gestures.push(band('Body sweep',main,finish,0,140+width*2,30+Math.round(width*.5)),
      band('Trailing blade',accent,'metallic',180,55,6),
      band('Shoulder line',main,finish,226,20,4));
    if(layout==='p217') gestures.push({
      kind:'sweep',name:'Nose spear',color:accent,finish:'metallic',
      points:[689,0,1000,0,8,12,156,9]});
  }
  const graphics=[...gestures,...plan.layers];
  const layers=graphics.map(renderGraphic).filter(l=>{
    if(!l || /^(sponsor gap|empty space|negative space|sponsor space)$/i.test(l.name)) return false;
    if(l.color.toLowerCase()===plan.base.toLowerCase() && l.material===plan.finish) return false;
    if(seen.has(l.artwork.path)) return false;
    seen.add(l.artwork.path);
    return true;
  });
  requirePlan(layers.length>=3 && new Set(layers.map(l=>l.color.toLowerCase())).size>=2);
  if(trim){
    // Offset the width of a cubic band to produce continuous keylines.
    // Render these beneath the band as independent, editable foil passes.
    const accent=plan.lead?{color:plan.lead.accent}:plan.layers.find(l=>/gold|silver|trim|accent|pinstripe/i.test(l.name));
    const expanded=[];
    for(const layer of layers){
      const item=graphics.find(l=>String(l.name).slice(0,56)===layer.name && l.color===layer.color);
      if(item?.kind==='sweep' && Math.abs(item.points[0]-item.points[2])>250 && Math.max(...item.points.slice(6))>30){
        const border=accent && accent.color!==layer.color?accent.color:mixHex(layer.color,'#ffffff',.65);
        for(const [pad,color,material,suffix] of [[24,border,'metallic','foil'],[14,plan.base,'satin','keyline']]){
          const points=item.points.map((v,i)=>i>=6?Math.min(1000,v+pad):v);
          expanded.push(renderGraphic({...item,points,color,finish:material,name:item.name+' · '+suffix}));
        }
      }
      expanded.push(layer);
    }
    return {baseColor:plan.base,baseMaterial:plan.finish,baseMatParams:null,layers:expanded};
  }
  return {baseColor:plan.base,baseMaterial:plan.finish,baseMatParams:null,layers};
}

export function recolor(previous, next) {
  const byName=new Map(next.layers.map(l=>[l.name,l]));
  const fixed={...previous,base:next.base,finish:next.finish,
    layers:previous.layers.map(layer=>{
      const match=byName.get(layer.name);
      return match?{...layer,color:match.color,finish:match.finish}:layer;
    })};
  if(previous.lead && next.lead) fixed.lead={...previous.lead,ink:next.lead.ink,accent:next.lead.accent,finish:next.lead.finish};
  return fixed;
}

export async function generate({source,model,brief,layout,signal,previous,lock,progress}) {
  const prompt=`Design a flat, graphic motorsport livery with crisp vector geometry. Translate themes into symbols and stripes. Avoid scenery, portraits and literal vehicles. Produce JSON matching the schema. Driver request: ${brief}
Set lead.ink to the main contrasting graphic color and lead.accent to the trim color. These must differ from base. Set tail and nose placement, bend and width from 0 to 100. The renderer draws this lead ribbon and its edging. Use layers for additional artwork.
The entire car is ALREADY painted in base. Draw only contrasting graphics, never the car body or panel outlines. Honor each requested hue and finish exactly. Choose a matching base and at least two ink colors. No duplicated elements. Use five unique layers, each with its own short descriptive name. Use sweeps for all stripes and pinstripes. Start with a broad gesture, then layer a fine parallel edge, a secondary sweep and graphic details.
All artwork mirrors automatically. Integer coordinates run 0 to 1000 from tail to nose (x) and from center to outer edge (y). ${layout==='p217'?'The fin is near (300,150), nose near (880,90) and fenders near (850,350).':'Use the whole sheet.'}
Use exactly eight integers per layer:
sweep [startX,startY,endX,endY,controlY1,controlY2,startWidth,endWidth]. Long tapered ribbons span at least 600 x units. Example [10,550,980,180,720,150,170,12]. Pinstripes have width 5 to 12.
stars [left,top,right,bottom,count,0,0,0] creates a row of five-pointed stars. ${/\b(?:u\.?s\.? army|stars and stripes|patriotic)\b/i.test(brief)?'Include a row of stars and chevrons in the requested palette unless instructed otherwise.':''}
rays or chevrons [left,top,right,bottom,count,0,focusX,focusY]. Example [100,20,520,290,17,0,320,25].
polygon [x1,y1,x2,y2,x3,y3,x4,y4] is a closed four-point shape. Never draw placeholders or sponsor gaps.
${previous?'Revise this design preserving unmentioned details: '+JSON.stringify(previous):''}
Design for: ${brief}`;
  let session;
  try {
    if(source==='browser'){
      const api=globalThis.LanguageModel;
      if(!api || await api.availability()==='unavailable') throw Error('Built-in browser AI unavailable. Try a compatible Chrome installation or choose Ollama.');
      session=await api.create({signal,monitor(m){m.addEventListener('downloadprogress',e=>progress('Downloading model · '+Math.round(e.loaded*100)+'%'));}});
    } else if(source!=='ollama'||!/^[a-zA-Z0-9_.:/-]+$/.test(model)||/cloud/i.test(model)) throw Error('Choose a locally installed Ollama model.');
    for(let pass=0;pass<2;pass++){
      progress(pass?'Repairing invalid geometry…':'Designing artwork…');
      const text=prompt+(pass?' Return a corrected design using only non-degenerate sweeps and valid hex colors.':'');
      let raw;
      if(session) raw=await session.prompt(text,{responseConstraint:schema,signal});
      else {
        const res=await fetch('http://127.0.0.1:11434/api/generate',{method:'POST',signal,redirect:'error',
          headers:{'Content-Type':'application/json'},body:JSON.stringify({model,prompt:text,stream:false,
            format:schema,keep_alive:0,options:{num_ctx:4096,num_predict:1800}})});
        if(!res.ok) throw Error('Ollama returned '+res.status+'. Check the installed model and site access.');
        raw=(await res.json()).response;
      }
      try {
        const next=JSON.parse(raw);
        if(!previous && Array.isArray(next.layers) && next.layers.length<14 &&
          /\b(?:u\.?s\.? army|stars and stripes|patriotic)\b/i.test(brief) &&
          !/\b(no|avoid|without|exclude)\b.*\bstars?\b/i.test(brief) &&
          !next.layers.some(l=>l.kind==='stars') && next.lead){
          const ink=[next.lead.accent,next.lead.ink].find(c=>c?.toLowerCase()!==next.base?.toLowerCase());
          next.layers.push({kind:'stars',name:'Service stars',color:ink,finish:'gloss',points:[136,42,345,221,3,0,0,0]});
        }
        const plan=lock && previous ? recolor(previous,next) : next;
        return {plan,design:buildAI(plan,layout)};
      } catch(err) {if(pass) throw err;}
    }
  } finally {session?.destroy();}
}

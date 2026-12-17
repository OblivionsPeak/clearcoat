// Local SDXL source art. No model weights or server secrets in the site.
import {createImageLayer,loadImage} from './engine.js';
export const studio='http://127.0.0.1:8188';
export const sections=[
  {name:'Rear',x:0,y:0,w:920,h:1024,material:'satin',prompt:'Extreme close up aerial view, branching glowing orange and scarlet molten lava fissures in rugged midnight black Hawaiian basalt rock, dark dramatic cracks, fiery magma rivers, edge to edge seamless texture'},
  {name:'Canopy',x:525,y:0,w:900,h:1024,material:'gloss',prompt:'Dense lush Hawaiian rainforest from directly above, overlapping emerald palm crowns, tropical ferns, deep moss shadows, sunlit lime leaf edges, rich detailed botanical illustration, wall to wall leaves'},
  {name:'Coast',x:1030,y:0,w:1018,h:1024,material:'glaze',prompt:'Straight down aerial photograph of tropical Hawaiian beach. Narrow curving strip of golden sand on the LEFT edge, white breaking surf, brilliant translucent turquoise reef water fading into dark sapphire Pacific ocean on the RIGHT, vertical coastline, intricate white foam'},
  {name:'Fin',x:234,y:0,w:650,h:338,material:'satin',prompt:'Cinematic wide panorama, erupting Hawaiian volcano in the center, glowing fountain of lava and sparks above a black volcanic peak, molten orange rivers running down its slopes, dark smoky crimson sky, tropical trees silhouetted at bottom',wide:true}
];

const node=(class_type,inputs)=>({class_type,inputs});
export const graphicPrompts=[
  'Midnight navy field, precise rows of white five pointed stars, thin scarlet diagonal keylines',
  'Broad sweeping scarlet and white racing stripes tapering across deep navy, silver pinstripes',
  'Midnight navy, narrow parallel white speed lines, sharp red tapered spear, clean negative space',
  'Single bold white five pointed star, scarlet border, flanked by red rank chevrons on midnight navy'
];
const graphicDirection='Design one flat racing graphic system. Choose three ink colors by name, one simple emblem silhouette, one background pattern and a distinctive stripe style. Use only short concrete visual phrases. For themed requests translate the theme into insignia and geometry. Match the brief colors and revision. Exclude scenery, vehicles, text, characters, light and weather. Input: ';
const graphicKeys=['baseInk','stripeInk','trimInk','emblem','pattern','stripeStyle'];

export function graphicSections(plan){
  const [base,stripe,trim,emblem,pattern,style]=graphicKeys.map(key=>{
    const phrase=plan[key];
    if(typeof phrase!=='string'||!phrase.trim())throw Error('Missing graphic detail. Please plan again.');
    return phrase.trim().slice(0,80);
  });
  const palette='limited palette of '+[base,stripe,trim].join(', ');
  return [
    'Repeating '+pattern+' on '+base+' with small '+trim+' '+emblem+' shapes, '+palette,
    'Broad '+stripe+' '+style+' racing stripes sweeping across '+base+', fine '+trim+' contour lines, '+palette,
    'Long tapered '+stripe+' spear edged in '+trim+' on '+base+', parallel '+style+' speed lines, '+palette,
    'Single centered '+trim+' '+emblem+' silhouette, '+stripe+' keyline on '+base+', wide '+style+' bands, '+palette
  ];
}

export function workflow(prompt,wide,seed,checkpoint,avoid="",graphic=false) {
  return {
    1:node('CheckpointLoaderSimple',{ckpt_name:checkpoint}),
    2:node('CLIPTextEncode',{clip:['1',1],text:graphic?'flat vector motorsport graphics, '+prompt+', crisp hard edges, solid ink, full bleed':prompt+', saturated natural colors, dramatic contrast, high detail, edge to edge fine art mural'}),
    3:node('CLIPTextEncode',{clip:['1',1],text:[avoid,graphic?'scenery, landscape, people, photograph, 3d render, cast shadows':'','car, vehicle, mockup, logo, words, frame, watermark, typography, blurry'].filter(Boolean).join(', ')}),
    4:node('EmptyLatentImage',{width:wide?1344:1024,height:wide?704:1024,batch_size:1}),
    5:node('KSampler',{model:['1',0],positive:['2',0],negative:['3',0],latent_image:['4',0],seed,steps:24,cfg:5.5,sampler_name:'dpmpp_2m',scheduler:'karras',denoise:1}),
    6:node('VAEDecode',{samples:['5',0],vae:['1',2]}),
    7:node('PreviewImage',{images:['6',0]})
  };
}

export async function requestArt(prompt,wide,checkpoint,signal,progress,avoid,graphic=false){
  const get=async(path,body)=>{
    const res=await fetch(studio+path,{cache:'no-store',redirect:'error',signal,
      ...(body?{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)}:{})});
    if(!res.ok)throw Error('ComfyUI '+res.status+'. Check the SDXL checkpoint name and GPU memory.');
    return res;
  };
  const seed=crypto.getRandomValues(new Uint32Array(1))[0];
  const {prompt_id:id}=await (await get('/prompt',{prompt:workflow(prompt,wide,seed,checkpoint,avoid,graphic)})).json();
  if(!id) throw Error('ComfyUI did not accept this request.');
  const start=Date.now();
  for(let n=0;n<600;n++){
    await new Promise(resolve=>setTimeout(resolve,1000));
    progress(Math.round((Date.now()-start)/1000));
    const entry=(await (await get('/history/'+encodeURIComponent(id))).json())[id];
    if(entry?.status?.status_str==='error') throw Error('ComfyUI generation failed. See its console for details.');
    const img=entry?.outputs?.['7']?.images?.[0];
    if(!img)continue;
    const res=await get('/view?'+new URLSearchParams({filename:img.filename,type:'temp',subfolder:img.subfolder||''}));
    const blob=await res.blob();
    const url=URL.createObjectURL(blob);
    try { return await loadImage(url); } finally { URL.revokeObjectURL(url); }
  }
  throw Error('ComfyUI timed out. Check the queue.');
}

// Feather only the incoming edge so the preceding illustration remains
// opaque underneath. Irregular edges avoid straight seams down the car.
export async function prepare(section,img){
  const {w,h,wide}=section;
  const c=document.createElement('canvas');
  c.width=w;c.height=h;
  const ctx=c.getContext('2d');
  ctx.drawImage(img,0,0,w,h);
  if(section.x){
    const pixels=ctx.getImageData(0,0,w,h);
    for(let y=0;y<h;y++){
      const edge=wide?0:74+45*Math.sin(y*.009)+13*Math.sin(y*.045)+5*Math.cos(y*.13);
      for(let x=0;x<w;x++){
        const f=wide?Math.min(x/105,(w-x-1)/100,(h-y-1)/95): (x-edge)/170;
        const t=Math.min(1,Math.max(0,f));
        pixels.data[4*(y*w+x)+3]=Math.round(255*t*t*(3-2*t));
      }
    }
    ctx.putImageData(pixels,0,0);
  }
  const src=c.toDataURL('image/webp',.96);
  return {img:await loadImage(src),src};
}

export function illustrationDesign(images,layout){
  const layers=[];
  for(const [i,section] of sections.entries()){
    if(!images[i])continue;
    const {img,src}=images[i];
    const {x,y,w,h,name,material}=section;
    for(const side of [1,-1]){
      const layer=createImageLayer(img,src,name+' · '+(side===1?'Right':'Left'));
      const u=x+w/2, v=1024+side*(y+h/2);
      Object.assign(layer,{material,scale:1,flipV:side<0,
        x:layout==='p217'?u:v,y:layout==='p217'?v:2048-u,rotation:layout==='p217'?0:-90});
      layers.push(layer);
    }
  }
  return {baseColor:'#09121b',baseMaterial:'satin',baseMatParams:null,layers};
}

// Keep a person's name out of the vehicle vocabulary used during wrap planning.
export function preserveNames(text,brief){
  if(!/\bCarl\b/i.test(brief))return text;
  return text.replace(/\b([a-z]+)\s+car\b/gi,(phrase,word)=>
    new RegExp('\\b'+word+'\\s+carl\\b','i').test(brief)?word+' Carl':phrase);
}

export async function planIllustration(brief,model,signal,{focus,avoid,feedback,previous,keep,graphic=false}={}){
  if(!brief || !/^[a-z0-9_.:/-]+$/i.test(model)||/cloud/i.test(model))throw Error('Enter a brief and a local Ollama model.');
  // Neutral scene identifiers prevent location labels from leaking into the image.
  const keys=graphic?graphicKeys:['scene1','scene2','scene3','scene4'];
  const subject=focus || (!graphic && /\bPrepotente\b/i.test(brief) && /\bDungeon Crawler Carl\b/i.test(brief)
    ? 'Prepotente, a screaming brown and white Boer goat alchemist with two curved horns, floppy ears, robes and magic potions' : undefined);
  const context=JSON.stringify({brief,requiredSubject:subject,
    motifHint:graphic && /\bu\.?s\.? army\b/i.test(brief)?'five-pointed star, rank chevrons, tonal digital camouflage':undefined,exclude:avoid,
    previous:feedback?previous:undefined,keep:feedback?keep:undefined,revision:feedback||undefined});
  const format={type:'object',properties:Object.fromEntries(keys.map(k=>[k,{type:'string'}])),required:keys};
  const res=await fetch('http://127.0.0.1:11434/api/generate',{method:'POST',signal,redirect:'error',headers:{'Content-Type':'application/json'},
    body:JSON.stringify({model,format,keep_alive:0,stream:false,options:{num_ctx:4096,num_predict:550},
      prompt:graphic?graphicDirection+context:'Write four distinct, coordinated English SDXL prompts for a single illustrated mural. Scenes 1-3 are contiguous square compositions. Scene 4 is a wide central portrait of the main subject. Keep proper names and book titles spelled exactly as supplied. Start each with a concrete visual description of the requested subject, its physical features, action and palette. Respect exclusions and the newest revision over previous mistakes. Keep a consistent palette. Describe only what is visible. Omit placement labels, title, captions, cars and mockups. Do not invent unrelated settings. Under 55 words per scene. Input: '+context})});
  if(!res.ok)throw Error('Ollama could not plan the artwork. Check the local model.');
  const result=JSON.parse((await res.json()).response);
  if(graphic)return graphicSections(result);
  return keys.map(k=>{
    if(typeof result[k]!=='string'||!result[k].trim())throw Error('Incomplete artwork plan. Try again.');
    const scene=preserveNames(result[k].trim(),brief);
    return (subject && !focus && !/\b(goat|caprid)\b/i.test(scene)?subject+', '+scene:scene).slice(0,650);
  });
}

export async function releaseGPU(){
  const options={cache:'no-store',redirect:'error',signal:AbortSignal.timeout(5000)};
  const res=await fetch(studio+'/queue',options);
  if(!res.ok)throw Error('Queue unavailable');
  const q=await res.json();
  if(q.queue_running?.length!==0||q.queue_pending?.length!==0)return false;
  const freed=await fetch(studio+'/free',{...options,method:'POST',headers:{'Content-Type':'application/json'},
    body:JSON.stringify({unload_models:true,free_memory:true})});
  if(!freed.ok)throw Error('GPU release failed');
  return true;
}

export async function startStudio(signal){
  // Standalone installs manage their own server. The optional launcher
  // starts only a dedicated local ComfyUI child, on explicit generation.
  if(location.origin==='http://127.0.0.1:8321'){
    const res=await fetch('/__studio',{method:'POST',headers:{'X-Clearcoat':'start'},signal});
    if(res.ok)return;
    if(![404,501,405].includes(res.status))throw Error(await res.text());
  }
  const res=await fetch(studio+'/system_stats',{cache:'no-store',signal,redirect:'error'});
  if(!res.ok)throw Error('Start ComfyUI locally on port 8188.');
}

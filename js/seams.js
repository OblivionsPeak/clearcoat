export const zones = {
  rear: 'Rear → middle',
  coast: 'Middle → nose',
  fin: 'Fin edges',
  center: 'Nose centerline'
};

export async function inspectView(image, signal) {
  const prompt = 'First identify the camera angle. Name the specific colors and textures touching at the suspected join. Inspect the painted artwork on this racing car for a visible graphic seam. Ignore body panel gaps, vents, windows, shadows, decals, natural shorelines and numbers. Choose only the single most obvious unnatural abrupt splice or mirrored texture crease. rear = rear wheel to cockpit artwork transition, coast = cockpit to front wheel artwork transition, fin = outside edges of tall dorsal fin artwork, center = mirrored crease on middle of nose viewed from front or above. If clean or uncertain choose none. Describe the actual visual evidence in one short sentence.';
  const format = {type:'object', required:['angle','evidence','zone'], properties:{
    angle:{type:'string',enum:['side','front','back','above']},evidence:{type:'string'}, zone:{type:'string',enum:['none',...Object.keys(zones)]}
  }};
  const res = await fetch('http://127.0.0.1:11434/api/generate', {
    method:'POST', redirect:'error', signal, headers:{'Content-Type':'application/json'},
    body:JSON.stringify({model:'qwen2.5vl:3b', images:[image], prompt, format,
      keep_alive:0, stream:false, options:{temperature:0,num_ctx:4096,num_predict:150}})
  });
  if (!res.ok) throw Error('Check Ollama and run ollama pull qwen2.5vl:3b');
  const result = JSON.parse((await res.json()).response);
  if (!Object.hasOwn(zones,result.zone) && result.zone !== 'none') throw Error('Unknown repair area');
  return validateView(result);
}

export function validateView(result) {
  const visible = {front:['center'], back:[], above:['rear','coast','center'], side:['rear','coast','fin']};
  if (!visible[result.angle]?.includes(result.zone) || typeof result.evidence !== 'string' ||
      result.evidence.length < 18 || /no (visible|obvious|abrupt|unnatural)|uncertain/i.test(result.evidence))
    return {zone:'none'};
  return result;
}

export function readRecipe(r) {
  const valid = r?.format === 'clearcoat-p217-illustrated/1' &&
    Array.isArray(r.zones) && r.zones.length > 0 && r.zones.length <= 4 &&
    r.zones.every(z=>typeof z === 'string' && Object.hasOwn(zones,z)) &&
    Number.isInteger(r.strength) && r.strength >= 1 && r.strength <= 100 &&
    Array.isArray(r.protect) && r.protect.length <= 10000 &&
    r.protect.every(p=>Array.isArray(p) && p.length===2 &&
      p.every(v=>Number.isInteger(v) && v>=0 && v<=2048));
  if (!valid) throw Error('Expected a P217 illustrated repair recipe.');
  return {format:r.format,zones:[...new Set(r.zones)],strength:r.strength,protect:r.protect};
}

// Restrict to the original paired layout. Never guess coordinates from screen pixels.
export function matchesArt(layers, sections) {
  return sections.every(({name,x,y,w,h},i)=>[1,-1].every((side,j)=>{
    const l=layers[i*2+j];
    return l?.name===name+' · '+(j?'Left':'Right') && l.type==='image' &&
      l.img?.width===w && l.img.height===h && l.x===x+w/2 && l.y===1024+side*(y+h/2) &&
      l.scale===1 && (l.scaleY??1)===1 && !l.rotation && !l.flipH && !!l.flipV===!!j &&
      !l.skewX && !l.skewY && !l.corners && !l.specOnly && !l.locked && l.visible &&
      l.opacity===1 && (!l.blend || l.blend==='normal') && !l.fx;
  }));
}

// Alpha bands come from the actual source art. Keep the entire fin footprint
// out of rear corrections. Protect interior details and both ends of each fade.
export function weight(zone,a,x,y) {
  if (zone==='center') return Math.max(0,1-Math.abs(y-1023.5)/30) *
    Math.min(1,Math.max(0,(x-1450)/100));
  if (zone==='rear' && x>=234 && x<884 && y>=686 && y<1362) return 0;
  const t=Math.max(0, Math.min(1,(a-24)/207));
  return 16*t*t*(1-t)*(1-t);
}

export function makeCanvas(){
  const c=document.createElement('canvas');
  c.width=c.height=2048;
  return c;
}

export function buildPatch(base,layers,recipe) {
  const patch=makeCanvas(), ctx=patch.getContext('2d',{willReadFrequently:true});
  const out=ctx.createImageData(2048,2048), data=out.data;
  for (const zone of recipe.zones) {
    const start={rear:2,coast:4,fin:6,center:4}[zone];
    for (const l of layers.slice(start,start+2)) {
      const {width:w,height:h}=l.img;
      ctx.clearRect(0,0,w,h);
      ctx.drawImage(l.img,0,0);
      const alpha=ctx.getImageData(0,0,w,h).data;
      for(let y=0;y<h;y++) for(let x=0;x<w;x++){
        const a=alpha[(y*w+x)*4+3];
        if(zone!=='center' && (a<=24 || a>=231)) continue;
        const u=l.x-w/2+x,v=l.y-h/2+(l.flipV?h-y-1:y);
        data[(v*2048+u)*4+3]=255*weight(zone,a,u,v)*recipe.strength/100;
      }
    }
  }
  // Soften medium scale contrast while putting the fine texture back.
  function blurred(radius){
    ctx.clearRect(0,0,2048,2048);
    ctx.filter='blur('+radius+'px)';
    ctx.drawImage(base,0,0);
    ctx.filter='none';
    return ctx.getImageData(0,0,2048,2048).data;
  }
  const fine=blurred(2), broad=blurred(16);
  const original=base.getContext('2d').getImageData(0,0,2048,2048).data;
  for(let i=0;i<data.length;i+=4) if(data[i+3]){
    for(let k=i;k<i+3;k++) data[k]=broad[k]+.8*(original[k]-fine[k]);
  }
  ctx.putImageData(out,0,0);
  for(const p of recipe.protect) protectPoint(patch,p);
  return patch;
}

export function protectPoint(patch,[x,y]){
  const ctx=patch.getContext('2d');
  ctx.save();
  ctx.globalCompositeOperation='destination-out';
  ctx.beginPath();
  ctx.arc(x,y,60,0,2*Math.PI);
  ctx.fill();
  ctx.restore();
}

import {parseRegionMap,REGIONS_FORMAT} from './regions.js';
import {readRecipe,zones} from './seams.js';
import {center} from './calibrate.js';
import {loadSetting,saveSetting} from './persist.js';

const types={calibration:'Calibration',map:'Panel map',recipe:'Seam recipe'};
const storage='community-imports-v1';
const github='https://raw.githubusercontent.com/OblivionsPeak/clearcoat/main/maps/';
const limit=4*1024*1024;

function check(ok,reason){
  if(!ok)throw Error(reason);
}
function short(value){
  return typeof value==='string' && value.trim().length>0 && value.length<=160;
}

// Rebuild allowed fields only. Never copy screenshots, layer data or file paths.
export function parseEntry(input){
  if(input?.format==='clearcoat-p217-illustrated/1'){
    return {kind:'recipe',car:'Dallara P217 LMP2',data:readRecipe(input)};
  }
  const calibration=input?.format==='clearcoat-measurements/1';
  check(calibration || input?.format===REGIONS_FORMAT,'Choose a Clearcoat map, measurement or seam recipe.');
  check(Array.isArray(input.regions) && input.regions.length<=2048,'Invalid panel list.');
  const car=short(input.car)?input.car.trim():'Unnamed car';
  const map=parseRegionMap({format:REGIONS_FORMAT,car,regions:input.regions});
  const ids=new Set(map.regions.map(r=>r.id));
  for(const r of map.regions){
    check(short(r.id) && short(r.name) && r.x>=0 && r.y>=0 && r.x+r.w<=2048 && r.y+r.h<=2048,'Panel outside the paint sheet or invalid label.');
  }
  if(!calibration){
    check(map.regions.length,'Empty map.');
    return {kind:'map',car,data:map};
  }
  check(input.size===2048 && Array.isArray(input.views) && input.views.length<=100,'Expected 2048 measurements.');
  const views=input.views.map(({width,height,tags})=>{
    check([width,height].every(v=>Number.isInteger(v)&&v>0&&v<=32768) &&
      Array.isArray(tags)&&tags.length<=1024,'Invalid view.');
    const seen=new Set();
    return {width,height,tags:tags.map(({id,quad,panel})=>{
      check(Number.isInteger(id)&&id>=0&&id<1024&&!seen.has(id),'Invalid tag ID.');
      seen.add(id);
      check(Array.isArray(quad)&&quad.length===4&&quad.every(p=>Array.isArray(p)&&p.length===2&&
        p.every((n,i)=>Number.isFinite(n)&&n>=0&&n<=(i?height:width))),'Invalid tag coordinates.');
      return {id,quad,uv:center(id),panel:ids.has(panel)?panel:null};
    })};
  });
  check(map.regions.length || views.some(v=>v.tags.length),'No measurements.');
  return {kind:'calibration',car,data:{...map,format:input.format,size:2048,views}};
}

export function validateIndex(list){
  check(Array.isArray(list)&&list.length>0&&list.length<=500,'Invalid catalog.');
  const files=new Set();
  return list.map(({car,file,label,kind='map',source='Community',note=''})=>{
    check(short(file)&&/^[a-zA-Z0-9_ -][a-zA-Z0-9_. -]*\.json$/.test(file)&&!files.has(file)&&
      short(car)&&short(label)&&Object.hasOwn(types,kind)&&short(source)&&typeof note==='string'&&note.length<500,'Invalid catalog entry.');
    files.add(file);
    return {car,file,label,kind,source,note};
  });
}

async function fetchJSON(root,file){
  const res=await fetch(root+encodeURIComponent(file),{cache:'no-store',credentials:'omit',redirect:'error',signal:AbortSignal.timeout(10000)});
  check(res.ok,'Could not load '+file);
  const text=await res.text();
  check(text.length<=limit,'Entry too large.');
  return JSON.parse(text);
}

function preview(canvas,{kind,data}){
  const c=canvas.getContext('2d');
  c.setTransform(canvas.width/2048,0,0,canvas.height/2048,0,0);
  c.fillStyle='#10161f';c.fillRect(0,0,2048,2048);
  for(let i=0;i<2048;i+=128){
    c.fillStyle='#202937';c.fillRect(i,0,3,2048);c.fillRect(0,i,2048,3);
  }
  if(kind==='recipe'){
    const bands={rear:[620,0,160,2048],coast:[1120,0,160,2048],center:[1450,994,598,60]};
    c.fillStyle='#2dd6c1';
    for(const key of data.zones){
      if(key==='fin'){
        c.lineWidth=65;c.strokeStyle='#2dd6c1';c.strokeRect(280,735,560,578);
      } else c.fillRect(...bands[key]);
    }
    if(data.zones.includes('rear'))c.clearRect(620,686,160,676);
    c.fillStyle='#ffb354';
    for(const [x,y] of data.protect){c.beginPath();c.arc(x,y,60,0,Math.PI*2);c.fill();}
    return data.zones.map(z=>zones[z]).join(' · ')+' · '+data.strength+'% strength. Approximate joins in teal, protection in amber.';
  }
  c.lineWidth=5;
  for(const r of data.regions){
    c.strokeStyle=r.mirror?'#2dd6c1':'#ffc375';
    c.fillStyle=r.mirror?'#2dd6c11a':'#ffc3751a';
    c.fillRect(r.x,r.y,r.w,r.h);c.strokeRect(r.x,r.y,r.w,r.h);
    if(r.w>260&&r.h>100){
      c.fillStyle='#edf5ff';c.font='46px sans-serif';c.fillText(r.name,r.x+12,r.y+55,r.w-24);
    }
  }
  c.fillStyle='#ff6926';
  for(const view of data.views||[])for(const {uv:[x,y]} of view.tags)c.fillRect(x-12,y-12,24,24);
  return data.regions.length+' panels · '+data.regions.filter(r=>r.mirror).length+' mirrored panels in teal'+
    (data.views?' · '+data.views.length+' grid views':'');
}

export function wireCommunity($,{open,download}){
  const dialog=$('community'), list=$('maps-list'), use=$('cm-use');
  let catalog=[],imports=[],active,busy=false;
  const message=text=>{$('cm-status').textContent=text;};
  function display(item){
    active=item;
    $('cm-preview').hidden=!item;
    if(!item)return;
    $('cm-title').textContent=item.car+' · '+item.label;
    $('cm-info').textContent=preview($('cm-canvas'),item);
    $('cm-note').textContent=item.note||'Review placement against the correct car template.';
    $('cm-remove').hidden=!item.local;
    use.textContent=item.kind==='recipe'?'Preview in Seam repair':item.kind==='map'?'Load map…':'Review calibration';
  }
  function render(){
    const query=$('cm-search').value.trim().toLowerCase(),filter=$('cm-type').value;
    list.replaceChildren();
    const items=[...imports,...catalog].filter(i=>
      (!filter || (filter==='local'?i.local:filter===i.kind)) &&
      [i.car,i.label,i.source].join(' ').toLowerCase().includes(query));
    if(!items.includes(active))display(items[0]);
    use.disabled=!active;
    if(!items.length)list.textContent='No matches. Try another search or import a JSON file.';
    for(const item of items){
      const btn=document.createElement('button'),title=document.createElement('strong'),detail=document.createElement('span');
      title.textContent=item.car;
      detail.textContent=types[item.kind]+' · '+item.label+' · '+item.source;
      btn.append(title,detail);
      btn.setAttribute('aria-pressed',String(active===item));
      btn.onclick=()=>{
        display(item);
        for(const other of list.children)other.setAttribute('aria-pressed',String(other===btn));
      };
      list.append(btn);
    }
  }
  async function task(fn){
    if(busy)return;
    busy=true;
    for(const id of ['cm-refresh','cm-import','cm-remove'])$(id).disabled=true;
    try{await fn();}catch(e){
      const reason=e.message==='Failed to fetch'?'Library unavailable. Check your connection.':e.message;
      message(reason+' Your existing entries are unchanged.');
    }
    finally{
      busy=false;
      for(const id of ['cm-refresh','cm-import','cm-remove'])$(id).disabled=false;
    }
  }
  async function sync(url){
    message('Checking library…');
    const listing=await fetchJSON(url,'index.json');
    if(Array.isArray(listing)&&listing.length===0)throw Error('No entries published yet.');
    const index=validateIndex(listing);
    const next=[];
    for(let i=0;i<index.length;i+=6){
      next.push(...await Promise.all(index.slice(i,i+6).map(async meta=>{
        const entry=parseEntry(await fetchJSON(url,meta.file));
        check(entry.kind===meta.kind && (entry.kind==='map'||entry.car===meta.car),'Catalog mismatch for '+meta.file);
        return {...meta,...entry};
      })));
    }
    catalog=next;

    message(catalog.length+' entries · '+(url===github?'GitHub':'bundled library')+' · '+imports.length+' private imports');
    render();
  }
  $('btn-get-map').onclick=()=>{
    dialog.showModal();
    if(!catalog.length)task(async()=>{
      try{
        imports=(await loadSetting(storage)||[]).map(({label,data})=>({...parseEntry(data),label,source:'This browser',local:true}));
      }catch{imports=[];}
      render();
      await sync('./maps/');
    });
  };
  $('maps-close').onclick=()=>dialog.close();
  $('cm-refresh').onclick=()=>task(()=>sync(github));
  $('cm-search').oninput=$('cm-type').onchange=render;
  $('cm-import').onclick=()=>$('cm-files').click();
  $('cm-files').onchange=e=>{
    const files=Array.from(e.target.files);
    e.target.value='';
    if(!files.length)return;
    task(async()=>{
      check(files.length<=40 && files.reduce((n,f)=>n+f.size,0)<=16*1024*1024,'Import up to 40 files and 16 MB per batch.');
      const next=[...imports],errors=[];
      let added=0;
      for(const f of files){
        try{
          check(f.size<=limit,'File exceeds 4 MB.');
          const entry=parseEntry(JSON.parse(await f.text()));
          if(next.some(i=>JSON.stringify(i.data)===JSON.stringify(entry.data)))continue;
          next.unshift({...entry,label:f.name.slice(0,160),source:'This browser',local:true});
          added++;
        }catch(err){errors.push(f.name+': '+err.message.slice(0,120));}
      }
      if(added){
        await saveSetting(storage,next.map(({label,data})=>({label,data})));
        imports=next;
        $('cm-search').value='';$('cm-type').value='local';active=null;render();
      }
      message(added+' saved in this browser · '+(files.length-errors.length-added)+' duplicates. '+errors.join(' '));
    });
  };
  $('cm-remove').onclick=()=>task(async()=>{
    if(!active?.local||!confirm('Forget this browser copy? Your original file stays on disk.'))return;
    const next=imports.filter(i=>i!==active);
    await saveSetting(storage,next.map(({label,data})=>({label,data})));
    imports=next;render();message('Browser copy removed.');
  });
  $('cm-download').onclick=()=>download(new Blob([JSON.stringify(active.data)],{type:'application/json'}),
    active.file||'clearcoat-'+active.kind+'.json');
  use.onclick=()=>{if(active)open(structuredClone(active),dialog);};
}

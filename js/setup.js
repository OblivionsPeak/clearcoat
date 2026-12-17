const ollama='http://127.0.0.1:11434';
const comfy='http://127.0.0.1:8188';
const defaults={plan:'qwen2.5:3b',vision:'qwen2.5vl:3b'};
const paths=['art','plan','vision'];

async function get(url,signal){
  const response=await fetch(url,{signal,cache:'no-store',redirect:'error',credentials:'omit'});
  if(!response.ok)throw Error('No response');
  return response.json();
}

export function deviceInfo(devices){
  const gpu=devices?.find(d=>d.type && d.type!=='cpu');
  if(!gpu)return 'No GPU reported by ComfyUI. Check your GPU installation. CPU rendering may be slow.';
  const gib=n=>(n/1073741824).toFixed(1);
  const memory=gpu.vram_total>0 && Number.isFinite(gpu.vram_free)
    ? ' · '+gib(gpu.vram_free)+' of '+gib(gpu.vram_total)+' GiB available' : '';
  return gpu.name+memory;
}

export async function inspectSetup(path,signal){
  if(path==='art'){
    const [stats,info]=await Promise.all([
      get(comfy+'/system_stats',signal),
      get(comfy+'/object_info/CheckpointLoaderSimple',signal)
    ]);
    const names=info.CheckpointLoaderSimple?.input?.required?.ckpt_name?.[0];
    if(!Array.isArray(names))throw Error('Missing checkpoint list');
    return {models:names.filter(n=>typeof n==='string' && n.length),info:'ComfyUI connected. '+deviceInfo(stats.devices)};
  }
  const data=await get(ollama+'/api/tags',signal);
  const models=data.models.filter(m=>!m.remote_host && !m.remote_model && typeof m.name==='string' &&
    !/cloud$/i.test(m.name)).map(m=>m.name);
  return {models:path==='vision'?models.filter(n=>n===defaults.vision):models,
    info:'Ollama connected.'};
}

export function wireSetup($,startStudio,finish){
  const dialog=$('setup'), select=$('setup-model'), check=$('setup-check'), use=$('setup-use');
  const local=location.origin==='http://127.0.0.1:8321';
  const message=text=>{ $('setup-status').textContent=text; };
  let path,run;
  function restore(key){
    try{return localStorage.getItem('clearcoat.setup.'+key);}catch{return null;}
  }
  function setModel(key,value){
    if(!value)return;
    if(key==='art')$('art-checkpoint').value=value;
    if(key==='plan')$('art-model').value=$('ai-model').value=value;
  }
  for(const key of ['art','plan'])setModel(key,restore(key));
  function reset(){
    run?.abort();
    run=null;
    check.disabled=false;
    use.disabled=true;
    select.replaceChildren();
    $('setup-choice').hidden=true;
    message('');
  }
  function choose(key){
    reset();
    path=key;
    const art=path==='art';
    for(const b of $('setup-paths').children)b.setAttribute('aria-pressed',String(b.dataset.path===key));
    $('setup-local').hidden=local;
    $('setup-launch').href='http://127.0.0.1:8321/?setup='+key;
    $('setup-step').textContent=(local?'1':'2')+'   Install your tools';
    $('setup-check-title').textContent=(local?'2':'3')+'   Check your connection';
    $('setup-art').hidden=!art;
    $('setup-ollama').hidden=art;
    $('setup-command').textContent=art?'':'ollama pull '+defaults[path];
    $('setup-copy').textContent='Copy command';
    $('setup-help').textContent=art?
      (local?'Starts ComfyUI on demand. The launcher stops its own idle server after about a minute.':'Checks a running ComfyUI on port 8188. Use the local editor for automatic startup and shutdown.') :
      'Checks installed models on port 11434. No prompt or screenshot is sent.';
    check.textContent=local && art?'Start and check ComfyUI':'Check connection';
    use.textContent=art?'Use for illustrations':path==='plan'?'Use for planning':'Go to seam repair';
  }
  $('setup-copy').onclick=async()=>{
    try{await navigator.clipboard.writeText($('setup-command').textContent);$('setup-copy').textContent='Copied';}
    catch{message('Select the command above and copy it manually.');}
  };
  for(const b of $('setup-paths').children)b.onclick=()=>choose(b.dataset.path);
  select.onchange=()=>{use.disabled=!select.value;};
  check.onclick=async()=>{
    reset();
    const controller=run=new AbortController();
    const art=path==='art', managed=local && art;
    const timer=setTimeout(()=>controller.abort(),managed?195000:12000);
    check.disabled=true;
    message(managed?'Starting ComfyUI… Allow up to three minutes.':'Checking local services…');
    try{
      if(managed)await startStudio(controller.signal);
      const {models,info}=await inspectSetup(path,controller.signal);
      if(run!==controller)return;
      if(!models.length){
        message(info+' '+(art?'Add an SDXL checkpoint, restart ComfyUI and check again.':
          'Run the command above, then check again.'));
        return;
      }
      if(path==='vision'){
        message(info+' Vision model found. Open a complete illustrated P217 project to inspect screenshots.');
        use.disabled=false;
        return;
      }
      const current=$(art?'art-checkpoint':'art-model').value;
      select.add(new Option(art?'Choose an SDXL checkpoint':'Choose a text model',''));
      for(const model of models)select.add(new Option(model,model));
      if(models.includes(current))select.value=current;
      $('setup-choice').querySelector('span').textContent=art?'SDXL checkpoint':'Text model';
      $('setup-choice').hidden=false;
      message(info+' '+(art?'Confirm this is an SDXL image model. No test image has been rendered.':
        'Choose a local model that supports text generation.'));
      select.onchange();
    }catch(error){
      if(run!==controller)return;
      const hint=managed?'Check the launcher console and close other servers on port 8188.':
        'Start '+(art?'ComfyUI':'Ollama')+' and allow local connections. Try the local editor if the browser blocks access.';
      message((controller.signal.aborted?'Timed out. ':error.message==='Failed to fetch'?'Connection unavailable. ':error.message+' ')+hint);
    }finally{
      clearTimeout(timer);
      if(run===controller){check.disabled=false;run=null;}
    }
  };
  use.onclick=()=>{
    if(path!=='vision'){
      setModel(path,select.value);
      try{localStorage.setItem('clearcoat.setup.'+path,select.value);}catch{/* session only */}
    }
    dialog.close();
    finish(path);
  };
  $('setup-close').onclick=()=>dialog.close();
  dialog.onclose=reset;
  $('setup-open').onclick=()=>{
    if($('setup-open').disabled)return;
    const query=new URLSearchParams(location.search).get('setup');
    choose(path || (paths.includes(query)?query:'art'));
    dialog.showModal();
  };
  if(local && paths.includes(new URLSearchParams(location.search).get('setup'))){
    $('btn-autodesign').click();
    $('setup-open').click();
  }
}

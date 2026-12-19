// Local presentation preferences only. Album membership and order stay in SQLite.
function createGallery() {
  const defaults = {defaultColumns:4,maxColumns:8,gap:14,names:true,fit:'contain',includeChildren:true,
    remember:true,independent:false,reduce:false,defaultSort:'custom'};
  const key = 'shitu.gallery.v1';
  function read(name:string, fallback:any) {
    try { return JSON.parse(localStorage.getItem(name) || 'null') ?? fallback; }
    catch { return fallback; }
  }
  function save(name:string,data:any) {
    try { localStorage.setItem(name,JSON.stringify(data)); }
    catch { notice('无法在本机保存浏览偏好'); $('prefsStatus').textContent='保存失败，请检查磁盘空间'; }
  }
  const prefs = {...defaults};
  const stored = read(key,{});
  const sorts=['custom','recent','name'];
  const clamp=(n:number,max:number,min=1)=>Math.max(min,Math.min(max,n));
  for(const [name,v] of Object.entries(defaults)) {
    if(typeof v==='boolean' && typeof stored[name]==='boolean') prefs[name]=stored[name];
  }
  if(stored.maxColumns===12) prefs.maxColumns=12;
  if(stored.fit==='cover') prefs.fit='cover';
  if(sorts.includes(stored.defaultSort)) prefs.defaultSort=stored.defaultSort;
  if(Number.isInteger(stored.defaultColumns)) prefs.defaultColumns=clamp(stored.defaultColumns,prefs.maxColumns);
  if(Number.isInteger(stored.gap)) prefs.gap=clamp(stored.gap,32,2);

  const dialog = $('preferences') as HTMLDialogElement;
  const input = (id:string)=>$(id) as HTMLInputElement;
  const size = input('size');
  let scope='', pending=false;
  let zoomAnchor:number|undefined;
  let zoom=prefs.defaultColumns;
  const motion=()=>!prefs.reduce && !matchMedia('(prefers-reduced-motion: reduce)').matches;
  const sizeKey=()=>prefs.independent && scope ? scope+'.size' : key+'.size';
  const scopeKey=()=>state.libraryId ? key+'.'+state.libraryId+'.'+
    (trash?'trash':inbox?'inbox':collection?(descendants?'tree.':'folder.')+collection:'all') : '';
  function sync() {
    document.body.classList.toggle('quietMotion',prefs.reduce);
    grid.classList.toggle('noNames',!prefs.names);
    grid.classList.toggle('fillTiles',prefs.fit==='cover');
    size.max=String(100*prefs.maxColumns);
    zoom=clamp(zoom,prefs.maxColumns);
    size.value=String(Math.round((prefs.maxColumns+1-zoom)*100));
    input('defaultColumns').max=String(prefs.maxColumns);
    for(const [id,v] of Object.entries(prefs)) {
      if(id==='fit') continue;
      if(typeof v==='boolean') input(id).checked=v;
      else input(id).value=String(v);
    }
    for(const fit of ['contain','cover']) $(fit).setAttribute('aria-pressed',String(prefs.fit===fit));
    $('defaultCount').textContent=prefs.defaultColumns+' 列';
    $('gapCount').textContent=prefs.gap+' px';
  }
  function enter() {
    clearTimeout(scrollTimer);
    const next=scopeKey();
    if(next!==scope) {
      scope=next;
      pending=true;
      const n=read(sizeKey(),prefs.defaultColumns);
      zoom=Number.isFinite(n)?n:prefs.defaultColumns;
      const mode=scope && read(scope+'.sort','');
      input('sort').value=sorts.includes(mode)?mode:prefs.defaultSort;
      sync();
    }
    ($('sort') as HTMLSelectElement).options[0].disabled=trash;
    if(trash && value('sort')==='custom') input('sort').value='recent';
    return value('sort');
  }
  function filtered(){return Boolean(value('query')||value('type')||value('since'))}
  function remember() {
    if(!scope || !prefs.remember || pending || filtered() || !rows.length) return;
    const first=Math.floor(viewport.scrollTop/rowHeight)*columns;
    if(rows[first]) save(scope+'.anchor',rows[first].id);
  }
  function restore() {
    if(!pending) return;
    pending=false;
    const id=scope && prefs.remember && !filtered() && read(scope+'.anchor','');
    const index=id ? rows.findIndex(r=>r.id===id) : 0;
    viewport.scrollTop=Math.floor(Math.max(0,index)/columns)*rowHeight;
    draw();
  }
  let scrollTimer: ReturnType<typeof setTimeout>;
  viewport.addEventListener('scroll',()=>{
    clearTimeout(scrollTimer);
    if(prefs.remember && !pending) scrollTimer=setTimeout(remember,220);
  },{passive:true});
  function resize(index=Math.floor(viewport.scrollTop/rowHeight)*columns) {
    sync();
    draw();
    viewport.scrollTop=Math.floor(index/columns)*rowHeight;
    draw();
  }
  size.oninput=()=>{
    zoomAnchor ??= Math.floor(viewport.scrollTop/rowHeight)*columns;
    zoom=(prefs.maxColumns*100+100-Number(size.value))/100;
    resize(zoomAnchor);
  };
  size.onchange=()=>{
    if(Math.abs(zoom-Math.round(zoom))<.07) zoom=Math.round(zoom);
    resize(zoomAnchor);
    zoomAnchor=undefined;
    save(sizeKey(),zoom);
  };
  input('sort').onchange=action(async()=>{
    if(scope) save(scope+'.sort',value('sort'));
    viewport.scrollTop=0;
    await refresh();
  });
  function update(id:string) {
    if(id==='includeChildren' || id==='reset') descendants=!!collection && prefs.includeChildren;
    if(id==='defaultSort' || id==='reset') {
      input('sort').value=prefs.defaultSort;
      if(scope) save(scope+'.sort',prefs.defaultSort);
    }
    prefs.defaultColumns=Math.min(prefs.maxColumns,prefs.defaultColumns);
    if(id==='defaultColumns'||id==='reset') {
      zoom=prefs.defaultColumns;
      save(sizeKey(),zoom);
    }
    if(id==='independent') {
      const saved=read(sizeKey(),prefs.defaultColumns);
      zoom=Number.isFinite(saved)?saved:prefs.defaultColumns;
    }
    save(key,prefs);
    resize();
    if(['includeChildren','defaultSort','reset'].includes(id)) void action(refresh)();
  }
  for(const id of Object.keys(defaults)) {
    if(id==='fit') continue;
    const control=input(id);
    control.oninput=()=>{
      prefs[id]=typeof defaults[id]==='boolean'?control.checked:
        typeof defaults[id]==='number'?Number(control.value):control.value;
      update(id);
    };
  }
  for(const fit of ['contain','cover']) click(fit,()=>{prefs.fit=fit;update('fit')});
  click('resetPrefs',()=>{Object.assign(prefs,defaults);update('reset')});
  click('settings',()=>{
    $('backupState').textContent=state.name ? state.name+' · '+(state.externalError || state.protectionError ||
      (state.external?'自动备份位置 '+state.external:'尚未设置异盘自动备份')) : '还没有打开图库';
    dialog.showModal();
  });
  for(const name of ['doneSettings','closeSettings']) click(name,()=>dialog.close());
  const nav=$('prefsNav');
  for(const btn of nav.querySelectorAll<HTMLButtonElement>('button')) btn.onclick=()=>{
    for(const other of nav.querySelectorAll('button')) currentPage(other,other===btn);
    for(const page of $('pages').querySelectorAll('section')) page.hidden=page.id!==btn.dataset.section;
    $('pages').scrollTop=0;
  };
  for(const btn of dialog.querySelectorAll<HTMLButtonElement>('[data-command]')) btn.onclick=()=>{
    dialog.close();
    $(btn.dataset.command!).click();
  };
  click('filter',()=>{
    $('filters').hidden=!$('filters').hidden;
    $('filter').setAttribute('aria-pressed',String(!$('filters').hidden));
  });
  click('clearFilters',async()=>{
    input('type').value=input('since').value='';
    await refresh();
  });
  sync();
  return {prefs,enter,motion,remember,restore,filtered,get zoom(){return zoom}};
}

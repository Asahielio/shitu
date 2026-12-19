// Classic deferred script, sharing the workbench's focus, dialog and drag helpers.
function createFolderUI() {
  const tree = $('collections');
  const menu = $('folderMenu');
  let index = new Map<string,any>();
  let children = new Map<string|null,any[]>();
  let open = new Set<string>();
  let recent: string[] = [];
  let focusId = '';
  let key = '';
  let hoverTimer: ReturnType<typeof setTimeout>;

  function save() {
    if (!key) return;
    try { localStorage.setItem(key,JSON.stringify({expanded:[...open],recent})); } catch {}
  }
  function remember(id: string) {
    if (!id) return;
    recent = [id,...recent.filter(x=>x!==id)].slice(0,5);
    save();
  }
  function sync() {
    const next = state.libraryId ? 'folders.v1.'+state.libraryId : '';
    if (key!==next || !key) {
      key = next;
      focusId = '';
      open.clear();
      recent = [];
      menu.hidePopover();
      try {
        const stored = key && JSON.parse(localStorage.getItem(key) || '{}');
        if (Array.isArray(stored.expanded)) open = new Set(stored.expanded);
        if (Array.isArray(stored.recent)) recent = stored.recent.slice(0,5);
      } catch {}
    }
    index.clear();
    children.clear();
    for (const item of state.collections || []) {
      index.set(item.id,item);
      if (!children.has(item.parent)) children.set(item.parent,[]);
      children.get(item.parent)!.push(item);
    }
    recent = recent.filter(id=>index.has(id));
    for (const id of open) if (!index.has(id)) open.delete(id);
    heading();
    paint();
  }
  function path(id: string) {
    const parts = [];
    let item = index.get(id);
    while (item) { parts.unshift(item); item=index.get(item.parent); }
    return parts;
  }
  function label(id: string) { return path(id).map(item=>item.name).join(' › '); }
  function element(id: string) { return tree.querySelector<HTMLElement>('[data-group="'+CSS.escape(id)+'"]'); }
  function reveal(id: string) {
    for (const part of path(id).slice(0,-1)) open.add(part.id);
    focusId = id;
    save();
  }
  function enter(id: string) {
    reveal(id);
    switchView(id,false);
  }
  function heading() {
    const title = $('title');
    title.replaceChildren();
    title.title = '';
    if (!collection) title.textContent = trash?'回收站':inbox?'待分类':'全部素材';
    else {
      title.title = label(collection);
      for (const item of path(collection)) {
        if (item.id===collection) title.append(node('b',item.name));
        else {
          const link = button(item.name,()=>enter(item.id));
          link.title = label(item.id);
          title.append(link,node('i','›'));
        }
      }
      title.scrollLeft = title.scrollWidth;
    }
    $('descendants').hidden = !collection || !children.has(collection);
    if ($('descendants').hidden) descendants = false;
    $('descendants').setAttribute('aria-pressed',String(descendants));
  }
  function paint() {
    const previous = tree.contains(document.activeElement);
    const nodes: HTMLElement[] = [];
    function append(parent: string|null, depth: number) {
      for (const item of children.get(parent) || []) {
        const id = item.id;
        const row = button('',event=>{
          const part = (event.target as HTMLElement).dataset.part;
          if (part==='arrow') toggle(id);
          else if (part==='menu') showMenu(id,row);
          else enter(id);
        });
        row.dataset.group = id;
        row.dataset.total = String(item.total);
        row.setAttribute('role','treeitem');
        row.setAttribute('aria-level',String(depth));
        row.setAttribute('aria-selected',String(collection===id));
        const aggregate = collection===id ? descendants : gallery.prefs.includeChildren;
        const totalCount = aggregate ? item.combined : item.total;
        row.setAttribute('aria-label',label(id)+(aggregate?'，含子文件夹 ':'，本层 ')+totalCount+' 项');
        row.style.setProperty('--depth',String(Math.min(depth-1,5)));
        row.title = label(id);
        const arrow = node('span');
        arrow.className = 'branchArrow';
        if (children.has(id)) {
          row.setAttribute('aria-expanded',String(open.has(id)));
          arrow.dataset.part = 'arrow';
          arrow.title = open.has(id)?'折叠':'展开';
        }
        const name = node('span',item.name);
        name.className = 'folderName';
        const total = node('span');
        total.className = 'groupTotal';
        total.dataset.count = String(totalCount);
        const more = node('span','•••');
        more.dataset.part = 'menu';
        more.title = '更多操作';
        row.append(arrow,name,total,more);
        currentPage(row,collection===id);
        row.tabIndex = -1;
        row.onfocus = () => {
          if (focusId!==id) {
            const last = tree.querySelector<HTMLElement>('[tabindex="0"]');
            if (last) last.tabIndex=-1;
            focusId=id;
            row.tabIndex=0;
          }
        };
        row.oncontextmenu = e=>{e.preventDefault(); showMenu(id,row);};
        row.onpointerdown = e=>{
          if (!(e.target as HTMLElement).dataset.part) beginFolderDrag(e,id);
        };
        nodes.push(row);
        if (open.has(id)) append(id,depth+1);
      }
    }
    append(null,1);
    tree.replaceChildren(...nodes);
    const first = element(focusId) || element(collection) || nodes[0];
    if (first) {
      first.tabIndex=0;
      if (previous) first.focus({preventScroll:true});
    }
  }
  function toggle(id: string) {
    focusId=id;
    if (open.has(id)) open.delete(id);
    else open.add(id);
    save();
    paint();
    element(id)?.focus();
  }
  tree.onkeydown = e=>{
    const row = e.target as HTMLElement;
    const id = row.dataset.group;
    if (!id) return;
    let to;
    switch(e.key) {
      case 'ArrowUp': to=row.previousElementSibling; break;
      case 'ArrowDown': to=row.nextElementSibling; break;
      case 'Home': to=tree.firstElementChild; break;
      case 'End': to=tree.lastElementChild; break;
      case 'ArrowRight':
        if (children.has(id)) {
          if (!open.has(id)) toggle(id);
          else to=row.nextElementSibling;
        }
        break;
      case 'ArrowLeft':
        if (open.has(id) && children.has(id)) toggle(id);
        else to=element(index.get(id).parent || '');
        break;
      case 'F2': void action(()=>rename(id))(); break;
      case 'F10': if (!e.shiftKey) return; showMenu(id,row); break;
      default: return;
    }
    e.preventDefault();
    to?.focus();
  };

  function hover(target: HTMLElement|null) {
    clearTimeout(hoverTimer);
    const id = target?.dataset.group;
    if (!id || open.has(id) || !children.has(id)) return;
    hoverTimer=setTimeout(()=>{
      if (pointed!==target || !target.isConnected) return;
      open.add(id);
      save();
      paint();
      markGroup(element(id));
    },500);
  }
  function showMenu(id: string, row: HTMLElement) {
    if (busy || moving?.ghost) return;
    const item = index.get(id);
    const entry = (name: string, fn: ()=>any)=>button(name,action(()=>{
      menu.hidePopover();
      if (index.get(id)!==item) throw new Error('请重新选择文件夹');
      return fn();
    }));
    menu.replaceChildren(node('small',label(id)),
      entry('新建子文件夹',()=>create(id)),
      entry('重命名',()=>rename(id)),
      entry('移动到…',()=>pickParent(id)),
      ...(item.parent?[entry('移到顶层',()=>move(id,null,state.epoch))]:[]),
      entry('解散文件夹',()=>dissolve(id)));
    menu.showPopover();
    const r=row.getBoundingClientRect();
    menu.style.left=Math.max(8,Math.min(innerWidth-menu.offsetWidth-8,r.right-22))+'px';
    menu.style.top=Math.max(8,Math.min(innerHeight-menu.offsetHeight-8,r.top))+'px';
    menu.querySelector('button')?.focus();
  }
  function nameField(text='') {
    const el = field('name','文件夹名称',text);
    const input = el.querySelector('input')!;
    input.maxLength=150;
    input.required=true;
    return el;
  }
  async function create(parent: string|null=null) {
    const epoch=state.epoch;
    const data = await ask(parent?'新建子文件夹':'新建文件夹',
      [node('p',parent?label(parent):'顶层'),nameField()]);
    if (!data) return;
    const id=await api.collection(epoch,data.name,parent,[]);
    if (parent) open.add(parent);
    enter(id);
  }
  async function rename(id: string) {
    const epoch=state.epoch;
    const data=await ask('重命名',[node('p',label(id)),nameField(index.get(id).name)]);
    if (data && await api.changeCollection(epoch,id,{name:data.name})) await refresh();
  }
  async function move(id: string, parent: string|null, epoch: number) {
    if (!await api.changeCollection(epoch,id,{parent})) return;
    if (parent) { reveal(parent); open.add(parent); }
    focusId=id;
    save();
    await refresh();
    element(id)?.scrollIntoView({block:'nearest'});
    notice('已移至「'+(parent?label(parent):'顶层')+'」',true);
  }
  async function dissolve(id: string) {
    const epoch=state.epoch;
    const info=await api.dissolution(epoch,id);
    const confirm=await ask('解散文件夹',[node('p',label(id)),
      node('p',info.children.length+' 个子文件夹将提升一级，'+info.unfiled+' 项将回到待分类。所有原图都会保留。')]);
    if (!confirm) return;
    await api.removeCollection(epoch,id);
    if (collection===id) enter(info.row.parent || '');
    else await refresh();
    notice('文件夹已解散，可撤销',true);
  }

  // The same path picker serves both destination choice and creating a folder
  // with the selected items. Same-name siblings in different branches stay distinct.
  async function picker(movingId='') {
    const search = field('search','搜索文件夹路径');
    const input = search.querySelector('input')!;
    input.placeholder='输入名称或路径';
    const list=document.createElement('select');
    list.size=7;
    list.name='target';
    list.required=true;
    list.setAttribute('aria-label','目标文件夹');
    list.className='folderPicker';
    const hint=node('p');
    hint.className='pickerPath';
    const createLabel=node('label','新建并加入');
    const checked=document.createElement('input');
    checked.type='checkbox';
    createLabel.prepend(checked);
    createLabel.className='newAndAdd';
    const extra=nameField();
    const name=extra.querySelector('input')!;
    const paths=[...index.keys()].filter(id=>!movingId || !path(id).some(p=>p.id===movingId))
      .map(id=>({id,text:label(id)})).sort((a,b)=>a.text.localeCompare(b.text,'zh-CN'));
    const order=new Map(recent.map((id,i)=>[id,i]));
    if (!movingId) paths.sort((a,b)=>(order.get(a.id)??99)-(order.get(b.id)??99));
    function describe() {
      const text=list.value==='root'?'顶层':label(list.value);
      hint.textContent=list.selectedIndex<0?'没有匹配的文件夹':(checked.checked?'新建位置　':'目标　')+text;
    }
    function filter() {
      const old=list.value;
      const words=input.value.toLowerCase().split(/[\s/›>]+/).filter(Boolean);
      const nodes=paths.filter(p=>words.every(w=>p.text.toLowerCase().includes(w)))
        .map(p=>new Option((!movingId && order.has(p.id)?'最近　':'')+p.text,p.id));
      if ((movingId || checked.checked) && !words.length) nodes.unshift(new Option('顶层','root'));
      list.replaceChildren(...nodes);
      list.selectedIndex=Math.max(0,nodes.findIndex(n=>n.value===old));
      describe();
    }
    function mode() {
      name.disabled=extra.hidden=!checked.checked;
      filter();
    }
    input.oninput=filter;
    input.onkeydown=e=>{
      if (!e.isComposing && ['ArrowUp','ArrowDown'].includes(e.key)) {
        e.preventDefault();
        list.selectedIndex=Math.max(0,Math.min(list.length-1,list.selectedIndex+(e.key==='ArrowDown'?1:-1)));
        describe();
      }
    };
    list.onchange=describe;
    list.ondblclick=()=>{ if (!checked.checked && list.value) form.querySelector('button.primary')?.click(); };
    checked.onchange=mode;
    checked.checked=!movingId && !paths.length;
    mode();
    const result=await ask(movingId?'移动文件夹':'加入文件夹',
      [...(movingId?[node('p',label(movingId))]:[]),search,list,hint,...(movingId?[]:[createLabel,extra])]);
    if (!result?.target) return;
    return {parent:result.target==='root'?null:result.target,name:result.name};
  }
  async function pickParent(id: string) {
    const epoch=state.epoch;
    const result=await picker(id);
    if (result) await move(id,result.parent,epoch);
  }
  async function assign(ids: string[], dest: string|null, epoch: number, unlink?: string, name?: string) {
    const pending=inbox;
    const removed=new Set(ids);
    const last=rows.findLastIndex(r=>removed.has(r.id));
    const next=rows[last+1]?.id;
    const position=viewport.scrollTop;
    if (name!==undefined) {
      const parent=dest;
      dest=await api.collection(epoch,name,parent,ids);
      if (parent) { reveal(parent); open.add(parent); }
    } else if (dest) {
      await api.edit(ids,{collection:dest,unlink},epoch);
      reveal(dest);
    } else return;
    if (epoch!==state.epoch) return;
    remember(dest);
    await refresh();
    if (epoch!==state.epoch) return;
    if (pending && inbox && rows.length) {
      viewport.scrollTop=position;
      const at=rows.findIndex(r=>r.id===next);
      choose(at<0?rows.length-1:at,false,false,true);
    }
    notice(ids.length+' 项已'+(unlink?'移至':'加入')+'「'+label(dest)+'」',true);
    element(dest)?.classList.add('landed');
  }
  async function chooseTarget() {
    const epoch=state.epoch, ids=selectedIds();
    if (!ids.length) return;
    const result=await picker();
    if (result) await assign(ids,result.parent,epoch,undefined,result.name);
  }
  function emptyChildren() {
    const links=node('div');
    links.className='childLinks';
    for (const entry of children.get(collection) || []) {
      const link=button(entry.name,()=>enter(entry.id));
      link.title=label(entry.id);
      links.append(link);
    }
    return links;
  }
  return {sync,label,hover,move,create,assign,chooseTarget,emptyChildren,remember};
}

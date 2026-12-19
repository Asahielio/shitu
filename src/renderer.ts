const $ = (id: string) => document.getElementById(id)!;
const api = window.shitu;
let state: any = {};
let rows: any[] = [];
let collection = '';
let trash = false;
let inbox = false;
let descendants = false;
let selected = new Set<string>();
let active = -1;
let anchor = -1;
let previewIndex = -1;
let busy = false;
let dragKey = '';
let dragPending = '';
let dragToken = '';
let lastFailures: any[] = [];
let lastBatch = '';
let queryGeneration = 0;
let columns = 1;
let rowHeight = 202;
const tiles = new Map<string, HTMLElement>();
const grid = $('grid');
const viewport = $('viewport');
const preview = $('previewDialog') as HTMLDialogElement;
const format = new Intl.NumberFormat('zh-CN');
const date = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short' });

function node(tag: string, text = '') {
  const element = document.createElement(tag);
  element.textContent = text;
  return element;
}
function button(text: string, action: (event: MouseEvent) => void) {
  const element = node('button', text);
  element.onclick = action;
  return element;
}
let noticeTimer: ReturnType<typeof setTimeout>;
function notice(text: string, transient = false) {
  clearTimeout(noticeTimer);
  $('status').textContent = text;
  if (transient) noticeTimer = setTimeout(() => { $('status').textContent = ''; }, 4500);
}
function action(fn: (...args: any[]) => any) {
  return async (...args: any[]) => {
    try { return await fn(...args); }
    catch (error) { notice(error.message.replace(/^Error invoking remote method '[^']+': Error: /, '')); }
  };
}
function click(id: string, fn: () => any) { $(id).onclick = action(fn); }
function value(id: string) { return ($(id) as HTMLInputElement).value; }
function media(mode: string, id: string) { return `shitu-media://${mode}/${id}?v=${state.epoch}`; }
function formatLabel(type: string) {
  if (['jpg', 'jpeg', 'png', 'gif', 'webp', 'heic', 'bmp', 'tiff', 'tif', 'svg'].includes(type)) return `${type.toUpperCase()} 图片`;
  if (['mp4', 'mov', 'webm', 'mkv'].includes(type)) return `${type.toUpperCase()} 视频`;
  if (['mp3', 'wav', 'flac', 'm4a'].includes(type)) return `${type.toUpperCase()} 音频`;
  return type ? `${type.toUpperCase()} 文件` : '文件';
}
function imageAsset(item: any) { return ['jpg', 'jpeg', 'png'].includes(item.type); }
// Large originals bypass nativeImage in the main process. Decode only one
// visible fallback at a time and retain just its small raster on the tile.
let largeThumbQueue = Promise.resolve();
function renderImage(item: any, mode: string, surface: HTMLElement) {
  surface.dataset.asset = item.id;
  surface.textContent = formatLabel(item.type);
  if (!imageAsset(item)) return;
  const image = new Image();
  image.alt = '';
  image.decoding = 'async';
  image.onload = () => { if (surface.dataset.asset === item.id) surface.replaceChildren(image); };
  image.onerror = () => {
    const source = media('preview', item.id);
    largeThumbQueue = largeThumbQueue.then(async () => {
      if (!surface.isConnected) return;
      const original = new Image();
      original.src = source;
      await original.decode();
      if (!surface.isConnected) return;
      const w = original.naturalWidth, h = original.naturalHeight;
      const scale = Math.min(1,400/Math.max(w,h));
      const small = document.createElement('canvas');
      small.width = Math.max(1,Math.round(w*scale));
      small.height = Math.max(1,Math.round(h*scale));
      small.getContext('2d')!.drawImage(original,0,0,small.width,small.height);
      surface.replaceChildren(small);
    }).catch(() => { surface.textContent = formatLabel(item.type); });
  };
  image.src = media(mode, item.id);
}

function switchView(id: string, deleted: boolean, query = '', unfiled = false) {
  gallery.remember();
  finishGroupDrag();
  inbox = unfiled; descendants = Boolean(id) && gallery.prefs.includeChildren;
  collection = id; trash = deleted; selected.clear(); active = anchor = -1;
  ($('query') as HTMLInputElement).value = query;
  viewport.scrollTop = 0;
  void action(refresh)();
}
function currentPage(element: HTMLElement, on: boolean) {
  if (on) element.setAttribute('aria-current', 'page'); else element.removeAttribute('aria-current');
}
function sidebar() {
  document.body.classList.toggle('noLibrary', !state.name);
  $('libraryName').hidden = !state.name;
  $('libraryName').textContent = $('libraryName').title = state.name || '';
  $('tagTitle').hidden = !state.tags?.length;
  currentPage($('all'), !trash && !collection && !inbox);
  currentPage($('inbox'), inbox);
  currentPage($('trash'), trash);
  for (const id of ['all','inbox','trash']) {
    const el = $(id);
    const badge = el.querySelector('span') || node('span');
    badge.className = 'groupTotal';
    badge.dataset.count = String(state.counts?.[id+'Count'] ?? 0);
    el.append(badge);
  }
  folders.sync();
  $('tags').replaceChildren(...(state.tags ?? []).map(tag => button(tag, () => switchView('', false, tag))));
  const old = value('type');
  const type = $('type') as HTMLSelectElement;
  type.replaceChildren(new Option('全部格式', ''), ...(state.types ?? []).map(t => new Option(formatLabel(t), t)));
  type.value = (state.types ?? []).includes(old) ? old : '';
  $('inspector').hidden = !state.name || $('inspect').getAttribute('aria-pressed') === 'false';
  document.querySelectorAll('[data-library]').forEach((el: HTMLButtonElement) => { el.disabled = !state.name; });
}

async function refresh() {
  finishGroupDrag();
  const ticket = ++queryGeneration;
  const previousId = rows[active]?.id;
  const snapshot = await api.state();
  if (ticket !== queryGeneration) return;
  if (snapshot.epoch !== state.epoch) {
    if (state.epoch === undefined && snapshot.startupError) notice(snapshot.startupError);
    gallery.remember();
    selected.clear(); collection = ''; active = anchor = -1; trash = inbox = descendants = false;
    lastFailures = []; lastBatch = ''; $('failed').hidden = true;
    finishGroupDrag();
    dragKey = dragPending = dragToken = '';
  }
  if (snapshot.recoveredWithoutFolder && (snapshot.epoch!==state.epoch || snapshot.recoveredWithoutFolder!==state.recoveredWithoutFolder))
    notice(snapshot.recoveredWithoutFolder+' 项导入的原文件夹已移除，已保留素材。请检查「待分类」或原有归属。');
  state = snapshot;
  $('warning').hidden = !state.externalError && !state.protectionError && !state.discoveryError;
  $('warning').textContent = state.externalError ? '异盘备份异常' : state.protectionError ? '备份异常' : '自动查找异常';
  $('warning').title = state.externalError || state.protectionError || state.discoveryError || '';
  $('undo').title = '撤销整理 · 可撤销 ' + (state.undoCount || 0) + ' 步';
  if (collection && !state.collections?.some(group => group.id === collection)) collection = '';
  const side = $('collections').parentElement!;
  const old = side.querySelector('[aria-current=page]') as HTMLElement | null;
  const previousTop = old?.getBoundingClientRect().top;
  const previousKey = old?.dataset.group || old?.id;
  sidebar();
  const sort=gallery.enter();
  $('filter').classList.toggle('hasFilter',Boolean(value('since')||value('type')));
  const next = side.querySelector('[aria-current=page]') as HTMLElement | null;
  if (next && previousTop !== undefined && previousKey !== (next.dataset.group || next.id)
      && gallery.motion()) {
    const offset = previousTop-next.getBoundingClientRect().top;
    next.animate([{transform:'translateY('+offset+'px)'},{transform:'translateY(0)'}],
      {pseudoElement:'::after',duration:260,easing:'cubic-bezier(.2,.8,.2,1)'});
  }
  const issues = $('issues');
  issues.hidden = !state.issues?.length;
  issues.textContent = `${state.issues?.length ?? 0} 项待修复`;
  const dateValue = value('since');
  const since = dateValue ? new Date(dateValue + 'T00:00:00').getTime() : '';
  const result = await api.browse({ query: value('query'), collection, trash, inbox, descendants, sort, type: value('type'), since });
  if (ticket !== queryGeneration) return;
  rows = result;
  loadedTicket=ticket;
  if (preview.open) {
    previewIndex = rows.findIndex(item => item.id === preview.dataset.asset);
    if (previewIndex < 0) preview.close();
    else updateArrows(previewIndex);
  }
  const ids = new Set(rows.map(item => item.id));
  selected = new Set([...selected].filter(id => ids.has(id)));
  active = previousId ? rows.findIndex(item => item.id === previousId) : -1;
  if (active < 0 && rows.length) active = 0;
  anchor = active;
  $('count').textContent = state.name ? `${format.format(rows.length)} 项` : '';
  $('empty').hidden = Boolean(rows.length);
  const empty = $('empty');
  empty.replaceChildren();
  if (!state.name) {
    const logo = new Image();
    logo.src = './icon.png';
    logo.alt = '';
    const open = button('打开库', () => $('open').click());
    open.className = 'primary';
    empty.append(logo, open, button('新建库', () => $('new').click()));
  } else if (!rows.length) {
    const filtered = value('query') || value('type') || value('since');
    const links = folders.emptyChildren();
    if (links.childElementCount && !filtered && !descendants) empty.append(links);
    else empty.append(node('p', filtered ? '没有匹配的素材' : trash ? '回收站为空' : inbox ? '都整理好了' : '拖入文件或文件夹'));
  }
  // Keep decoded pixels and focus across sorts, but invalidate failed or repaired items.
  const issuesNow=new Set((state.issues || []).map(i=>i.id));
  for (const [id,tile] of tiles) {
    if(!ids.has(id) || tile.dataset.epoch!==String(state.epoch) || issuesNow.has(id) || !tile.querySelector('img,canvas')) {
      tile.remove();
      tiles.delete(id);
    }
  }
  draw();
  gallery.restore();
  drawSelection();
}

function draw() {
  const width = grid.clientWidth;
  const {prefs,zoom}=gallery;
  columns=Math.floor(zoom);
  const gap=Math.min(prefs.gap,Math.floor(width/(columns*2)));
  const tileWidth=Math.max(1,(width+gap)/zoom-gap);
  const inset=Math.max(0,(width+gap-columns*(tileWidth+gap))/2);
  const labelHeight=prefs.names?32:0;
  const available=Math.max(48,viewport.clientHeight-labelHeight-24);
  rowHeight=Math.round(Math.min(available,tileWidth*(columns===1 ? .94 : .8)))+labelHeight+gap;
  geometry={tileWidth,inset,gap};
  grid.classList.toggle('single',columns===1);
  $('columnCount').textContent=columns+' 列';
  $('size').setAttribute('aria-valuetext',columns+' 列，每张宽约 '+Math.round(tileWidth)+' 像素');
  grid.style.height = rows.length ? `${Math.ceil(rows.length / columns) * rowHeight - gap}px` : '0px';
  const start = Math.max(0, (Math.floor(viewport.scrollTop / rowHeight) - 2) * columns);
  const end = Math.min(rows.length, (Math.ceil((viewport.scrollTop + viewport.clientHeight) / rowHeight) + 2) * columns);
  const indices = new Set<number>();
  for (let index = start; index < end; index++) indices.add(index);
  if (active >= 0 && active < rows.length) indices.add(active);
  if(moving?.ghost && moving.tile.dataset.index) indices.add(Number(moving.tile.dataset.index));
  const ids = new Set([...indices].map(index => rows[index].id));
  for (const [id, tile] of tiles) {
    if (!ids.has(id)) { tile.remove(); tiles.delete(id); }
  }
  for (const index of indices) {
    const item = rows[index];
    let tile = tiles.get(item.id);
    if (!tile) {
      tile = node('div');
      tile.dataset.epoch=String(state.epoch);
      tile.className = 'tile'; tile.id = 'asset-' + item.id; tile.setAttribute('role', 'option');
      tile.setAttribute('aria-label', item.name);
      tile.title = item.name;
      tile.onpointerdown = event => beginGroupDrag(event, tile, item.id);
      const surface = node('div'); surface.className = 'surface';
      renderImage(item, 'thumb', surface);
      const label = node('div', item.name); label.className = 'tileName'; label.title = item.name;
      tile.append(surface, label);
      tile.onclick = event => choose(Number(tile.dataset.index), event.metaKey || event.ctrlKey, event.shiftKey, true);
      tile.ondblclick = () => showPreview(Number(tile.dataset.index));
      tile.oncontextmenu = event => {
        event.preventDefault();
        if (!selected.has(item.id)) choose(Number(tile.dataset.index), false, false, true);
        const menu = $('moreActions') as HTMLDetailsElement;
        menu.open = true;
        $('noteAction').focus();
      };
      tile.ondragstart = event => {
        event.preventDefault();
        if (!tile.draggable) return;
        const key = (selected.has(item.id) ? [...selected] : [item.id]).join(',');
        if (key === dragKey && dragToken) {
          api.startDrag(dragToken); dragKey = dragToken = '';
        }
        else {
          notice('正在准备原件…');
          void prepareDrag(key);
        }
      };
      grid.append(tile);
      tiles.set(item.id, tile);
    }
    tile.dataset.index=String(index);
    tile.style.width=tileWidth+'px';
    tile.style.height=(rowHeight-gap)+'px';
    tile.style.left=(inset+(index%columns)*(tileWidth+gap))+'px';
    tile.style.top=(Math.floor(index/columns)*rowHeight)+'px';
    if(moving?.ghost) tile.classList.toggle('inFlight',moving.chosen?.has(item.id) ?? false);
    tile.tabIndex = index === active ? 0 : -1;
    tile.setAttribute('aria-selected', String(selected.has(item.id)));
    tile.setAttribute('aria-posinset', String(index + 1));
    tile.setAttribute('aria-setsize', String(rows.length));
  }
  // Absolute positioning alone would leave screen readers on the old sequence.
  if(!moving) {
    let cursor=grid.firstElementChild;
    for(const index of [...indices].sort((a,b)=>a-b)) {
      const tile=tiles.get(rows[index].id)!;
      if(cursor!==tile) grid.moveBefore(tile,cursor);
      cursor=tile.nextElementSibling;
    }
  }
}

let loadedTicket=0;
let ordering=false;
let geometry={tileWidth:0,inset:0,gap:0};
// Only dropping on a sidebar folder can change membership. Alt drags out a file.
type GroupDrag = {
  folder?: string, pointer: number, tile: HTMLElement, ids: string[], source: string, epoch: number,
  chosen?: Set<string>, destination?: number, block?: number[], regular?: number[], positions?: number[],
  x: number, y: number, ghost?: HTMLElement, frame?: number, last?: PointerEvent
};
let moving: GroupDrag | undefined;
let pointed: HTMLElement | null = null;
function groupAt(x: number,y: number) {
  return document.elementFromPoint(x,y)?.closest<HTMLElement>('[data-group]') ?? null;
}
function markGroup(target: HTMLElement | null) {
  if (target === pointed) return;
  pointed?.classList.remove('dropTarget');
  pointed = target;
  pointed?.classList.add('dropTarget');
  folders.hover(target);
}
function finishGroupDrag() {
  if (!moving) return;
  const d = moving;
  if (d.ghost) {
    const block = (event: MouseEvent) => {
      if (d.tile.contains(event.target as Node)) event.stopImmediatePropagation();
    };
    document.addEventListener('click',block,true);
    setTimeout(() => document.removeEventListener('click',block,true),0);
  }
  clearSlot(d);
  moving = undefined;
  if (d.frame) cancelAnimationFrame(d.frame);
  if (d.ghost?.id) d.ghost.remove();
  if (d.tile.hasPointerCapture(d.pointer)) d.tile.releasePointerCapture(d.pointer);
  document.body.classList.remove('grouping');
  document.querySelectorAll('.inFlight').forEach(t => t.classList.remove('inFlight'));
  markGroup(null);
}
function beginFolderDrag(e: PointerEvent,id: string) {
  if (busy || e.button!==0 || !e.isPrimary || e.pointerType==='touch') return;
  finishGroupDrag();
  moving = {pointer:e.pointerId,tile:$('collections'),ids:[],folder:id,
    source:id,epoch:state.epoch,x:e.clientX,y:e.clientY};
}
function beginGroupDrag(e: PointerEvent,tile: HTMLElement,id: string) {
  if (e.button !== 0 || !e.isPrimary) return;
  tile.draggable = e.altKey;
  if (ordering || loadedTicket!==queryGeneration || e.altKey || trash || busy || e.pointerType === 'touch') return;
  finishGroupDrag();
  moving = {pointer:e.pointerId,tile,ids:selected.has(id)?[...selected]:[id],
    source:descendants?'':collection,epoch:state.epoch,x:e.clientX,y:e.clientY};
}
function hoverGroup(d: GroupDrag,e: PointerEvent) {
  if(!d.folder) {
    const index=dropIndex(e);
    if(index!==undefined) {
      markGroup(null);
      displaySlot(d,index,e);
      return;
    }
    clearSlot(d);
    d.ghost!.classList.remove('picture');
    d.ghost!.style.width=d.ghost!.style.height='';
  }
  const target = groupAt(e.clientX,e.clientY);
  const same = target && target.dataset.group === d.source;
  markGroup(same ? null : target);
  const copy = !d.folder && (!d.source || e.ctrlKey || e.metaKey);
  const hint = same ? '已在当前文件夹' : target
    ? (copy ? '加入「' : '移至「') + folders.label(target.dataset.group!) + '」'
    : state.collections.length ? '拖至左侧文件夹' : '请先新建文件夹';
  d.ghost!.textContent = (d.folder?'文件夹':d.ids.length + ' 项')+' · '+hint;
}
function scrollGroups(d: GroupDrag) {
  const side = $('collections').parentElement!;
  const tick = () => {
    if (moving !== d || !d.last) return;
    const {clientX:x,clientY:y} = d.last;
    const r = side.getBoundingClientRect();
    if (x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) {
      const dy = y < r.top+35 ? -7 : y > r.bottom-35 ? 7 : 0;
      if (dy) { side.scrollTop += dy; hoverGroup(d,d.last); }
    }
    if(!d.folder && dropIndex(d.last)!==undefined) {
      const box=viewport.getBoundingClientRect();
      const dy=y<box.top+42?-12:y>box.bottom-42?12:0;
      if(dy) {
        const before=viewport.scrollTop;
        viewport.scrollTop+=dy;
        if(before!==viewport.scrollTop) {draw();hoverGroup(d,d.last)}
      }
    }
    d.frame = requestAnimationFrame(tick);
  };
  tick();
}
document.addEventListener('pointermove', e => {
  const d = moving;
  if (!d || e.pointerId !== d.pointer) return;
  if (!(e.buttons & 1) || !d.tile.isConnected) { finishGroupDrag(); return; }
  d.last = e;
  if (!d.ghost) {
    if (Math.hypot(e.clientX-d.x,e.clientY-d.y)<6) return;
    d.tile.setPointerCapture(e.pointerId);
    d.chosen = new Set(d.ids);
    d.ghost = node('div');
    d.ghost.id = 'groupGhost';
    document.body.append(d.ghost);
    document.body.classList.add('grouping');
    for (const id of d.ids) tiles.get(id)?.classList.add('inFlight');
    scrollGroups(d);
  }
  hoverGroup(d,e);
  if(d.ghost.classList.contains('picture')) return;
  d.ghost.style.left = Math.min(e.clientX+16,innerWidth-d.ghost.offsetWidth-8)+'px';
  d.ghost.style.top = Math.min(e.clientY+14,innerHeight-44)+'px';
});
document.addEventListener('pointerup', e => {
  const d = moving;
  if (!d || d.pointer !== e.pointerId) return;
  const target = groupAt(e.clientX,e.clientY);
  const dest = target?.dataset.group;
  const index=d.ghost && !d.folder ? dropIndex(e) : undefined;
  if(index!==undefined && d.epoch===state.epoch && !busy && !trash) {
    e.preventDefault();
    displaySlot(d,index,e);
    const start=d.destination!;
    const permutation=d.regular!.slice(0,start).concat(d.block!,d.regular!.slice(start));
    const from=d.ghost!.getBoundingClientRect();
    finishGroupDrag();
    const before=rows.map(row=>row.id);
    const after=permutation.map(i=>before[i]);
    if(after.every((id,i)=>id===before[i])) return;
    const view={collection,inbox,descendants};
    const ticket=queryGeneration;
    const asset=before[Number(d.tile.dataset.index)];
    // Land immediately, without waiting for the disk or the backup drive.
    // Always reconcile with the committed order, including after a rejected write.
    const focus=before[active], rangeStart=before[anchor];
    rows=permutation.map(i=>rows[i]);
    active=after.indexOf(focus);
    anchor=after.indexOf(rangeStart);
    draw();
    const tile=tiles.get(asset);
    if(tile && gallery.motion()) {
      const to=tile.getBoundingClientRect();
      const x=from.x+from.width/2-to.x-to.width/2,y=from.y+from.height/2-to.y-to.height/2;
      tile.animate([{transform:'translate('+x+'px,'+y+'px) scale('+(from.width/to.width)+') rotate(-3deg)'},{transform:'none'}],
        {duration:260,easing:'cubic-bezier(.2,.82,.22,1)'});
    }
    ordering=true;
    void action(async()=>{
      try {
        await api.reorder(d.epoch,view,before,after);
        if(ticket===queryGeneration) notice('已调整顺序，可撤销',true);
      } finally {
        ordering=false;
        if(ticket===queryGeneration) await refresh();
      }
    })();
    return;
  }
  if(d.ghost && !d.folder && !target && viewport.contains(document.elementFromPoint(e.clientX,e.clientY))) {
    finishGroupDrag();
    notice(gallery.filtered()?'清除搜索和筛选后可拖动排序':'请选择「自定义排序」后拖动',true);
    return;
  }
  if (target && d.ghost && dest !== d.source && !busy &&
      gallery.motion()) {
    const ghost = d.ghost;
    const r = target.getBoundingClientRect(), g = ghost.getBoundingClientRect();
    const dx = r.left+r.width/2-g.left-g.width/2;
    const dy = r.top+r.height/2-g.top-g.height/2;
    const flight = ghost.animate([
      {transform:'scale(1)',opacity:1},
      {transform:'translate('+dx+'px,'+dy+'px) scale(.28)',opacity:0}
    ],{duration:235,easing:'cubic-bezier(.32,0,.6,1)',fill:'forwards'});
    ghost.removeAttribute('id');
    ghost.className = 'landingGhost';
    flight.onfinish = flight.oncancel = () => ghost.remove();
  }
  finishGroupDrag();
  if (!d.ghost) return;
  e.preventDefault();
  if (!dest || dest === d.source || d.epoch !== state.epoch || (trash && !d.folder) || busy) {
    if ((document.elementFromPoint(e.clientX,e.clientY) as Element)?.closest('#inbox'))
      notice('移出最后一个文件夹后，素材会自动回到待分类',true);
    else if (!state.collections.length) notice('请先新建文件夹');
    return;
  }
  const unlink = d.source && !e.ctrlKey && !e.metaKey ? d.source : undefined;
  void action(() => d.folder ? folders.move(d.folder,dest,d.epoch)
    : folders.assign(d.ids,dest,d.epoch,unlink))();
});
document.addEventListener('pointercancel',finishGroupDrag);
window.addEventListener('blur',finishGroupDrag);
document.addEventListener('keydown',e => {
  if (e.key === 'Escape') {
    finishGroupDrag();
    document.querySelectorAll('.menu[open]').forEach(menu => menu.removeAttribute('open'));
  }
});
document.addEventListener('click', e => {
  const el = e.target as Element;
  document.querySelectorAll('.menu[open]').forEach(menu => {
    if (!menu.contains(el) || el.closest('button')) menu.removeAttribute('open');
  });
});

function prepareDrag(key: string) {
  if (!key || key === dragPending || (dragToken && key === dragKey)) return;
  dragPending = key;
  const token = crypto.randomUUID();
  const requestEpoch = state.epoch;
  return action(async () => {
    await api.prepareDrag(key.split(',')[0], key.split(','), token);
    if (dragPending === key && state.epoch === requestEpoch) { dragKey = key; dragToken = token; notice('按住 Alt / Option 再次拖出'); }
  })().finally(() => { if (dragPending === key && state.epoch === requestEpoch) dragPending = ''; });
}

function choose(index: number, toggle: boolean, range: boolean, focus = false) {
  if (!rows[index]) return;
  const id = rows[index].id;
  if (range && anchor >= 0) {
    selected = new Set(rows.slice(Math.min(anchor, index), Math.max(anchor, index) + 1).map(a => a.id));
  } else {
    if (toggle) { if (!selected.delete(id)) selected.add(id); }
    else selected = new Set([id]);
    anchor = index;
  }
  active = index;
  draw();
  if (focus) tiles.get(id)?.focus({ preventScroll: true });
  tiles.get(id)?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  drawSelection();
}
function drawSelection() {
  const count = selected.size;
  $('batch').hidden = !state.name || !count;
  $('undo').hidden = !state.name;
  $('selection').textContent = count ? `已选 ${count} 项` : '未选择素材';
  for (const id of ['preview','export','noteAction','move','unlink','sendTrash','recover','purge']) {
    ($(id) as HTMLButtonElement).disabled = !count;
  }
  $('recover').hidden = $('purge').hidden = !trash;
  $('sendTrash').hidden = $('move').hidden = trash;
  $('unlink').hidden = trash || !collection || descendants;
  const detail = $('details');
  detail.replaceChildren();
  if (!count) { detail.textContent = '未选中素材'; return; }
  if (count > 1) { detail.textContent = `已选 ${count} 项`; return; }
  const selectedId = [...selected][0];
  const item = rows.find(a => a.id === selectedId);
  if (!item) return;
  detail.append(node('strong', item.name), node('p', `${formatLabel(item.type)} · ${format.format(item.bytes)} 字节`),
    node('p', date.format(item.added)));
  for (const tag of item.tags) { const pill = node('span', tag); pill.className = 'chip'; detail.append(pill); }
  if (item.note) detail.append(node('p', item.note));
}

function showPreview(index: number) {
  const item = rows[index];
  if (!item || (preview.open && !window.viewer.leave())) return;
  previewIndex = index;
  preview.dataset.asset = item.id;
  if (selected.size <= 1) choose(index, false, false);
  $('previewName').textContent = item.name;
  updateArrows(index);
  if (!preview.open) preview.showModal();
  window.viewer.open(item);
}
function updateArrows(index: number) {
  ($('previous') as HTMLButtonElement).disabled = index < 1;
  ($('next') as HTMLButtonElement).disabled = index >= rows.length - 1;
}

const form = $('formDialog') as HTMLDialogElement;
form.setAttribute('aria-labelledby', 'formTitle');
function field(name: string, label: string, text = '', multiline = false) {
  const wrapper = node('label', label);
  const control = multiline ? document.createElement('textarea') : document.createElement('input');
  control.name = name; control.value = text; wrapper.append(control);
  return wrapper;
}
let pendingDialog: Promise<Record<string,string> | undefined> | undefined;
async function ask(title: string, fields: HTMLElement[]) {
  // The browser queues the close event after removing the open attribute.
  // Consume it before reusing the form for a different operation.
  while (pendingDialog) await pendingDialog;
  $('formTitle').textContent = title; $('fields').replaceChildren(...fields);
  const first = $('fields').querySelector('input,textarea,select');
  first?.setAttribute('autofocus', '');
  form.returnValue = '';
  form.showModal();
  pendingDialog = new Promise<Record<string, string> | undefined>(resolve => {
    form.addEventListener('close', () => {
      pendingDialog = undefined;
      resolve(form.returnValue === 'ok'
      ? Object.fromEntries(new FormData(form.querySelector('form')!)) : undefined);
    }, { once: true });
  });
  return pendingDialog;
}
form.addEventListener('keydown', event => {
  if (event.key === 'Enter' && (event.isComposing || event.keyCode === 229)) event.preventDefault();
});

function imported(result: any) {
  if (!result) return;
  lastFailures = result.failures;
  lastBatch = result.batchId;
  $('failed').hidden = !lastFailures.length;
  const summary = [
    result.cancelled && '已取消',
    result.added && `已导入 ${result.added} 项`,
    result.duplicate && `重复 ${result.duplicate} 项`,
    result.trashed && `回收站已有 ${result.trashed} 项，请先恢复`,
    result.failures.length && `失败 ${result.failures.length} 项`
  ].filter(Boolean);
  notice(summary.join(' · ') || '没有可导入的文件', !lastFailures.length);
}
async function runImport(start: () => any, target = currentCollection()) {
  if (!state.name || busy) return;
  busy = true;
  $('cancel').hidden = false;
  try {
    const result=await start();
    imported(result);
    if (target && (result?.added || result?.duplicate)) folders.remember(target);
    await refresh();
  }
  finally { $('cancel').hidden = true; busy = false; }
}
const selectedIds = () => [...selected];
const currentCollection = () => !trash && collection ? collection : null;
async function edit(change: any) { await api.edit(selectedIds(), change, state.epoch); await refresh(); }

click('new', async () => { if (await api.chooseLibrary(true)) { notice(''); await refresh(); } });
click('open', async () => { if (await api.chooseLibrary(false)) { notice(''); await refresh(); } });
click('findLibraries', async () => {
  notice('正在查找本机图库…');
  const paths = await api.findLibraries();
  if (!paths.length) return notice('未找到已登记的图库，请连接原硬盘或用「打开库」选择原文件夹');
  notice('');
  const select = document.createElement('select');
  select.name = 'index';
  paths.forEach((path,i)=>select.add(new Option(path,String(i))));
  const label = node('p',paths[0]);
  select.onchange = () => {label.textContent = paths[select.selectedIndex];};
  const choice = await ask('查找本机图库',[select,label,node('p','仅列出当前账户已登记且在线的图库。其他位置请用「打开库」。')]);
  if (choice && await api.openFound(Number(choice.index))) await refresh();
});
click('close', async () => { await api.closeLibrary(); await refresh(); notice(''); });
const pointTime = (id: string) => new Date(Number(id.slice(0,13))).toLocaleString('zh-CN',{hour12:false});
click('warning', () => $(state.externalError?'autoBackup':'protection').click());
click('autoBackup',async()=>{
  const select=document.createElement('select');
  select.name='mode';
  if(state.external)select.add(new Option('立即校验并重试','retry'));
  select.add(new Option(state.external?'更换位置并立即备份':'选择位置并立即备份','choose'));
  if(state.external)select.add(new Option('停止异盘备份，保留已存文件','stop'));
  const choice=await ask('自动备份位置',[
    node('p',state.external || '未设置额外备份。建议选择另一块硬盘。'),
    node('p',state.externalError || (state.externalPoint?'最近备份　'+pointTime(state.externalPoint):'首次备份会复制全部原件，请预留空间。')),
    node('p','保留最近 20 个版本。更换或停用不会删除旧副本，也不会关闭库内恢复点。'),select]);
  if(!choice)return;
  notice('正在处理备份…');
  const changed=await api.setBackup(choice.mode);
  await refresh();
  notice(!changed?'已取消':state.externalError || (state.external?'自动备份已完成':'已停止异盘备份'));
});
click('protection', async () => {
  const fields = [
    node('p','素材库位置　' + state.root),
    node('p',state.discoveryError || '已登记本机位置，重装后可自动找回。'),
    node('p','本地恢复点　' + (state.lastPoint ? pointTime(state.lastPoint) : '尚未创建')),
    node('p',state.protectionError ? '自动备份异常　' + state.protectionError : '最近 20 个版本保存在库内的 .shitu-history 文件夹。同盘副本无法防止硬盘故障，请定期在另一块盘创建备份。'),
    node('p','确定后校验数据库和所有原件（含回收站），并检查恢复副本。大库可能需要几分钟。')
  ];
  if (!await ask('位置与安全检查',fields)) return;
  notice('正在校验素材库和恢复副本…');
  const {checked,bad} = await api.audit();
  await refresh();
  notice(`已检查 ${checked} 项，${bad} 项原件异常。` + ((state.protectionError || state.externalError) ? '备份异常，请检查' : '恢复副本已校验'));
});
click('history',async()=>restorePoints(await api.history()));
click('externalHistory',async()=>restorePoints(await api.externalHistory()));
async function restorePoints(points:string[]){
  if (!points) return;
  if(!points.length)return notice('没有可恢复的版本，请选择自动备份目录');
  const select = document.createElement('select');
  select.name = 'point';
  for (const [i,id] of points.entries()) select.add(new Option(pointTime(id) + (i === 0 ? ' · 最新' : ' · 第 ' + (i+1) + ' 个'),id));
  const choice = await ask('恢复历史版本',[select,node('p','选择时间，再选择空目录。恢复后会打开新库，原库保持不变。')]);
  if (choice && await api.restorePoint(choice.point)) { await refresh(); notice('已打开恢复后的新库'); }
}
click('stopScan',()=>api.cancelScan());
click('scan',async()=>{
  if(!$('stopScan').hidden)return;
  const epoch=state.epoch;
  $('stopScan').hidden=false;
  notice('正在扫描本地硬盘…');
  let result;
  try { result=await api.scan(); } finally { $('stopScan').hidden=true; }
  if(!result)return notice('已停止扫描');
  if(epoch!==state.epoch || document.querySelector('dialog[open]'))return notice('已结束扫描，可从素材库菜单再次扫描');
  const {items,inaccessible}=result;
  const detail=inaccessible?'已跳过 '+inaccessible+' 个无法读取的位置。':'';
  if(!items.length)return notice('未找到带标记的图库。'+detail+'可用「打开库」手动选择。');
  notice('');
  const select=document.createElement('select');select.name='index';
  items.forEach((item,i)=>select.add(new Option((item.backup?'备份 · ':'图库 · ')+item.root,String(i))));
  const path=node('p',items[0].root);
  select.onchange=()=>{path.textContent=items[select.selectedIndex].root;};
  const choice=await ask('找到 '+items.length+' 个图库或备份',[select,path,node('p',detail+'请核对路径。图库会重新登记，备份会恢复到新的空目录。')]);
  if(!choice)return;
  const i=Number(choice.index);
  const selected=await api.selectScan(i,items[i].root);
  if(Array.isArray(selected))await restorePoints(selected);
  else if(selected)await refresh();
});
click('restore', async () => { if (await api.restore()) { await refresh(); notice('素材库已恢复'); } });
click('backup', async () => { notice('正在备份…'); if (await api.backup()) notice('备份完成', true); else notice('备份已取消', true); });
click('import', () => runImport(() => api.chooseImport(false, currentCollection(),state.epoch)));
click('importDir', () => runImport(() => api.chooseImport(true, currentCollection(),state.epoch)));
click('cancel', () => api.cancel());
const gallery=createGallery();
const folders=createFolderUI();
click('inbox', () => switchView('',false,'',true));
click('descendants', async () => {
  gallery.remember();
  descendants = !descendants;
  selected.clear();
  viewport.scrollTop=0;
  await refresh();
});
click('all', () => switchView('', false));
click('trash', () => switchView('', true));
click('inspect', () => {
  const show = $('inspect').getAttribute('aria-pressed') !== 'true';
  $('inspect').setAttribute('aria-pressed', String(show)); $('inspector').hidden = !show;
});
click('addCollection', () => folders.create());
click('move', () => folders.chooseTarget());
click('unlink', () => edit({ unlink: collection }));
click('noteAction', async () => {
  const count = selected.size;
  const source = rows.find(a => selected.has(a.id));
  const fields = [field('add', '添加标签（用逗号分隔）'), field('remove', '移除标签（用逗号分隔）')];
  if (count === 1) fields.unshift(field('name', '显示名称', source.name), field('note', '备注', source.note, true));
  const data = await ask(count === 1 ? '编辑素材' : '批量编辑标签', fields);
  if (data) await edit({ name: data.name, note: data.note, addTags: data.add.split(/[,，]/), removeTags: data.remove.split(/[,，]/) });
});
click('sendTrash', () => edit({ trash: true }));
click('recover', () => edit({ trash: false }));
click('purge', async () => {
  const ids = selectedIds();
  if (!trash || !ids.length) return;
  const epoch = state.epoch;
  const dialog = $('purgeDialog') as HTMLDialogElement;
  dialog.returnValue = '';
  $('purgeDescription').textContent = `将删除库内 ${ids.length} 项素材及其原件，不能直接撤销。旧恢复点和手动备份可能仍有副本。`;
  dialog.showModal();
  const confirmed = await new Promise(resolve => {
    dialog.addEventListener('close', () => resolve(dialog.returnValue === 'confirm'), { once: true });
  });
  if (!confirmed) return;
  const result = await api.purge(ids, epoch);
  dragKey = dragToken = '';
  await refresh();
  notice(result.pending ? `已删除 ${result.removed} 项，剩余文件下次开库时清理`
    : `已永久删除 ${result.removed} 项素材`);
});
click('undo', async () => { notice(await api.undo(state.epoch) ? '已撤销上次整理' : '暂无可撤销操作', true); await refresh(); });
click('export', async () => { const count = await api.export(selectedIds()); if (count) notice(`已导出 ${count} 项原件`, true); });
click('preview', () => showPreview(Math.max(0, rows.findIndex(a => selected.has(a.id)))));
click('previous', () => showPreview(previewIndex - 1));
click('next', () => showPreview(previewIndex + 1));
click('closePreview', () => { if (window.viewer.leave()) preview.close(); });
preview.addEventListener('keydown', event => {
  if (event.target instanceof HTMLInputElement || event.isComposing) return;
  if (event.key === 'ArrowLeft') showPreview(previewIndex - 1);
  if (event.key === 'ArrowRight') showPreview(previewIndex + 1);
});
click('failed', () => {
  const dialog = $('failureDialog') as HTMLDialogElement;
  $('failureList').replaceChildren(...lastFailures.map((f, index) => {
    const item = node('li');
    const label = node('label');
    const check = document.createElement('input');
    check.type = 'checkbox'; check.value = String(index); check.checked = true;
    label.append(check, document.createTextNode(` ${f.name} · ${f.reason}`)); item.append(label);
    return item;
  }));
  dialog.returnValue = '';
  dialog.showModal();
  dialog.addEventListener('close', () => {
    if (dialog.returnValue === 'retry') {
      const indexes = Array.from($('failureList').querySelectorAll('input:checked'), el => Number(el.value));
      void action(() => runImport(() => api.retry(lastBatch, indexes),null))();
    }
  }, { once: true });
});

let searchTimer: ReturnType<typeof setTimeout>;
$('query').addEventListener('input', event => {
  if (event.isComposing) return;
  clearTimeout(searchTimer); searchTimer = setTimeout(action(refresh), 110);
});
$('query').addEventListener('compositionend', () => { clearTimeout(searchTimer); void action(refresh)(); });
for (const id of ['type', 'since']) $(id).addEventListener('change', action(refresh));
window.addEventListener('pagehide',gallery.remember);
viewport.addEventListener('scroll', draw, { passive: true });
new ResizeObserver(draw).observe(viewport);
document.addEventListener('dragover', event => {
  if (!event.dataTransfer?.types.includes('Files')) return;
  event.preventDefault();
  event.dataTransfer.dropEffect = state.name ? 'copy' : 'none';
  const folder = (event.target as Element).closest<HTMLElement>('#inbox') || groupAt(event.clientX,event.clientY);
  markGroup(folder);
  viewport.classList.toggle('over',Boolean(state.name && !folder));
});
document.addEventListener('dragleave', event => { if (!event.relatedTarget) { viewport.classList.remove('over'); markGroup(null); } });
document.addEventListener('drop', event => {
  event.preventDefault(); viewport.classList.remove('over'); markGroup(null);
  const files = Array.from(event.dataTransfer?.files ?? []);
  if (!files.length) return;
  if (!state.name) { notice('请先打开素材库'); return; }
  if (busy) { notice('正在导入，请稍候'); return; }
  const destination = (event.target as Element).closest('#inbox') ? null
    : groupAt(event.clientX,event.clientY)?.dataset.group || currentCollection();
  void action(() => runImport(() => api.drop(files, destination, state.epoch),destination))();
});
grid.addEventListener('keydown', event => {
  if (event.isComposing || !rows.length) return;
  const direction = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -columns, ArrowDown: columns }[event.key];
  if (direction && rows[active + direction]) { event.preventDefault(); choose(active + direction, false, event.shiftKey, true); }
  if (event.code === 'Space') { event.preventDefault(); showPreview(active); }
  if (event.key === 'Enter') { event.preventDefault(); choose(active, event.ctrlKey || event.metaKey, event.shiftKey, true); }
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'a') {
    event.preventDefault(); selected = new Set(rows.map(item => item.id)); draw(); drawSelection();
  }
});
click('issues', () => {
  const dialog = $('issuesDialog') as HTMLDialogElement;
  const list = $('issuesList');
  list.replaceChildren(...state.issues.map(issue => {
    const row = node('li', `${issue.name} · ${issue.error} `);
    const fix = button('选择原件', action(async () => {
      if (await api.repair(issue.id)) { dialog.close(); await refresh(); notice('已恢复原件'); }
    }));
    const local = button('从本地副本恢复', action(async () => {
      dialog.close();
      await api.recoverOriginal(issue.id);
      await refresh(); notice('已用校验通过的副本恢复原件');
    }));
    row.append(local,fix);
    return row;
  }));
  dialog.showModal();
});
api.onProgress(progress => notice(`正在导入 ${progress.name}`));
api.protectionChange(action(refresh));
void action(async()=>{await refresh();if(state.autoScan && !state.name)$('scan').click();})();

function dropIndex(e:PointerEvent) {
  if(gallery.filtered() || value('sort')!=='custom' || !rows.length || loadedTicket!==queryGeneration ||
    !viewport.contains(document.elementFromPoint(e.clientX,e.clientY))) return;
  const r=grid.getBoundingClientRect();
  const {tileWidth,gap,inset}=geometry;
  const col=Math.max(0,Math.min(columns-1,Math.floor((e.clientX-r.left-inset+gap/2)/(tileWidth+gap))));
  const row=Math.max(0,Math.floor((e.clientY-r.top+gap/2)/rowHeight));
  return Math.min(rows.length-1,row*columns+col);
}
function clearSlot(d:GroupDrag) {
  if(d.destination===undefined) return;
  d.destination=undefined;
  grid.classList.remove('reordering');
  document.getElementById('dropSlot')?.remove();
  for(const tile of tiles.values()) tile.style.removeProperty('translate');
}
function displaySlot(d:GroupDrag,index:number,e:PointerEvent) {
  const {tileWidth,gap,inset}=geometry;
  const ghost=d.ghost!;
  if(!ghost.classList.contains('picture')) {
    const source=d.tile.querySelector('.surface')!;
    const picture=source.cloneNode(true) as HTMLElement;
    const canvas=source.querySelector('canvas');
    if(canvas) picture.querySelector('canvas')!.getContext('2d')!.drawImage(canvas,0,0);
    ghost.replaceChildren(picture,node('small',d.ids.length>1?d.ids.length+' 项 · Esc 取消':'Esc 取消'));
    ghost.classList.add('picture');
    const scale=Math.min(1,225/tileWidth,175/(rowHeight-gap));
    ghost.style.width=Math.max(68,tileWidth*scale)+'px';
    ghost.style.height=Math.max(60,(rowHeight-gap)*scale)+'px';
  }
  ghost.style.left=e.clientX-ghost.offsetWidth/2+'px';
  ghost.style.top=e.clientY-ghost.offsetHeight/2+'px';
  const start=Math.min(index,rows.length-d.ids.length);
  if(!d.positions) {
    d.positions=[]; d.block=[]; d.regular=[];
    rows.forEach((row,i)=>{
      const list=d.chosen!.has(row.id)?d.block!:d.regular!;
      d.positions!.push(list.length);
      list.push(i);
    });
  }
  d.destination=start;
  grid.classList.add('reordering');
  let slot=document.getElementById('dropSlot');
  if(!slot) {
    slot=node('div');
    slot.id='dropSlot';
    grid.append(slot);
  }
  slot.style.cssText='left:'+(inset+start%columns*(tileWidth+gap))+'px;top:'+Math.floor(start/columns)*rowHeight+
    'px;width:'+tileWidth+'px;height:'+(rowHeight-gap)+'px';
  // Only translate mounted tiles, even when dragging across very large albums.
  for(const [id,tile] of tiles) {
    const old=Number(tile.dataset.index);
    const pos=d.positions[old];
    const i=d.chosen!.has(id) ? start+pos : pos<start ? pos : pos+d.block!.length;
    const dx=(i%columns-old%columns)*(tileWidth+gap);
    const dy=(Math.floor(i/columns)-Math.floor(old/columns))*rowHeight;
    tile.style.translate=dx+'px '+dy+'px';
  }
}

import { setTimeout as sleep } from 'node:timers/promises';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, writeFile, readFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import assert from 'node:assert/strict';
import { Library } from '../app/library.js';

import { tmpdir } from 'node:os';
import { crc32, deflateSync } from 'node:zlib';

// Generate four solid quadrants. Clockwise rotation followed by a horizontal
// mirror transposes the two off-diagonal colors.
function fixture(w,h) {
  const chunk=(type,data)=>{
    const block=Buffer.alloc(data.length+12);
    block.writeUInt32BE(data.length);
    block.write(type,4);
    data.copy(block,8);
    block.writeUInt32BE(crc32(block.subarray(4,-4)),block.length-4);
    return block;
  };
  const header=Buffer.alloc(13);
  header.writeUInt32BE(w); header.writeUInt32BE(h,4); header[8]=8;
  const pixels=Buffer.alloc((w+1)*h);
  for(let y=0;y<h;y++){
    const start=y*(w+1)+1;
    pixels.fill(y<h/2?32:160,start,start+w/2);
    pixels.fill(y<h/2?96:224,start+w/2,start+w);
  }
  return Buffer.concat([Buffer.from('89504e470d0a1a0a','hex'),chunk('IHDR',header),
    chunk('IDAT',deflateSync(pixels)),chunk('IEND',Buffer.alloc(0))]);
}

const [exe, appPath] = process.argv.slice(2);
const root = await mkdtemp(join(tmpdir(),'shitu-smoke-'));
const profile = join(root, 'profile');
const libraryPath = join(root, '设计 参考');
await mkdir(profile); await mkdir(libraryPath);
const library = await Library.open(libraryPath, true);
const src = join(root, '山海 包装.png');
const tall = join(root,'长图.png');
await writeFile(src,fixture(8000,4000));
await writeFile(tall,fixture(4000,16000));
console.log('临时测试库与截图',root);
const origin=library.collection('设计收藏'), destination=library.collection('灵感参考');
const result = await library.import([src], origin, () => {}, () => false);
assert.equal(result.added, 1);
library.edit(library.list().map(a => a.id), { note: '蓝色标签', addTags: ['春季'] });
const stored = library.object(library.list()[0].hash);
await library.import([tall], null, () => {}, () => false);
await library.close();
await writeFile(join(profile, 'last-library.json'), JSON.stringify({path:libraryPath}));
const port = 0;
const child = spawn(exe, [...(appPath ? [appPath] : []), '--remote-debugging-port='+port, '--disable-background-networking'], {
  env: { ...(process.platform === 'win32' ? {SystemRoot:process.env.SystemRoot, USERPROFILE:root,
    LOCALAPPDATA:profile, APPDATA:profile, TEMP:root, TMP:root} : {}), PATH: process.env.PATH, HOME: root, SHITU_SMOKE_PROFILE: profile, TMPDIR: root },
  stdio: ['ignore','ignore','pipe'],
});
let stderr = '';
child.stderr.on('data', chunk => { stderr += chunk; });
let ws;
try {
  let info;
  for (let attempt=0;attempt<90;attempt++) {
    if (child.exitCode !== null) throw new Error('Application exited: '+stderr);
    try { const port=Number((await readFile(join(profile,'DevToolsActivePort'),'utf8')).split('\n')[0]); info=(await (await fetch('http://127.0.0.1:'+port+'/json/list')).json()).find(x=>x.type==='page'); } catch {}
    if (info?.url?.endsWith('/index.html')) break;
    await sleep(250);
  }
  if (!info?.webSocketDebuggerUrl) throw new Error('Application debugging endpoint unavailable: '+stderr);
  ws=new WebSocket(info.webSocketDebuggerUrl);
  await new Promise((res,rej)=>{ws.addEventListener('open',res,{once:true});ws.addEventListener('error',rej,{once:true});});
  let counter=0;
  const current = new Map();
  ws.addEventListener('message', e => {
    const r=JSON.parse(e.data);
    if(current.has(r.id)) {const callback=current.get(r.id);current.delete(r.id);callback(r);}
  });
  const send=(method,params={})=>new Promise(res=>{const id=++counter;current.set(id,res);ws.send(JSON.stringify({id,method,params}));});
  const js=async expression => {
    const r=await send('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true});
    if(r.result?.exceptionDetails) throw new Error(JSON.stringify(r.result.exceptionDetails));
    return r.result?.result?.value;
  };
  for(let n=0;n<30 && !(await js("Boolean(document.querySelector('.tile'))"));n++) await sleep(100);
  const until=async expr=>{
    for(let i=0;i<65;i++){if(await js(expr))return;await sleep(100)}
    throw Error(expr+' '+await js('document.body.innerText.slice(-500)'))
  };
  const click=id=>js("$('"+id+"').click()");
  const inside="(()=>{const r=$('plane').getBoundingClientRect(),s=$('previewSurface').getBoundingClientRect();return r.width>0&&r.left>=s.left-1&&r.right<=s.right+1&&r.top>=s.top-1&&r.bottom<=s.bottom+1})()";
  const screenshot=async name=>writeFile(join(root,name+'.png'),Buffer.from((await send('Page.captureScreenshot')).result.data,'base64'));
  const mouse=(type,x,y,extra={})=>send('Input.dispatchMouseEvent',{type,x,y,button:'left',clickCount:1,...extra});
  const center=selector=>js("(()=>{const r=document.querySelector("+JSON.stringify(selector)+").getBoundingClientRect();return [r.x+r.width/2,r.y+r.height/2]})()");
  await send('Page.bringToFront');
  await send('Emulation.setEmulatedMedia',{features:[{name:'prefers-reduced-motion',value:'no-preference'}]});
  await until('document.hasFocus()');
  await js(`window.mouseLog=[];
    for (const type of ['pointerdown','pointermove','pointerup','pointercancel','blur','error']) window.addEventListener(type,e=>mouseLog.push([e.type,e.target?.id,e.target?.className,e.clientX,e.clientY,e.buttons,e.message]),true);`);
  const target='[data-group="'+destination+'"]', source='[data-group="'+origin+'"]';
  const group=async (selector,count)=>{
    await js('document.querySelector('+JSON.stringify(selector)+').click()');
    await until("rows.length==="+count+" && document.querySelectorAll('.tile').length==="+count);
    await sleep(280);
  };
  async function drag(to,cancel=false,modifiers=0) {
    const [x,y]=await center('.tile[data-index="0"]'),[tx,ty]=await center(to);
    await mouse('mousePressed',x,y,{buttons:1,modifiers});
    await mouse('mouseMoved',x-20,y,{buttons:1,modifiers});
    await mouse('mouseMoved',tx,ty,{buttons:1,modifiers});
    await sleep(180);
    if (!await js("Boolean($('groupGhost'))")) {
      await screenshot('dragError');
      throw Error(JSON.stringify(await js("({busy,trash,focus:document.hasFocus(),events:mouseLog.slice(-9)})")));
    }
    if(cancel) await send('Input.dispatchKeyEvent',{type:'keyDown',key:'Escape',code:'Escape',windowsVirtualKeyCode:27});
    else if(await js("Boolean($('dropSlot'))")) await screenshot('reorder');
    else if(await js("Boolean(document.querySelector('.dropTarget'))")) await screenshot('drag');
    await mouse('mouseReleased',tx,ty,{buttons:0,modifiers});
    await sleep(330);
    assert.ok(await js("!$('groupGhost') && !document.querySelector('.dropTarget')"));
  }
  await until("document.querySelectorAll('.surface canvas').length===2");
  assert.ok(await js("$('batch').hidden && $('inspector').hidden"));
  await until("document.querySelector('.brand img')?.naturalWidth===1254");
  assert.equal(await js("document.querySelector('.brand img').clientWidth"),26);
  assert.ok(await js("!document.body.innerText.includes('设计 参考') && !document.body.innerText.includes('就绪')"));
  assert.equal(await js("$('libraryName').textContent"),"设计 参考");
  await js("imported({added:2,duplicate:0,trashed:0,failures:[]})");
  assert.equal(await js("$('status').textContent"),'已导入 2 项');
  await js("notice('')");
  await screenshot('workspace');
  // Exercise the actual folder UI, then restore the two original fixtures.
  const byName=name=>js("state.collections.find(c=>c.name==="+JSON.stringify(name)+")?.id");
  const folderSel=id=>'[data-group="'+id+'"]';
  const menuItem=async (id,action)=>{
    await js("document.querySelector("+JSON.stringify(folderSel(id))+
      ").dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true}))");
    await until("$('folderMenu').matches(':popover-open')");
    await js("Array.from($('folderMenu').querySelectorAll('button')).find(b=>b.textContent==="+JSON.stringify(action)+").click()");
  };
  const submit=async name=>{
    await until("form.open");
    if(name) await js("form.querySelector('[name=name]').value="+JSON.stringify(name));
    await js("form.querySelector('.primary').click()");
    await until("!form.open");
  };
  await menuItem(origin,'新建子文件夹');
  await submit('包装');
  await until("$('title').title==='设计收藏 › 包装'");
  const pack=await byName('包装');
  await menuItem(pack,'新建子文件夹');
  await submit('茶饮');
  await until("$('title').title==='设计收藏 › 包装 › 茶饮'");
  const tea=await byName('茶饮');
  await group('#inbox',1);
  await drag(folderSel(tea));
  await until("inbox && !rows.length && state.counts.inboxCount===0 && $('empty').innerText.includes('都整理好了')");
  await group(source,2);
  assert.ok(await js("descendants && columns===4 && value('sort')==='custom'"));
  await until("document.querySelectorAll('.surface canvas').length===2");
  assert.ok(await js("[...grid.querySelectorAll('canvas')].every(c=>getComputedStyle(c).objectFit==='contain')"));
  await screenshot('folders');
  const baseline=await js('rows.map(r=>r.id)');
  const second='.tile[data-index="1"]';
  await drag(second,true);
  assert.deepEqual(await js('rows.map(r=>r.id)'),baseline);
  await drag(second);
  await until("!ordering && loadedTicket===queryGeneration && rows[0].id==="+JSON.stringify(baseline[1]));
  await group('#all',2);
  assert.deepEqual(await js('rows.map(r=>r.id)'),baseline);
  await group(source,2);
  assert.deepEqual(await js('rows.map(r=>r.id)'),baseline.toReversed());
  await click('undo');
  await until("rows[0].id==="+JSON.stringify(baseline[0]));
  assert.ok(await js("api.reorder(state.epoch-1,{},[],[]).then(()=>false,()=>true)"));
  await click('descendants');
  await until('!descendants && rows.length===1');
  await click('descendants');
  await until('descendants && rows.length===2');
  const range=async (name,n)=>js("(()=>{const el=$('"+name+"');el.value="+n+";el.dispatchEvent(new Event('input'));el.dispatchEvent(new Event('change'))})()");
  await range('size',475);
  await until("columns===4 && geometry.tileWidth < grid.clientWidth/4-10");
  await range('size',800);
  await until("columns===1 && grid.querySelector('.tile').offsetHeight<=viewport.clientHeight");
  await range('size',100);
  await until("columns===8");
  await click('settings');
  await until("$('preferences').open");
  await range('maxColumns',12);
  await range('size',100);
  await until('columns===12');
  await click('names');
  await click('cover');
  assert.equal(await js("JSON.parse(localStorage.getItem('shitu.gallery.v1')).maxColumns"),12);
  assert.ok(await js("grid.classList.contains('fillTiles') && grid.classList.contains('noNames')"));
  await click('contain');
  await click('reduce');
  assert.ok(await js("!gallery.motion() && !grid.classList.contains('fillTiles')"));
  await click('resetPrefs');
  await until("columns===4 && !grid.classList.contains('noNames')");
  await sleep(360);
  await screenshot('settings');
  await click('doneSettings');
  await until("!$('preferences').open");
  await send('Emulation.setEmulatedMedia',{features:[{name:'prefers-reduced-motion',value:'reduce'}]});
  assert.ok(await js('!gallery.motion()'));
  await send('Emulation.setEmulatedMedia',{features:[{name:'prefers-reduced-motion',value:'no-preference'}]});
  console.log('通过：默认汇总、完整显示、网格拖排、取消、独立排序与撤销、1～12 列、设置与减少动态效果');
  await click('undo');
  await until('state.counts.inboxCount===1 && rows.length===1');
  await group('#inbox',1);
  await js("document.querySelector('.tile').click()");
  await click('move');
  await until("form.open && !!form.querySelector('.folderPicker')");
  assert.ok(await js("form.querySelector('option').textContent.includes('最近')"));
  await js("(()=>{const s=form.querySelector('[name=search]');s.value='包装 茶饮';s.dispatchEvent(new Event('input'))})()");
  assert.equal(await js("form.querySelector('.folderPicker').length"),1);
  await submit();
  await until("inbox && rows.length===0");
  await menuItem(tea,'解散文件夹');
  await until("form.open && $('fields').innerText.includes('1 项将回到待分类')");
  await submit();
  await until('rows.length===1');
  await click('undo');
  await until('rows.length===0');
  await click('undo');
  await until('rows.length===1');
  const [fx,fy]=await center(folderSel(pack)), [dx,dy]=await center(target);
  await mouse('mousePressed',fx,fy,{buttons:1});
  await mouse('mouseMoved',fx+10,fy,{buttons:1});
  await mouse('mouseMoved',dx,dy,{buttons:1});
  await mouse('mouseReleased',dx,dy,{buttons:0});
  await until("folders.label("+JSON.stringify(tea)+")==='灵感参考 › 包装 › 茶饮'");
  await click('undo');
  await until("folders.label("+JSON.stringify(tea)+")==='设计收藏 › 包装 › 茶饮'");
  await click('undo');
  await until('state.collections.length===3');
  await click('undo');
  await until('state.collections.length===2');
  assert.equal(await js("api.collection(state.epoch-1,'错库',null,[]).then(()=>false,()=>true)"),true);
  await group('#all',2);
  console.log('通过：三级目录、路径搜索、最近目标、待分类、父级汇总、解散、整树拖放、撤销、旧请求拦截');

  await group(source,1);
  await drag(source);
  await drag(target,true);
  await group(target,0);
  await group(source,1);
  await drag(target, false,2);
  await group(target,1);
  await group(source,1);
  await click('undo');await sleep(230);
  await drag(target);
  await until("rows.length===0");
  await group(target,1);
  await click('undo');await until("rows.length===0");
  await group(source,1);
  await group('#all',2);
  await js("document.querySelector('.tile').click()");
  await send('Input.dispatchKeyEvent',{type:'keyDown',key:'a',code:'KeyA',modifiers:2,windowsVirtualKeyCode:65});
  assert.equal(await js("selected.size"),2);
  await drag(target);
  await group(target,2);
  await group(source,1);
  await group('#all',2);
  console.log('通过：实际指针拖入、跨组移动、保留来源、原组、取消、撤销、多选');
  await js("document.querySelector('.tile').click()");
  await until("document.querySelectorAll('.surface canvas').length===2");
  await js("document.querySelector('summary').click()");
  await until("document.body.innerText.includes('设计 参考')");
  await until("(()=>{const r=$('backup').getBoundingClientRect();return document.elementFromPoint(r.x+5,r.y+5)===$('backup')})()");
  await js("document.querySelector('summary').click()");
  for(const [trigger,option] of [['.importPair summary','importDir'],['#moreActions summary','sendTrash']]) {
    await js('document.querySelector('+JSON.stringify(trigger)+').click()');
    // Do not reuse coordinates from an earlier animation frame. The batch bar
    // and its popover can move independently while the first thumbnails paint.
    const hit=`(()=>{const b=$('${option}'),r=b.getBoundingClientRect();
      return b.closest('details').open && r.width>0 && document.elementFromPoint(r.x+r.width/2,r.y+r.height/2)===b;})()`;
    await until(hit);
    await until(`!$('${option}').closest('details').getAnimations({subtree:true}).some(a=>a.playState==='running') && ${hit}`);
    assert.ok(await js(hit),option);
    await js('document.querySelector('+JSON.stringify(trigger)+').click()');
  }
  await click('preview');
  await until("$('dimensions').textContent.includes('16000')");
  await until("getComputedStyle(preview).opacity==='1' && "+inside);
  console.log('长图适应',await js("$('ratio').textContent"));
  await send('Input.dispatchMouseEvent',{type:'mouseWheel',x:500,y:300,deltaX:0,deltaY:-250});
  await until("parseFloat($('ratio').textContent)>4");
  await click('actual');
  const before=await js("$('plane').getBoundingClientRect().left");
  for (const [type,x] of [['mousePressed',450],['mouseMoved',580],['mouseReleased',580]]) await send('Input.dispatchMouseEvent',{type,x,y:250,button:'left',buttons:type==='mouseReleased'?0:1,clickCount:1});
  await sleep(100);
  assert.ok(Math.abs(await js("$('plane').getBoundingClientRect().left")-before-130)<2);
  await click('actual');assert.equal(await js("$('ratio').textContent"),'100%');
  await click('smaller');assert.equal(await js("$('ratio').textContent"),'80%');
  await click('wide');await click('next');
  await until("$('dimensions').textContent.includes('8000')");
  await until(inside);
  // Device emulation returns before Chromium delivers the new viewport to
  // ResizeObserver. Require the new size, the expected fit and stable edges.
  async function fitAfterResize(width,height,deviceScaleFactor) {
    const changed=await send('Emulation.setDeviceMetricsOverride',{width,height,deviceScaleFactor,mobile:false});
    assert.ok(!changed.error,JSON.stringify(changed.error));
    const geometry=`(()=>{const r=$('plane').getBoundingClientRect(),s=$('previewSurface').getBoundingClientRect();
      const fitWidth=Math.min(s.width,s.height*2,8000);
      return {width:innerWidth,height:innerHeight,dpr:devicePixelRatio,plane:r.toJSON(),surface:s.toJSON(),
        fits:innerWidth===${width} && innerHeight===${height} && Math.abs(devicePixelRatio-${deviceScaleFactor})<0.01 &&
          $('fit').getAttribute('aria-pressed')==='true' && Math.abs(r.width-fitWidth)<=2 && ${inside}}})()`;
    let previous=false,sample;
    for(let n=0;n<50;n++) {
      sample=await js(geometry);
      if (previous && sample.fits) return;
      previous=sample.fits;
      await sleep(60);
    }
    assert.fail('缩放后未稳定适应窗口 '+JSON.stringify(sample));
  }
  for(const width of [790,1024,800,1080,790]) await fitAfterResize(width,590,1);
  for (const deviceScaleFactor of [1.25,1.5,2,1]) {
    await fitAfterResize(790,590,deviceScaleFactor);
    await click('actual'); await click('fit');
    assert.ok(await js(inside));
  }
  const checkToolbar=async()=>{
    await until("preview.scrollWidth===preview.clientWidth && preview.scrollHeight===preview.clientHeight");
    await until("Array.from(preview.querySelectorAll('button')).filter(b=>b.offsetWidth).every(b=>{const r=b.getBoundingClientRect();return document.elementFromPoint(r.x+r.width/2,r.y+r.height/2)===b})");
  };
  await checkToolbar();
  const hoverTips=async selector=>{
    const ids=await js("Array.from(document.querySelectorAll("+JSON.stringify(selector)+")).filter(b=>b.offsetWidth>0).map(b=>b.id)");
    for (const id of ids) {
      const [px,py]=await center('#'+id);
      await mouse('mouseMoved',px,py,{button:'none',buttons:0});
      await until("getComputedStyle($('"+id+"'),'::after').opacity==='1'");
      assert.ok(await js("(()=>{const b=$('"+id+"');return getComputedStyle(b,'::after').content.includes(b.getAttribute('aria-label'))})()"),id);
    }
    await mouse('mouseMoved',200,190,{button:'none',buttons:0});
    await sleep(160);
    return ids.length;
  };
  const baseCount=await hoverTips('#previewDialog button');
  assert.equal(baseCount,13);
  await js("$('rotate').focus()");
  for (const type of ['keyDown','keyUp']) await send('Input.dispatchKeyEvent',{type,key:'Tab',code:'Tab',windowsVirtualKeyCode:9});
  await until("document.activeElement===$('snip') && getComputedStyle($('snip'),'::after').opacity==='1'");
  const [ex,ey]=await center('#editMode');
  await mouse('mouseMoved',ex,ey,{button:'none',buttons:0});
  await until("getComputedStyle($('editMode'),'::after').opacity==='1'");
  assert.equal(await js("getComputedStyle($('editMode'),'::after').content"),'"编辑"');
  await sleep(180);
  await screenshot('toolbar');
  await mouse('mousePressed',ex,ey);await mouse('mouseReleased',ex,ey);
  await sleep(260);
  assert.ok(await js("!$('editing').hidden && $('editMode').dataset.tip==='收起编辑'"));
  await checkToolbar();
  await mouse('mouseMoved',200,190,{button:'none',buttons:0});
  await until("getComputedStyle($('editMode'),'::after').visibility==='hidden'");
  assert.equal(await hoverTips('#editing button'),4);
  await click('rotate');await click('mirror');
  await click('backEdit');await click('forwardEdit');
  await js("$('pixels').value=500");await click('resizeImage');
  await sleep(200);
  assert.ok(await js("$('dimensions').textContent.includes('500 × 1000')"));
  await screenshot('view019');
  await click('saveImage');
  await until("$('viewerInfo').textContent.includes('已存入')");
  await until("rows.length===3");
  assert.equal(await js("$('snip').getAttribute('aria-label')"),'裁剪');
  await click('snip');await sleep(280);
  await checkToolbar();
  assert.ok(await js("$('mainTools').hidden && !$('snipping').hidden && $('editing').hidden"));
  assert.equal(await hoverTips('#snipping button'),4);
  console.log('通过：21 个图标悬停、键盘聚焦、编辑与裁剪布局');
  const stableCrop=async()=>{
    await until("!$('editing').offsetHeight && !$('viewerInfo').offsetHeight && !$('snipping').hidden && Math.abs($('plane').getBoundingClientRect().height-$('previewSurface').clientHeight)<1");
    return js("(()=>{const r=$('plane').getBoundingClientRect();return [r.x+r.width/2,r.y+r.height/2,r.width,r.height]})()");
  };
  const [x,y,w,h]=await stableCrop();
  for (const [px,py] of [[x+25,y+35],[x-25,y-35]]) {
    await mouse('mousePressed',px,py);
    await mouse('mouseReleased',px,py);
  }
  assert.equal(await js("$('copyCrop').disabled"),false);
  const twoPoints=await js("$('region').textContent");
  await click('cancelCrop');await click('snip');
  assert.deepEqual(await stableCrop(),[x,y,w,h]);
  // Regression: quick release with no intermediate move. Hover after release
  // must not resize the crop even if pointer capture has not been lost yet.
  await mouse('mouseMoved',x-25,y-35,{button:'none',buttons:0});
  await mouse('mousePressed',x-25,y-35,{buttons:1});
  await mouse('mouseReleased',x+25,y+35,{buttons:0});
  assert.equal(await js("$('copyCrop').disabled"),false);
  assert.equal(await js("$('region').textContent"),twoPoints);
  await mouse('mouseMoved',x+32,y-11,{button:'none',buttons:0});
  assert.equal(await js("$('region').textContent"),twoPoints);
  await mouse('mousePressed',x-40,y-50);await mouse('mouseMoved',x+40,y+50,{buttons:1});await mouse('mouseReleased',x+40,y+50);
  const cropBefore=await js("$('region').textContent");
  const bounds=()=>js("(()=>{const r=$('cropBox').getBoundingClientRect();return [r.left,r.top,r.width,r.height]})()");
  const original=await bounds();
  for (const delta of [10,-10]) {
    await mouse('mousePressed',x,y);await mouse('mouseMoved',x+delta,y,{buttons:1});
    await mouse('mouseReleased',x+delta,y);
    assert.equal(await js("$('region').textContent"),cropBefore);
    assert.ok(Math.abs((await bounds())[0]-original[0]-(delta>0?10:0))<1);
  }
  const [hx,hy]=await center('[data-edge=se]');
  await mouse('mousePressed',hx,hy);
  await mouse('mouseMoved',hx+12,hy+12,{buttons:1});
  await mouse('mouseReleased',hx+12,hy+12);
  assert.ok((await bounds())[2]>original[2]+10);
  await screenshot('crop');
  console.log('选区',await js("$('region').textContent"));
  assert.equal(await js("$('saveCrop').disabled"),false);
  if (process.env.SHITU_TEST_CLIPBOARD === '1') {
    // Opt in only in an isolated session: this replaces the system clipboard.
    await click('copyCrop');
    await until("$('viewerInfo').textContent.includes('已复制到剪贴板')");
    await js(`(()=>{
      const target=document.createElement('div');
      target.contentEditable='true'; target.id='pasteTarget';
      preview.append(target);
      target.addEventListener('paste',async event=>{
        event.preventDefault();
        const image=event.clipboardData.files[0];
        const bitmap=await createImageBitmap(image);
        target.dataset.size=bitmap.width+' × '+bitmap.height;
        bitmap.close();
      });
      target.focus();
    })()`);
    await send('Input.dispatchKeyEvent',{type:'keyDown',key:'v',code:'KeyV',commands:['Paste']});
    await until("$('pasteTarget').dataset.size===$('region').textContent");
    await js("$('pasteTarget').remove()");
  }
  await click('saveCrop');await until("rows.length===4");
  assert.equal(await js("(async()=>{const im=new Image();im.src=media('preview',rows[0].id);await im.decode();return im.naturalWidth+' × '+im.naturalHeight})()"),await js("$('region').textContent"));
  assert.equal(await js("(async()=>{const im=new Image();im.src=media('preview',rows[1].id);await im.decode();return im.naturalWidth+' × '+im.naturalHeight})()"),"500 × 1000");
  for (const index of [0,1]) {
    const samples=await js(`(async()=>{
      const im=new Image();im.crossOrigin='anonymous';im.src=media('preview',rows[${index}].id);
      await im.decode();
      const canvas=document.createElement('canvas');canvas.width=4;canvas.height=4;
      const ctx=canvas.getContext('2d');ctx.drawImage(im,0,0,4,4);
      return [[0,0],[3,0],[0,3],[3,3]].map(([x,y])=>ctx.getImageData(x,y,1,1).data[0]);
    })()`);
    assert.deepEqual(samples,[32,160,96,224]);
  }
  await click('applyCrop');await click('backEdit');
  // A busy hosted desktop can skip the first 90 ms of frames. Sample the transition synchronously.
  assert.equal(await js("getComputedStyle(preview).display"),'grid');
  assert.equal(await js("getComputedStyle(preview).transitionBehavior"),'allow-discrete');
  assert.equal(await js("getComputedStyle(preview).transitionDuration"),'0.32s');
  await click('closePreview');
  await until("getComputedStyle(preview).display==='none'");
  assert.ok(await js("!preview.open"));
  await send('Emulation.setEmulatedMedia',{features:[{name:'prefers-reduced-motion',value:'reduce'}]});
  assert.equal(await js('getComputedStyle(preview).transitionDuration'),'0s');
  assert.equal(await js("getComputedStyle($('snip'),'::after').transitionDuration"),'0s');

  assert.ok((await readFile(stored)).equals(await readFile(src)));
  // Drop two native File objects onto the inbox while a real folder is active.
  const incoming=[join(root,'一.png'),join(root,'二.png')];
  await writeFile(incoming[0],fixture(400,200));
  await writeFile(incoming[1],fixture(600,200));
  await group(source,1);
  const inputNode=(await send('Runtime.evaluate',{expression:"Object.assign(document.createElement('input'),{type:'file',multiple:true})"})).result.result.objectId;
  await send('DOM.setFileInputFiles',{objectId:inputNode,files:incoming});
  const dropResult=await send('Runtime.callFunctionOn',{objectId:inputNode,
    functionDeclaration:`function(){const data=new DataTransfer();for(const f of this.files)data.items.add(f);
      document.getElementById('inbox').dispatchEvent(new DragEvent('drop',{bubbles:true,cancelable:true,dataTransfer:data}));return data.files.length;}`,
    returnByValue:true});
  assert.equal(dropResult.result.result.value,2);
  await until('!busy && state.counts.inboxCount===4 && rows.length===1');
  await group('#inbox',4);
  await js("document.querySelector('.tile').click()");
  const nextItem=await js('rows[1].id');
  await click('move');
  await until("form.open && !!form.querySelector('.newAndAdd')");
  await js("form.querySelector('.newAndAdd input').click()");
  await submit('新建并加入');
  await until("inbox && rows.length===3 && selected.size===1");
  assert.equal(await js('[...selected][0]'),nextItem);
  await click('undo');
  await until("rows.length===4 && state.collections.length===2");
  console.log('通过：外部文件拖入待分类、连续选中、新建并加入、单步撤销');
  await click('settings');
  await js("document.querySelector('[data-section=look]').click()");
  await click('theme');
  await until("$('themeDialog').open");
  await click('themeCancel');
  await js("document.querySelector('[data-section=safety]').click();document.querySelector('[data-command=autoBackup]').click()");
  await until("$('formDialog').open && $('fields').querySelector('select')?.value==='choose'");
  await js("document.querySelector('#formDialog button').click()");
  await click('protection');
  await until("$('formDialog').open");
  assert.ok(await js("$('fields').textContent.includes('.shitu-history')"));
  await js("document.querySelector('#formDialog button.primary').click()");
  await until("$('status').textContent.includes('恢复副本已校验')");
  await click('history');
  await until("$('formDialog').open && $('fields').querySelectorAll('option').length>=3");
  await js("document.querySelector('#formDialog button').click()");
  console.log('通过：本地路径、完整校验、历史版本列表');
  // Add enough small PNGs to cross several virtual rows without sharing user data.
  const contact=[];
  for(let i=0;i<42;i++){
    const path=join(root,'样张-'+String(i).padStart(2,'0')+'.png');
    await writeFile(path,fixture(120+12*i,100+i%4*80));
    contact.push(path);
  }
  await send('DOM.setFileInputFiles',{objectId:inputNode,files:contact});
  await send('Runtime.callFunctionOn',{objectId:inputNode,functionDeclaration:`function(){
    const data=new DataTransfer();for(const f of this.files)data.items.add(f);
    document.getElementById('inbox').dispatchEvent(new DragEvent('drop',{bubbles:true,cancelable:true,dataTransfer:data}));
  }`});
  await until("!busy && inbox && rows.length===46 && loadedTicket===queryGeneration");
  await send('Emulation.setDeviceMetricsOverride',{width:1100,height:720,deviceScaleFactor:1,mobile:false});
  await range('size',100);
  await until("columns===8 && grid.querySelectorAll('.surface img').length>=40");
  assert.ok(await js("[...grid.querySelectorAll('.surface img')].every(img=>getComputedStyle(img).objectFit==='contain')"));
  await screenshot('dense');
  await range('size',500);
  await until('columns===4');
  await js("choose(0,false,false);choose(1,true,false);true");
  const originalIDs=await js('rows.map(r=>r.id)');
  await drag('.tile[data-index="5"]');
  await until("!ordering && loadedTicket===queryGeneration");
  assert.deepEqual(await js('rows.map(r=>r.id)'),originalIDs.slice(2,7).concat(originalIDs.slice(0,2),originalIDs.slice(7)));
  await click('undo');
  await until("rows[0].id==="+JSON.stringify(originalIDs[0]));
  await range('size',800);
  await js("viewport.scrollTop=12*rowHeight");
  await until("!!tiles.get(rows[12].id)");
  await click('all');
  await until("!inbox && rows.length===48");
  await click('inbox');
  await until("inbox && rows.length===46 && viewport.scrollTop>=rowHeight*11");
  await range('size',500);
  await until("columns===4 && !!tiles.get(rows[12].id)");
  console.log('通过：八列完整显示、跨行多选排序、撤销、虚拟滚动与浏览位置');
  await click('close');
  await until("!state.name && $('empty').querySelectorAll('button').length===2");
  await sleep(330);
  assert.ok(await js("!$('libraryName').textContent && !$('query').offsetWidth && $('empty').querySelector('img').naturalWidth===1254"));
  await screenshot('welcome');
  console.log('通过：库名按需显示、导入提示、关闭素材库与首屏');
  console.log('通过：长图、横图、缩放、换图、窄窗口、旋转翻转、撤销重做、等比缩放、保存、框选、裁剪、减少动态效果');
} catch (error) { console.error(stderr.slice(-550)); throw error; }
finally { ws?.close(); child.kill('SIGTERM'); }

// Launch an installed app against disposable data only. Never use a real profile here.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import { mkdtemp,mkdir,readFile,writeFile,rename,realpath,rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname,join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Library,digest } from '../app/library.js';

const [exe,stage] = process.argv.slice(2);
const root = stage ? dirname(process.env.TEST_LIBRARY) : await realpath(await mkdtemp(join(tmpdir(),'shitu-find-')));
const profile = join(root,'profile');
const folder = join(root,'收藏');
const icon = fileURLToPath(new URL('../src/icon.png',import.meta.url));
const hash = await digest(icon);
const original = join('objects',hash.slice(0,2),hash);
const check = async () => {
  assert.equal(await digest(join(folder,original)),hash);
  assert.equal(await digest(join(folder,'.shitu-history',original)),hash);
};
if(stage) {
  assert.equal(process.env.GITHUB_ACTIONS,'true');
  assert.equal(process.env.SHITU_SMOKE_PROFILE,profile);
  assert.equal(process.env.TEST_LIBRARY,folder);
} else {
  await mkdir(profile); await mkdir(folder);
  const lib=await Library.open(folder,true);
  const group=lib.collection('参考');
  await lib.import([icon],group,()=>{},()=>false);
  lib.edit([lib.list()[0].id],{note:'保留',addTags:['靛蓝']});
  await lib.close();
  await writeFile(join(profile,'last-library.json'),JSON.stringify({path:folder}));
}

async function launch(mode) {
  const child=spawn(exe,['--remote-debugging-port=0','--disable-background-networking'],{
    env:{PATH:process.env.PATH,HOME:root,TMPDIR:root,SHITU_SMOKE_PROFILE:profile,
      ...(process.platform==='win32'?{SystemRoot:process.env.SystemRoot,USERPROFILE:root,APPDATA:profile,LOCALAPPDATA:profile,TEMP:root,TMP:root}:{})},
    stdio:['ignore','ignore','inherit']
  });
  const exit=once(child,'exit');
  const timeout=setTimeout(()=>child.kill('SIGKILL'),45000);
  let ws;
  try {
    let info;
    for(let n=0;n<120;n++) {
      if(child.exitCode!==null) throw new Error('App exited '+child.exitCode);
      try {
        const port=Number((await readFile(join(profile,'DevToolsActivePort'),'utf8')).split('\n')[0]);
        const targets=await (await fetch('http://127.0.0.1:'+port+'/json/list')).json();
        info=targets.find(t=>t.type==='page' && t.url.endsWith('/index.html'));
        if(info)break;
      } catch {}
      await sleep(200);
    }
    assert.ok(info,'No test window');
    ws=new WebSocket(info.webSocketDebuggerUrl);
    await once(ws,'open');
    let id=0;
    async function evaluate(expression) {
      const n=++id;
      ws.send(JSON.stringify({id:n,method:'Runtime.evaluate',params:{expression,returnByValue:true,awaitPromise:true}}));
      while(true) {
        const [event]=await once(ws,'message');
        const response=JSON.parse(event.data);
        if(response.id===n) {
          assert.ok(!response.result.exceptionDetails,expression);
          return response.result.result.value;
        }
      }
    }
    for(let i=0;i<100;i++) {
      if(await evaluate("typeof state!=='undefined' && state.epoch!==undefined && (!state.name || !!document.querySelector('.tile .surface img,.tile .surface canvas'))")) break;
      await sleep(150);
    }
    if(mode==='scan'){
      for(let i=0;i<100;i++){
        if(await evaluate("document.getElementById('formDialog').open"))break;
        await sleep(120);
      }
      assert.ok(await evaluate("$('fields').textContent.includes('收藏') && $('formTitle').textContent.includes('找到')"));
      await evaluate("document.querySelector('#formDialog button.primary').click(); true");
      for(let i=0;i<100;i++){
        if(await evaluate("state.name==='收藏' && !!document.querySelector('.tile .surface img,.tile .surface canvas')"))break;
        await sleep(120);
      }
    }
    if(mode==='closed') {
      assert.ok(await evaluate("!state.name && document.body.classList.contains('noLibrary')"));
      assert.equal(await evaluate("api.findLibraries().then(p=>p.length)"),1);
    } else {
      assert.ok(await evaluate("state.name==='收藏' && !state.discoveryError && !state.protectionError && rows.length===1 && rows[0].note==='保留' && rows[0].tags.includes('靛蓝') && $('collections').innerText.includes('参考') && !!document.querySelector('.tile .surface img,.tile .surface canvas')"));
      if(mode==='before') {
        await evaluate("api.collection(state.epoch,'下级',state.collections.find(c=>c.name==='参考').id,[rows[0].id])");
        await evaluate('refresh().then(()=>true)');
      }
      assert.ok(await evaluate("state.counts.inboxCount===0 && state.collections.some(c=>c.name==='下级' && c.total===1 && folders.label(c.id)==='参考 › 下级')"));
      if(mode==='after') {
        assert.ok(await evaluate("state.startupError.includes('自动找回')"));
        await evaluate("api.closeLibrary().then(()=>true)");
      }
    }
    await evaluate("setTimeout(()=>window.close(),30); true");
    assert.equal((await exit)[0],0);
    await check();
    console.log('通过：实机窗口与原件、隐藏副本校验',mode);
  } finally {
    clearTimeout(timeout);ws?.close();
    if(child.exitCode===null)child.kill('SIGKILL');
  }
}

if (!stage || stage==='before') await launch('before');
if (!stage) {
  await rename(profile,join(root,'removed-profile'));
  await mkdir(profile);
}
if (!stage || stage==='after') {
  await check();
  await launch('after');
  await launch('closed');
  await rename(profile,join(root,'removed-second'));
  await rename(join(root,'.shitu-libraries'),join(root,'.removed-index'));
  await mkdir(profile);
  await launch('scan');
}
if(!stage) await rm(root,{recursive:true,force:true,maxRetries:3});

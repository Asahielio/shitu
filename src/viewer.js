// 图片在自身的像素坐标内编辑。视窗变换不参与导出，历史只保存矩阵。
window.viewer = (() => {
  const surface = $('previewSurface'), bar = $('viewerBar');
  const plane = node('div'), box = node('div');
  plane.id = 'plane';
  box.id = 'cropBox';
  for (const edge of ['nw','ne','sw','se']) {
    const handle = node('span');
    handle.dataset.edge = edge;
    box.append(handle);
  }
  const clamp = (v, low, high) => Math.max(low, Math.min(high, v));
  let statusTimer;
  function info(text) {
    clearTimeout(statusTimer);
    const status = $('viewerInfo');
    status.textContent = text;
    status.hidden = !text;
    if (text) statusTimer = setTimeout(() => { status.hidden = true; }, 3800);
  }
  let img, epoch, history, cursor, saved, current, drag, corner, region, saving = false;
  let mode, scale, x, y, cropping, editing;
  const fit = () => Math.min(surface.clientWidth / current.w, surface.clientHeight / current.h, 1);
  function paint() {
    if (!current) return;
    const { w,h } = current;
    const dx = surface.clientWidth - w * scale, dy = surface.clientHeight - h * scale;
    x = dx >= 0 ? dx/2 : clamp(x, dx, 0);
    y = dy >= 0 ? dy/2 : clamp(y, dy, 0);
    plane.style.transform = 'translate('+x+'px,'+y+'px) scale('+scale+')';
    surface.style.cursor = cropping ? 'crosshair' : dx < 0 || dy < 0 ? drag ? 'grabbing' : 'grab' : 'default';
    $('ratio').textContent = +(scale*100).toFixed(scale < .1 ? 2 : 1)+'%';
    $('smaller').disabled = scale <= fit()/4;
    $('larger').disabled = scale >= Math.max(16,surface.clientWidth/w);
    for (const id of ['fit','wide','actual']) $(id).setAttribute('aria-pressed', mode === id);
    box.hidden = !region && !corner;
    box.classList.toggle('corner',Boolean(corner && !region));
    if (corner && !region) Object.assign(box.style,{
      left:x+corner[0]*scale-5+'px', top:y+corner[1]*scale-5+'px',width:'10px',height:'10px'
    });
    if (region) Object.assign(box.style, {
      left:x+region.x*scale+'px', top:y+region.y*scale+'px',
      width:region.w*scale+'px', height:region.h*scale+'px'
    });
  }
  function position(next) {
    if (!current || !surface.clientWidth || !surface.clientHeight) return;
    mode = next;
    if (mode !== 'manual') {
      scale = mode === 'fit' ? fit() : mode === 'wide' ? surface.clientWidth/current.w : 1;
      x = (surface.clientWidth-current.w*scale)/2;
      y = mode === 'wide' ? 0 : (surface.clientHeight-current.h*scale)/2;
    }
    paint();
  }
  new ResizeObserver(() => position(mode)).observe(surface);
  function zoom(factor, px = surface.clientWidth/2, py = surface.clientHeight/2) {
    if (!current || drag) return;
    const next = clamp(scale * factor,fit()/4,Math.max(16,surface.clientWidth/current.w));
    x = px-(px-x)*next/scale;
    y = py-(py-y)*next/scale;
    scale = next;
    position('manual');
  }
  function controls() {
    $('editing').hidden = !editing || cropping;
    $('snipping').hidden = !cropping;
    $('mainTools').hidden = cropping;
    const editTitle = editing ? '收起编辑' : '编辑';
    $('editMode').setAttribute('aria-expanded', String(editing && !cropping));
    $('editMode').setAttribute('aria-label', editTitle);
    $('editMode').dataset.tip = editTitle;
    $('backEdit').disabled = !cursor;
    $('forwardEdit').disabled = cursor === history.length-1;
    $('region').textContent = region ? region.w+' × '+region.h : corner ? '点击对角点' : '拖动或点选两角';
    for (const id of ['applyCrop','saveCrop','copyCrop']) $(id).disabled = !region || (trash && id === 'saveCrop');
    $('saveImage').disabled = trash;
    $('dimensions').textContent = current.w+' × '+current.h+(saved !== current ? ' · 未保存' : '');
    paint();
  }
  function display(index) {
    cursor = index;
    current = history[index];
    corner = region = drag = null;
    cropping = false;
    const { w,h,matrix } = current;
    $('pixels').value = w;
    plane.style.width = w+'px';
    plane.style.height = h+'px';
    img.style.transform = matrix.toString();
    info(trash ? '恢复素材后可另存' : '');
    position('fit');
    controls();
  }
  function transform(w,h,matrix) {
    history.splice(cursor+1);
    history.push({w,h,matrix:matrix.multiply(current.matrix)});
    if (history.length > 51) history.shift();
    editing = true;
    display(history.length-1);
  }
  function open(item) {
    current = drag = corner = region = img = null;
    surface.replaceChildren();
    plane.replaceChildren();
    surface.style.cursor = '';
    bar.hidden = true;
    $('dimensions').textContent = '';
    info('');
    if (!imageAsset(item)) { surface.textContent = formatLabel(item.type)+' · 导出后查看'; return; }
    surface.textContent = '加载中…';
    const image = img = new Image();
    epoch = state.epoch;
    image.crossOrigin = 'anonymous';
    image.alt = item.name;
    image.draggable = false;
    image.onload = () => {
      if (img !== image || !preview.open) return;
      plane.replaceChildren(image);
      surface.replaceChildren(plane,box);
      editing = false;
      bar.hidden = false;
      history = [saved = { w:image.naturalWidth,h:image.naturalHeight,matrix:new DOMMatrix() }];
      display(0);
    };
    image.onerror = () => {
      if (image === img) surface.textContent = '无法预览，请检查原件或导出后查看';
    };
    image.src = media('preview', item.id);
  }
  function leave() {
    return !saving && (!current || current === saved || confirm('放弃未保存的修改？'));
  }
  function cancelCrop() { cropping = false; corner = region = drag = null; info(''); controls(); $('snip').focus(); }
  preview.addEventListener('cancel', e => {
    if (saving) e.preventDefault();
    else if (current && cropping) { e.preventDefault(); cancelCrop(); }
    else if (!leave()) e.preventDefault();
  });
  preview.addEventListener('close', async () => {
    if (preview.open) return;
    current = img = drag = null;
    await Promise.allSettled(preview.getAnimations().map(a=>a.finished));
    if (!preview.open) { plane.replaceChildren(); surface.replaceChildren(); }
  });
  const local = e => {
    const rect = surface.getBoundingClientRect();
    return [(e.clientX-rect.left)*surface.clientWidth/rect.width,(e.clientY-rect.top)*surface.clientHeight/rect.height];
  };
  const pixel = (px,py) => [clamp(Math.round((px-x)/scale),0,current.w),clamp(Math.round((py-y)/scale),0,current.h)];
  surface.onwheel = e => { e.preventDefault(); zoom(Math.exp(-clamp(e.deltaY*(e.deltaMode ? 16 : 1),-300,300)*.002),...local(e)); };
  surface.ondblclick = e => {
    if (!current || cropping) return;
    if (scale === 1) position('fit'); else zoom(1/scale,...local(e));
  };
  surface.onpointerdown = e => {
    if (!current || e.button || drag || saving) return;
    const [px,py] = local(e);
    surface.setPointerCapture(e.pointerId);
    drag = { id:e.pointerId,px,py,x,y,start:corner || pixel(px,py) };
    if (cropping) {
      drag.previous = region;
      if (region && e.target.dataset.edge) {
        const edge = e.target.dataset.edge;
        drag.start = [region.x + (edge.endsWith('w') ? region.w : 0),
          region.y + (edge.startsWith('n') ? region.h : 0)];
      } else if (region && e.target === box) {
        drag.move = true;
      } else region = null;
      info('');
    }
    controls();
  };
  function updateDrag(e) {
    if (!drag || drag.id !== e.pointerId || !current) return;
    const [px,py] = local(e);
    if (!cropping) {
      if (!drag.moved && px === drag.px && py === drag.py) return;
      drag.moved = true;
      x = drag.x+px-drag.px; y = drag.y+py-drag.py;
      position('manual');
    } else if (drag.move) {
      const before = drag.previous;
      region = {...before,
        x:clamp(before.x+Math.round((px-drag.px)/scale),0,current.w-before.w),
        y:clamp(before.y+Math.round((py-drag.py)/scale),0,current.h-before.h)};
      paint();
    } else {
      const [a,b] = drag.start, [u,v] = pixel(px,py);
      region = a === u || b === v ? null : {x:Math.min(a,u),y:Math.min(b,v),w:Math.abs(u-a),h:Math.abs(v-b)};
      controls();
    }
  }
  surface.onpointermove = e => {
    if (e.buttons & 1) updateDrag(e);
  };
  // Some devices coalesce the last movement into pointerup.
  surface.onpointerup = e => {
    if (!drag || drag.id !== e.pointerId) return;
    updateDrag(e);
    if (cropping) corner = region ? null : drag.start;
    // End synchronously. A later mouse move must not touch the released region,
    // even if lostpointercapture has not arrived yet.
    drag = null;
    controls();
  };
  surface.onpointercancel = surface.onlostpointercapture = e => {
    if (drag?.id !== e.pointerId) return;
    if (cropping) region = drag.previous;
    drag = null;
    controls();
  };
  for (const id of ['fit','wide','actual']) $(id).onclick = () => position(id);
  $('smaller').onclick = () => zoom(.8);
  $('larger').onclick = () => zoom(1.25);
  $('editMode').onclick = () => { editing = !editing; controls(); };
  $('snip').onclick = () => {
    cropping = true;
    info('');
    controls();
    $('cancelCrop').focus();
  };
  $('cancelCrop').onclick = cancelCrop;
  $('rotate').onclick = () => transform(current.h,current.w,new DOMMatrix([0,1,-1,0,current.h,0]));
  $('mirror').onclick = () => transform(current.w,current.h,new DOMMatrix([-1,0,0,1,current.w,0]));
  $('resizeImage').onclick = () => {
    const w = $('pixels').valueAsNumber, h = Math.max(1,Math.round(w*current.h/current.w));
    if (!$('pixels').checkValidity() || !w || h > 32767 || w*h > 32000000) return info('请输入有效宽度，输出限 3200 万像素、单边 32767 像素');
    transform(w,h,new DOMMatrix().scale(w/current.w,h/current.h));
  };
  $('pixels').onkeydown = e => {
    if (e.key === 'Enter' && !e.isComposing) {
      e.preventDefault();
      $('resizeImage').click();
    }
  };
  $('backEdit').onclick = () => display(cursor-1);
  $('forwardEdit').onclick = () => display(cursor+1);
  $('applyCrop').onclick = () => {
    transform(region.w,region.h,new DOMMatrix().translate(-region.x,-region.y));
    $('snip').focus();
    info('已裁剪');
  };
  preview.addEventListener('keydown', e => {
    if (!current || e.target instanceof HTMLInputElement || saving) return;
    const id = {'+':'larger','=':'larger','-':'smaller','0':'fit','1':'actual'}[e.key];
    if (id) { e.preventDefault(); $(id).click(); }
  });
  // Use the native copy event so the Edit menu and the OS shortcut agree.
  document.addEventListener('copy', e => {
    if (!preview.open || !current || !cropping || !region || drag ||
        e.target instanceof HTMLInputElement || !window.getSelection()?.isCollapsed) return;
    e.preventDefault();
    void output('copy',region);
  });
  async function output(mode, area) {
    if (saving || !current) return;
    const {w,h} = area || current;
    if (w*h > 32000000 || Math.max(w,h)>32767) return info('请先裁剪或等比缩小，输出限 3200 万像素、单边 32767 像素');
    saving = bar.inert = true;
    const canvas = document.createElement('canvas');
    info('正在处理…');
    try {
      canvas.width = w; canvas.height = h;
      const ctx = canvas.getContext('2d');
      ctx.imageSmoothingQuality = 'high';
      ctx.setTransform(new DOMMatrix().translate(-(area?.x||0),-(area?.y||0)).multiply(current.matrix));
      ctx.drawImage(img,0,0);
      const png = await new Promise(resolve => canvas.toBlob(resolve,'image/png'));
      if (!png || png.size > 100*1024*1024) throw new Error('请缩小图片后重试');
      const result = await api.imageOutput(preview.dataset.asset,epoch,mode,new Uint8Array(await png.arrayBuffer()));
      if (mode === 'save') {
        if (!area) saved = current;
        controls();
        await refresh();
      }
      info(result);
    } catch (e) { info(e.message.replace(/^Error invoking remote method '[^']+': Error: /,'')); }
    finally { canvas.width = 0; saving = bar.inert = false; }
  }
  for (const op of ['save','copy']) {
    $(op+'Image').onclick = () => output(op,null);
    $(op+'Crop').onclick = () => output(op,region);
  }
  return { open,leave };
})();

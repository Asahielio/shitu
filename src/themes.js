(() => {
  const presets = [
    ['石板灰', '#F476A0', '#50505E', '#262626'],
    ['珊瑚粉 · 孔雀蓝', '#EA758B', '#33738C', '#303030'],
    ['玫红 · 灰紫棕', '#F25599', '#72525B', '#232021'],
    ['蜜桃粉 · 墨绿', '#FF7F91', '#263F29', '#171E18'],
    ['桃红 · 淡粉', '#FF668E', '#FFC7D2', '#2B2227'],
    ['樱花粉 · 藏青', '#F9A0C2', '#353951', '#161926'],
    ['浅粉 · 橄榄绿', '#FF94B5', '#4D603C', '#212121'],
    ['玫粉 · 深蓝灰', '#FD6391', '#303241', '#1E1518'],
    ['藕粉 · 孔雀蓝绿', '#FF9FC8', '#067087', '#494245'],
  ];
  const original = ['#BEF29A', '#333842', '#17191D'];
  const byId = id => document.getElementById(id);
  const dialog = byId('themeDialog');
  const root = document.documentElement;
  const openButton = byId('theme');
  const form = byId('customTheme');
  const error = byId('themeError');
  const storageKey = 'shitu.appearance.v1';
  const hex = /^#[0-9a-f]{6}$/i;

  function read() {
    try {
      const saved = JSON.parse(localStorage.getItem(storageKey));
      if (saved?.kind === 'preset' && Number.isInteger(saved.index) && presets[saved.index]) {
        return { kind: 'preset', index: saved.index, colors: presets[saved.index].slice(1) };
      }
      if (saved?.kind === 'custom' && Array.isArray(saved.colors) && saved.colors.length === 3 &&
          saved.colors.every(value => typeof value === 'string' && hex.test(value))) return saved;
    } catch {}
    return { kind: 'default', colors: original };
  }

  function rgb(color) { return color.slice(1).match(/../g).map(pair => Number.parseInt(pair, 16)); }
  function mix(base, other, amount) {
    const target = rgb(other);
    return '#' + rgb(base).map((value, i) => Math.round(value + (target[i] - value) * amount).toString(16).padStart(2, '0')).join('');
  }
  function luminance(color) {
    return rgb(color).map(value => value / 255)
      .map(value => value <= .04045 ? value / 12.92 : ((value + .055) / 1.055) ** 2.4)
      .reduce((total, value, index) => total + value * [.2126, .7152, .0722][index], 0);
  }
  function contrast(a, b) {
    const values = [luminance(a), luminance(b)].sort((first, second) => second - first);
    return (values[0] + .05) / (values[1] + .05);
  }
  function foreground(color) {
    return contrast('#FFFFFF', color) >= contrast('#000000', color) ? '#FFFFFF' : '#000000';
  }
  function readableMix(base, other, amount, ink, minimum = 4.5) {
    let result = mix(base, other, amount);
    while (amount > 0 && contrast(ink, result) < minimum) {
      amount = Math.max(0, amount - .05);
      result = mix(base, other, amount);
    }
    return result;
  }

  const variables = ['bg','panel','line','muted','text','accent','accent-ink','accent-hover','control','hover',
    'selected','selected-ink','preview','preview-ink','focus','appearance-scheme','accent-indicator'];
  function apply(choice) {
    for (const key of variables) root.style.removeProperty('--' + key);
    if (choice.kind === 'default') return;
    const [accent, secondary, background] = choice.colors;
    const ink = foreground(background);
    const buttonInk = foreground(accent);
    const panel = readableMix(background, secondary, .28, ink);
    const control = readableMix(background, secondary, .44, ink);
    const hover = readableMix(background, secondary, .60, ink);
    const selected = readableMix(background, secondary, .72, ink);
    const boundaries = [background, panel, control, hover, selected];
    const indicator = boundaries.every(surface => contrast(accent, surface) >= 3) ? accent : ink;
    const preview = mix(background, '#000000', .20);
    const tokens = {
      bg: background, panel, control, hover, selected,
      line: mix(panel, ink, .47), muted: readableMix(ink, background, .24, hover),
      text: ink, accent, 'accent-ink': buttonInk,
      'accent-hover': readableMix(accent, buttonInk, .12, buttonInk),
      'selected-ink': contrast(accent, selected) >= 4.5 ? accent : ink,
      preview, 'preview-ink': foreground(preview), focus: ink, 'accent-indicator': indicator,
      'appearance-scheme': ink === '#FFFFFF' ? 'dark' : 'light',
    };
    for (const [key, value] of Object.entries(tokens)) root.style.setProperty('--' + key, value);
  }

  let saved = read();
  let draft = saved;
  apply(saved);
  const controls = Array.from(form.querySelectorAll('.themeField'), field => ({
    text: field.querySelector('input[type=text]'), picker: field.querySelector('input[type=color]'),
  }));

  function render(syncFields) {
    for (const card of byId('themePresets').children) {
      card.setAttribute('aria-pressed', String(draft.kind === 'preset' && Number(card.dataset.index) === draft.index));
    }
    byId('themeReset').setAttribute('aria-pressed', String(draft.kind === 'default'));
    if (syncFields) controls.forEach(({ text, picker }, index) => {
      text.value = draft.colors[index];
      picker.value = draft.colors[index];
      text.setCustomValidity('');
      text.removeAttribute('aria-invalid');
    });
    apply(draft);
  }

  presets.forEach(([name, ...colors], index) => {
    const card = document.createElement('button');
    card.type = 'button';
    card.className = 'themePreset';
    card.dataset.index = String(index);
    const label = document.createElement('span');
    label.textContent = `${index + 1} · ${name}`;
    const strip = document.createElement('span');
    strip.className = 'themeSwatches';
    strip.setAttribute('aria-hidden', 'true');
    for (const color of colors) {
      const swatch = document.createElement('span');
      swatch.style.backgroundColor = color;
      strip.append(swatch);
    }
    card.append(label, strip);
    card.title = colors.join(' / ');
    card.onclick = () => { error.textContent = ''; draft = { kind: 'preset', index, colors }; render(true); };
    byId('themePresets').append(card);
  });

  function edit() {
    error.textContent = '';
    const colors = controls.map(({ text, picker }) => {
      const value = text.value.trim().toUpperCase();
      const canonical = value.startsWith('#') ? value : '#' + value;
      const valid = hex.test(canonical);
      text.setCustomValidity(valid ? '' : '请输入六位十六进制色值，如 #F476A0');
      text.setAttribute('aria-invalid', String(!valid));
      if (valid) picker.value = canonical;
      return canonical;
    });
    if (colors.every(color => hex.test(color))) {
      draft = { kind: 'custom', colors };
      render(false);
    } else {
      error.textContent = '请输入六位十六进制色值，如 #F476A0。';
    }
  }

  for (const { text, picker } of controls) {
    text.addEventListener('input', edit);
    picker.addEventListener('input', () => { text.value = picker.value.toUpperCase(); edit(); });
  }
  byId('themeReset').onclick = () => { error.textContent = ''; draft = { kind: 'default', colors: original }; render(true); };
  form.addEventListener('submit', event => {
    event.preventDefault();
    try {
      localStorage.setItem(storageKey, JSON.stringify(draft));
      saved = draft;
      dialog.close();
    } catch { error.textContent = '无法保存配色，请检查写入权限。'; }
  });
  byId('themeCancel').onclick = () => dialog.close();
  dialog.addEventListener('close', () => apply(saved));
  openButton.onclick = () => {
    draft = saved;
    error.textContent = '';
    render(true);
    dialog.showModal();
  };
})();

// dusky — Sobreposição (overlay) igual à do Discord, no app pro computador
// Parte 36 do código do site (public/js/app/). Leia o README.md desta pasta antes de mexer.
//
// Todos os arquivos desta pasta são scripts comuns que dividem o MESMO escopo e são carregados em
// ordem pelo app.html: o que um declara no topo (const, let, function) os outros enxergam.
//
// Neste arquivo:
//   - as preferências da sobreposição (por aparelho, localStorage "dusky:overlay"): ligada, canto,
//     monitor, distância da borda, tamanho, fundo, quem aparece (todos / só quem fala), nomes
//     (sempre / só falando / nunca), nome do canal e "esconder com o dusky em foco";
//   - o estado que vai pro app: quem está na call, quem fala, mudo/ensurdecido, com os avatares
//     reduzidos pra 64 px (data:, a janela da sobreposição não tem o login do site pra baixar);
//   - a aba "sobreposição" das configurações (só no app: window.duskyDesktop.overlay) com prévia;
//   - a tecla de atalho "mostrar/esconder sobreposição" (30-shortcuts.js chama overlayToggleHidden).
//
// Quem desenha é o app: tauri/src-tauri/src/overlay.rs (janela por cima de tudo, sem clique; no
// Wayland vira camada do layer-shell) e tauri/ui/overlay.html (o visual).
// Os outros arquivos avisam mudança com overlayNotify() (19-call-ui.js: entrou/saiu/falou).

const OVERLAY_PREFS_KEY = 'dusky:overlay';
const OVERLAY_DEFAULTS = {
  enabled: false,
  position: 'top-left',
  monitor: -1,
  marginX: 16,
  marginY: 16,
  scale: 100,
  opacity: 70,
  users: 'always',
  names: 'always',
  channelName: true,
  hideWhenFocused: true,
};
const OVERLAY_POSITIONS = [
  ['top-left', 'em cima, à esquerda'], ['top-center', 'em cima, no meio'], ['top-right', 'em cima, à direita'],
  ['middle-left', 'no meio, à esquerda'], [null, ''], ['middle-right', 'no meio, à direita'],
  ['bottom-left', 'embaixo, à esquerda'], ['bottom-center', 'embaixo, no meio'], ['bottom-right', 'embaixo, à direita'],
];
const OVERLAY_AVATAR_PX = 64;
const OVERLAY_PREVIEW_MS = 12000;

let overlayPrefs = ovlLoadPrefs();
let overlayHidden = false;          // escondida pela tecla de atalho (vale até reabrir o app)
let overlayPreviewUntil = 0;        // prévia das configurações ligada até (Date.now())
let overlayPreviewTimer = null;
let overlaySendTimer = null;
let overlayLastSent = '';           // o último estado mandado (sem os avatares), pra não repetir
const overlayAvatarCache = new Map(); // chave -> data:image/… | 'loading' | 'fail'
const overlaySentAvatars = new Set(); // chaves que o app já tem
let overlayStatus = null;            // overlay_status do app (modo e monitores)

function overlayApi() {
  const d = window.duskyDesktop;
  return d && d.overlay && typeof d.overlay.update === 'function' ? d.overlay : null;
}

function ovlLoadPrefs() {
  try {
    const saved = JSON.parse(localStorage.getItem(OVERLAY_PREFS_KEY) || 'null');
    return { ...OVERLAY_DEFAULTS, ...(saved && typeof saved === 'object' ? saved : {}) };
  } catch (_) {
    return { ...OVERLAY_DEFAULTS };
  }
}

function ovlSavePrefs() {
  try { localStorage.setItem(OVERLAY_PREFS_KEY, JSON.stringify(overlayPrefs)); } catch (_) { /* vale só agora */ }
}

// ---------- avatares (64 px, data:) ----------

function ovlAvatarKey(user) {
  return user && user.avatar_url ? `${user.id}:${user.avatar_url}` : null;
}

// reduz o avatar pra 64 px num canvas (gif animado vira o primeiro quadro). Avatar de outro site
// que não deixa ler (canvas "sujo"): fica com as iniciais
function ovlLoadAvatar(key, url) {
  if (overlayAvatarCache.has(key)) return;
  overlayAvatarCache.set(key, 'loading');
  const img = new Image();
  let abs;
  try { abs = new URL(url, location.href); } catch (_) { overlayAvatarCache.set(key, 'fail'); return; }
  if (abs.origin !== location.origin) img.crossOrigin = 'anonymous';
  img.onload = () => {
    try {
      const c = document.createElement('canvas');
      c.width = OVERLAY_AVATAR_PX;
      c.height = OVERLAY_AVATAR_PX;
      const ctx = c.getContext('2d');
      const s = Math.min(img.naturalWidth, img.naturalHeight) || 1;
      ctx.drawImage(img, (img.naturalWidth - s) / 2, (img.naturalHeight - s) / 2, s, s, 0, 0, OVERLAY_AVATAR_PX, OVERLAY_AVATAR_PX);
      overlayAvatarCache.set(key, c.toDataURL('image/png'));
    } catch (_) {
      overlayAvatarCache.set(key, 'fail');
    }
    overlayNotify();
  };
  img.onerror = () => { overlayAvatarCache.set(key, 'fail'); };
  img.src = abs.href;
}

// ---------- o que vai pro app ----------

function ovlCallUsers() {
  if (!voiceChannel || !currentUser) return [];
  const ids = [currentUser.id, ...[...callParticipantsState.keys()].filter((id) => id !== currentUser.id)];
  const list = [];
  for (const id of ids) {
    const isSelf = id === currentUser.id;
    const user = isSelf ? currentUser : (id === BOT_USER_ID ? botPseudoUser() : findUser(id));
    if (!user) continue;
    const st = callParticipantsState.get(id) || {};
    list.push({
      id,
      name: user.username || '?',
      avatarUrl: user.avatar_url || null,
      avatarKey: ovlAvatarKey(user),
      color: user.accent_color || null,
      speaking: speakingUsers.has(id),
      muted: isSelf ? !!isMuted : !!st.muted,
      deafened: isSelf ? !!isDeafened : !!st.deafened,
      isSelf,
    });
  }
  return list;
}

// prévia fora da call: eu + dois de mentira (um falando, alternando)
function ovlPreviewUsers() {
  const me = currentUser || { id: 0, username: 'você' };
  const tick = Math.floor(Date.now() / 1500) % 2 === 0;
  return [
    { id: me.id, name: me.username || 'você', avatarUrl: me.avatar_url || null, avatarKey: ovlAvatarKey(me), color: me.accent_color || null, speaking: tick, muted: false, deafened: false, isSelf: true },
    { id: -101, name: 'amigo falando', avatarUrl: null, avatarKey: null, color: '#3ba55c', speaking: !tick, muted: false, deafened: false, isSelf: false },
    { id: -102, name: 'amigo mutado', avatarUrl: null, avatarKey: null, color: '#eb459e', speaking: false, muted: true, deafened: false, isSelf: false },
  ];
}

function ovlPreviewing() {
  return overlayPreviewUntil > Date.now();
}

function ovlBuildUpdate() {
  const preview = ovlPreviewing();
  let users = ovlCallUsers();
  if (preview && !users.length) users = ovlPreviewUsers();
  const avatars = {};
  const out = users.map((u) => {
    let avatar = null;
    if (u.avatarKey && u.avatarUrl) {
      const cached = overlayAvatarCache.get(u.avatarKey);
      if (!cached) ovlLoadAvatar(u.avatarKey, u.avatarUrl);
      else if (cached.startsWith('data:')) {
        avatar = u.avatarKey;
        if (!overlaySentAvatars.has(u.avatarKey)) avatars[u.avatarKey] = cached;
      }
    }
    return { id: u.id, name: u.name, avatar, color: u.color, speaking: u.speaking, muted: u.muted, deafened: u.deafened, isSelf: u.isSelf };
  });
  const channel = voiceChannel ? (voiceChannel.name || null) : (preview ? 'canal de voz' : null);
  return { config: { ...overlayPrefs }, channel, users: out, avatars, preview, hidden: overlayHidden };
}

async function ovlSend(force) {
  const api = overlayApi();
  if (!api) return;
  const update = ovlBuildUpdate();
  const sig = JSON.stringify({ ...update, avatars: Object.keys(update.avatars) });
  if (!force && sig === overlayLastSent) return;
  overlayLastSent = sig;
  try {
    await api.update(update);
    for (const k of Object.keys(update.avatars)) overlaySentAvatars.add(k);
  } catch (err) {
    overlayLastSent = '';
    console.warn('[sobreposição]', err);
  }
}

// alguém entrou/saiu/falou/mutou: manda logo (juntando o que mudar no mesmo instante)
function overlayNotify() {
  if (!overlayApi() || overlaySendTimer) return;
  overlaySendTimer = setTimeout(() => {
    overlaySendTimer = null;
    ovlSend(false);
  }, 30);
}

// rede de segurança: mudanças que não passam pelo overlayNotify (mudo de alguém, nome, avatar)
// aparecem em até meio segundo. Só compara um texto curto — custa quase nada.
if (overlayApi()) {
  setInterval(() => {
    if (overlayPrefs.enabled && (voiceChannel || ovlPreviewing() || overlayLastSent.includes('"users":[{'))) ovlSend(false);
  }, 500);
  // o app reabriu a página (ou acabou de abrir): manda o estado inicial (desligada = fecha a janela)
  setTimeout(() => ovlSend(true), 1500);
}

// tecla de atalho (30-shortcuts.js)
function overlayToggleHidden() {
  if (!overlayApi()) return;
  overlayHidden = !overlayHidden;
  if (!overlayPrefs.enabled) {
    toast('a sobreposição está desligada — ligue em configurações › sobreposição');
    overlayHidden = false;
    return;
  }
  toast(overlayHidden ? 'sobreposição escondida' : 'sobreposição de volta');
  ovlSend(true);
}

function ovlStartPreview() {
  overlayPreviewUntil = Date.now() + OVERLAY_PREVIEW_MS;
  clearInterval(overlayPreviewTimer);
  // a prévia "fala" alternando: atualiza enquanto durar
  overlayPreviewTimer = setInterval(() => {
    if (!ovlPreviewing()) { clearInterval(overlayPreviewTimer); overlayPreviewTimer = null; }
    ovlSend(false);
    ovlRenderPreviewButton();
  }, 250);
  ovlSend(true);
  ovlRenderPreviewButton();
}

function ovlSetPref(key, value) {
  overlayPrefs[key] = value;
  ovlSavePrefs();
  ovlSend(true);
}

// ---------- aba "sobreposição" das configurações ----------

const overlayPanel = document.querySelector('[data-settings-panel="sobreposicao"]');

(function setupOverlayTab() {
  const btn = typeof settingsTabs !== 'undefined' && settingsTabs.querySelector('[data-settings-tab="sobreposicao"]');
  if (btn) btn.hidden = !overlayApi();
})();

function ovlModeText(st) {
  if (!st) return '';
  switch (st.mode) {
    case 'windows':
      return 'Fica por cima de jogo em janela e em "tela cheia sem borda". Em tela cheia exclusiva o jogo toma a tela inteira e esconde a sobreposição — troque o jogo pra "sem borda" (borderless).';
    case 'x11':
      return 'Linux (X11): fica por cima das outras janelas. Se um jogo em tela cheia esconder a sobreposição, use o modo "sem borda" (borderless) ou janela no jogo.';
    case 'wayland-layer':
      return 'Linux (Wayland): a sobreposição é uma camada do sistema (layer-shell), por cima de tudo — até de jogo em tela cheia.';
    case 'wayland':
      return 'Linux (Wayland) sem o protocolo de camadas: a sobreposição abre, mas o sistema decide onde ela fica e pode pô-la atrás do jogo.';
    default:
      return '';
  }
}

function ovlRenderPreviewButton() {
  const b = document.getElementById('overlayPreviewBtn');
  if (!b) return;
  const left = Math.ceil((overlayPreviewUntil - Date.now()) / 1000);
  b.textContent = left > 0 ? `mostrando prévia… ${left}s` : 'mostrar prévia';
}

async function renderOverlaySettings() {
  if (!overlayPanel) return;
  const box = document.getElementById('overlaySettings');
  if (!box) return;
  const api = overlayApi();
  if (!api) {
    box.innerHTML = '<p class="settings-section-help">A sobreposição só existe no app pro computador (Windows e Linux). <a href="/baixar" target="_blank" rel="noopener">Baixar o app</a>.</p>';
    return;
  }
  try { overlayStatus = await api.status(); } catch (_) { overlayStatus = null; }
  const p = overlayPrefs;
  const monitors = (overlayStatus && overlayStatus.monitors) || [];
  const wayland = overlayStatus && String(overlayStatus.mode).startsWith('wayland');
  const posButtons = OVERLAY_POSITIONS.map(([id, label]) => (id
    ? `<button type="button" class="overlay-pos-btn${p.position === id ? ' active' : ''}" data-ovl-pos="${id}" title="${escapeAttr(label)}" aria-label="${escapeAttr(label)}"><span></span></button>`
    : '<span class="overlay-pos-gap"></span>')).join('');
  const monOptions = [`<option value="-1">${wayland ? 'o que o sistema escolher (o do mouse)' : 'monitor principal'}</option>`]
    .concat(monitors.map((m) => `<option value="${m.index}">${escapeHtml(m.name || `monitor ${m.index + 1}`)} — ${m.width}×${m.height}${m.primary ? ' (principal)' : ''}</option>`)).join('');
  const note = overlayStatus && overlayStatus.note ? `<p class="field-help overlay-warn">⚠ ${escapeHtml(overlayStatus.note)}</p>` : '';

  box.innerHTML = `
    <label class="settings-toggle">
      <span class="settings-toggle-text"><strong>ligar a sobreposição</strong><small>mostra quem está na call, e quem está falando, por cima do jogo ou de qualquer programa. Ela não pega clique nem foco: o mouse passa direto.</small></span>
      <input type="checkbox" id="overlayEnabled"${p.enabled ? ' checked' : ''}>
    </label>
    <p class="field-help">${escapeHtml(ovlModeText(overlayStatus))}</p>
    ${note}
    <div class="overlay-settings-body"${p.enabled ? '' : ' hidden'}>
      <div class="field">
        <label>posição</label>
        <div class="overlay-pos-grid" role="radiogroup" aria-label="posição da sobreposição">${posButtons}</div>
      </div>
      <div class="field">
        <label for="overlayMonitor">monitor</label>
        <select id="overlayMonitor">${monOptions}</select>
      </div>
      <div class="field">
        <label for="overlayMarginX">distância da borda (lados) <span class="field-hint" id="overlayMarginXValue">${p.marginX}px</span></label>
        <input type="range" id="overlayMarginX" min="0" max="600" step="2" value="${p.marginX}">
      </div>
      <div class="field">
        <label for="overlayMarginY">distância da borda (em cima/embaixo) <span class="field-hint" id="overlayMarginYValue">${p.marginY}px</span></label>
        <input type="range" id="overlayMarginY" min="0" max="600" step="2" value="${p.marginY}">
        <span class="field-help">no meio da tela, a distância vira deslocamento pro lado/pra baixo.</span>
      </div>
      <div class="field">
        <label for="overlayScale">tamanho <span class="field-hint" id="overlayScaleValue">${p.scale}%</span></label>
        <input type="range" id="overlayScale" min="50" max="200" step="5" value="${p.scale}">
      </div>
      <div class="field">
        <label for="overlayOpacity">fundo dos nomes <span class="field-hint" id="overlayOpacityValue">${p.opacity}%</span></label>
        <input type="range" id="overlayOpacity" min="0" max="100" step="5" value="${p.opacity}">
      </div>
      <div class="field">
        <label for="overlayUsers">quem aparece</label>
        <select id="overlayUsers">
          <option value="always"${p.users === 'always' ? ' selected' : ''}>todo mundo da call</option>
          <option value="speaking"${p.users === 'speaking' ? ' selected' : ''}>só quem está falando</option>
        </select>
      </div>
      <div class="field">
        <label for="overlayNames">nomes</label>
        <select id="overlayNames">
          <option value="always"${p.names === 'always' ? ' selected' : ''}>sempre</option>
          <option value="speaking"${p.names === 'speaking' ? ' selected' : ''}>só de quem está falando</option>
          <option value="never"${p.names === 'never' ? ' selected' : ''}>nunca (só os avatares)</option>
        </select>
      </div>
      <label class="settings-toggle">
        <span class="settings-toggle-text"><strong>mostrar o nome do canal</strong><small>em cima da lista de pessoas.</small></span>
        <input type="checkbox" id="overlayChannelName"${p.channelName ? ' checked' : ''}>
      </label>
      <label class="settings-toggle">
        <span class="settings-toggle-text"><strong>esconder com o dusky na frente</strong><small>a sobreposição some enquanto a janela do dusky está em foco (você já está vendo a call).</small></span>
        <input type="checkbox" id="overlayHideFocused"${p.hideWhenFocused ? ' checked' : ''}>
      </label>
      <div class="settings-row">
        <button type="button" class="btn btn-primary" id="overlayPreviewBtn">mostrar prévia</button>
        <button type="button" class="btn btn-ghost" id="overlayResetBtn">voltar ao padrão</button>
      </div>
      <span class="field-help">a prévia mostra a sobreposição por ${OVERLAY_PREVIEW_MS / 1000} segundos, mesmo fora da call, pra você acertar o lugar e o tamanho (com o dusky em foco, ela aparece também). Pra mostrar/esconder no meio do jogo, escolha uma tecla em <a href="#" data-settings-jump="atalhos">teclas de atalho</a>.</span>
    </div>`;
  const mon = document.getElementById('overlayMonitor');
  if (mon) mon.value = String(monitors.some((m) => m.index === p.monitor) ? p.monitor : -1);
  ovlRenderPreviewButton();
}

if (overlayPanel) {
  overlayPanel.addEventListener('change', (e) => {
    const t = e.target;
    if (t.id === 'overlayEnabled') {
      ovlSetPref('enabled', t.checked);
      const body = overlayPanel.querySelector('.overlay-settings-body');
      if (body) body.hidden = !t.checked;
      if (t.checked) ovlStartPreview();
    } else if (t.id === 'overlayMonitor') ovlSetPref('monitor', Number(t.value));
    else if (t.id === 'overlayUsers') ovlSetPref('users', t.value);
    else if (t.id === 'overlayNames') ovlSetPref('names', t.value);
    else if (t.id === 'overlayChannelName') ovlSetPref('channelName', t.checked);
    else if (t.id === 'overlayHideFocused') ovlSetPref('hideWhenFocused', t.checked);
  });
  // controles deslizantes: valem enquanto arrasta (com a prévia aberta dá pra ver mexendo)
  const ranges = { overlayMarginX: ['marginX', 'px'], overlayMarginY: ['marginY', 'px'], overlayScale: ['scale', '%'], overlayOpacity: ['opacity', '%'] };
  overlayPanel.addEventListener('input', (e) => {
    const r = ranges[e.target.id];
    if (!r) return;
    const v = Number(e.target.value);
    const label = document.getElementById(`${e.target.id}Value`);
    if (label) label.textContent = `${v}${r[1]}`;
    if (!ovlPreviewing() && !voiceChannel) ovlStartPreview();
    ovlSetPref(r[0], v);
  });
  overlayPanel.addEventListener('click', (e) => {
    const pos = e.target.closest('[data-ovl-pos]');
    if (pos) {
      ovlSetPref('position', pos.dataset.ovlPos);
      overlayPanel.querySelectorAll('[data-ovl-pos]').forEach((b) => b.classList.toggle('active', b === pos));
      if (!ovlPreviewing() && !voiceChannel) ovlStartPreview();
      return;
    }
    if (e.target.id === 'overlayPreviewBtn') { ovlStartPreview(); return; }
    if (e.target.id === 'overlayResetBtn') {
      overlayPrefs = { ...OVERLAY_DEFAULTS, enabled: overlayPrefs.enabled };
      ovlSavePrefs();
      ovlSend(true);
      renderOverlaySettings();
    }
  });
}

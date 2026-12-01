// dusky — Quem está assistindo cada tela (igual ao Discord)
// Parte 37 do código do site (public/js/app/). Leia o README.md desta pasta antes de mexer.
//
// Todos os arquivos desta pasta são scripts comuns que dividem o MESMO escopo e são carregados em
// ordem pelo app.html: o que um declara no topo (const, let, function) os outros enxergam.
//
// Neste arquivo:
//   - avisar o servidor quais telas EU estou assistindo agora (screen_watch, só quando muda). Conta
//     como assistindo o mesmo que decide se a tela chega (isWatchingScreen, 19-call-ui.js);
//   - guardar a lista que o servidor manda de cada tela (screen_viewers / voice_channel_state);
//   - mostrar nas telas da call: avatares de quem assiste + quantos, em cada tela (inclusive a
//     minha, pra eu ver quem está me assistindo) e no aviso "fulano está compartilhando"; clicar abre
//     a lista com os nomes;
//   - "ao vivo" do lado de quem compartilha a tela, na lista de canais.
// O servidor (server/realtime.js, handleScreenWatch) junta tudo e manda pra call inteira.

const screenViewers = new Map();      // userId de quem compartilha -> [userIds de quem assiste]
let screenWatchReported = new Set();  // telas que eu já disse pro servidor que estou assistindo
const SCREEN_VIEWERS_AVATARS = 3;     // quantos avatares aparecem antes do "+N"

// ---------- o que eu assisto -> servidor ----------

function syncScreenWatchReport() {
  if (!voiceChannel || !currentUser) {
    screenWatchReported = new Set();
    return;
  }
  const want = new Set();
  for (const [uid, st] of callParticipantsState.entries()) {
    if (uid === currentUser.id || uid === BOT_USER_ID || !st.screenOn) continue;
    if (isWatchingScreen(uid)) want.add(uid);
  }
  for (const uid of want) if (!screenWatchReported.has(uid)) Realtime.send('screen_watch', { userId: uid, watching: true });
  for (const uid of screenWatchReported) if (!want.has(uid)) Realtime.send('screen_watch', { userId: uid, watching: false });
  screenWatchReported = want;
}

// ---------- servidor -> lista de cada tela ----------

Realtime.on('screen_viewers', ({ channelId, userId, viewers }) => {
  if (!voiceChannel || voiceChannel.id !== channelId) return;
  screenViewers.set(Number(userId), Array.isArray(viewers) ? viewers.map(Number) : []);
  renderScreenViewers();
});

// entrei (ou voltei depois de cair): a lista do servidor é a que vale, e o que eu assisto é
// mandado de novo (do lado do servidor, repetido não muda nada)
Realtime.on('voice_channel_state', ({ channelId, screenViewers: all }) => {
  if (!voiceChannel || voiceChannel.id !== channelId) return;
  screenViewers.clear();
  for (const [uid, list] of Object.entries(all || {})) screenViewers.set(Number(uid), Array.isArray(list) ? list.map(Number) : []);
  screenWatchReported = new Set();
  // espera o 28-realtime.js montar a call com essa mesma mensagem
  setTimeout(() => { syncScreenWatchReport(); renderScreenViewers(); }, 0);
});

// ---------- desenho ----------

function screenViewerUsers(targetId) {
  const ids = screenViewers.get(targetId) || [];
  const out = [];
  for (const id of ids) {
    if (!callParticipantsState.has(id) && !(currentUser && id === currentUser.id)) continue; // já saiu
    const user = currentUser && id === currentUser.id ? currentUser : findUser(id);
    if (user) out.push(user);
  }
  return out;
}

function openScreenViewersList(anchor, targetId) {
  const users = screenViewerUsers(targetId);
  const mine = currentUser && targetId === currentUser.id;
  openQuickPopup(anchor, mine ? `assistindo a sua tela (${users.length})` : `assistindo (${users.length})`, (el) => {
    const list = document.createElement('div');
    list.className = 'screen-viewers-list';
    if (!users.length) {
      const empty = document.createElement('span');
      empty.className = 'screen-viewers-empty';
      empty.textContent = 'ninguém assistindo agora';
      list.appendChild(empty);
    }
    for (const u of users) {
      const row = document.createElement('button');
      row.type = 'button';
      row.className = 'screen-viewers-row';
      row.innerHTML = `<span class="screen-viewers-avatar">${memberAvatarInner(u)}</span><span class="screen-viewers-name"></span>`;
      row.querySelector('.screen-viewers-avatar').style.borderColor = u.accent_color || 'transparent';
      row.querySelector('.screen-viewers-name').textContent = u.username + (currentUser && u.id === currentUser.id ? ' (você)' : '');
      row.addEventListener('click', () => { closeQuickPopup(); openViewProfile(u.id, anchor); });
      list.appendChild(row);
    }
    el.appendChild(list);
  });
}

function buildScreenViewersChip(targetId) {
  const users = screenViewerUsers(targetId);
  const mine = currentUser && targetId === currentUser.id;
  const chip = document.createElement('button');
  chip.type = 'button';
  chip.className = 'screen-viewers' + (users.length ? '' : ' is-empty');
  chip.dataset.screenViewers = String(targetId);
  const names = users.map((u) => u.username);
  chip.title = users.length ? `assistindo: ${names.join(', ')}` : (mine ? 'ninguém assistindo a sua tela ainda' : 'ninguém assistindo');
  chip.setAttribute('aria-label', chip.title);
  const avatars = users.slice(0, SCREEN_VIEWERS_AVATARS)
    .map((u) => `<span class="screen-viewers-avatar">${memberAvatarInner(u)}</span>`).join('');
  const more = users.length > SCREEN_VIEWERS_AVATARS ? `<span class="screen-viewers-more">+${users.length - SCREEN_VIEWERS_AVATARS}</span>` : '';
  chip.innerHTML = `${EYE_ICON}<span class="screen-viewers-count">${users.length}</span>${avatars ? `<span class="screen-viewers-stack">${avatars}${more}</span>` : ''}`;
  chip.addEventListener('click', (e) => {
    e.stopPropagation();
    openScreenViewersList(chip, targetId);
  });
  chip.addEventListener('dblclick', (e) => e.stopPropagation()); // não entra em tela cheia
  return chip;
}

// põe (ou atualiza) o "quem está assistindo" em cada tela/aviso da área de telas, sem remontar os
// vídeos. Chamado no fim do renderScreenShareArea e quando a lista muda.
function renderScreenViewers() {
  if (typeof callScreenShareArea === 'undefined' || !callScreenShareArea || !currentUser) return;
  callScreenShareArea.querySelectorAll('[data-screen-owner]').forEach((host) => {
    const targetId = Number(host.dataset.screenOwner);
    const slot = host.querySelector('.screen-viewers-slot') || host;
    const old = slot.querySelector(':scope > .screen-viewers');
    const chip = buildScreenViewersChip(targetId);
    if (old) old.replaceWith(chip); else slot.appendChild(chip);
  });
  // a lista aberta acompanha
  if (quickPopup && quickPopup.anchor && quickPopup.anchor.dataset && quickPopup.anchor.dataset.screenViewers) {
    const id = Number(quickPopup.anchor.dataset.screenViewers);
    const anchor = callScreenShareArea.querySelector(`.screen-viewers[data-screen-viewers="${id}"]`);
    closeQuickPopup();
    if (anchor) openScreenViewersList(anchor, id);
  }
}

// marca de quem é cada tela da área (19-call-ui.js chama no fim do renderScreenShareArea)
function tagScreenShareOwners() {
  if (!currentUser) return;
  callScreenShareArea.querySelectorAll('.call-screenshare-tile, .call-screenshare-stopped').forEach((el) => {
    const mine = el.dataset.kind === 'local';
    const owner = mine ? currentUser.id : Number(el.dataset.userId);
    if (owner) el.dataset.screenOwner = String(owner);
  });
  callScreenShareArea.querySelectorAll('.native-screencast-card').forEach((card) => {
    const slot = document.createElement('div');
    slot.className = 'screen-viewers-slot';
    card.appendChild(slot);
  });
}

function screenShareAreaRendered() {
  tagScreenShareOwners();
  syncScreenWatchReport();
  renderScreenViewers();
}

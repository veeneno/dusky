// dusky — App de Android (android/)
// Parte 38 do código do site (public/js/app/). Leia o README.md desta pasta antes de mexer.
//
// Todos os arquivos desta pasta são scripts comuns que dividem o MESMO escopo e são carregados em
// ordem pelo app.html: o que um declara no topo (const, let, function) os outros enxergam.
//
// No app de Android a call continua com o app minimizado: enquanto estou numa call, o app liga um
// serviço em primeiro plano com a notificação "em call" (android/.../CallService.kt). Este arquivo:
//   - avisa o app quando entro/saio da call e quando mudo o mudo/ensurdecido (androidCallSync,
//     chamado pela entrada/saída da call em 23-call-media.js e, por garantia, a cada segundo);
//   - recebe os botões da notificação (mutar, ensurdecer, sair da call).
// Fora do app (navegador, computador) nada disso existe: window.DuskyAndroidNative não está lá.

function androidNative() {
  const n = window.DuskyAndroidNative;
  return n && typeof n.callState === 'function' ? n : null;
}

let androidLastCallState = '';

function androidCallSync() {
  const n = androidNative();
  if (!n) return;
  const st = voiceChannel
    ? { inCall: true, channel: voiceChannel.name || 'call', muted: !!isMuted, deafened: !!isDeafened }
    : { inCall: false };
  const text = JSON.stringify(st);
  if (text === androidLastCallState) return;
  androidLastCallState = text;
  try { n.callState(text); } catch (_) { /* o app foi embora */ }
}

// botões da notificação de call (CallService -> MainActivity -> aqui)
window.__duskyAndroidAction = (action) => {
  if (!voiceChannel) { androidCallSync(); return; }
  if (action === 'mute') {
    if (muteBtn.disabled) toast('nenhum microfone disponível', 'error');
    else setMuted(!isMuted);
  } else if (action === 'deafen') {
    setDeafened(!isDeafened);
  } else if (action === 'leave') {
    leaveVoiceCall();
  }
  androidCallSync();
};

if (androidNative()) {
  // mudo pelo botão, pelo atalho, pelo servidor…: a notificação acompanha em até 1 s
  setInterval(androidCallSync, 1000);
  androidCallSync();
}

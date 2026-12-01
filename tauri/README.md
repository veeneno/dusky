# dusky Mist — app desktop em Rust (Tauri 2)

**dusky 1.0, codinome Mist.** É o app oficial: substitui o app Electron (`../electron`, que agora
só existe pra quem ainda não migrou — e migra sozinho, ver abaixo). Mesma ideia: abre uma janela nativa apontando pro site
hospedado e adiciona o que o navegador não faz. O site não precisa mudar nada: a ponte
`window.duskyDesktop` tem a mesma API do `electron/preload.js`.

## O que já funciona

| | Linux | Windows |
|---|---|---|
| Janela, tela de "conectando…", trocar endereço do servidor | ✅ | ✅ |
| Bandeja (abrir, ativo/inativo, continuar rodando ao fechar, recarregar, sair) | ✅ | ✅ |
| Instância única, tamanho/posição da janela salvos | ✅ | ✅ |
| Contador de menções e piscar na barra de tarefas | ✅ | ✅ (contador só no texto da bandeja) |
| Mic/câmera/notificações liberados só pro servidor | ✅ | ✅ |
| Compartilhar tela pela placa de vídeo (helper em Go, seletor com miniaturas) | ✅ X11 e Wayland | ✅ |
| Áudio da tela (só o app escolhido ou tudo menos o dusky) | ✅ PipeWire | ✅ audiocap |
| Call: voz (falar, ouvir, mudo/surdo, volume por pessoa, "falando") | ✅ pelo Rust (ver abaixo) | ✅ |
| Call: supressão de ruído, gate, nivelador, limitador | ✅ | ✅ |
| Call: assistir tela/câmera dos outros, mandar câmera | ✅ pelo Rust | ✅ |
| Call: áudio da tela compartilhada indo pra call | ✅ pelo Rust | ✅ |
| Call: números de qualidade (perda, jitter, ping) | ✅ pelo Rust | ✅ |
| "Jogando X" (presence) | ✅ /proc (inclusive Wine/Proton) | ✅ (sem PowerShell) |
| Atualização automática (assinada) + "procurar atualizações" | ✅ AppImage (e .deb, pedindo senha) | ✅ |
| Servidor caiu → volta pra "conectando…" e reabre sozinho | ✅ | ✅ |
| Aceleração de hardware (configurações e bandeja; reinicia) | ✅ | ✅ |
| Migração do app Electron sem reinstalar | ✅ | ✅ |
| Links abrem no navegador do sistema (o clique vai direto pro Rust, não depende do motor web) | ✅ | ✅ |
| Tela cheia: F11, e vídeo/tela em tela cheia ocupando a janela inteira | ✅ | ✅ |
| Iniciar com o sistema (opcional, desligado por padrão; abre na bandeja) | ✅ autostart XDG | ✅ registro (Run) |
| Página descarregada na bandeja fora de call (memória equilibrado/mínimo), com avisos de DM e menção | ✅ | ✅ |
| Sobreposição por cima do jogo (quem está na call / falando), sem clique nem foco | ✅ X11; Wayland pelo layer-shell (precisa da libgtk-layer-shell; GNOME não tem o protocolo) | ✅ janela de ferramenta topmost que volta pro topo quando o jogo vem pra frente, sem injetar nada (sem borda e tela cheia otimizada do Win10/11; tela cheia exclusiva não — o dusky.log avisa) |

A versão aparece nas configurações do site ("dusky Mist 1.0 · app 1.0.0 · site …") e na bandeja.
Pra uma versão nova: mude `version` em `src-tauri/tauri.conf.json`, `src-tauri/Cargo.toml` e
`package.json` (e o codinome em `src/app.rs` / `package.json`, se mudar).

### Call no Linux

O WebKitGTK das distros (o motor do Tauri no Linux) vem sem WebRTC — `RTCPeerConnection` não
existe. Então no Linux só o **transporte** da call sai da página e vai pro Rust
(`src-tauri/src/call.rs`, com o SDK do LiveKit):

```
microfone   → getUserMedia → supressão de ruído / gate / nivelador / limitador (os do site)
            → worklet dusky-pcm-tap → call_push_mic → LiveKit
quem fala   → LiveKit → call_pull (a página busca em laço) → worklet dusky-pcm-player
            → MediaStream → o caminho de sempre do site (<audio>, volume, reforço, áudio espacial)
tela deles  → o dusky-screencast em modo "watch" (Pion, Go) entra oculto ("ver-<id>") e
            entrega o vídeo AINDA COMPRIMIDO → call_pull_video → VideoDecoder (WebCodecs, na
            placa de vídeo quando dá) → <canvas> mostrado direto no lugar do <video>.
            Sem limite de fps: 15 → 15, 60 → 60, 120 → 120 (o monitor ainda manda no que aparece)
câmera deles → LiveKit → JPEG no Rust (até 1080p, 30 fps) → call_pull_video → <canvas>
            → canvas.captureStream() → o <video> de sempre do site
minha câmera → <canvas> → JPEG → call_push_camera → LiveKit
som da tela → captador do PipeWire → direto pro LiveKit (faixa "som-da-tela"), sem passar pela página
qualidade   → call_stats → números do libwebrtc no formato do getStats() do navegador
```

Testado de ponta a ponta (app + Chromium na mesma sala): voz nos dois sentidos, câmera nos dois
sentidos, a tela pela placa de vídeo + o som dela chegando no Chromium, os números de qualidade, e
a tela dos outros chegando a 15 e a 60 fps exatos (120 fps chegou inteiro no app; a página só não
deu conta de decodificar tudo porque o PC de teste não tinha placa de vídeo).

A tela dos outros pelo auxiliar precisa do servidor atualizado (`GET /api/rtc/sfu?viewer=1`, que dá
o ingresso do participante oculto). Com servidor antigo, ou sem o auxiliar, as telas vêm em JPEG.

O servidor não muda (o ingresso vem do mesmo `GET /api/rtc/sfu`), mas **precisa estar com
`SFU=livekit`** — a call em malha (sem servidor de mídia) não funciona no app do Linux. O lado do
site está em `public/js/app/21-call-sfu.js` (parte "app desktop no Linux") e
`public/js/worklets/pcm-bridge.js`. No navegador e no app do Windows nada disso é usado.

## Como rodar

### Linux

Arch:

```bash
sudo pacman -S --needed base-devel webkit2gtk-4.1 libayatana-appindicator librsvg xdotool openssl \
  clang gst-plugin-pipewire gst-plugins-good pipewire ffmpeg rustup nodejs npm
rustup default stable
```

Ubuntu/Debian:

```bash
sudo apt install build-essential curl file libwebkit2gtk-4.1-dev libayatana-appindicator3-dev \
  librsvg2-dev libxdo-dev libssl-dev gstreamer1.0-pipewire gstreamer1.0-plugins-good
curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh
# o clang do Ubuntu é velho pro SDK do LiveKit (precisa de 21+):
wget https://apt.llvm.org/llvm.sh && sudo bash llvm.sh 21
```

Depois, nos dois:

```bash
cd tauri
npm install
npm run dev          # abre o app (modo debug; a 1ª vez baixa o libwebrtc, ~100 MB)
npm run build        # gera .deb e .AppImage em src-tauri/target/release/bundle/
```

Os scripts `dev`/`build` escolhem o clang sozinhos (`clang-21` se existir, senão `clang`); dá pra
forçar com `CC`/`CXX`. Pra compartilhar a tela: `ffmpeg` (X11) ou o plugin do PipeWire do
GStreamer (Wayland). Pro áudio da tela: as ferramentas do PipeWire (pw-record, pw-link, pw-dump).

### Windows

Instale o [Rust](https://rustup.rs) (com as "Build Tools" do Visual Studio que o instalador pede) e
o Node. Depois, no PowerShell:

```powershell
cd tauri
npm install
npm run dev
npm run build        # gera o instalador em src-tauri\target\release\bundle\nsis\
```

### Variáveis úteis

- `DUSKY_URL=https://outro.endereco` força um servidor (não pergunta nada). As variáveis antigas `DIDISCORD_*` continuam valendo.
- `DUSKY_DEV=1` aponta pra `http://localhost:3000` (o `npm run dev` do servidor).
- `FFMPEG_PATH=/caminho/ffmpeg` usa um ffmpeg específico no compartilhamento de tela.
- `DUSKY_INJECT_JS=arquivo.js` (só no modo debug) roda um script extra em toda página — foi
  assim que a call foi testada de ponta a ponta (app + Chromium na mesma sala).

## Publicar uma versão (`npm run release`)

Tudo sai da pasta `downloads/` do servidor (fora do git): `/baixar`, `/api/downloads`, a
atualização do app novo e a migração do Electron.

### Tudo de uma vez, no servidor (`npm run release:all`)

O servidor compila os **dois** sistemas (o Windows pelo modo experimental do Tauri de compilar no
Linux, com o `cargo-xwin`) e publica num comando só:

```bash
cd tauri
npm run release:all -- --notes "o que mudou"
#   --so-linux | --so-windows   só um sistema
#   --com-electron              também reescreve latest*.yml (MIGRA os apps Electron instalados!)
#   --dry                       confere as ferramentas e mostra o que faria, sem compilar
```

O `scripts/build-all.js` confere as ferramentas (e diz o comando pra instalar o que faltar), roda
o build do Linux (`npm run build`), baixa o ffmpeg do instalador (`scripts/fetch-ffmpeg.js`),
compila o Windows (`tauri build --runner cargo-xwin --target x86_64-pc-windows-msvc`, com
`/usr/lib/llvm-21/bin` no PATH), copia o `.exe` pra `release-in/` e chama o `release` — **por
padrão com `--sem-electron`**. Para no primeiro erro. No fim mostra quanto tempo cada build levou.

Uma vez só, pra preparar o servidor:

```bash
sudo apt install nsis lld unzip                      # + o clang 21 (ver "Como rodar")
rustup target add x86_64-pc-windows-msvc
cargo install --locked cargo-xwin
```

A primeira compilação pro Windows baixa o kit da Microsoft (CRT + Windows SDK, ~1 GB em
`~/.cache/cargo-xwin`; ao rodar o `cargo-xwin` você aceita a licença dele). O instalador não é
assinado com certificado de código (o SmartScreen avisa "editor desconhecido" do mesmo jeito que o
build feito no Windows) — a assinatura do **atualizador** é outra coisa e continua valendo.

**Versão nova (ex: 1.0.1):** mude `version` em `src-tauri/tauri.conf.json` (e, pra ficar igual,
em `src-tauri/Cargo.toml` e `package.json`), depois `npm run release:all -- --notes "…"`. O app
novo se atualiza sozinho; o `release` guarda só as duas últimas versões em `downloads/`.

### Passo a passo (cada sistema na sua máquina)

1. **Linux (no servidor):** `cd tauri && npm run build` → `.AppImage` e `.deb`.
2. **Windows:** `cd tauri && npm run build` → `src-tauri\target\release\bundle\nsis\dusky_<versão>_x64-setup.exe`.
   Copie esse `.exe` pra pasta `tauri/release-in/` do servidor (pendrive, rede, scp…).
3. **No servidor:** `cd tauri && npm run release -- --notes "o que mudou"`.

O `release` assina cada arquivo, copia pra `downloads/` e escreve:
- `latest.json` — atualização do app novo. Só com o nome de cada arquivo: o servidor completa o
  endereço com o mesmo endereço por onde o app perguntou (`server/routes/downloads.js`).
- `latest.yml` / `latest-linux.yml` — no formato do electron-builder (sha512 + tamanho), apontando
  pros instaladores **novos**: é a migração do Electron (abaixo). `--sem-electron` não mexe neles.

Dá pra publicar um sistema de cada vez (o `latest.json` mantém o que já estava publicado da mesma
versão). `--dry` só mostra o que faria.

### A chave do atualizador

O app só aceita atualização assinada pela chave cuja parte pública está em `tauri.conf.json`
(`plugins.updater.pubkey`). A **privada** fica em `tauri/updater-key/dusky-updater.key` (fora do
git, sem senha) — ou em `TAURI_SIGNING_PRIVATE_KEY_PATH`. **Faça backup dela** (gerenciador de
senhas, pendrive): sem ela, nenhum app instalado aceita versão nova, e trocar a chave obriga todo
mundo a reinstalar. Só o servidor precisa dela (o build do Windows não assina; quem assina é o
`release`, no Linux).

## Builds de teste (`npm run release:testes`)

Novidade arriscada vai primeiro pra branch **`testes`** e sai como build de teste, que aparece na
seção **testes** do `/baixar` (`/baixar#testes`) pra quem quiser ajudar a testar. A versão normal
(`latest.json`, atualização automática) não muda.

Só precisa de build de teste quando a branch mexe no **app** (`tauri/`). Mudança só no site
(`public/`) não precisa de build: quem liga a chave **site de teste** (configurações → app e
versões) já recebe o site da branch, no app normal ou no navegador — ver "Site de teste" no
[README principal](../README.md).

A branch fica numa cópia à parte (git worktree), pra pasta do site continuar na `main`:

```bash
# uma vez
cd /mnt/33/dusky/dusky
git worktree add ../dusky-testes testes
cd ../dusky-testes
ln -s ../dusky/downloads downloads                       # publica na pasta do site
ln -s ../../dusky/tauri/node_modules tauri/node_modules
ln -s ../../../dusky/tauri/src-tauri/vendor tauri/src-tauri/vendor   # ffmpeg do instalador
ln -s ../../../dusky/tauri/src-tauri/target tauri/src-tauri/target   # reaproveita a compilação

# a cada build de teste (na pasta tauri/ do worktree)
npm run release:testes -- --titulo "o que é esta build" \
  --nota "mudança 1" --nota "mudança 2" --testar "o que testar"
```

- versão: a próxima da atual com `-teste.N` (1.1.2 → `1.1.3-teste.1`, `-teste.2`…), passada com
  `--config` (o `tauri.conf.json` não muda). `--mesma-versao` reaproveita o número (pra publicar o
  outro sistema da mesma build com `--so-linux`/`--so-windows`);
- arquivos em `downloads/testes/` + `testes.json` (o que a página lê). Ficam as 2 últimas builds;
- quem instala a build de teste continua no `latest.json` normal: quando sair a 1.1.3 de verdade,
  ela é maior que `1.1.3-teste.N` e o app se atualiza sozinho pra ela;
- deu certo? `git checkout main && git merge testes` na pasta do site e `npm run release:all`.

## Migração do app antigo (Electron)

Quem tem o Electron (0.5.x, instalado como "didiscord") **não precisa reinstalar**: o atualizador
dele (electron-updater) lê `downloads/latest*.yml`, que o `release` aponta pros instaladores novos.

- **Windows:** o Electron baixa o `dusky_<versão>_x64-setup.exe`, confere o sha512/tamanho e roda
  com `--updated` (e `/S` quando instala ao sair). O instalador (NSIS do Tauri) instala o dusky em
  `%LOCALAPPDATA%\dusky` e o gancho `src-tauri/windows/hooks.nsh` procura "didiscord …" na lista de
  programas instalados, roda o desinstalador dele em silêncio (`QuietUninstallString`; os dados em
  `%APPDATA%\didiscord` ficam) e, se veio em silêncio, abre o app novo.
- **Linux (AppImage):** o Electron baixa o AppImage novo, confere e põe na mesma pasta do antigo. Ao
  instalar "ao sair", ele roda o arquivo novo com `APPIMAGE_EXIT_AFTER_INSTALL=true` e espera — o
  app novo sai na hora quando vê isso (`src/main.rs`). Integrações tipo Gear Lever podem continuar
  apontando pro arquivo antigo: aí é só reintegrar o novo.
- **Linux (.deb):** o Electron instala o `.deb` novo com pkexec (pede senha). Os dois pacotes ficam
  instalados lado a lado; o antigo sai com `sudo apt remove didiscord`.
- **Endereço do servidor e preferências:** o app novo copia `server.json` e `prefs.json` da pasta do
  Electron (`~/.config/didiscord` / `%APPDATA%\didiscord`) na primeira vez. O login do site **não**
  vem (o Electron guarda num perfil do Chromium que o app novo não lê): entra de novo uma vez.
- O endereço antigo (`didiscord.veneno.space`) continua no ar: é dele que os Electron instalados
  leem os `latest*.yml`.

## Servidor fora do ar

Com a página do site aberta, o app confere `/api/version` a cada 15 s; duas falhas seguidas (~30 s)
→ sai da call, volta pra tela de "conectando…" ("o servidor caiu — volto sozinho…") e reabre o site
quando ele responder. No Linux, uma navegação pro site que falha (recarregar com o servidor
desligado) já volta na hora (sinal `load-failed` do WebKitGTK).

## Aceleração de hardware (e o mundinho mais lento no app)

Opção nas configurações do site (aba "app e versão") e na bandeja; mudar reinicia o app.
- **Ligada (padrão).** Linux: política "sempre" na placa (WebKitGTK). Windows: `--force_high_performance_gpu`
  (em notebook com duas placas, o WebView2 usava a integrada).
- **Desligada.** Linux: `WEBKIT_DISABLE_COMPOSITING_MODE=1` + `WEBKIT_DISABLE_DMABUF_RENDERER=1` +
  política "nunca". Windows: `--disable-gpu --disable-gpu-compositing`. Pra driver que dá tela preta.
  Também faz o compartilhamento de tela ir pelo processador (x264) em vez da placa — saída pra
  driver que dá tela preta pra quem assiste.

**Contador de fps no mundinho: F9** (lembra entre aberturas). Mostra fps, o pior quadro, a placa
que o WebGL está usando, a escala de pixels, se a janela tem foco e, no app, o estado da aceleração.

O que olhar quando o app tem menos fps que o navegador (Linux):
1. **`placa:` diz llvmpipe / softpipe / SwiftShader** → o WebGL está no processador. Driver/EGL do
   WebKitGTK não achou a placa (NVIDIA: precisa do `nvidia-utils` com EGL/GBM; teste
   `__EGL_VENDOR_LIBRARY_FILENAMES=/usr/share/glvnd/egl_vendor.d/10_nvidia.json`).
2. **`WEBKIT_DISABLE_DMABUF_RENDERER=1` aparece** → é o mais comum com NVIDIA no Wayland (muita
   gente põe no `~/.profile`/`environment.d` por causa de janela branca). Sem DMA-BUF, cada quadro
   do WebGL é copiado da placa pro processador e de volta: o fps cai muito. Tire a variável e veja
   se o app abre normal; o app avisa no terminal quando ela está ligada.
3. **`foco: não`** → o mundinho limita em 20 fps sem foco de propósito (pra não roubar a placa do
   jogo). Se aparece "não" com a janela em cima, clique no mundinho.
4. **fps travado em 60 num monitor de 144 Hz** → o WebKitGTK sincroniza o desenho em 60 Hz em
   algumas versões/compositores (o Chrome usa a taxa do monitor). Não tem opção do app pra isso;
   atualizar o `webkit2gtk-4.1` ajuda.
5. **pixels** → a escala é limitada a 1,5× nos dois (navegador e app); com zoom do sistema 2× o
   navegador e o app desenham a mesma quantidade.

## Dependências e instaladores

- **Windows:** o instalador traz tudo — ffmpeg (8.1.3 do BtbN, conferido por SHA-256, ver
  `scripts/fetch-ffmpeg.js`), `dusky-screencast.exe`, `dusky-audiocap.exe`; o runtime do Visual C++
  vai embutido no executável; o WebView2, se faltar, é baixado durante a instalação.
- **Linux:** o app usa as bibliotecas do sistema. O `.deb` declara `Depends` (WebKitGTK, GTK,
  bandeja, GStreamer base/good) e `Recommends` (ffmpeg, pipewire-bin, gstreamer tools/pipewire/
  bad/ugly/libav, xdg-desktop-portal), que o apt instala junto. Pro AppImage, o guia de cada distro
  (Arch, Ubuntu/Debian, Fedora) está na página **/baixar** do site.
- **AppImage e GStreamer:** o AppImage leva o WebKitGTK dentro, e o WebKitGTK precisa dos plugins
  do GStreamer pra QUALQUER áudio (microfone, sons da call, `AudioContext`). Sem eles o
  `getUserMedia` dá `OverconstrainedError` (nenhum dispositivo) e o áudio fica suspenso
  ("Failed to start the audio device") — era o "sem permissão pro microfone" e os sons de
  entrar/sair mudos da 1.0.0/1.0.1. Por isso `bundleMediaFramework: true` em
  `tauri.linux.conf.json`: o build copia os plugins instalados NA MÁQUINA DO BUILD
  (`/usr/lib/x86_64-linux-gnu/gstreamer-1.0`, ~12 MB) pro AppImage — precisa do `patchelf`
  (`sudo apt install patchelf`, ou o binário do GitHub em `~/.local/bin`). Plugin que não estiver
  instalado no servidor não vai junto: com `gstreamer1.0-plugins-bad` e `gstreamer1.0-libav`
  instalados antes do build, o AppImage também decodifica H.264 sozinho (tela dos outros). O
  `.deb` usa o GStreamer do sistema e não tem esse problema.
- **Variáveis do AppImage NÃO vão pros programas do sistema (1.0.3):** os hooks do AppImage
  exportam `GST_PLUGIN_SYSTEM_PATH_1_0`, `GST_PLUGIN_SCANNER_1_0`, `GTK_PATH`, `GIO_MODULE_DIR`,
  `LD_LIBRARY_PATH`, `PATH`/`XDG_DATA_DIRS` com pedaços do pacote etc. O app precisa delas (o
  WebKitWebProcess herda), mas o `gst-launch-1.0` do sistema que as herdasse carregaria os plugins
  do Ubuntu empacotados: numa distro com outro GStreamer (Arch/CachyOS 1.28) TODOS os
  codificadores falhavam no probe ("no element cudaupload/h264parse"), o compartilhamento nativo
  virava "indisponível" e o site caía no `getDisplayMedia` do WebKitGTK, que abre o seletor do
  sistema e trava o app (crash do WebKitWebProcess). Regra: **todo processo filho sai de
  `screencast::child_command`** (ou usa `clean_child_env` / `clean_std_child_env`), que tira essas
  variáveis via `system_child_env()`. Links externos no AppImage vão por `app::open_external`
  (xdg-open com o ambiente limpo). E o site, no app Tauri do Linux, nunca cai no `getDisplayMedia`
  (`nativeScreenShareOnly()` em `public/js/app/20-screencast-native.js`): mostra o motivo
  (`reason` do `screencast_available`) em vez disso.

## Como é organizado

```
tauri/
  ui/loading.html, ui/picker.html   telas locais ("conectando…" com o visual Mist; seletor de tela)
  src-tauri/
    src/bridge.js       ponte JS: window.duskyDesktop / duskyShell / pickerApi
    src/app.rs          janela, conexão com o servidor, comandos do site, ciclo de vida
    src/tray.rs         ícone da bandeja
    src/picker.rs       janela de escolher tela/janela (ou só o som, no Wayland)
    src/overlay.rs      sobreposição (ui/overlay.html): janela transparente por cima de tudo; no Wayland
                        vira camada do layer-shell (libgtk-layer-shell carregada na hora, opcional)
    src/sources.rs      lista telas e janelas com miniatura (X11 / Windows)
    src/screencast.rs   detecta o codificador e conversa com o dusky-screencast
    src/deps.rs         baixa o ffmpeg (versão fixa + SHA-256)
    src/audio/          áudio da tela: linux.rs (PipeWire), windows.rs (audiocap)
    src/call.rs         call pelo LiveKit no Rust (só Linux; no Windows é o call_stub.rs)
    src/updater.rs      atualização automática (latest.json do servidor, pacote assinado)
    src/presence.rs     "jogando X"
    src/webview_setup.rs  ajustes do WebKitGTK/WebView2 e aceleração de hardware
    windows/hooks.nsh   gancho do instalador (migração do Electron)
  scripts/release.js    publica a versão em ../downloads (latest.json + yml da migração)
  updater-key/          chave PRIVADA do atualizador (fora do git)
    capabilities/       quem pode chamar o quê (o site ganha a dele em tempo de execução)
```

Os binários `dusky-screencast` e `dusky-audiocap.exe` vêm de `../native/bin` e
vão junto no instalador (ver `tauri.linux.conf.json` / `tauri.windows.conf.json`).

No Windows o **ffmpeg vai dentro do instalador** (+~27 MB comprimido): o `npm run dev`/`build`
baixa uma vez o ffmpeg 8.1.3 do BtbN (versão fixa, conferida por SHA-256; driver NVIDIA 570+ — ver
`scripts/fetch-ffmpeg.js`) pra `src-tauri/vendor/ffmpeg/`, que fica fora do git. Assim compartilhar
tela pela placa de vídeo funciona sem a pessoa instalar nada. No Linux usa o ffmpeg do sistema.

## Testes

```bash
cd src-tauri
cargo test
cargo test -- --ignored lista_fontes --nocapture   # lista telas/janelas (precisa de X11)
```

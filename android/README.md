# android/ — app do dusky pro Android

O app é o site do dusky num WebView (o Chromium do sistema: microfone, câmera e call funcionam
igual ao navegador), mais o que o navegador do celular não faz: **a call continua com o app
minimizado ou com a tela apagada**, igual ao Discord.

## Por que a call não cai

O Android para (ou corta o microfone de) app que não está na frente. Enquanto você está numa call,
o app liga um **serviço em primeiro plano** (`CallService.kt`) com uma notificação fixa
"em call · #canal" — o jeito oficial de dizer "estou numa ligação":

- o processo e a página (com a call dentro) não são mortos pra liberar memória;
- o microfone continua liberado em segundo plano (serviço do tipo `microphone`; sem permissão de
  microfone, `mediaPlayback` — você continua ouvindo);
- um wake lock parcial e um wifi lock seguram o processador e o Wi-Fi com a tela apagada;
- a notificação tem **mutar**, **ensurdecer** e **sair da call**; tocar nela volta pro app.

Quem liga e desliga é o site: `public/js/app/38-android.js` avisa o app (`DuskyAndroidNative.callState`)
quando entra/sai da call e quando muda o mudo; os botões da notificação voltam pro site por
`window.__duskyAndroidAction('mute' | 'deafen' | 'leave')`.

Outras coisas do app:
- "voltar" no fim do histórico só manda o app pro fundo (fechar a tela fecharia a call);
- girar a tela, teclado e modo escuro não recriam a página (`configChanges` no manifesto);
- links de fora abrem no navegador; links do dusky (convites) abrem no app;
- enviar arquivo (escolher do celular) e baixar anexo (vai pra pasta Downloads, com o login);
- se o processo da página cair (falta de memória), recarrega em vez de fechar.

Não tem: compartilhar a tela (o WebView do Android não tem `getDisplayMedia`) e notificação de
mensagem com o app fechado (o WebView não recebe Web Push).

## Compilar

Precisa do JDK 17 e do Android SDK (platform 35, build-tools 35). No servidor ficam em `~/android`
(instalados sem sudo: `jdk/`, `sdk/`, `gradle-8.11.1/`):

```sh
export JAVA_HOME=~/android/jdk ANDROID_HOME=~/android/sdk
cd android
./gradlew assembleRelease        # -> app/build/outputs/apk/release/app-release.apk
```

`-PduskyUrl=https://outro.endereco` troca o site que o app abre (padrão: https://dusky.veneno.space).

### Chave de assinatura

O Android só atualiza um app por cima do outro se a chave for a mesma. A chave fica em
`android/dusky-release.jks` + `android/keystore.properties` (os dois **fora do git**). **Guarde uma
cópia**: perdendo a chave, quem tem o app instalado precisa desinstalar pra instalar o novo.

```properties
storeFile=dusky-release.jks
storePassword=...
keyAlias=dusky
keyPassword=...
```

Pra versão nova: suba `versionCode` (e `versionName`) em `app/build.gradle.kts`.

#!/usr/bin/env node
// Publica o APK do Android na seção "testes" do /baixar (downloads/testes/ + testes.json).
//
//   cd android && ./gradlew assembleRelease && node publicar-testes.js
//
// O APK tem versão própria (versionName em app/build.gradle.kts): fica como
// downloads/testes/dusky_android_<versão>.apk e entra em testes.json -> files.android. As builds de
// teste do computador (tauri/scripts/build-testes.js) mantêm essa entrada quando reescrevem o json.
const fs = require('fs');
const path = require('path');

const HERE = __dirname;
const OUT = path.join(HERE, '..', 'downloads', 'testes');
const APK = path.join(HERE, 'app', 'build', 'outputs', 'apk', 'release', 'app-release.apk');
const say = (m) => console.log(`[android] ${m}`);

if (!fs.existsSync(APK)) {
  console.error(`[android] não achei ${APK} — rode ./gradlew assembleRelease antes`);
  process.exit(1);
}
const gradle = fs.readFileSync(path.join(HERE, 'app', 'build.gradle.kts'), 'utf8');
const version = (/versionName\s*=\s*"([^"]+)"/.exec(gradle) || [])[1];
if (!version) {
  console.error('[android] sem versionName em app/build.gradle.kts');
  process.exit(1);
}

fs.mkdirSync(OUT, { recursive: true });
const name = `dusky_android_${version}.apk`;
fs.copyFileSync(APK, path.join(OUT, name));
const size = fs.statSync(APK).size;
say(`${name} (${(size / 1024).toFixed(0)} KB)`);

// fica só o APK novo
for (const f of fs.readdirSync(OUT)) {
  if (/^dusky_android_.+\.apk$/.test(f) && f !== name) {
    fs.unlinkSync(path.join(OUT, f));
    say(`apaguei o APK velho ${f}`);
  }
}

const jsonPath = path.join(OUT, 'testes.json');
let manifest = {};
try { manifest = JSON.parse(fs.readFileSync(jsonPath, 'utf8')); } catch (_) { /* ainda sem builds de teste */ }
if (!manifest.version) {
  manifest.version = `android ${version}`;
  manifest.title = manifest.title || 'app de Android';
  manifest.pub_date = new Date().toISOString();
}
manifest.files = { ...(manifest.files || {}), android: { file: name, size } };
fs.writeFileSync(jsonPath, JSON.stringify(manifest, null, 2) + '\n');
say('testes.json — aparece em /baixar#testes');

//! Sobreposição (overlay) igual à do Discord: uma janelinha transparente, sempre por cima de tudo e
//! que não pega clique, mostrando quem está na call (e quem está falando) por cima do jogo.
//!
//! Quem manda é o site (36-overlay.js): ele sabe quem está na call e quem fala, e chama
//! `overlay_update` com a configuração + a lista de pessoas a cada mudança. Este arquivo cria a
//! janela (ui/overlay.html), põe no lugar escolhido e repassa o estado pra ela.
//!
//! Como fica por cima, em cada sistema:
//!   - Windows: janela de ferramenta "topmost", sem foco e sem clique (WS_EX_TOOLWINDOW +
//!     WS_EX_NOACTIVATE + WS_EX_TRANSPARENT), sem injetar nada no jogo (igual ao overlay novo do
//!     Discord, que também saiu de dentro do jogo por causa dos anti-cheats). Toda vez que outra
//!     janela vem pra frente (o jogo abrindo, alt+tab) ela volta pro topo na hora (gancho
//!     EVENT_SYSTEM_FOREGROUND), e a cada segundo confere de novo. Aparece por cima de jogo em
//!     janela, "sem borda" e na tela cheia do Windows 10/11 (a "otimização de tela cheia", que é o
//!     normal dos jogos DX11/DX12 — o Windows compõe a sobreposição por cima). Em tela cheia
//!     EXCLUSIVA de verdade (DX9, jogos com a otimização desligada) a placa de vídeo manda o jogo
//!     direto pra tela e nada de fora aparece: o dusky.log avisa quando isso acontece.
//!   - Linux X11: janela "acima das outras" (_NET_WM_STATE_ABOVE), sem decoração e sem clique.
//!   - Linux Wayland: o Wayland não deixa janela comum escolher posição nem ficar por cima. Aqui
//!     ela vira uma camada do protocolo wlr-layer-shell (a mesma coisa que barras e avisos usam),
//!     na camada OVERLAY — fica por cima até de jogo em tela cheia. Funciona no Hyprland, KDE
//!     Plasma, Sway, niri, COSMIC, Wayfire… (não no GNOME, que não tem esse protocolo). A
//!     biblioteca libgtk-layer-shell é carregada na hora (dlopen): sem ela o app abre normal e a
//!     sobreposição avisa o que instalar.

use crate::app::{self, require_local, require_site};
use crate::server::log;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Mutex;
#[cfg(windows)]
use std::time::Duration;
use tauri::{AppHandle, LogicalSize, Manager, PhysicalPosition, Webview, WebviewWindow, WebviewWindowBuilder};

pub const LABEL: &str = "overlay";

/// avatares guardados (data:image/…, já pequenos — o site reduz pra 64 px)
const MAX_AVATARS: usize = 300;
const MAX_AVATAR_BYTES: usize = 160 * 1024;
const MAX_USERS: usize = 50;

#[derive(Deserialize, Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct OverlayConfig {
    pub enabled: bool,
    /// top-left | top-center | top-right | middle-left | middle-right | bottom-left | bottom-center | bottom-right
    pub position: String,
    /// índice do monitor (ordem do sistema) ou -1 = o principal (no Wayland: o que o sistema escolher)
    pub monitor: i32,
    /// distância da borda, em px (antes da escala do monitor)
    pub margin_x: i32,
    pub margin_y: i32,
    /// tamanho, em % (50 a 200)
    pub scale: u32,
    /// opacidade do fundo dos nomes, em % (0 a 100)
    pub opacity: u32,
    /// always | speaking — quem aparece
    pub users: String,
    /// always | speaking | never — quando o nome aparece
    pub names: String,
    /// mostra o nome do canal em cima
    pub channel_name: bool,
    /// some enquanto a janela do dusky está em foco (você já está vendo a call)
    pub hide_when_focused: bool,
}

impl Default for OverlayConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            position: "top-left".into(),
            monitor: -1,
            margin_x: 16,
            margin_y: 16,
            scale: 100,
            opacity: 70,
            users: "always".into(),
            names: "always".into(),
            channel_name: true,
            hide_when_focused: true,
        }
    }
}

impl OverlayConfig {
    fn sanitized(mut self) -> Self {
        const POS: [&str; 8] = ["top-left", "top-center", "top-right", "middle-left", "middle-right", "bottom-left", "bottom-center", "bottom-right"];
        if !POS.contains(&self.position.as_str()) {
            self.position = "top-left".into();
        }
        self.monitor = self.monitor.clamp(-1, 15);
        self.margin_x = self.margin_x.clamp(0, 4000);
        self.margin_y = self.margin_y.clamp(0, 4000);
        self.scale = self.scale.clamp(50, 200);
        self.opacity = self.opacity.min(100);
        if !matches!(self.users.as_str(), "always" | "speaking") {
            self.users = "always".into();
        }
        if !matches!(self.names.as_str(), "always" | "speaking" | "never") {
            self.names = "always".into();
        }
        self
    }

    /// (horizontal, vertical): -1 = começo, 0 = meio, 1 = fim
    fn align(&self) -> (i32, i32) {
        let v = if self.position.starts_with("top") { -1 } else if self.position.starts_with("bottom") { 1 } else { 0 };
        let h = if self.position.ends_with("left") { -1 } else if self.position.ends_with("right") { 1 } else { 0 };
        (h, v)
    }
}

#[derive(Deserialize, Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct OverlayUser {
    pub id: i64,
    pub name: String,
    /// chave do avatar no mapa de avatares (null = iniciais)
    #[serde(default)]
    pub avatar: Option<String>,
    #[serde(default)]
    pub color: Option<String>,
    #[serde(default)]
    pub speaking: bool,
    #[serde(default)]
    pub muted: bool,
    #[serde(default)]
    pub deafened: bool,
    #[serde(default)]
    pub is_self: bool,
}

#[derive(Deserialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct OverlayUpdate {
    #[serde(default)]
    pub config: OverlayConfig,
    #[serde(default)]
    pub channel: Option<String>,
    #[serde(default)]
    pub users: Vec<OverlayUser>,
    /// avatares novos (chave -> data:image/…); os já mandados não vêm de novo
    #[serde(default)]
    pub avatars: HashMap<String, String>,
    /// prévia nas configurações: mostra mesmo fora da call
    #[serde(default)]
    pub preview: bool,
    /// escondida pela tecla de atalho
    #[serde(default)]
    pub hidden: bool,
}

/// o que vai pra página da sobreposição
#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct PageState<'a> {
    config: &'a OverlayConfig,
    channel: &'a Option<String>,
    users: &'a [OverlayUser],
    avatars: HashMap<String, String>,
    preview: bool,
    /// a janela do dusky está em foco (com hideWhenFocused, a página esconde tudo)
    main_focused: bool,
}

#[derive(Default)]
struct Inner {
    config: OverlayConfig,
    channel: Option<String>,
    users: Vec<OverlayUser>,
    avatars: HashMap<String, String>,
    preview: bool,
    hidden: bool,
    main_focused: bool,
    /// tamanho do conteúdo (px lógicos), medido pela página
    size: (f64, f64),
}

impl Inner {
    fn wanted(&self) -> bool {
        self.config.enabled && !self.hidden && (self.preview || !self.users.is_empty())
    }

    fn page_state(&self, avatars: HashMap<String, String>) -> serde_json::Value {
        serde_json::to_value(PageState {
            config: &self.config,
            channel: &self.channel,
            users: &self.users,
            avatars,
            preview: self.preview,
            main_focused: self.main_focused,
        })
        .unwrap_or(serde_json::Value::Null)
    }
}

#[derive(Default)]
pub struct Overlay {
    inner: Mutex<Inner>,
    /// a janela é uma camada do layer-shell (Wayland): a posição vem das âncoras, não do set_position
    #[cfg_attr(not(target_os = "linux"), allow(dead_code))]
    layer: AtomicBool,
    /// aviso de "não dá pra ficar por cima aqui" (o site mostra nas configurações)
    note: Mutex<Option<String>>,
    /// muda a cada janela criada (o laço de "por cima" do Windows para quando ela some)
    gen: AtomicU64,
}

// ---------- janela ----------

fn emit_page(app: &AppHandle, name: &str, payload: &impl Serialize) {
    if let Some(win) = app.get_webview_window(LABEL) {
        let _ = win.eval(app::emit_js(name, payload));
    }
}

async fn create(app: &AppHandle) -> tauri::Result<WebviewWindow> {
    let url = app::local_webview_url("overlay.html");
    #[allow(unused_mut)]
    let mut builder = WebviewWindowBuilder::new(app, LABEL, url)
        .title("dusky — sobreposição")
        .inner_size(240.0, 60.0)
        .decorations(false)
        .transparent(true)
        .shadow(false)
        .always_on_top(true)
        .skip_taskbar(true)
        .resizable(false)
        .focused(false)
        .focusable(false)
        .visible(false)
        .visible_on_all_workspaces(true)
        .background_color(tauri::window::Color(0, 0, 0, 0))
        .initialization_script(app::bridge_script());
    #[cfg(windows)]
    {
        builder = builder.additional_browser_args(&crate::webview_setup::browser_args());
    }
    let win = builder.build()?;

    #[cfg(target_os = "linux")]
    {
        // GTK só na thread principal (este comando roda numa thread do tokio)
        let (tx, rx) = tokio::sync::oneshot::channel();
        let w = win.clone();
        let _ = app.run_on_main_thread(move || {
            let _ = tx.send(linux::setup(&w));
        });
        let result = rx.await.unwrap_or_else(|_| Err("a thread principal não respondeu".into()));
        let st = app.state::<Overlay>();
        match result {
            Ok(layer) => {
                st.layer.store(layer, Ordering::SeqCst);
                *st.note.lock().unwrap() = None;
            }
            Err(note) => {
                st.layer.store(false, Ordering::SeqCst);
                log::warn(&format!("sobreposição: {note}"));
                *st.note.lock().unwrap() = Some(note);
            }
        }
    }

    let gen = app.state::<Overlay>().gen.fetch_add(1, Ordering::SeqCst) + 1;
    #[cfg(windows)]
    {
        if let Ok(hwnd) = win.hwnd() {
            win32::set_window(hwnd.0 as isize);
        }
        win32::install_foreground_hook(app);
        keep_on_top(app.clone(), gen);
    }
    let _ = gen;
    Ok(win)
}

/// Windows: jogo que se põe "topmost" depois passaria por cima. Além do gancho de "janela da
/// frente mudou", a cada segundo a sobreposição volta pro topo (SetWindowPos HWND_TOPMOST, sem
/// roubar o foco; não faz nada se ela já estiver lá)
#[cfg(windows)]
fn keep_on_top(app: AppHandle, gen: u64) {
    tauri::async_runtime::spawn(async move {
        loop {
            tokio::time::sleep(Duration::from_secs(1)).await;
            if app.state::<Overlay>().gen.load(Ordering::SeqCst) != gen || app.get_webview_window(LABEL).is_none() {
                return;
            }
            win32::raise();
        }
    });
}

fn destroy(app: &AppHandle) {
    app.state::<Overlay>().gen.fetch_add(1, Ordering::SeqCst);
    #[cfg(windows)]
    win32::set_window(0);
    if let Some(win) = app.get_webview_window(LABEL) {
        let _ = win.destroy();
    }
}

fn show(app: &AppHandle, win: &WebviewWindow) {
    if win.is_visible().unwrap_or(false) {
        return;
    }
    let _ = win.show();
    // sem clique: o mouse passa direto pro jogo
    #[cfg(target_os = "linux")]
    {
        let w = win.clone();
        let _ = app.run_on_main_thread(move || linux::click_through(&w));
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = app;
        let _ = win.set_ignore_cursor_events(true);
    }
    #[cfg(windows)]
    {
        win32::overlay_styles();
        win32::raise();
    }
}

/// tamanho e posição a partir da configuração e do tamanho que a página mediu
fn place(app: &AppHandle) {
    let Some(win) = app.get_webview_window(LABEL) else { return };
    let st = app.state::<Overlay>();
    let (cfg, size) = {
        let inner = st.inner.lock().unwrap();
        (inner.config.clone(), inner.size)
    };
    let (w, h) = (size.0.clamp(1.0, 3000.0), size.1.clamp(1.0, 3000.0));
    let _ = win.set_size(LogicalSize::new(w, h));

    #[cfg(target_os = "linux")]
    if st.layer.load(Ordering::SeqCst) {
        let win2 = win.clone();
        let _ = app.run_on_main_thread(move || linux::place_layer(&win2, &cfg, w, h));
        return;
    }

    let monitors = app.available_monitors().unwrap_or_default();
    let monitor = if cfg.monitor >= 0 { monitors.get(cfg.monitor as usize).cloned() } else { None }
        .or_else(|| app.primary_monitor().ok().flatten())
        .or_else(|| monitors.first().cloned());
    let Some(m) = monitor else { return };
    let sf = m.scale_factor();
    let area = m.work_area();
    let (ax, ay) = (area.position.x, area.position.y);
    let (aw, ah) = (area.size.width as i32, area.size.height as i32);
    let (pw, ph) = ((w * sf).round() as i32, (h * sf).round() as i32);
    let (mx, my) = ((cfg.margin_x as f64 * sf).round() as i32, (cfg.margin_y as f64 * sf).round() as i32);
    let (hx, vy) = cfg.align();
    let x = match hx {
        -1 => ax + mx,
        1 => ax + aw - pw - mx,
        _ => ax + (aw - pw) / 2 + mx,
    };
    let y = match vy {
        -1 => ay + my,
        1 => ay + ah - ph - my,
        _ => ay + (ah - ph) / 2 + my,
    };
    let _ = win.set_position(PhysicalPosition::new(x, y));
}

/// aplica o estado guardado: cria/mostra/esconde/fecha a janela
async fn apply(app: &AppHandle, new_avatars: HashMap<String, String>) {
    let st = app.state::<Overlay>();
    let (enabled, wanted, state) = {
        let inner = st.inner.lock().unwrap();
        (inner.config.enabled, inner.wanted(), inner.page_state(new_avatars))
    };
    if !enabled {
        destroy(app);
        return;
    }
    let win = match app.get_webview_window(LABEL) {
        Some(w) => Some(w),
        None if wanted => match create(app).await {
            Ok(w) => {
                // a página nova pede o estado inteiro quando carregar (overlay_ready)
                place(app);
                Some(w)
            }
            Err(err) => {
                log::warn(&format!("não deu pra abrir a sobreposição: {err}"));
                None
            }
        },
        None => None,
    };
    let Some(win) = win else { return };
    emit_page(app, "overlay:state", &state);
    if wanted {
        place(app);
        show(app, &win);
    } else {
        let _ = win.hide();
    }
}

/// a janela do dusky ganhou/perdeu o foco (app.rs): com "esconder com o dusky em foco", a página some
pub fn main_focus_changed(app: &AppHandle, focused: bool) {
    let Some(st) = app.try_state::<Overlay>() else { return };
    {
        let mut inner = st.inner.lock().unwrap();
        if inner.main_focused == focused {
            return;
        }
        inner.main_focused = focused;
    }
    emit_page(app, "overlay:focus", &focused);
}

/// a página do site foi embora (recarregou, caiu, descarregou na bandeja): some com a sobreposição
pub fn site_gone(app: &AppHandle) {
    let Some(st) = app.try_state::<Overlay>() else { return };
    {
        let mut inner = st.inner.lock().unwrap();
        inner.users.clear();
        inner.preview = false;
    }
    if let Some(win) = app.get_webview_window(LABEL) {
        let _ = win.hide();
    }
}

// ---------- comandos ----------

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MonitorInfo {
    index: usize,
    name: String,
    width: u32,
    height: u32,
    primary: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OverlayStatus {
    /// "windows" | "x11" | "wayland-layer" | "wayland" (sem layer-shell) | "?" (ainda não abriu)
    mode: String,
    note: Option<String>,
    monitors: Vec<MonitorInfo>,
}

/// o site manda a configuração + quem está na call (a cada mudança)
#[tauri::command]
pub async fn overlay_update(app: AppHandle, webview: Webview, update: OverlayUpdate) -> Result<(), String> {
    require_site(&app, &webview)?;
    let st = app.state::<Overlay>();
    let mut new_avatars = HashMap::new();
    {
        let mut inner = st.inner.lock().unwrap();
        inner.config = update.config.sanitized();
        inner.channel = update.channel.map(|c| c.chars().take(100).collect());
        inner.users = update
            .users
            .into_iter()
            .take(MAX_USERS)
            .map(|mut u| {
                u.name = u.name.chars().take(64).collect();
                u.color = u.color.filter(|c| c.len() <= 32);
                u.avatar = u.avatar.filter(|k| k.len() <= 128);
                u
            })
            .collect();
        inner.preview = update.preview;
        inner.hidden = update.hidden;
        if inner.avatars.len() + update.avatars.len() > MAX_AVATARS {
            inner.avatars.clear();
        }
        for (k, v) in update.avatars {
            if k.len() <= 128 && v.len() <= MAX_AVATAR_BYTES && v.starts_with("data:image/") {
                inner.avatars.insert(k.clone(), v.clone());
                new_avatars.insert(k, v);
            }
        }
    }
    apply(&app, new_avatars).await;
    Ok(())
}

/// como a sobreposição fica por cima neste computador + os monitores (pras configurações)
#[tauri::command]
pub async fn overlay_status(app: AppHandle, webview: Webview) -> Result<OverlayStatus, String> {
    require_site(&app, &webview)?;
    let primary = app.primary_monitor().ok().flatten().map(|m| m.name().cloned());
    let monitors = app
        .available_monitors()
        .unwrap_or_default()
        .into_iter()
        .enumerate()
        .map(|(index, m)| {
            let size = m.size();
            let name = m.name().cloned().unwrap_or_else(|| format!("monitor {}", index + 1));
            MonitorInfo { index, primary: primary.as_ref().map(|p| p.as_deref() == Some(name.as_str())).unwrap_or(false), name, width: size.width, height: size.height }
        })
        .collect();
    let st = app.state::<Overlay>();
    let mode = if cfg!(windows) {
        "windows".to_string()
    } else if !crate::screencast::is_wayland() {
        "x11".to_string()
    } else {
        #[cfg(target_os = "linux")]
        {
            if linux::layer_shell_available() { "wayland-layer".to_string() } else { "wayland".to_string() }
        }
        #[cfg(not(target_os = "linux"))]
        {
            "?".to_string()
        }
    };
    #[allow(unused_mut)]
    let mut note = st.note.lock().unwrap().clone();
    #[cfg(target_os = "linux")]
    if note.is_none() && mode == "wayland" {
        note = Some(linux::why_no_layer_shell());
    }
    Ok(OverlayStatus { mode, note, monitors })
}

/// a página da sobreposição carregou: manda tudo (com todos os avatares)
#[tauri::command]
pub fn overlay_ready(app: AppHandle, webview: Webview) -> Result<serde_json::Value, String> {
    require_local(&webview, LABEL)?;
    let st = app.state::<Overlay>();
    let inner = st.inner.lock().unwrap();
    Ok(inner.page_state(inner.avatars.clone()))
}

/// a página mediu o conteúdo (px lógicos): a janela fica desse tamanho, no canto escolhido
#[tauri::command]
pub fn overlay_resize(app: AppHandle, webview: Webview, width: f64, height: f64) {
    if require_local(&webview, LABEL).is_err() || !width.is_finite() || !height.is_finite() {
        return;
    }
    {
        let st = app.state::<Overlay>();
        let mut inner = st.inner.lock().unwrap();
        let size = (width.ceil(), height.ceil());
        if inner.size == size {
            return;
        }
        inner.size = size;
    }
    place(&app);
}

// ---------- Linux: X11 e Wayland (layer-shell) ----------

#[cfg(target_os = "linux")]
mod linux {
    use super::OverlayConfig;
    use gtk::glib::translate::ToGlibPtr;
    use gtk::prelude::*;
    use std::ffi::{c_char, c_int};
    use std::sync::OnceLock;
    use tauri::WebviewWindow;

    type Win = *mut gtk::ffi::GtkWindow;
    type Mon = *mut gtk::gdk::ffi::GdkMonitor;

    // enums do gtk-layer-shell (gtk-layer-shell.h)
    const LAYER_OVERLAY: c_int = 3;
    const EDGE_LEFT: c_int = 0;
    const EDGE_RIGHT: c_int = 1;
    const EDGE_TOP: c_int = 2;
    const EDGE_BOTTOM: c_int = 3;
    const KEYBOARD_NONE: c_int = 0;

    struct LayerShell {
        _lib: libloading::Library,
        is_supported: Option<unsafe extern "C" fn() -> c_int>,
        init_for_window: unsafe extern "C" fn(Win),
        set_namespace: unsafe extern "C" fn(Win, *const c_char),
        set_layer: unsafe extern "C" fn(Win, c_int),
        set_monitor: unsafe extern "C" fn(Win, Mon),
        set_anchor: unsafe extern "C" fn(Win, c_int, c_int),
        set_margin: unsafe extern "C" fn(Win, c_int, c_int),
        set_exclusive_zone: unsafe extern "C" fn(Win, c_int),
        set_keyboard_mode: Option<unsafe extern "C" fn(Win, c_int)>,
    }

    static LAYER_SHELL: OnceLock<Result<LayerShell, String>> = OnceLock::new();

    fn load() -> Result<LayerShell, String> {
        let mut last = String::new();
        for name in ["libgtk-layer-shell.so.0", "libgtk-layer-shell.so"] {
            // SAFETY: biblioteca C comum, sem código de inicialização com efeito colateral
            match unsafe { libloading::Library::new(name) } {
                Ok(lib) => unsafe {
                    macro_rules! sym {
                        ($n:literal) => {
                            *lib.get($n).map_err(|e| format!("libgtk-layer-shell sem {}: {e}", String::from_utf8_lossy(&$n[..$n.len() - 1])))?
                        };
                    }
                    let ls = LayerShell {
                        is_supported: lib.get(b"gtk_layer_is_supported\0").ok().map(|s| *s),
                        init_for_window: sym!(b"gtk_layer_init_for_window\0"),
                        set_namespace: sym!(b"gtk_layer_set_namespace\0"),
                        set_layer: sym!(b"gtk_layer_set_layer\0"),
                        set_monitor: sym!(b"gtk_layer_set_monitor\0"),
                        set_anchor: sym!(b"gtk_layer_set_anchor\0"),
                        set_margin: sym!(b"gtk_layer_set_margin\0"),
                        set_exclusive_zone: sym!(b"gtk_layer_set_exclusive_zone\0"),
                        set_keyboard_mode: lib.get(b"gtk_layer_set_keyboard_mode\0").ok().map(|s| *s),
                        _lib: lib,
                    };
                    return Ok(ls);
                },
                Err(e) => last = e.to_string(),
            }
        }
        Err(last)
    }

    fn layer_shell() -> Option<&'static LayerShell> {
        LAYER_SHELL.get_or_init(load).as_ref().ok()
    }

    fn gdk_is_wayland() -> bool {
        gtk::gdk::Display::default().map(|d| d.type_().name() == "GdkWaylandDisplay").unwrap_or(false)
    }

    /// o GTK está no Wayland, a biblioteca existe e o compositor tem o protocolo
    pub fn layer_shell_available() -> bool {
        // gtk só na thread principal: aqui só se a biblioteca carregou (o resto é checado no setup)
        LAYER_SHELL.get_or_init(load).is_ok()
    }

    pub fn why_no_layer_shell() -> String {
        match LAYER_SHELL.get_or_init(load) {
            Err(_) => "No Wayland a sobreposição precisa da biblioteca gtk-layer-shell pra ficar por cima: instale o pacote (Arch/CachyOS: gtk-layer-shell; Ubuntu/Debian/Mint: libgtk-layer-shell0; Fedora: gtk-layer-shell) e abra a sobreposição de novo.".into(),
            Ok(_) => "O seu ambiente Wayland não tem o protocolo de camadas (wlr-layer-shell) — o GNOME não tem. A sobreposição abre como janela comum, que o sistema pode pôr atrás do jogo.".into(),
        }
    }

    fn ptr(w: &gtk::ApplicationWindow) -> Win {
        let win: &gtk::Window = w.upcast_ref();
        win.to_glib_none().0
    }

    /// logo depois de criar (escondida, ainda não realizada). Ok(true) = virou camada do layer-shell
    pub fn setup(win: &WebviewWindow) -> Result<bool, String> {
        let gw = win.gtk_window().map_err(|e| e.to_string())?;
        if !gdk_is_wayland() {
            // X11: sem foco nunca (nem ao aparecer)
            gw.set_accept_focus(false);
            gw.set_focus_on_map(false);
            return Ok(false);
        }
        let Some(ls) = layer_shell() else { return Err(why_no_layer_shell()) };
        // SAFETY: ponteiros válidos (janela viva), na thread principal (create() chama por
        // run_on_main_thread) e antes de a janela ser mostrada pela primeira vez
        unsafe {
            if let Some(sup) = ls.is_supported {
                if sup() == 0 {
                    return Err(why_no_layer_shell_protocol());
                }
            }
            if gw.is_realized() {
                gw.unrealize();
            }
            let p = ptr(&gw);
            (ls.init_for_window)(p);
            (ls.set_namespace)(p, b"dusky-overlay\0".as_ptr() as *const c_char);
            (ls.set_layer)(p, LAYER_OVERLAY);
            (ls.set_exclusive_zone)(p, 0);
            if let Some(kb) = ls.set_keyboard_mode {
                kb(p, KEYBOARD_NONE);
            }
        }
        Ok(true)
    }

    fn why_no_layer_shell_protocol() -> String {
        "O seu ambiente Wayland não tem o protocolo de camadas (wlr-layer-shell) — o GNOME não tem. A sobreposição abre como janela comum, que o sistema pode pôr atrás do jogo.".into()
    }

    /// âncoras + margens do layer-shell (no Wayland é assim que se escolhe o canto)
    pub fn place_layer(win: &WebviewWindow, cfg: &OverlayConfig, w: f64, h: f64) {
        let Some(ls) = layer_shell() else { return };
        let Ok(gw) = win.gtk_window() else { return };
        let (hx, vy) = cfg.align();
        unsafe {
            let p = ptr(&gw);
            let monitor: Mon = if cfg.monitor >= 0 {
                gtk::gdk::Display::default()
                    .and_then(|d| d.monitor(cfg.monitor))
                    .map(|m| m.to_glib_none().0)
                    .unwrap_or(std::ptr::null_mut())
            } else {
                std::ptr::null_mut()
            };
            (ls.set_monitor)(p, monitor);
            (ls.set_anchor)(p, EDGE_LEFT, (hx == -1) as c_int);
            (ls.set_anchor)(p, EDGE_RIGHT, (hx == 1) as c_int);
            (ls.set_anchor)(p, EDGE_TOP, (vy == -1) as c_int);
            (ls.set_anchor)(p, EDGE_BOTTOM, (vy == 1) as c_int);
            // no meio não tem âncora: a margem vira deslocamento só pra quem tem âncora
            (ls.set_margin)(p, EDGE_LEFT, if hx == -1 { cfg.margin_x } else { 0 });
            (ls.set_margin)(p, EDGE_RIGHT, if hx == 1 { cfg.margin_x } else { 0 });
            (ls.set_margin)(p, EDGE_TOP, if vy == -1 { cfg.margin_y } else { 0 });
            (ls.set_margin)(p, EDGE_BOTTOM, if vy == 1 { cfg.margin_y } else { 0 });
        }
        gw.set_size_request(w.round() as i32, h.round() as i32);
        gw.resize(w.round() as i32, h.round() as i32);
    }

    /// a área de clique fica vazia: o mouse passa direto (X11 e Wayland)
    pub fn click_through(win: &WebviewWindow) {
        if let Ok(gw) = win.gtk_window() {
            let empty = gtk::cairo::Region::create();
            gw.input_shape_combine_region(Some(&empty));
            if let Some(gdk) = gw.window() {
                gdk.input_shape_combine_region(&empty, 0, 0);
            }
        }
    }
}

// ---------- Windows: estilos e "sempre no topo" de verdade ----------

#[cfg(windows)]
mod win32 {
    use crate::server::log;
    use std::sync::atomic::{AtomicBool, AtomicI32, AtomicIsize, Ordering};
    use tauri::AppHandle;
    use windows_sys::Win32::Foundation::HWND;
    use windows_sys::Win32::UI::Accessibility::{SetWinEventHook, HWINEVENTHOOK};
    use windows_sys::Win32::UI::Shell::{SHQueryUserNotificationState, QUNS_RUNNING_D3D_FULL_SCREEN};
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        GetWindowLongPtrW, IsWindowVisible, SetWindowLongPtrW, SetWindowPos, EVENT_SYSTEM_FOREGROUND, GWL_EXSTYLE,
        HWND_TOPMOST, SWP_ASYNCWINDOWPOS, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOOWNERZORDER, SWP_NOSENDCHANGING, SWP_NOSIZE,
        WINEVENT_OUTOFCONTEXT, WINEVENT_SKIPOWNPROCESS, WS_EX_APPWINDOW, WS_EX_LAYERED, WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW,
        WS_EX_TOPMOST, WS_EX_TRANSPARENT,
    };

    /// a janela da sobreposição (0 = nenhuma)
    static WINDOW: AtomicIsize = AtomicIsize::new(0);
    static HOOKED: AtomicBool = AtomicBool::new(false);
    /// último estado de "tela cheia exclusiva" avisado no log (-1 = nenhum ainda)
    static LAST_EXCLUSIVE: AtomicI32 = AtomicI32::new(-1);

    pub fn set_window(hwnd: isize) {
        WINDOW.store(hwnd, Ordering::SeqCst);
    }

    fn window() -> Option<HWND> {
        match WINDOW.load(Ordering::SeqCst) {
            0 => None,
            h => Some(h as HWND),
        }
    }

    /// janela de ferramenta (fora do alt+tab e da barra de tarefas), que nunca é ativada e deixa o
    /// clique passar. O Tauri já põe quase tudo; aqui garante o conjunto inteiro.
    pub fn overlay_styles() {
        let Some(hwnd) = window() else { return };
        // SAFETY: hwnd é a janela da sobreposição, viva enquanto WINDOW != 0
        unsafe {
            let ex = GetWindowLongPtrW(hwnd, GWL_EXSTYLE) as u32;
            let want = (ex & !WS_EX_APPWINDOW) | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE | WS_EX_TOPMOST | WS_EX_LAYERED | WS_EX_TRANSPARENT;
            if want != ex {
                SetWindowLongPtrW(hwnd, GWL_EXSTYLE, want as isize);
            }
        }
    }

    /// volta pro topo da faixa "topmost", sem ativar nem mexer em tamanho/posição. Assíncrono: não
    /// trava quem chama esperando a thread da janela.
    pub fn raise() {
        let Some(hwnd) = window() else { return };
        // SAFETY: como acima
        unsafe {
            if IsWindowVisible(hwnd) == 0 {
                return;
            }
            SetWindowPos(
                hwnd,
                HWND_TOPMOST,
                0,
                0,
                0,
                0,
                SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_NOOWNERZORDER | SWP_NOSENDCHANGING | SWP_ASYNCWINDOWPOS,
            );
        }
    }

    /// o jogo da frente está em tela cheia exclusiva? (aí nada de fora aparece) — só pro log
    fn note_exclusive_fullscreen() {
        let mut state = 0;
        // SAFETY: só escreve no inteiro passado
        let ok = unsafe { SHQueryUserNotificationState(&mut state) } >= 0;
        if !ok || WINDOW.load(Ordering::SeqCst) == 0 {
            return;
        }
        let exclusive = (state == QUNS_RUNNING_D3D_FULL_SCREEN) as i32;
        if LAST_EXCLUSIVE.swap(exclusive, Ordering::SeqCst) != exclusive && exclusive == 1 {
            log::warn("sobreposição: o jogo da frente está em tela cheia EXCLUSIVA — o Windows não mostra nada por cima nesse modo. No jogo, troque pra \"tela cheia sem borda\" (borderless) ou janela.");
        }
    }

    unsafe extern "system" fn on_foreground(_hook: HWINEVENTHOOK, _event: u32, _hwnd: HWND, _obj: i32, _child: i32, _thread: u32, _time: u32) {
        raise();
        note_exclusive_fullscreen();
    }

    /// uma vez por execução, na thread principal (que tem o laço de mensagens que entrega o aviso)
    pub fn install_foreground_hook(app: &AppHandle) {
        if HOOKED.swap(true, Ordering::SeqCst) {
            return;
        }
        let _ = app.run_on_main_thread(|| {
            // SAFETY: callback "fora do processo" (WINEVENT_OUTOFCONTEXT) entregue nesta thread
            let hook = unsafe {
                SetWinEventHook(
                    EVENT_SYSTEM_FOREGROUND,
                    EVENT_SYSTEM_FOREGROUND,
                    std::ptr::null_mut(),
                    Some(on_foreground),
                    0,
                    0,
                    WINEVENT_OUTOFCONTEXT | WINEVENT_SKIPOWNPROCESS,
                )
            };
            if hook.is_null() {
                HOOKED.store(false, Ordering::SeqCst);
                log::warn("sobreposição: não deu pra acompanhar a janela da frente (SetWinEventHook)");
            }
        });
    }
}

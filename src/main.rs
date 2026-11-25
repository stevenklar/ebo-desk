#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod cloud;
mod video;

use cloud::{Cloud, Keys};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::path::PathBuf;
use tauri::{Manager, State};
use tokio::sync::Mutex;

const KEYRING_SERVICE: &str = "ebo-desk";
/// Agora App ID used by the EBO HOME app (public; same default as the HA add-on).
const DEFAULT_APP_ID: &str = "941ef1b4f14743fc8fdcf96b9331ca01";

#[derive(Serialize, Deserialize, Clone, Default)]
struct Settings {
    email: String,
    region: String,
    host: String,
    app_id: String,
    device_id: String,
}

/// What the UI sends on "Save & connect". Secrets go to Windows Credential Manager, not to disk.
#[derive(Deserialize)]
struct SettingsInput {
    email: String,
    region: String,
    host: String,
    app_id: String,
    password: String,
    payload_key: String,
    sign_key: String,
}

#[derive(Serialize)]
struct SettingsView {
    email: String,
    region: String,
    host: String,
    app_id: String,
    has_password: bool,
    has_payload_key: bool,
    has_sign_key: bool,
}

#[derive(Default)]
struct AppState {
    cloud: Mutex<Option<Cloud>>,
    video: std::sync::Mutex<Option<video::Session>>,
}

fn settings_path(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let dir = app.path().app_config_dir().map_err(|e| e.to_string())?;
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir.join("settings.json"))
}

fn load(app: &tauri::AppHandle) -> Settings {
    let mut s: Settings = settings_path(app)
        .ok()
        .and_then(|p| std::fs::read_to_string(p).ok())
        .and_then(|t| serde_json::from_str(&t).ok())
        .unwrap_or_default();
    if s.region.is_empty() {
        s.region = "DE".into();
    }
    if s.host.is_empty() {
        s.host = "ebox-eu.enabotserverintl.com".into();
    }
    if s.app_id.is_empty() {
        s.app_id = DEFAULT_APP_ID.into();
    }
    s
}

fn secret_get(name: &str) -> Option<String> {
    keyring::Entry::new(KEYRING_SERVICE, name)
        .ok()?
        .get_password()
        .ok()
        .filter(|v| !v.is_empty())
}

fn secret_set(name: &str, value: &str) -> Result<(), String> {
    keyring::Entry::new(KEYRING_SERVICE, name)
        .and_then(|e| e.set_password(value))
        .map_err(|e| format!("could not save {name} to Windows Credential Manager: {e}"))
}

#[tauri::command]
fn get_settings(app: tauri::AppHandle) -> SettingsView {
    let s = load(&app);
    SettingsView {
        email: s.email,
        region: s.region,
        host: s.host,
        app_id: s.app_id,
        has_password: secret_get("password").is_some(),
        has_payload_key: secret_get("payload_key").is_some(),
        has_sign_key: secret_get("sign_key").is_some(),
    }
}

#[tauri::command]
fn save_settings(app: tauri::AppHandle, input: SettingsInput) -> Result<(), String> {
    let mut s = load(&app);
    s.email = input.email.trim().into();
    s.region = input.region.trim().to_uppercase();
    s.host = input.host.trim().into();
    s.app_id = input.app_id.trim().into();
    if s.device_id.is_empty() {
        s.device_id = cloud::new_device_id();
    }
    // Empty field = keep the stored value.
    if !input.password.is_empty() {
        secret_set("password", &input.password)?;
    }
    if !input.payload_key.is_empty() {
        secret_set("payload_key", &input.payload_key)?;
    }
    if !input.sign_key.is_empty() {
        secret_set("sign_key", &input.sign_key)?;
    }
    let text = serde_json::to_string_pretty(&s).map_err(|e| e.to_string())?;
    std::fs::write(settings_path(&app)?, text).map_err(|e| e.to_string())
}

/// Log in with the saved account. Tries the EU and US servers.
async fn login_cloud(app: &tauri::AppHandle) -> Result<Cloud, String> {
    let mut s = load(app);
    if s.device_id.is_empty() {
        s.device_id = cloud::new_device_id();
    }
    let need = |n: &str| secret_get(n).ok_or_else(|| format!("{n} is not set - open Settings"));
    let password = need("password")?;
    let keys = Keys {
        payload_key: need("payload_key")?,
        sign_key: need("sign_key")?,
    };
    if s.email.is_empty() {
        return Err("email is not set - open Settings".into());
    }

    // The app knows two international servers (EU and US). If the account is not on the
    // configured one ("Account not exist", code 193118), try the other one.
    let mut hosts = vec![s.host.clone()];
    for h in ["ebox-eu.enabotserverintl.com", "ebox-us.enabotserverintl.com"] {
        if !hosts.iter().any(|x| x == h) {
            hosts.push(h.to_string());
        }
    }
    let mut last_err = String::new();
    let mut logged_in = None;
    for host in &hosts {
        let k = Keys { payload_key: keys.payload_key.clone(), sign_key: keys.sign_key.clone() };
        let mut c = Cloud::new(host, k).map_err(|e| format!("{e:#}"))?;
        match c.login(&s.email, &password, &s.region, &s.device_id).await {
            Ok(_) => {
                logged_in = Some((c, host.clone()));
                break;
            }
            Err(e) => {
                last_err = format!("{e:#}");
                if !last_err.contains("193118") {
                    break;
                }
            }
        }
    }
    let (c, host) = logged_in.ok_or(last_err)?;
    if host != s.host {
        s.host = host;
        if let Ok(p) = settings_path(app) {
            let _ = std::fs::write(p, serde_json::to_string_pretty(&s).unwrap_or_default());
        }
    }
    Ok(c)
}

/// Log in and list the robots on the account.
#[tauri::command]
async fn connect(app: tauri::AppHandle, state: State<'_, AppState>) -> Result<Value, String> {
    let mut c = login_cloud(&app).await?;
    let list = c.robots().await.map_err(|e| format!("{e:#}"))?;

    let robots: Vec<Value> = list
        .pointer("/data/list")
        .and_then(|l| l.as_array())
        .cloned()
        .unwrap_or_default()
        .into_iter()
        .map(|r| {
            let info = r.get("robot_info").cloned().unwrap_or(Value::Null);
            json!({
                "id": info.get("robot_id"),
                "name": info.get("robot_name").and_then(|n| n.as_str()).unwrap_or("EBO"),
                "model": info.get("robot_model").or_else(|| info.get("model")).cloned(),
                "online": r.get("online").or_else(|| info.get("online")).cloned(),
            })
        })
        .collect();

    *state.cloud.lock().await = Some(c);
    Ok(json!({ "robots": robots }))
}

/// Fresh Agora tokens + channel for one robot.
#[tauri::command]
async fn robot_session(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    robot_id: i64,
) -> Result<Value, String> {
    let s = load(&app);
    let mut guard = state.cloud.lock().await;
    let ok = |v: &Value| v.get("data").map(|d| d.is_object()).unwrap_or(false);
    // Try the current login first; if it expired, log in again (auto-reconnect).
    let mut out = match guard.as_mut() {
        Some(c) => c.robot_session(robot_id).await.ok().filter(ok),
        None => None,
    };
    if out.is_none() {
        let mut c = login_cloud(&app).await?;
        out = Some(c.robot_session(robot_id).await.map_err(|e| format!("{e:#}"))?);
        *guard = Some(c);
    }
    let out = out.unwrap();
    let d = out
        .get("data")
        .cloned()
        .ok_or_else(|| format!("no session data: {out}"))?;
    let str_of = |k: &str| match d.get(k) {
        Some(Value::String(v)) => v.clone(),
        Some(Value::Null) | None => String::new(),
        Some(v) => v.to_string(),
    };
    let rtm_user = str_of("app_rtm_uid");
    Ok(json!({
        "app_id": s.app_id,
        "rtm_user": rtm_user,
        "rtm_token": str_of("app_rtm_token"),
        "rtc_uid": str_of("app_rtc_uid"),
        "rtc_token": str_of("app_rtc_token"),
        "rtc_channel": str_of("rtc_channel"),
        "robot_rtm": str_of("robot_rtm_uid"),
        "robot_rtc_uid": str_of("robot_rtc_uid"),
        "sid": d.get("sid").cloned().unwrap_or(Value::Null),
        // The robot expects our account id (last part of the RTM user) in the handshake.
        "account": rtm_user.rsplit('_').next().unwrap_or("").to_string(),
    }))
}

/// Join the robot's RTC channel with the native Agora SDK and stream decoded video.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
async fn video_start(
    app: tauri::AppHandle,
    app_id: String,
    token: String,
    channel: String,
    uid: String,
    on_frame: tauri::ipc::Channel<tauri::ipc::InvokeResponseBody>,
    on_event: tauri::ipc::Channel<String>,
) -> Result<(), String> {
    let uid: u32 = uid.trim().parse().map_err(|_| format!("bad rtc uid {uid}"))?;
    let log_path = app
        .path()
        .app_config_dir()
        .map(|d| d.join("agora.log").to_string_lossy().into_owned())
        .unwrap_or_default();
    tauri::async_runtime::spawn_blocking(move || {
        let st = app.state::<AppState>();
        let old = st.video.lock().unwrap().take();
        drop(old); // leave the previous channel first
        let s = video::start(&app_id, &token, &channel, uid, &log_path, on_frame, on_event)?;
        *st.video.lock().unwrap() = Some(s);
        Ok(())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn video_stop(app: tauri::AppHandle) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let old = app.state::<AppState>().video.lock().unwrap().take();
        drop(old);
    })
    .await
    .map_err(|e| e.to_string())
}

#[tauri::command]
fn video_talk(state: State<'_, AppState>, on: bool) -> Result<(), String> {
    match state.video.lock().unwrap().as_ref() {
        Some(s) => s.talk(on),
        None => Err("video not running".into()),
    }
}

/// Save the newest video frame to Pictures\EBO Desk. Returns the file path.
#[tauri::command]
fn save_photo(app: tauri::AppHandle, state: State<'_, AppState>, stamp: String) -> Result<String, String> {
    let jpg = state
        .video
        .lock()
        .unwrap()
        .as_ref()
        .and_then(|s| s.last_jpeg())
        .ok_or("no video frame yet")?;
    let dir = app.path().picture_dir().map_err(|e| e.to_string())?.join("EBO Desk");
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    // stamp comes from the UI (local time); keep only safe characters
    let stamp: String = stamp.chars().filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_').collect();
    let path = dir.join(format!("ebo-{stamp}.jpg"));
    std::fs::write(&path, jpg).map_err(|e| e.to_string())?;
    Ok(path.to_string_lossy().into_owned())
}

// ---------------- sound library (<app config dir>/sounds) ----------------

const SOUND_EXT: &[&str] = &["mp3", "wav", "m4a", "aac", "ogg", "flac"];

fn sounds_dir(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let dir = app.path().app_config_dir().map_err(|e| e.to_string())?.join("sounds");
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir)
}

/// Keep only a plain file name with a known audio extension (no paths).
fn safe_sound_name(name: &str) -> Result<String, String> {
    let base = name.rsplit(['/', '\\']).next().unwrap_or("");
    let clean: String = base
        .chars()
        .map(|c| if c.is_alphanumeric() || " ._-()".contains(c) { c } else { '_' })
        .collect();
    let clean = clean.trim().trim_start_matches('.').to_string();
    let ext = clean.rsplit('.').next().unwrap_or("").to_ascii_lowercase();
    if clean.is_empty() || !clean.contains('.') || !SOUND_EXT.contains(&ext.as_str()) {
        return Err(format!("not a sound file: {name} (use {})", SOUND_EXT.join(", ")));
    }
    Ok(clean)
}

#[tauri::command]
fn sound_list(app: tauri::AppHandle) -> Result<Vec<String>, String> {
    let mut out: Vec<String> = std::fs::read_dir(sounds_dir(&app)?)
        .map_err(|e| e.to_string())?
        .filter_map(|e| e.ok())
        .filter_map(|e| e.file_name().into_string().ok())
        .filter(|n| safe_sound_name(n).map(|c| &c == n).unwrap_or(false))
        .collect();
    out.sort_by_key(|n| n.to_lowercase());
    Ok(out)
}

/// Body = raw file bytes. Header `x-name` = URI-encoded file name. Returns the saved name.
#[tauri::command]
fn sound_add(app: tauri::AppHandle, request: tauri::ipc::Request<'_>) -> Result<String, String> {
    let tauri::ipc::InvokeBody::Raw(bytes) = request.body() else {
        return Err("expected raw file bytes".into());
    };
    if bytes.len() > 50 * 1024 * 1024 {
        return Err("file is bigger than 50 MB".into());
    }
    let raw = request
        .headers()
        .get("x-name")
        .and_then(|v| v.to_str().ok())
        .ok_or("missing file name")?;
    let decoded = percent_decode(raw);
    let name = safe_sound_name(&decoded)?;
    std::fs::write(sounds_dir(&app)?.join(&name), bytes).map_err(|e| e.to_string())?;
    Ok(name)
}

fn percent_decode(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' && i + 2 < b.len() {
            if let Ok(v) = u8::from_str_radix(&s[i + 1..i + 3], 16) {
                out.push(v);
                i += 3;
                continue;
            }
        }
        out.push(b[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

#[tauri::command]
fn sound_delete(app: tauri::AppHandle, name: String) -> Result<(), String> {
    let name = safe_sound_name(&name)?;
    std::fs::remove_file(sounds_dir(&app)?.join(name)).map_err(|e| e.to_string())
}

#[tauri::command]
fn sound_play(app: tauri::AppHandle, state: State<'_, AppState>, name: String, volume: i32) -> Result<(), String> {
    let name = safe_sound_name(&name)?;
    let path = sounds_dir(&app)?.join(name);
    if !path.is_file() {
        return Err("sound file not found".into());
    }
    match state.video.lock().unwrap().as_ref() {
        Some(s) => s.play(&path.to_string_lossy(), volume),
        None => Err("video not running".into()),
    }
}

#[tauri::command]
fn sound_stop(state: State<'_, AppState>) {
    if let Some(s) = state.video.lock().unwrap().as_ref() {
        s.play_stop();
    }
}

/// Start recording the robot's video (+ sound) to Videos\EBO Desk. Returns the file path.
#[tauri::command]
fn record_start(app: tauri::AppHandle, state: State<'_, AppState>, robot_uid: String, stamp: String) -> Result<String, String> {
    let uid: u32 = robot_uid.trim().parse().map_err(|_| format!("bad robot uid {robot_uid}"))?;
    let dir = app.path().video_dir().map_err(|e| e.to_string())?.join("EBO Desk");
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let stamp: String = stamp.chars().filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_').collect();
    let path = dir.join(format!("ebo-{stamp}.mp4"));
    let p = path.to_string_lossy().into_owned();
    match state.video.lock().unwrap().as_ref() {
        Some(s) => s.record_start(uid, &p).map(|_| p),
        None => Err("video not running".into()),
    }
}

#[tauri::command]
fn record_stop(state: State<'_, AppState>) {
    if let Some(s) = state.video.lock().unwrap().as_ref() {
        s.record_stop();
    }
}

#[tauri::command]
fn video_listen(state: State<'_, AppState>, on: bool) {
    if let Some(s) = state.video.lock().unwrap().as_ref() {
        s.listen(on);
    }
}

/// Append one line to `<app config dir>/ebo-desk.log` (debug log, no secrets).
#[tauri::command]
fn write_log(app: tauri::AppHandle, line: String) {
    use std::io::Write;
    if let Ok(dir) = app.path().app_config_dir() {
        let _ = std::fs::create_dir_all(&dir);
        if let Ok(mut f) = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(dir.join("ebo-desk.log"))
        {
            let _ = writeln!(f, "{line}");
        }
    }
}

fn main() {
    tauri::Builder::default()
        .manage(AppState::default())
        .invoke_handler(tauri::generate_handler![
            write_log,
            video_start,
            video_stop,
            video_listen,
            video_talk,
            save_photo,
            record_start,
            record_stop,
            sound_list,
            sound_add,
            sound_delete,
            sound_play,
            sound_stop,
            get_settings,
            save_settings,
            connect,
            robot_session
        ])
        .run(tauri::generate_context!())
        .expect("error while running EBO Desk");
}

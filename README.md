# EBO Desk

Unofficial Windows app to drive an Enabot EBO robot (Air 2 / Air 2S / …). Rust + Tauri.

Protocol knowledge comes from the MIT-licensed Home Assistant add-on
<https://github.com/Playcolors-co/ha-enabot>. Not affiliated with Enabot or Agora.

## How it works

- **Rust** (`src/cloud.rs`): signs in to the Enabot cloud like the EBO HOME app
  (AES-128-GCM login, `x-ebo-sign` HMAC), lists robots, gets Agora tokens.
- **Video** (`src/video.rs`, `native/agora_shim.cpp`): the Agora Native SDK for Windows
  joins the robot's RTC channel and decodes its H.265 video. Rust turns frames into JPEG
  and sends them to the UI. (WebView2 cannot decode this H.265 stream: it crashes or drops it.)
- **Web UI** (`ui/`): uses the Agora RTM Web SDK (`ui/vendor/`) for commands + telemetry.

The Agora SDKs are not in git (Agora license). Get them once with:

```powershell
pwsh scripts/fetch-deps.ps1
```

It fills `agora/` (native SDK, the build copies its DLLs next to the exe) and `ui/vendor/` (web SDK).

## Build and run

Needs Rust (MSVC toolchain) and Visual Studio C++ build tools.

```powershell
pwsh scripts/fetch-deps.ps1   # once
cargo build --release
.\target\release\ebo-desk.exe
```

Installer (`setup.exe`, includes the Agora DLLs): `bunx @tauri-apps/cli@2.12.6 build`
-> `target/release/bundle/nsis/`. Releases on GitHub have a ready `setup.exe`.

## First start: what you need

1. Your EBO HOME email + password.
2. Region (country code, for example `DE` or `GB`) and server
   (`ebox-eu.enabotserverintl.com` for Europe, `ebox-us…` for the US).
3. Two 16-character app keys: `payload_key` and `sign_key`. They are not shipped.
   They come from `libeboSignature.so` in your own copy of the EBO HOME app
   (`SignatureHelper.loadSignatureResources(3, false)` = production, international).
   Save them with `cargo run --example import_keys -- keys.env`
   (file lines: `payload_key=...`, `sign_key=...`).

Password and keys are stored in Windows Credential Manager (`ebo-desk`).
Other settings: `%APPDATA%\dev.local.ebodesk\settings.json`.
Logs: `ebo-desk.log` and `agora.log` in the same folder.

## Controls

- `W A S D` or arrow keys: drive. `Shift`: faster. `Space`: stop.
- On-screen joystick (mouse/touch).
- `T` (hold) or "Hold to talk": your PC mic plays on the robot.
- `P` or "Photo": saves the picture to `Pictures\EBO Desk`.
- Speed, Smooth/Racing mode, dock, avoid obstacles, roam (drives by itself), night vision,
  video quality, wake/sleep, volume, listen, text-to-speech. Laser shows only on models with a laser.
- Auto-sleep: after 5 idle minutes the app lets the robot sleep (Settings -> Advanced, 0 = off).
- Auto-reconnect: renews the session after 20 h, on token expiry, or when the link drops.
- "Message log" shows raw robot messages (good for debugging).

## Known limits

- "Listen" uses a special audio codec on the robot. It may stay silent.
- Keys may change with a new EBO HOME version: see `tools/extract-keys/README.md`.

## Tests

`cargo test` checks the signing and encryption against values made with the
add-on's Python code (fake keys).

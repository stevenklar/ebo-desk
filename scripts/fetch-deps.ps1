# Downloads the Agora SDKs this app needs (not stored in git: Agora license).
# Run once from the repo root:  pwsh scripts/fetch-deps.ps1
$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot

# 1) Agora Web SDKs (RTM for messages; RTC is loaded by RTM)
$vendor = Join-Path $root "ui/vendor"
New-Item -ItemType Directory -Force $vendor | Out-Null
Invoke-WebRequest "https://cdn.jsdelivr.net/npm/agora-rtm@2.2.4/agora-rtm.js" -OutFile (Join-Path $vendor "agora-rtm.js")
Invoke-WebRequest "https://cdn.jsdelivr.net/npm/agora-rtc-sdk-ng@4.24.8/AgoraRTC_N-production.js" -OutFile (Join-Path $vendor "agora-rtc.js")

# 2) Agora Native SDK for Windows (video decoding)
$agora = Join-Path $root "agora"
$tmp = Join-Path ([IO.Path]::GetTempPath()) "agora-native-sdk"
$zip = "$tmp.zip"
Invoke-WebRequest "https://download.agora.io/sdk/release/Agora_Native_SDK_for_Windows_v4.5.2_FULL.zip" -OutFile $zip
if (Test-Path $tmp) { Remove-Item -Recurse -Force $tmp }
Expand-Archive $zip $tmp
$sdk = Join-Path $tmp "Agora_Native_SDK_for_Windows_FULL/sdk"
New-Item -ItemType Directory -Force "$agora/include", "$agora/lib", "$agora/bin" | Out-Null
Copy-Item "$sdk/high_level_api/include/*" "$agora/include/" -Recurse -Force
Copy-Item "$sdk/x86_64/agora_rtc_sdk.dll.lib" "$agora/lib/" -Force
Copy-Item "$sdk/x86_64/*.dll" "$agora/bin/" -Force
Remove-Item -Recurse -Force $tmp, $zip
Write-Host "Done. Now: cargo build --release"

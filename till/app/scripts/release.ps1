<#
  Build and sign a till installer on this laptop, for installing by hand.

  Updates no longer go out from here: pushing a change under till/app to master runs
  .github/workflows/till-release.yml, which builds, signs and publishes to the GitHub release
  "till-latest", where every till picks it up. Use this script only when you need an installer
  without GitHub (for example a till with no internet).

  From till\app:
    .\scripts\release.ps1 -Version 0.3.1

  Needs the signing key at $HOME\.tauri\oakland-till.key (made 24 Dec 2026). BACK IT UP: without
  it, installed tills will refuse every future update and must be reinstalled by hand.
#>
param(
  [Parameter(Mandatory)] [string] $Version,
  # Re-use an installer already built for -Version: skip bump and build, just sign again.
  [switch] $NoBuild
)
# Not 'Stop': npx and cargo write progress to stderr, which Windows PowerShell would treat as a
# failure. Each step checks its own result instead.
$ErrorActionPreference = 'Continue'
$app = Split-Path $PSScriptRoot -Parent
$till = Split-Path $app -Parent
$keyPath = Join-Path $HOME '.tauri\oakland-till.key'

if ($Version -notmatch '^\d+\.\d+\.\d+$') { throw "Version must look like 0.3.1" }
# GitHub builds are 0.4.<run number>. A hand-built 0.4+ would sit above them and the till would
# ignore every automatic update, so hand builds stay on 0.3.x.
if ([version]$Version -ge [version]'0.4.0') { throw "Hand builds must stay below 0.4.0 (GitHub builds use 0.4.x)" }
if (-not (Test-Path $keyPath)) { throw "Signing key not found at $keyPath" }

# 1. Put the version everywhere it lives. (Text edits, written as UTF-8 without a BOM: Vite and
#    Cargo choke on the BOM that Windows PowerShell's Set-Content adds.)
function Set-Version([string] $path, [string] $pattern, [string] $replacement) {
  $text = [IO.File]::ReadAllText($path)
  $new = [regex]::Replace($text, $pattern, $replacement, 'Multiline')
  if ($new -eq $text) { throw "Version not found in $path" }
  [IO.File]::WriteAllText($path, $new, (New-Object Text.UTF8Encoding $false))
}
$confPath = Join-Path $app 'src-tauri\tauri.conf.json'
if (-not $NoBuild) {
$current = ([IO.File]::ReadAllText($confPath) | ConvertFrom-Json).version
if ([version]$Version -le [version]$current) { throw "Version $Version is not higher than the current $current" }
Set-Version $confPath '"version": "[^"]+"' "`"version`": `"$Version`""
Set-Version (Join-Path $app 'package.json') '^  "version": "[^"]+"' "  `"version`": `"$Version`""
Set-Version (Join-Path $app 'src-tauri\Cargo.toml') '^version = "[^"]+"' "version = `"$Version`""
}

# 2. Build, then sign as a separate step. (Signing inside `tauri build` waits forever at a password
#    prompt when the key has an empty password, so the build doesn't sign.)
Remove-Item Env:TAURI_SIGNING_PRIVATE_KEY, Env:TAURI_SIGNING_PRIVATE_KEY_PASSWORD -ErrorAction SilentlyContinue
if (-not $NoBuild) {
  Push-Location $app
  try { cmd /c "npx tauri build < NUL"; if ($LASTEXITCODE) { throw "Build failed" } } finally { Pop-Location }
}

$bundle = Join-Path $app 'src-tauri\target\release\bundle\nsis'
$exe = Get-ChildItem $bundle -Filter "*_${Version}_x64-setup.exe" | Select-Object -First 1
if (-not $exe) { throw "Installer for $Version not found in $bundle" }
Push-Location $app
try { cmd /c "npx tauri signer sign -f `"$keyPath`" -p `"`" `"$($exe.FullName)`" < NUL"; if ($LASTEXITCODE) { throw "Signing failed" } } finally { Pop-Location }

# A copy for installing by hand (first install, or a till that can't reach the internet).
Copy-Item $exe.FullName (Join-Path $till 'Oakland-Till-Setup.exe') -Force
Write-Host "Built and signed $Version -> till\Oakland-Till-Setup.exe"

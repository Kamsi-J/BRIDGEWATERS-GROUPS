<#
  Build a new till version, sign it, and (with -Deploy) publish it so every till updates itself.

  From till\app:
    .\scripts\release.ps1 -Version 0.2.1 -Notes "Fix the receipt date"            # build only
    .\scripts\release.ps1 -Version 0.2.1 -Notes "Fix the receipt date" -Deploy    # build and publish

  Needs:
    - The signing key at $HOME\.tauri\oakland-till.key (made 24 Dec 2026). BACK IT UP: without it,
      installed tills will refuse every future update and must be reinstalled by hand.
    - For -Deploy: a Cloudflare login, once, with `npx wrangler@4 login`.

  The version must be higher than the one on the tills, or they ignore it.
#>
param(
  [Parameter(Mandatory)] [string] $Version,
  [string] $Notes = "",
  [switch] $Deploy,
  # Re-use an installer already built for -Version (e.g. after a failed deploy): skip bump and build.
  [switch] $NoBuild
)
# Not 'Stop': npx and cargo write progress to stderr, which Windows PowerShell would treat as a
# failure. Each step checks its own result instead.
$ErrorActionPreference = 'Continue'
$app = Split-Path $PSScriptRoot -Parent
$till = Split-Path $app -Parent
$project = 'oakland-till-updates'                       # must match the endpoint in tauri.conf.json
$keyPath = Join-Path $HOME '.tauri\oakland-till.key'

if ($Version -notmatch '^\d+\.\d+\.\d+$') { throw "Version must look like 0.2.1" }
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
$sig = Get-Content "$($exe.FullName).sig" -Raw

# 3. The update site: the installer plus latest.json, which the tills read.
$site = Join-Path $till 'releases\site'
if (Test-Path $site) { Remove-Item $site -Recurse -Force }
New-Item -ItemType Directory $site | Out-Null
$name = "Oakland-Till-Setup-$Version.exe"
Copy-Item $exe.FullName (Join-Path $site $name)
$latest = [ordered]@{
  version   = $Version
  notes     = $Notes
  pub_date  = (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ')
  platforms = [ordered]@{
    'windows-x86_64' = [ordered]@{ signature = $sig.Trim(); url = "https://$project.pages.dev/$name" }
  }
}
[IO.File]::WriteAllText((Join-Path $site 'latest.json'), ($latest | ConvertTo-Json -Depth 5), (New-Object Text.UTF8Encoding $false))

# A copy for installing by hand (first install, or a till that can't reach the internet).
Copy-Item $exe.FullName (Join-Path $till 'Oakland-Till-Setup.exe') -Force
Write-Host "Built $Version -> $site and till\Oakland-Till-Setup.exe"

# 4. Publish.
if ($Deploy) {
  npx --yes wrangler@4 pages deploy $site --project-name $project --branch main --commit-dirty=true
  if ($LASTEXITCODE) { throw "Deploy failed" }
  Write-Host "Published. Tills pick it up at their next start, or within 2 hours."
}

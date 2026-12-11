# Starts the native MediaMTX (Windows development) with its settings taken from deploy\.env, the same file
# Docker Compose reads, so nothing is typed by hand and nothing drifts from the API's settings.
#
#   .\tools\run_mediamtx.ps1                  # from the repo root (or any folder)
#   .\tools\run_mediamtx.ps1 -NoLan           # ICE address localhost only (nobody else on the LAN plays live video)
#
# What it sets, and from which deploy\.env key:
#   MTX_AUTHINTERNALUSERS_0_PASS   MEDIAMTX_PASSWORD          (password of user `mv`)
#   MTX_WEBRTCADDITIONALHOSTS      MV_SITE_ADDRESS + this PC's LAN IPv4 addresses (the browser's ICE target)
#   MTX_WEBRTCLOCALUDPADDRESS      MV_WEBRTC_UDP_PORT         (default 8189)
#   MTX_APIADDRESS                 port of MV_MEDIAMTX_API_URL       (default 9997)
#   MTX_PLAYBACKADDRESS            port of MV_MEDIAMTX_PLAYBACK_URL  (default 9996)
#   MTX_PATHDEFAULTS_RECORDPATH    MV_DATA_DIR\recordings     (the folder the API container mounts)
# Variables already set in this terminal win over deploy\.env.
param(
    [switch]$NoLan
)

$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent $PSScriptRoot
$exe = Join-Path $repo 'mediamtx.exe'
$config = Join-Path $repo 'deploy\mediamtx.yml'
$envFile = Join-Path $repo 'deploy\.env'

if (-not (Test-Path $exe)) {
    throw "mediamtx.exe not found in $repo. Download the v1.21.1 Windows build from https://github.com/bluenviron/mediamtx/releases"
}
if (-not (Test-Path $envFile)) {
    throw "deploy\.env not found. Copy deploy\.env.example to deploy\.env and fill it in."
}

# Read KEY=VALUE lines (no export, no interpolation, optional quotes, # comments)
$cfg = @{}
foreach ($line in Get-Content $envFile) {
    if ($line -match '^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$') {
        $value = $Matches[2].Trim()
        if ($value -match '^"(.*)"$' -or $value -match "^'(.*)'$") { $value = $Matches[1] }
        elseif ($value -match '^(.*?)\s+#') { $value = $Matches[1].Trim() }
        $cfg[$Matches[1]] = $value
    }
}

function Get-Setting([string]$key, [string]$default) {
    if ($cfg.ContainsKey($key) -and $cfg[$key] -ne '') { return $cfg[$key] }
    return $default
}

function Get-UrlPort([string]$url, [int]$default) {
    if ($url -match ':(\d+)/?$') { return [int]$Matches[1] }
    return $default
}

function Set-IfUnset([string]$name, [string]$value) {
    if (-not [Environment]::GetEnvironmentVariable($name, 'Process')) {
        [Environment]::SetEnvironmentVariable($name, $value, 'Process')
    }
}

$password = Get-Setting 'MEDIAMTX_PASSWORD' ''
if ($password -eq '' -or $password -eq 'change-me') {
    throw "Set MEDIAMTX_PASSWORD in deploy\.env (openssl rand -hex 24)."
}

$hosts = @(Get-Setting 'MV_SITE_ADDRESS' 'localhost')
if (-not $NoLan) {
    $lan = Get-NetIPAddress -AddressFamily IPv4 -ErrorAction SilentlyContinue |
        Where-Object {
            $_.PrefixOrigin -in 'Dhcp', 'Manual' -and
            $_.IPAddress -notmatch '^(127\.|169\.254\.)' -and
            $_.InterfaceAlias -notmatch 'vEthernet|WSL|Hyper-V|Docker|VirtualBox|VMware|Loopback'
        } |
        Select-Object -ExpandProperty IPAddress
    $hosts += $lan
}
$hosts = $hosts | Where-Object { $_ } | Select-Object -Unique

$dataDir = Get-Setting 'MV_DATA_DIR' './data'
if (-not [IO.Path]::IsPathRooted($dataDir)) { $dataDir = Join-Path (Join-Path $repo 'deploy') $dataDir }
$recordings = [IO.Path]::GetFullPath((Join-Path $dataDir 'recordings')).Replace('\', '/')

$udpPort = Get-Setting 'MV_WEBRTC_UDP_PORT' '8189'
$apiPort = Get-UrlPort (Get-Setting 'MV_MEDIAMTX_API_URL' '') 9997
$playbackPort = Get-UrlPort (Get-Setting 'MV_MEDIAMTX_PLAYBACK_URL' '') 9996

Set-IfUnset 'MTX_AUTHINTERNALUSERS_0_PASS' $password
Set-IfUnset 'MTX_WEBRTCADDITIONALHOSTS' ($hosts -join ',')
Set-IfUnset 'MTX_WEBRTCLOCALUDPADDRESS' ":$udpPort"
Set-IfUnset 'MTX_APIADDRESS' ":$apiPort"
Set-IfUnset 'MTX_PLAYBACKADDRESS' ":$playbackPort"
Set-IfUnset 'MTX_PATHDEFAULTS_RECORDPATH' "$recordings/%path/%Y-%m-%d_%H-%M-%S-%f"

Write-Host "MediaMTX  $config"
Write-Host "  ICE hosts     $env:MTX_WEBRTCADDITIONALHOSTS  (UDP $env:MTX_WEBRTCLOCALUDPADDRESS)"
Write-Host "  Control API   $env:MTX_APIADDRESS   playback $env:MTX_PLAYBACKADDRESS"
Write-Host "  Recordings    $recordings"
Write-Host ""

# Run from the repo root so the relative paths in deploy\mediamtx.yml resolve as before
Push-Location $repo
try {
    & $exe $config
} finally {
    Pop-Location
}

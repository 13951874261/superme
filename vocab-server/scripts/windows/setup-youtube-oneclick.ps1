# Super-Agent YouTube one-click setup (Windows PowerShell 5.1+)
# Run via setup-youtube.bat

param(
  [ValidateSet('full', 'tunnel', 'cookies')]
  [string]$Mode = 'full',
  [int]$LocalProxyPort = 0,
  [string]$SiteUrl = 'https://app.liujingzhuwo.site',
  [string]$SSHPassword = '',
  [string]$ConfigPath = "$env:USERPROFILE\.super-agent\youtube-setup.json"
)

$ErrorActionPreference = 'Stop'
$HostKey = 'ssh-ed25519 255 SHA256:bMGzO191QrmuP6o2MMi/UwtmJdzmqFpnAsVXFfoCNfE'
$ServerHost = 'ubuntu@150.158.34.217'
$RemoteProxyPort = 17897
$ScriptRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
$RepoRoot = Resolve-Path (Join-Path $ScriptRoot '..\..') -ErrorAction SilentlyContinue
$ExportPy = Join-Path $ScriptRoot 'export-chrome-cookies-cdp.py'
if (-not (Test-Path $ExportPy)) {
  $ExportPy = Join-Path $RepoRoot 'vocab-server\scripts\export-chrome-cookies-cdp.py'
}
$CookiesOut = Join-Path $ScriptRoot 'youtube.cookies.txt'

function Write-Step([string]$Msg) {
  Write-Host ""
  Write-Host "==> $Msg" -ForegroundColor Cyan
}

function Load-Config {
  if (Test-Path $ConfigPath) {
    return Get-Content $ConfigPath -Raw -Encoding UTF8 | ConvertFrom-Json
  }
  return $null
}

function Save-Config($cfg) {
  $dir = Split-Path $ConfigPath -Parent
  if (-not (Test-Path $dir)) { New-Item -ItemType Directory -Force -Path $dir | Out-Null }
  $cfg | ConvertTo-Json | Set-Content -Path $ConfigPath -Encoding UTF8
}

function Ensure-Config {
  $cfg = Load-Config
  if ($cfg) {
    if ($LocalProxyPort -eq 0 -and $cfg.localProxyPort) { $script:LocalProxyPort = [int]$cfg.localProxyPort }
    if (-not $SSHPassword -and $cfg.sshPassword) { $script:SSHPassword = [string]$cfg.sshPassword }
    if ($cfg.siteUrl) { $script:SiteUrl = [string]$cfg.siteUrl }
  }
  if ($LocalProxyPort -eq 0) { $script:LocalProxyPort = 7897 }
  if (-not $SSHPassword) {
    Write-Host '[Info] First run: enter server SSH password (saved locally only)' -ForegroundColor Yellow
    $secure = Read-Host 'SSH password'
    $script:SSHPassword = [string]$secure
  }
  Save-Config @{
    localProxyPort = $LocalProxyPort
    sshPassword    = $SSHPassword
    siteUrl        = $SiteUrl
  }
}

function Find-Plink {
  $candidates = @(
    'plink',
    "$env:ProgramFiles\PuTTY\plink.exe",
    "${env:ProgramFiles(x86)}\PuTTY\plink.exe"
  )
  foreach ($c in $candidates) {
    if (Get-Command $c -ErrorAction SilentlyContinue) { return (Get-Command $c).Source }
    if (Test-Path $c) { return $c }
  }
  Write-Step 'Installing PuTTY (plink)...'
  winget install -e --id PuTTY.PuTTY --accept-package-agreements --accept-source-agreements | Out-Null
  if (Test-Path "$env:ProgramFiles\PuTTY\plink.exe") { return "$env:ProgramFiles\PuTTY\plink.exe" }
  throw 'plink not found. Install PuTTY and retry.'
}

function Test-LocalProxy {
  Write-Step "Check local proxy 127.0.0.1:$LocalProxyPort"
  $ports = @($LocalProxyPort, 7897, 7890, 10808) | Select-Object -Unique
  foreach ($p in $ports) {
    $ok = Test-NetConnection -ComputerName 127.0.0.1 -Port $p -WarningAction SilentlyContinue
    if ($ok.TcpTestSucceeded) {
      $script:LocalProxyPort = $p
      Write-Host "  Local proxy port: $p" -ForegroundColor Green
      return
    }
  }
  throw 'Local proxy not found. Open Clash first (port 7897).'
}

function Invoke-RemotePython([string]$PlinkPath, [string]$PythonCode) {
  $normalized = $PythonCode -replace "`r`n", "`n"
  $output = $normalized | & $PlinkPath -hostkey $HostKey -pw $SSHPassword -batch $ServerHost "python3 -" 2>&1
  $exitCode = $LASTEXITCODE
  $text = ($output | ForEach-Object { $_.ToString() }) -join "`n"
  if ($exitCode -ne 0) {
    if ($text -match 'Access denied|Unable to authenticate|FATAL ERROR') {
      throw ("SSH auth/connection failed. Check or delete cached password file: {0}`n(Note: fail2ban is active on server, avoid retrying wrong password.)`nDetail: {1}" -f $ConfigPath, $text)
    }
    throw ("Remote python failed (exit {0}): {1}" -f $exitCode, $text)
  }
  return $text.Trim()
}

function Quote-WinArg([string]$Value) {
  if ($null -eq $Value) { return '""' }
  if ($Value.Length -gt 0 -and $Value -notmatch '[\s"]') {
    return $Value
  }
  $sb = New-Object System.Text.StringBuilder
  $null = $sb.Append('"')
  $bsCount = 0
  foreach ($ch in $Value.ToCharArray()) {
    if ($ch -eq '\') {
      $bsCount++
    } elseif ($ch -eq '"') {
      $null = $sb.Append('\', ($bsCount * 2 + 1))
      $null = $sb.Append('"')
      $bsCount = 0
    } else {
      if ($bsCount -gt 0) {
        $null = $sb.Append('\', $bsCount)
        $bsCount = 0
      }
      $null = $sb.Append($ch)
    }
  }
  if ($bsCount -gt 0) {
    $null = $sb.Append('\', ($bsCount * 2))
  }
  $null = $sb.Append('"')
  return $sb.ToString()
}

function Start-Tunnel([string]$PlinkPath) {
  Write-Step 'Start SSH reverse tunnel (keep window minimized)'
  $existing = Get-Process plink -ErrorAction SilentlyContinue
  if ($existing) {
    Write-Host '  plink already running, skip' -ForegroundColor Yellow
    return
  }
  $tunnelSpec = ('{0}:127.0.0.1:{1}' -f $RemoteProxyPort, $LocalProxyPort)
  $plinkArgs = @(
    '-batch',
    '-hostkey', $HostKey,
    '-pw', $SSHPassword,
    '-N',
    '-R', $tunnelSpec,
    $ServerHost
  )
  $argLine = ($plinkArgs | ForEach-Object { Quote-WinArg $_ }) -join ' '
  $proc = Start-Process -FilePath $PlinkPath -ArgumentList $argLine -WindowStyle Minimized -PassThru
  Start-Sleep -Seconds 3
  if ($proc.HasExited) {
    throw ('SSH tunnel exited immediately (code {0}). Check SSH password in {1} and network (note: server has fail2ban).' -f $proc.ExitCode, $ConfigPath)
  }
  Write-Host ('  Tunnel started (PID {0})' -f $proc.Id) -ForegroundColor Green
}

function Export-Cookies {
  Write-Step 'Export YouTube cookies from Chrome'
  if (-not (Test-Path $ExportPy)) {
    throw "export script not found: $ExportPy"
  }
  $pythonCmd = Get-Command python -ErrorAction SilentlyContinue
  if (-not $pythonCmd) { throw 'Python 3 not found' }
  $env:OUT = $CookiesOut
  & $pythonCmd.Source $ExportPy
  if (-not (Test-Path $CookiesOut)) {
    $legacyPath = Join-Path (Split-Path $ScriptRoot -Parent) 'secrets\youtube.cookies.txt'
    if (Test-Path $legacyPath) {
      Copy-Item -Path $legacyPath -Destination $CookiesOut -Force
    }
  }
  if (-not (Test-Path $CookiesOut)) {
    throw ('cookie export failed; expected file: {0}' -f $CookiesOut)
  }
  $hasLogin = Select-String -Path $CookiesOut -Pattern "`tLOGIN_INFO`t" -Quiet
  if (-not $hasLogin) {
    throw 'cookies missing LOGIN_INFO. Login YouTube in Chrome first.'
  }
  Write-Host "  Exported: $CookiesOut" -ForegroundColor Green
}

function Upload-Config([string]$PlinkPath) {
  Write-Step 'Upload config to server (over SSH)'
  $proxy = "http://127.0.0.1:$RemoteProxyPort"
  $cookiesB64 = [Convert]::ToBase64String([System.IO.File]::ReadAllBytes($CookiesOut))

  $py = @"
import base64, json, os, tempfile

api_root = "/var/www/super-agent/vocab-server"
secrets_dir = os.path.join(api_root, "secrets")
config_dir = os.path.join(api_root, "config")
cookies_path = os.path.join(secrets_dir, "youtube.cookies.txt")
config_path = os.path.join(config_dir, "youtube.runtime.json")

os.makedirs(secrets_dir, mode=0o700, exist_ok=True)
os.chmod(secrets_dir, 0o700)
os.makedirs(config_dir, mode=0o755, exist_ok=True)

cookies_bytes = base64.b64decode("$cookiesB64")
fd, tmp_cookies = tempfile.mkstemp(dir=secrets_dir, prefix=".yt_cookies_")
try:
    with os.fdopen(fd, "wb") as f:
        f.write(cookies_bytes)
    os.chmod(tmp_cookies, 0o600)
    os.replace(tmp_cookies, cookies_path)
except Exception:
    if os.path.exists(tmp_cookies):
        os.unlink(tmp_cookies)
    raise

current = {}
if os.path.isfile(config_path):
    try:
        with open(config_path, "r", encoding="utf-8") as f:
            loaded = json.load(f)
            if isinstance(loaded, dict):
                current = loaded
    except Exception:
        current = {}

current["proxy"] = "$proxy"
current["cookiesFile"] = cookies_path

fd2, tmp_cfg = tempfile.mkstemp(dir=config_dir, prefix=".yt_cfg_")
try:
    with os.fdopen(fd2, "w", encoding="utf-8") as f:
        json.dump(current, f, indent=2, ensure_ascii=False)
    os.chmod(tmp_cfg, 0o600)
    os.replace(tmp_cfg, config_path)
except Exception:
    if os.path.exists(tmp_cfg):
        os.unlink(tmp_cfg)
    raise

print(json.dumps({"success": True, "proxy": current["proxy"], "cookiesFile": cookies_path}))
"@

  $raw = Invoke-RemotePython $PlinkPath $py
  $resp = $raw | ConvertFrom-Json
  if (-not $resp.success) { throw ("server config failed: {0}" -f $raw) }
  Write-Host "  Proxy: $proxy" -ForegroundColor Green
  Write-Host ('  Cookies uploaded: {0}' -f $resp.cookiesFile) -ForegroundColor Green
  return $resp
}

function Wait-Ready([string]$PlinkPath) {
  Write-Step 'Wait for server preflight ready (over SSH)'
  $py = @'
import subprocess, sys
cmd = ["node", "-e", "const { runYoutubePreflight } = require('/var/www/super-agent/vocab-server/services/youtubePreflight'); console.log(JSON.stringify(runYoutubePreflight({ probe: false })));"]
p = subprocess.run(cmd, capture_output=True, text=True)
if p.returncode != 0:
    sys.stderr.write(p.stderr or p.stdout)
    sys.exit(p.returncode)
print(p.stdout.strip())
'@
  for ($i = 0; $i -lt 12; $i++) {
    try {
      $raw = Invoke-RemotePython $PlinkPath $py
      $resp = $raw | ConvertFrom-Json
      if ($resp.ready) {
        Write-Host '  YouTube preflight ready!' -ForegroundColor Green
        return $true
      }
      Write-Host ('  waiting... proxy={0} cookies={1}' -f $resp.checks.proxy.ok, $resp.checks.cookies.ok)
    } catch {
      Write-Host ('  retry {0}/12 ({1})' -f ($i + 1), $_.Exception.Message)
    }
    Start-Sleep -Seconds 3
  }
  return $false
}

try {
  Write-Host ''
  Write-Host '  ======================================' -ForegroundColor Yellow
  Write-Host '   Super-Agent YouTube Setup' -ForegroundColor Yellow
  Write-Host '  ======================================' -ForegroundColor Yellow
  Write-Host ''

  Ensure-Config
  $plink = Find-Plink

  switch ($Mode) {
    'tunnel' {
      Test-LocalProxy
      Start-Tunnel $plink
    }
    'cookies' {
      Export-Cookies
      Upload-Config $plink | Out-Null
    }
    default {
      Test-LocalProxy
      Start-Tunnel $plink
      Export-Cookies
      Upload-Config $plink | Out-Null
      $ok = Wait-Ready $plink
      if ($ok) {
        Write-Host ''
        Write-Host 'Done! Open the site and click preflight check.' -ForegroundColor Green
        Start-Process $SiteUrl
      } else {
        Write-Warning 'Uploaded but preflight not ready. Keep Clash + tunnel running.'
      }
    }
  }
} catch {
  Write-Host ''
  Write-Host ('Failed: {0}' -f $_.Exception.Message) -ForegroundColor Red
  Write-Host ''
  Write-Host 'Tips:' -ForegroundColor Yellow
  Write-Host '  1. Open Clash and verify YouTube in browser' -ForegroundColor Yellow
  Write-Host '  2. Login YouTube in Chrome' -ForegroundColor Yellow
  Write-Host '  3. Close all Chrome windows and rerun setup-youtube.bat' -ForegroundColor Yellow
  Write-Host '  4. Click preflight check on web page' -ForegroundColor Yellow
  exit 1
}

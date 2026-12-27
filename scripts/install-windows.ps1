# Run the platform on this Windows PC with a free permanent HTTPS address from Tailscale Funnel.
# From the project folder, in PowerShell:  powershell -ExecutionPolicy Bypass -File scripts\install-windows.ps1
# Safe to re-run: keeps an existing .env, rebuilds and restarts the stack. The site is up only while this PC is on.
$ErrorActionPreference = 'Stop'
Set-Location (Split-Path $PSScriptRoot)

function Need($cmd, $id, $name) {
  if (Get-Command $cmd -ErrorAction SilentlyContinue) { return }
  Write-Host "Installing $name..."
  winget install -e --id $id --accept-source-agreements --accept-package-agreements
  Write-Host "$name installed. Start it (Docker Desktop: finish its first-run setup; restart Windows if it asks), then run this script again."
  exit 1
}
Need docker Docker.DockerDesktop 'Docker Desktop'
Need tailscale Tailscale.Tailscale 'Tailscale'

docker info *> $null
if ($LASTEXITCODE -ne 0) { Write-Host 'Docker is not running. Open Docker Desktop, wait until it says "Engine running", then run this script again.'; exit 1 }

$ts = tailscale status --json 2>$null | ConvertFrom-Json
if (-not $ts -or $ts.BackendState -ne 'Running') {
  Write-Host 'Sign in to Tailscale in the browser window that opens (free personal plan)...'
  tailscale up
  $ts = tailscale status --json | ConvertFrom-Json
}
$domain = $ts.Self.DNSName.TrimEnd('.')
if (-not $domain) { throw 'Tailscale did not report this PC''s name. Check the Tailscale app is signed in.' }

function Rand($n) { $b = New-Object byte[] $n; [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($b); $b }
function Hex($n) { -join ((Rand $n) | ForEach-Object { $_.ToString('x2') }) }

if (-not (Test-Path .env)) {
  $key = [Convert]::ToBase64String((Rand 32))
  @"
DOMAIN=$domain
PUBLIC_URL=https://$domain
POSTGRES_ADMIN_PASSWORD=$(Hex 24)
APP_DB_PASSWORD=$(Hex 24)
# Encrypts stored Meta tokens. Keep a copy somewhere safe; losing it disconnects every Meta account.
TOKEN_ENCRYPTION_KEY=$key
# Optional, see .env.example and docs/META_SETUP.md:
# ANTHROPIC_API_KEY=
# META_APP_ID=
# META_APP_SECRET=
# SMTP_USER=
# SMTP_PASS=
"@ | Set-Content -Encoding ascii .env
  Write-Host "Created .env for $domain (back it up: it holds the database passwords and the token key)."
}

docker compose -f docker-compose.yml -f deploy/docker-compose.home.yml up -d --build
if ($LASTEXITCODE -ne 0) { throw 'docker compose failed; see the output above.' }

Write-Host 'Turning on Tailscale Funnel (the first time, it may print a link to approve Funnel for your account)...'
tailscale funnel --bg 3000
if ($LASTEXITCODE -ne 0) { throw 'tailscale funnel failed; open the link it printed, approve Funnel, then run this script again.' }

Write-Host "Waiting for https://$domain ..."
for ($i = 0; $i -lt 60; $i++) {
  try { Invoke-WebRequest -UseBasicParsing "https://$domain/api/health" -TimeoutSec 5 | Out-Null
        Write-Host "Live: https://$domain - open it and create the first account (it owns the first workspace)."
        Write-Host 'Keep this PC on and awake (Settings > System > Power: Sleep = Never) while you want the site online.'
        exit 0 } catch { Start-Sleep 5 }
}
Write-Host "Not reachable yet. Check: docker compose logs app   and   tailscale funnel status"
exit 1

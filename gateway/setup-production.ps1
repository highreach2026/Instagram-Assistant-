# One-time setup script for the Windows host PC running Ollama + the Auth Gateway
# Recommended host: HighReach (RTX 4050 6 GB VRAM + 48 GB RAM)
# Usage (PowerShell): .\gateway\setup-production.ps1 [-Model qwen2.5:7b-instruct] [-MaxConcurrent 2]

param(
  [string]$Model = "qwen2.5:7b-instruct",
  [int]$MaxConcurrent = 2,
  [switch]$DisableSleep
)

$ErrorActionPreference = "Stop"
$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$GatewayEnv = Join-Path $PSScriptRoot ".env"
$GatewayScript = Join-Path $PSScriptRoot "server.js"

Write-Host "==> 1. Checking Node.js and Ollama..." -ForegroundColor Cyan
node -v
ollama --version

Write-Host "==> 2. Configuring Ollama GPU & keep-alive user environment variables..." -ForegroundColor Cyan
[Environment]::SetEnvironmentVariable("OLLAMA_KEEP_ALIVE", "-1", "User")
[Environment]::SetEnvironmentVariable("OLLAMA_FLASH_ATTENTION", "1", "User")
[Environment]::SetEnvironmentVariable("OLLAMA_KV_CACHE_TYPE", "q8_0", "User")
[Environment]::SetEnvironmentVariable("OLLAMA_NUM_PARALLEL", "$MaxConcurrent", "User")
[Environment]::SetEnvironmentVariable("OLLAMA_MAX_LOADED_MODELS", "1", "User")
Write-Host "    Set OLLAMA_KEEP_ALIVE=-1, FLASH_ATTENTION=1, KV_CACHE_TYPE=q8_0, NUM_PARALLEL=$MaxConcurrent"
Write-Host "    (Restart Ollama from the system tray so it picks up these new env vars.)" -ForegroundColor Yellow

Write-Host "==> 3. Pulling model $Model..." -ForegroundColor Cyan
ollama pull $Model

Write-Host "==> 4. Ensuring gateway/.env exists with a strong GATEWAY_TOKEN..." -ForegroundColor Cyan
if (-not (Test-Path $GatewayEnv)) {
  Copy-Item (Join-Path $PSScriptRoot ".env.example") $GatewayEnv
}
$content = Get-Content $GatewayEnv -Raw
if ($content -notmatch "(?m)^GATEWAY_TOKEN=.{32,}") {
  $bytes = New-Object byte[] 32
  [System.Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
  $token = [Convert]::ToBase64String($bytes).TrimEnd('=').Replace('+', '-').Replace('/', '_')
  if ($content -match "(?m)^GATEWAY_TOKEN=.*$") {
    $content = [regex]::Replace($content, "(?m)^GATEWAY_TOKEN=.*$", "GATEWAY_TOKEN=$token")
  } else {
    $content += "`nGATEWAY_TOKEN=$token`n"
  }
  Write-Host "    Generated a new 43-char GATEWAY_TOKEN in gateway/.env (not printed for safety)." -ForegroundColor Green
}
$content = [regex]::Replace($content, "(?m)^ALLOWED_MODELS=.*$", "ALLOWED_MODELS=$Model")
$content = [regex]::Replace($content, "(?m)^MAX_CONCURRENT=.*$", "MAX_CONCURRENT=$MaxConcurrent")
Set-Content -Path $GatewayEnv -Value $content -NoNewline

if ($DisableSleep) {
  Write-Host "==> 5. Disabling AC sleep so the PC stays reachable 24/7 while plugged in..." -ForegroundColor Cyan
  powercfg /change standby-timeout-ac 0
  powercfg /change hibernate-timeout-ac 0
}

Write-Host "==> 6. Registering auto-start Scheduled Task (IG-Assistant-Ollama-Gateway)..." -ForegroundColor Cyan
$nodePath = (Get-Command node).Source
$taskName = "IG-Assistant-Ollama-Gateway"
$action = New-ScheduledTaskAction `
  -Execute $nodePath `
  -Argument "--env-file-if-exists=`"$GatewayEnv`" `"$GatewayScript`"" `
  -WorkingDirectory $RepoRoot
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
$settings = New-ScheduledTaskSettingsSet `
  -AllowStartIfOnBatteries `
  -DontStopIfGoingOnBatteries `
  -RestartCount 999 `
  -RestartInterval (New-TimeSpan -Minutes 1) `
  -ExecutionTimeLimit ([TimeSpan]::Zero)

try {
  Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Settings $settings -Force | Out-Null
  Write-Host "    Scheduled task '$taskName' registered (auto-starts at logon + restarts on crash)." -ForegroundColor Green
} catch {
  Write-Host "    Could not register Scheduled Task without admin rights: $($_.Exception.Message)" -ForegroundColor Yellow
  Write-Host "    You can run the gateway manually anytime with: npm run gateway" -ForegroundColor Yellow
}

Write-Host ""
Write-Host "Next steps:" -ForegroundColor Green
Write-Host "  1. Restart Ollama (tray icon -> Quit, then open Ollama) to apply GPU env vars."
Write-Host "  2. Start the gateway: npm run gateway (or Start-ScheduledTask -TaskName $taskName)."
Write-Host "  3. Start a permanent HTTPS tunnel to http://127.0.0.1:11435 (see gateway/README.md)."
Write-Host "  4. In Vercel -> Project Settings -> Environment Variables, set:"
Write-Host "       LLM_PROVIDER=ollama"
Write-Host "       OLLAMA_BASE_URL=<your-permanent-tunnel-url>"
Write-Host "       OLLAMA_MODEL=$Model"
Write-Host "       OLLAMA_API_KEY=<copy GATEWAY_TOKEN from gateway/.env>"
Write-Host "       LLM_FALLBACK=none"
Write-Host "     Then Redeploy Vercel."

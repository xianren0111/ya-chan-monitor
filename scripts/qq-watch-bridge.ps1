# Launch QQ UI Automation capture using the desktop app's saved bridge settings.
param(
  [string]$SettingsPath = '',
  [string]$Account = '',
  [switch]$MultiWindow,
  [long]$WindowHandle = 0,
  [switch]$DryRun,
  [switch]$ListTypes,
  [switch]$CheckOnly
)

function Select-QQAccount([object[]]$Accounts) {
  if ($Accounts.Count -eq 1) { return [string]$Accounts[0].key }
  Write-Host 'Choose the monitored person for this QQ window (not the notification recipient). Enter 0 to skip.'
  for ($i = 0; $i -lt $Accounts.Count; $i++) {
    $key = [regex]::Replace([string]$Accounts[$i].key, '[^\x20-\x7E]', { '\u{0:X4}' -f [int][char]$args[0].Value })
    Write-Host ("{0}. {1}" -f ($i + 1), $key)
  }
  $choice = 0
  if (-not [int]::TryParse((Read-Host 'Account number'), [ref]$choice) -or $choice -lt 0 -or $choice -gt $Accounts.Count) {
    throw 'Invalid account number. No capture was started.'
  }
  if ($choice -eq 0) { return '' }
  return [string]$Accounts[$choice - 1].key
}

$ErrorActionPreference = 'Stop'
try {
  if (@($DryRun.IsPresent, $ListTypes.IsPresent, $CheckOnly.IsPresent | Where-Object { $_ }).Count -gt 1) {
    throw 'Choose only one of -DryRun, -ListTypes or -CheckOnly.'
  }
  if ($MultiWindow -and ($WindowHandle -or $Account)) {
    throw '-MultiWindow assigns each visible window separately; do not combine it with -WindowHandle or -Account.'
  }
  if (-not $SettingsPath) {
    $dir = if ($env:YW_DIR) { $env:YW_DIR } else { Join-Path $env:APPDATA 'yachan-watch' }
    $SettingsPath = Join-Path $dir 'settings.json'
  }
  if (-not (Test-Path -LiteralPath $SettingsPath)) {
    throw 'Settings not found. Start the desktop app and save Settings > QQ > Local push bridge first.'
  }
  $cfg = (Get-Content -LiteralPath $SettingsPath -Raw -Encoding UTF8 | ConvertFrom-Json).qq
  if (-not $cfg) { throw 'QQ settings are missing.' }
  if (-not $DryRun -and -not $ListTypes -and (-not $cfg.enabled -or $cfg.mode -ne 'bridge')) {
    throw 'Enable QQ and select Local push bridge (bridge) in Settings, then save.'
  }
  $port = 8789
  if ($null -ne $cfg.bridgePort) {
    if (-not [int]::TryParse([string]$cfg.bridgePort, [ref]$port) -or $port -lt 1 -or $port -gt 65535) {
      throw 'The saved QQ bridge port must be between 1 and 65535.'
    }
  }
  $endpoint = "http://127.0.0.1:$port/qq"
  if (-not $DryRun -and -not $ListTypes) {
    try {
      $health = Invoke-RestMethod -Uri "http://127.0.0.1:$port/ping" -TimeoutSec 3
    } catch {
      throw "Cannot reach the QQ bridge on port $port. Start the desktop app and save bridge mode. $($_.Exception.Message)"
    }
    if (-not $health.ok -or $health.service -ne 'yachan-watch-qq-bridge') {
      throw 'This port is not the QQ bridge. Check the saved port and restart the desktop app.'
    }
  }
  $accounts = @($cfg.accounts | Where-Object { $_ -and $_.enabled -ne $false -and $_.key })
  if ($Account) {
    $matches = @($accounts | Where-Object { $_.key -eq $Account -or $_.talent -eq $Account })
    if ($matches.Count -ne 1) { throw 'Account must identify exactly one enabled QQ account key or talent key.' }
    $Account = [string]$matches[0].key
  } elseif (-not $DryRun -and -not $ListTypes -and -not $MultiWindow) {
    if (-not $accounts.Count) { throw 'Add a monitored person in Settings before starting capture.' }
    $Account = Select-QQAccount $accounts
    if (-not $Account) { throw 'No account selected. No capture was started.' }
  }
  if ($CheckOnly) {
    Write-Host "QQ bridge setup verified at $endpoint. No messages captured."
    exit 0
  }
  $helper = Join-Path $PSScriptRoot 'qq-watch-uia.ps1'
  $routes = @()
  if (-not $ListTypes -and (-not $DryRun -or $MultiWindow -or $WindowHandle)) {
    if (-not $accounts.Count) { throw 'Add a monitored person in Settings before starting capture.' }
    $global:LASTEXITCODE = 0
    $windows = @(& $helper -ListWindows)
    if ($LASTEXITCODE -ne 0 -or -not $windows.Count) {
      throw 'No visible QQ windows found. Open the target chats in separate visible windows.'
    }
    if ($WindowHandle) {
      $windows = @($windows | Where-Object { $_.Handle -eq $WindowHandle })
      if ($windows.Count -ne 1) { throw 'The specified QQ window handle is not currently visible.' }
    } elseif (-not $MultiWindow -and $windows.Count -gt 1) {
      Write-Host 'Choose the QQ chat window to capture:'
      for ($i = 0; $i -lt $windows.Count; $i++) {
        $title = [regex]::Replace([string]$windows[$i].Title, '[^\x20-\x7E]', { '\u{0:X4}' -f [int][char]$args[0].Value })
        Write-Host ("{0}. handle={1} {2}" -f ($i + 1), $windows[$i].Handle, $title)
      }
      $choice = 0
      if (-not [int]::TryParse((Read-Host 'Window number'), [ref]$choice) -or $choice -lt 1 -or $choice -gt $windows.Count) {
        throw 'Invalid QQ window number. No capture was started.'
      }
      $windows = @($windows[$choice - 1])
    }
    foreach ($window in $windows) {
      $target = $Account
      if ($MultiWindow -or -not $target) {
        $title = [regex]::Replace([string]$window.Title, '[^\x20-\x7E]', { '\u{0:X4}' -f [int][char]$args[0].Value })
        Write-Host ("QQ window handle={0}: {1}" -f $window.Handle, $title)
        $target = Select-QQAccount $accounts
      }
      if ($target) { $routes += [pscustomobject]@{ Handle = $window.Handle; Account = $target } }
    }
    if (-not $routes.Count) { throw 'No windows selected for capture.' }
  }
  Write-Host 'Open the target QQ chat and keep its window visible. Stop capture with Ctrl+C.'
  Write-Host 'UI Automation may include interface labels; inspect -DryRun output before sending messages.'
  $global:LASTEXITCODE = 0
  & $helper -Endpoint $endpoint -Token ([string]$cfg.bridgeToken) -Account $Account -WindowRoutes $routes -DryRun:$DryRun -ListTypes:$ListTypes
  exit $LASTEXITCODE
} catch {
  $message = [regex]::Replace($_.Exception.Message, '[^\x20-\x7E]', { '\u{0:X4}' -f [int][char]$args[0].Value })
  Write-Host ("QQ bridge launcher failed: $message") -ForegroundColor Red
  exit 1
}

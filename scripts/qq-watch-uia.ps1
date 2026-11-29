# qq-watch-uia.ps1 - read the QQ window's own on-screen text via UI Automation.
#
# No QQ API, no hooks, no memory reading: UIA is the documented Windows accessibility
# interface (the same one Narrator uses). QQ NT is an Electron shell, so its chat list
# and bubbles are exposed as UIA Text elements, which this script polls and posts to the
# app's loopback intake endpoint.
#
#   powershell -ExecutionPolicy Bypass -File .\qq-watch-uia.ps1 -DryRun
#   powershell -ExecutionPolicy Bypass -File .\qq-watch-uia.ps1 -OnlyKeywords 'kanoa'
#
# HONEST LIMIT: written on Linux, never executed against a real QQ client. Control names
# vary per QQ version, so ALWAYS run -DryRun first and send me the output if it finds
# nothing - the -ListTypes switch prints the control types it can see, which is exactly
# what I need to tune $NamePatterns / the filter.
#
# ENCODING: 100% ASCII on purpose. PowerShell 5.1 reads a BOM-less .ps1 as ANSI, so raw
# UTF-8 CJK literals become mojibake and break parsing. CJK is written as \uXXXX and
# unescaped at runtime.

param(
  [string]$Endpoint = 'http://127.0.0.1:8789/qq',
  [string]$Token = '',
  [string]$Account = '',
  [object[]]$WindowRoutes = @(),
  [int]$IntervalMs = 2000,
  [int]$MaxNodes = 400,
  [string[]]$OnlyKeywords = @(),
  [string[]]$SkipKeywords = @('\u5BC6\u7801', '\u9A8C\u8BC1\u7801', 'password', 'code', '\uD83D\uDC27', 'yachan-watch'),
  [string[]]$NamePatterns = @('QQ', 'NTQQ', 'Tim', 'QQNT'),
  [switch]$DryRun,
  [switch]$ListTypes,
  [switch]$ListWindows
)

$LivePattern = '(?i)\u958B\u64AD|\u5F00\u64AD|\u76F4\u64AD\u4E2D|\u6B63\u5728\u76F4\u64AD|\u914D\u4FE1\u958B\u59CB|now live'
$sent = 0
$seen = @{}

try {
  Add-Type -AssemblyName UIAutomationClient
  Add-Type -AssemblyName UIAutomationTypes
  Add-Type -AssemblyName WindowsBase
} catch {
  Write-Host 'UIAutomation assemblies are unavailable (this must run on Windows).' -ForegroundColor Red
  exit 5
}

function Out-JsonUtf8($obj) {
  $json = $obj | ConvertTo-Json -Compress -Depth 6
  return ,([System.Text.Encoding]::UTF8.GetBytes($json))
}

function Test-Noise([string]$t) {
  if ([string]::IsNullOrWhiteSpace($t)) { return $true }
  if ($t.Length -lt 3 -or $t.Length -gt 900) { return $true }
  if ($t -match '^(https?://\S+|\d+)$') { return $true }
  if ($t -match '^[A-Za-z0-9+/=]{40,}$') { return $true }
  foreach ($k in $SkipKeywords) {
    if (-not $k) { continue }
    if ($t.ToLower().Contains([regex]::Unescape([string]$k).ToLower())) { return $true }
  }
  return $false
}

function Get-QqWindows {
  $root = [System.Windows.Automation.AutomationElement]::RootElement
  $all = $root.FindAll([System.Windows.Automation.TreeScope]::Children, [System.Windows.Automation.Condition]::TrueCondition)
  $out = @()
  foreach ($w in $all) {
    try {
      # Chat window titles can omit QQ; match the process instead of unrelated titles.
      $process = Get-Process -Id $w.Current.ProcessId -ErrorAction Stop
      $selected = -not $WindowRoutes.Count -or @($WindowRoutes | Where-Object { $_.Handle -eq $w.Current.NativeWindowHandle }).Count -eq 1
      if ($selected -and $NamePatterns -contains $process.ProcessName -and -not $w.Current.IsOffscreen) { $out += $w }
    } catch {}
  }
  return $out
}

function Get-TextNodes($win) {
  $res = @()
  try {
    $items = $win.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
  } catch { return $res }
  $limit = [Math]::Min($MaxNodes, $items.Count)
  for ($i = 0; $i -lt $limit; $i++) {
    try {
      $el = $items[$i]
      if ($el.Current.IsOffscreen) { continue }
      $ct = [string]$el.Current.ControlType.ProgrammaticName
      $nm = [string]$el.Current.Name
      if ([string]::IsNullOrWhiteSpace($nm)) { continue }
      if ($ct -notmatch 'Text|DataItem|ListItem|Custom|Group') { continue }
      if ($nm.Length -gt 900) { continue }
      $res += [pscustomobject]@{ Text = $nm.Trim(); Type = $ct }
    } catch {}
  }
  return $res
}

if ($ListWindows) {
  foreach ($w in (Get-QqWindows)) {
    [pscustomobject]@{ Handle = [long]$w.Current.NativeWindowHandle; Title = [string]$w.Current.Name }
  }
  exit 0
}

Write-Host ('QQ UIA watcher -> ' + $Endpoint + '  interval=' + $IntervalMs + 'ms  DryRun=' + $DryRun) -ForegroundColor Cyan

if ($ListTypes) {
  $ws = Get-QqWindows
  if (-not $ws) { Write-Host 'no QQ window matched $NamePatterns (current: ' ($NamePatterns -join ',') ')' -ForegroundColor Yellow; exit 4 }
  Write-Host ('matched windows: ' + $ws.Count) -ForegroundColor Green
  $counts = @{}
  foreach ($w in $ws) {
    foreach ($n in (Get-TextNodes $w)) {
      if (-not $counts.ContainsKey($n.Type)) { $counts[$n.Type] = 0 }
      $counts[$n.Type]++
    }
  }
  $counts.GetEnumerator() | Sort-Object Value -Descending | ForEach-Object { Write-Host ('  {0,-46} {1}' -f $_.Key, $_.Value) }
  Write-Host 'Send me this list to tune the filters.' -ForegroundColor Cyan
  exit 0
}

if (-not $DryRun) {
  try {
    Invoke-RestMethod -Uri ($Endpoint -replace '/qq$', '/ping') -Method Get -TimeoutSec 3 | Out-Null
    Write-Host 'intake endpoint reachable' -ForegroundColor Green
  } catch {
    Write-Host 'Cannot reach the intake endpoint: start the app and select QQ bridge mode.' -ForegroundColor Red
    exit 2
  }
}

while ($true) {
  try {
    $wins = Get-QqWindows
    if (-not $wins -or $wins.Count -eq 0) {
      if (-not $waitingForWindows) { Write-Host 'Waiting for selected QQ windows to become visible.' }
      $waitingForWindows = $true
    } else {
      $waitingForWindows = $false
      foreach ($w in $wins) {
        $windowHandle = [long]$w.Current.NativeWindowHandle
        $targetAccount = $Account
        if ($WindowRoutes.Count) {
          $route = @($WindowRoutes | Where-Object { $_.Handle -eq $windowHandle })
          if ($route.Count -ne 1) { throw 'QQ window must match exactly one configured route.' }
          $targetAccount = [string]$route[0].Account
        }
        foreach ($node in (Get-TextNodes $w)) {
          $t = [string]$node.Text
          if (Test-Noise $t) { continue }
          if ($OnlyKeywords.Count) {
            $hit = $false
            foreach ($k in $OnlyKeywords) {
              if (-not $k) { continue }
              if ($t.ToLower().Contains([regex]::Unescape([string]$k).ToLower())) { $hit = $true; break }
            }
            if (-not $hit) { continue }
          }
          $h = [System.BitConverter]::ToString((New-Object System.Security.Cryptography.SHA1Managed).ComputeHash([System.Text.Encoding]::UTF8.GetBytes("$windowHandle|$targetAccount|$t"))) -replace '-'
          if ($seen.ContainsKey($h)) { continue }
          $isLive = [regex]::IsMatch($t, $LivePattern)
          # UIA gives flat text; split "name: message" when present
          $who = 'QQ'
          $body = $t
          $m = [regex]::Match($t, '^([^\n:]{1,24}):\s*(.+)$', 'Singleline')
          if ($m.Success) { $who = $m.Groups[1].Value.Trim(); $body = $m.Groups[2].Value.Trim() }
          $payload = [ordered]@{
            text    = $body
            user    = $who
            channel = "qq-uia:$windowHandle"
            kind    = $(if ($isLive) { 'live' } else { 'post' })
            ts      = [int][double]::Parse((Get-Date -UFormat %s))
          }
          if ($targetAccount) { $payload['account'] = $targetAccount }
          if ($DryRun) {
            $preview = [regex]::Replace($body.Substring(0, [Math]::Min(64, $body.Length)), '[^\x20-\x7E]', { '\u{0:X4}' -f [int][char]$args[0].Value })
            Write-Host ('[dry] window=' + $windowHandle + ' account=' + $targetAccount + ' ' + $(if ($isLive) { 'LIVE ' } else { 'msg ' }) + $preview)
            $seen[$h] = $true
            $script:sent += 1
            continue
          }
          $headers = @{ 'content-type' = 'application/json; charset=utf-8' }
          if ($Token) { $headers['x-hook-token'] = $Token }
          try {
            Invoke-RestMethod -Uri $Endpoint -Method Post -Headers $headers -Body (Out-JsonUtf8 $payload) -TimeoutSec 8 | Out-Null
            $seen[$h] = $true
            $script:sent += 1
            Write-Host ("[sent] QQ message $sent, $($body.Length) characters") -ForegroundColor DarkGray
          } catch {
            Write-Host ('post failed: ' + $_.Exception.Message) -ForegroundColor Yellow
          }
        }
      }
    }
    if ($seen.Count -gt 6000) { $seen = @{} }
  } catch {
    Write-Host ('poll error: ' + $_.Exception.Message) -ForegroundColor Yellow
  }
  Start-Sleep -Milliseconds $IntervalMs
}

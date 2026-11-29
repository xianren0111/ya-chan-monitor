# qq-watch-toast.ps1 - read Windows' OWN notification store. No QQ API, no third-party bridge.
#
# Windows persists every toast it shows (QQ included) in a SQLite database:
#   %LOCALAPPDATA%\Microsoft\Windows\Notifications\wpndatabase.db
# This script copies that file (the live one is locked), reads new rows with the
# winsqlite3.dll that ships with Windows, keeps the QQ ones, and POSTs them to this
# app's loopback intake endpoint (the same endpoint as the "local push bridge" mode).
#
# Needs: Windows 10/11, PowerShell 5.1+, notifications enabled for QQ in Windows
# settings, and QQ's own "show notification content" option turned on (otherwise the
# toast carries no message text by design).
#
#   powershell -ExecutionPolicy Bypass -File .\qq-watch-toast.ps1 -DryRun
#   powershell -ExecutionPolicy Bypass -File .\qq-watch-toast.ps1
#
# HONEST LIMIT: the Notification/NotificationHandler schema is undocumented and
# Microsoft changes it between builds, so start with -DryRun. If the query fails this
# script says so instead of failing quietly.
#
# ENCODING: this file is deliberately 100% ASCII. Windows PowerShell 5.1 decodes a
# .ps1 without a BOM using the ANSI codepage, which turns raw UTF-8 CJK literals into
# mojibake and breaks string parsing. CJK text is therefore written as \uXXXX regex
# escapes, which .NET expands correctly regardless of the file codepage.

param(
  [string]$Endpoint = 'http://127.0.0.1:8789/qq',
  [string]$Token = '',
  [string]$Account = '',
  [string]$AppFilter = 'QQ',
  [string[]]$OnlyKeywords = @(),
  [string[]]$SkipKeywords = @('\u5BC6\u7801', '\u9A8C\u8BC1\u7801', 'password', 'code', '\uD83D\uDC27', 'yachan-watch', 'yachan watch'),
  # notification bodies this app writes itself; without this the toast watcher reads our
  # own desktop notifications (they contain the word QQ) and posts them back as messages
  [string[]]$SelfMarkers = @('\uD83D\uDC27', '\uD83D\uDD34', '\u23F9', '\uD83D\uDCE3', 'yachan-watch', 'yachan watch', '\u3084\u30FC\u3061\u3083'),
  [int]$IntervalMs = 3000,
  [switch]$DryRun
)

# 'kai bo' / 'zhi bo zhong' / 'zheng zai zhi bo' / 'pei xin kai shi' / now live ...
$LivePattern = '(?i)\u958B\u64AD|\u5F00\u64AD|\u76F4\u64AD\u4E2D|\u6B63\u5728\u76F4\u64AD|\u5F00\u59CB\u76F4\u64AD|\u914D\u4FE1\u958B\u59CB|\u914D\u4FE1\u5F00\u59CB|now live|going live'
$sent = 0
$seen = @{}

function Out-JsonUtf8($obj) {
  # PS 5.1 encodes a string body as Latin-1, which would corrupt Chinese messages,
  # so convert to a UTF-8 byte array and hand that to Invoke-RestMethod.
  $json = $obj | ConvertTo-Json -Compress -Depth 6
  return ,([System.Text.Encoding]::UTF8.GetBytes($json))
}

function Test-Noise([string]$t) {
  if ([string]::IsNullOrWhiteSpace($t)) { return $true }
  if ($t.Length -lt 3 -or $t.Length -gt 900) { return $true }
  if ($t -match '^(https?://\S+|\d+)$') { return $true }
  foreach ($k in $SkipKeywords) {
    if (-not $k) { continue }
    $needle = [regex]::Unescape([string]$k)
    if ($t.ToLower().Contains($needle.ToLower())) { return $true }
  }
  return $false
}

function Send-Text($body, $who, $where) {
  $clean = (($body -replace '<[^>]+>', ' ') -replace '\s{2,}', ' ').Trim()
  if (Test-Noise $clean) { return }
  if ($OnlyKeywords.Count) {
    $hit = $false
    foreach ($k in $OnlyKeywords) {
      if (-not $k) { continue }
      if ($clean.ToLower().Contains([regex]::Unescape([string]$k).ToLower())) { $hit = $true; break }
    }
    if (-not $hit) { return }
  }
  $isLive = [regex]::IsMatch($clean, $LivePattern)
  $payload = [ordered]@{
    text    = $clean
    user    = [string]$who
    channel = [string]$where
    kind    = $(if ($isLive) { 'live' } else { 'post' })
    ts      = [int][double]::Parse((Get-Date -UFormat %s))
  }
  if ($Account) { $payload['account'] = [string]$Account }
  if ($DryRun) {
    Write-Host ('[dry] ' + $(if ($isLive) { 'LIVE' } else { 'msg ' }) + ' [' + $where + '] ' + $clean.Substring(0, [Math]::Min(70, $clean.Length)))
    return
  }
  $headers = @{ 'content-type' = 'application/json; charset=utf-8' }
  if ($Token) { $headers['x-hook-token'] = $Token }
  try {
    Invoke-RestMethod -Uri $Endpoint -Method Post -Headers $headers -Body (Out-JsonUtf8 $payload) -TimeoutSec 8 | Out-Null
    $script:sent += 1
    Write-Host ('[sent] ' + $clean.Substring(0, [Math]::Min(56, $clean.Length))) -ForegroundColor DarkGray
  } catch {
    Write-Host ('post failed: ' + $_.Exception.Message) -ForegroundColor Yellow
  }
}

# --- locate the notification database ------------------------------------
# LOCALAPPDATA can be absent (rare, but it made Join-Path throw red here-strings);
# resolve candidate folders defensively.
$base = if ($env:LOCALAPPDATA) { $env:LOCALAPPDATA } elseif ($env:USERPROFILE) { Join-Path $env:USERPROFILE 'AppData\Local' } else { $null }
$roots = @()
if ($base) {
  $roots += (Join-Path $base 'Microsoft\Windows\Notifications')
  $roots += (Join-Path $base 'Microsoft\Windows\NotificationLauncher')
} else {
  foreach ($d in @($env:USERPROFILE, 'C:\Users')) {
    if (-not $d) { continue }
    Get-ChildItem -LiteralPath $d -Directory -ErrorAction SilentlyContinue | ForEach-Object {
      $roots += (Join-Path $_.FullName 'AppData\Local\Microsoft\Windows\Notifications')
    }
  }
}
$db = $null
foreach ($r in $roots) {
  $f = Join-Path $r 'wpndatabase.db'
  if (Test-Path -LiteralPath $f) { $db = $f; break }
}
if (-not $db) {
  Write-Host 'wpndatabase.db not found. Looked in:' -ForegroundColor Red
  foreach ($r in $roots) { Write-Host ('  ' + $r) }
  Write-Host 'Fallback: use the clipboard capture mode (Settings > QQ), which needs no script.' -ForegroundColor Yellow
  exit 3
}
Write-Host ('notification db : ' + $db) -ForegroundColor Cyan
Write-Host ('intake endpoint : ' + $Endpoint + '   DryRun=' + $DryRun) -ForegroundColor Cyan

if (-not $DryRun) {
  try {
    Invoke-RestMethod -Uri ($Endpoint -replace '/qq$', '/ping') -Method Get -TimeoutSec 3 | Out-Null
    Write-Host 'intake endpoint reachable' -ForegroundColor Green
  } catch {
    Write-Host 'Cannot reach the intake endpoint: start the app and keep QQ mode on bridge/clipboard first.' -ForegroundColor Red
    exit 2
  }
}

# --- P/Invoke the SQLite library that ships with Windows -----------------
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class WS {
  [DllImport("winsqlite3.dll", CharSet=CharSet.Unicode)] static extern int sqlite3_open16(string f, out IntPtr db);
  [DllImport("winsqlite3.dll", CharSet=CharSet.Unicode)] static extern int sqlite3_prepare16_v2(IntPtr db, string sql, int n, out IntPtr st, IntPtr tail);
  [DllImport("winsqlite3.dll")] static extern int sqlite3_step(IntPtr st);
  [DllImport("winsqlite3.dll")] static extern IntPtr sqlite3_column_text(IntPtr st, int i);
  [DllImport("winsqlite3.dll")] static extern long sqlite3_column_int64(IntPtr st, int i);
  [DllImport("winsqlite3.dll")] static extern int sqlite3_finalize(IntPtr st);
  [DllImport("winsqlite3.dll")] static extern int sqlite3_close(IntPtr db);
  static string Col(IntPtr st, int i) {
    IntPtr p = sqlite3_column_text(st, i);
    if (p == IntPtr.Zero) return "";
    int len = 0; while (Marshal.ReadByte(p, len) != 0) len++;
    byte[] buf = new byte[len];
    Marshal.Copy(p, buf, 0, len);
    return Encoding.UTF8.GetString(buf);
  }
  // return: rows read, -1 prepare failed (schema differs), -2 open failed
  public static int Read(string path, string sql, Action<string,long> cb) {
    IntPtr db;
    if (sqlite3_open16(path, out db) != 0) return -2;
    try {
      IntPtr st;
      if (sqlite3_prepare16_v2(db, sql, -1, out st, IntPtr.Zero) != 0) return -1;
      try {
        int rows = 0; int r;
        while ((r = sqlite3_step(st)) == 100) { cb(Col(st, 0), sqlite3_column_int64(st, 1)); rows++; }
        return rows;
      } finally { sqlite3_finalize(st); }
    } finally { sqlite3_close(db); }
  }
}
"@

$sql = "select coalesce(Payload,''), coalesce(Id,0) from Notification where Payload is not null order by Id desc limit 300"
$schemaWarned = $false

while ($true) {
  try {
    $tmp = Join-Path $env:TEMP ('wpn-' + [Guid]::NewGuid().ToString('N') + '.db')
    Copy-Item -LiteralPath $db -Destination $tmp -Force -ErrorAction SilentlyContinue
    $script:rows = @()
    $n = [WS]::Read($tmp, $sql, {
        param($p, $id)
        $script:rows += [pscustomobject]@{ Payload = $p; Id = $id }
      })
    Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue

    if ($n -eq -1 -and -not $schemaWarned) {
      Write-Host 'Schema differs on this Windows build (query failed). Send me this output; meanwhile use clipboard mode.' -ForegroundColor Yellow
      $schemaWarned = $true
    } elseif ($n -eq -2) {
      Write-Host 'Could not open the copied database (locked or permission).' -ForegroundColor Yellow
    } elseif ($n -eq 0 -and -not $schemaWarned) {
      Write-Host 'Query returned 0 rows - notifications may live elsewhere on this build.' -ForegroundColor Yellow
      $schemaWarned = $true
    } elseif ($n -gt 0 -and -not $schemaWarned) {
      Write-Host ('read ' + $n + ' notification rows') -ForegroundColor Green
      $schemaWarned = $true
    }

    foreach ($r in $script:rows) {
      $k = [string]$r.Id
      if ($seen.ContainsKey($k)) { continue }
      $seen[$k] = $true
      $p = [string]$r.Payload
      if ([string]::IsNullOrWhiteSpace($p)) { continue }
      if ($AppFilter -and $p.IndexOf($AppFilter, [StringComparison]::OrdinalIgnoreCase) -lt 0) { continue }
      # never ingest our own notification: its payload contains the filter word 'QQ' too
      $selfHit = $false
      foreach ($sm in $SelfMarkers) {
        if (-not $sm) { continue }
        if ($p.IndexOf([regex]::Unescape([string]$sm), [StringComparison]::OrdinalIgnoreCase) -ge 0) { $selfHit = $true; break }
      }
      if ($selfHit) { $seen[$k] = $true; continue }
      $texts = @()
      foreach ($m in [regex]::Matches($p, '<text[^>]*>([^<]{1,900})</text>')) { $texts += $m.Groups[1].Value }
      if ($texts.Count -eq 0) { continue }
      $title = [string]$texts[0]
      $body = if ($texts.Count -ge 2) { [string]$texts[1] } else { $title }
      $appHit = [regex]::Match($p, 'DisplayName="([^"]{1,60})"')
      $appName = if ($appHit.Success) { $appHit.Groups[1].Value } else { 'QQ' }
      Send-Text $body ('QQ ' + $appName) 'qq-toast'
    }
    if ($seen.Count -gt 6000) { $seen = @{} }
  } catch {
    Write-Host ('poll error: ' + $_.Exception.Message) -ForegroundColor Yellow
  }
  if ($DryRun) { break }
  Start-Sleep -Milliseconds $IntervalMs
}
Write-Host ('finished, sent=' + $sent)

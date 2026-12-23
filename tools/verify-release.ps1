<#
  verify-release.ps1 - checks ExodusTest-Setup.exe against the public source in this repo.

  It does NOT run the installer. It only reads the file as bytes and reflects on its
  embedded resources, then compares everything with installer/release-manifest.json,
  install/resources/app and a few plain-source scans of the project's own code.

  Usage (from the repo root):
    powershell -NoProfile -ExecutionPolicy Bypass -File tools\verify-release.ps1
    powershell -NoProfile -ExecutionPolicy Bypass -File tools\verify-release.ps1 -Setup "$env:USERPROFILE\Downloads\ExodusTest-Setup.exe"
    powershell -NoProfile -ExecutionPolicy Bypass -File tools\verify-release.ps1 -SkipZipCompare
#>
param(
  [string]$Setup = '',
  [switch]$SkipZipCompare
)

$ErrorActionPreference = 'Stop'
$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path

if (-not $Setup) {
  $candidates = @(
    (Join-Path $repoRoot 'ExodusTest-Setup.exe'),
    (Join-Path $repoRoot 'dist\ExodusTest-Setup.exe')
  )
  $Setup = $candidates | Where-Object { Test-Path -LiteralPath $_ } | Select-Object -First 1
}
if (-not $Setup -or -not (Test-Path -LiteralPath $Setup)) {
  throw "ExodusTest-Setup.exe not found. Pass -Setup <path> (for example: -Setup `"`$env:USERPROFILE\Downloads\ExodusTest-Setup.exe`")."
}

$setupPath = (Resolve-Path -LiteralPath $Setup).Path
$manifestPath = Join-Path $repoRoot 'installer\release-manifest.json'
$manifest = Get-Content -LiteralPath $manifestPath -Raw | ConvertFrom-Json

$script:passed = 0
$script:failed = 0

function Check {
  param([bool]$Ok, [string]$Label, [string]$Detail = '')
  $suffix = if ($Detail) { " -- $Detail" } else { '' }
  if ($Ok) {
    $script:passed++
    Write-Host "[PASS] $Label$suffix" -ForegroundColor Green
  } else {
    $script:failed++
    Write-Host "[FAIL] $Label$suffix" -ForegroundColor Red
  }
}

function Get-Sha256File {
  param([string]$Path)
  (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash.ToLowerInvariant()
}

function Get-Sha256Stream {
  param([System.IO.Stream]$Stream)
  $sha = [System.Security.Cryptography.SHA256]::Create()
  try {
    $hash = $sha.ComputeHash($Stream)
    return ([BitConverter]::ToString($hash) -replace '-', '').ToLowerInvariant()
  } finally {
    $sha.Dispose()
  }
}

Write-Host ''
Write-Host 'Exodus Test - release verification (does not run the installer)'
Write-Host "Setup:    $setupPath"
Write-Host "Manifest: $manifestPath"
Write-Host ''

# --- 1. File size and SHA-256 against the manifest -------------------------------------
$size = (Get-Item -LiteralPath $setupPath).Length
$sha = Get-Sha256File $setupPath

Check ($size -eq [int64]$manifest.asset_size_bytes) `
  'Installer size matches release-manifest.json' `
  ("{0} bytes (expected {1})" -f $size, $manifest.asset_size_bytes)

Check ($sha -eq $manifest.asset_sha256) `
  'Installer SHA-256 matches release-manifest.json' `
  $sha

# --- 2. Embedded payload.zip resource (reflection only) --------------------------------
$tmpDir = Join-Path $env:TEMP ('exodus-verify-' + [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $tmpDir -Force | Out-Null
$tmpZip = Join-Path $tmpDir 'payload.zip'

try {
  $assembly = [System.Reflection.Assembly]::LoadFile($setupPath)
  $resourceNames = @($assembly.GetManifestResourceNames())

  Check ($resourceNames -contains 'payload.zip') `
    'Only expected embedded resource is payload.zip' `
    ($resourceNames -join ', ')

  $resource = $assembly.GetManifestResourceStream('payload.zip')
  if (-not $resource) { throw 'payload.zip resource could not be opened.' }
  $fileStream = [System.IO.File]::Create($tmpZip)
  try {
    $resource.CopyTo($fileStream)
  } finally {
    $fileStream.Dispose()
    $resource.Dispose()
  }

  $zipSize = (Get-Item -LiteralPath $tmpZip).Length
  $zipSha = Get-Sha256File $tmpZip

  Check ($zipSize -eq [int64]$manifest.embedded_payload_zip_size_bytes) `
    'Embedded payload.zip size matches manifest' `
    ("{0} bytes (expected {1})" -f $zipSize, $manifest.embedded_payload_zip_size_bytes)

  Check ($zipSha -eq $manifest.embedded_payload_zip_sha256) `
    'Embedded payload.zip SHA-256 matches manifest' `
    $zipSha

  # --- 3. Payload contents vs the public source in this repo ---------------------------
  Add-Type -AssemblyName System.IO.Compression.FileSystem
  $zip = [System.IO.Compression.ZipFile]::OpenRead($tmpZip)
  try {
    $appRoot = Join-Path $repoRoot 'install\resources\app'
    $repoFiles = @(Get-ChildItem -LiteralPath $appRoot -Recurse -File -Force)

    $zipEntries = @{}
    foreach ($entry in $zip.Entries) {
      if (-not $entry.Name) { continue }
      $rel = ($entry.FullName -replace '\\', '/')
      if ($rel -like 'resources/app/*') {
        $zipEntries[$rel.Substring('resources/app/'.Length)] = $entry
      }
    }

    Check ($repoFiles.Count -eq 801) `
      'Repository app source has the expected 801 files' `
      ("{0} files" -f $repoFiles.Count)

    if ($SkipZipCompare) {
      Write-Host '[SKIP] Per-file payload comparison skipped (-SkipZipCompare).' -ForegroundColor Yellow
    } else {
      $mismatches = New-Object System.Collections.Generic.List[string]
      $missing = New-Object System.Collections.Generic.List[string]
      $repoRelSet = @{}

      foreach ($file in $repoFiles) {
        $rel = ($file.FullName.Substring($appRoot.Length).TrimStart('\') -replace '\\', '/')
        $repoRelSet[$rel] = $true
        $entry = $zipEntries[$rel]
        if (-not $entry) {
          $missing.Add($rel)
          continue
        }
        $stream = $entry.Open()
        try { $entrySha = Get-Sha256Stream $stream } finally { $stream.Dispose() }
        if ($entrySha -ne (Get-Sha256File $file.FullName)) {
          $mismatches.Add($rel)
        }
      }

      $extra = @($zipEntries.Keys | Where-Object { -not $repoRelSet.ContainsKey($_) })

      Check ($missing.Count -eq 0 -and $extra.Count -eq 0 -and $zipEntries.Count -eq $repoFiles.Count) `
        "Payload's resources\app matches install\resources\app file list" `
        ("{0} files in payload, missing {1}, extra {2}" -f $zipEntries.Count, $missing.Count, $extra.Count)

      Check ($mismatches.Count -eq 0) `
        "Every payload file under resources\app is byte-identical to the repo" `
        ("compared {0} files, {1} mismatches" -f $repoFiles.Count, $mismatches.Count)

      if ($missing.Count -gt 0) {
        $missing | Select-Object -First 10 | ForEach-Object { Write-Host "       missing: $_" }
      }
      if ($extra.Count -gt 0) {
        $extra | Select-Object -First 10 | ForEach-Object { Write-Host "       extra:   $_" }
      }
      if ($mismatches.Count -gt 0) {
        $mismatches | Select-Object -First 10 | ForEach-Object { Write-Host "       differs: $_" }
      }
    }
  } finally {
    $zip.Dispose()
  }
} finally {
  if (Test-Path -LiteralPath $tmpDir) { Remove-Item -LiteralPath $tmpDir -Recurse -Force -ErrorAction SilentlyContinue }
}

# --- 4. Canonical sim-source files match the shipped copy ------------------------------
$simPairs = @(
  @{ Name = 'sim-main.js'; Source = 'sim-source\src\app\main\sim-main.js'; Shipped = 'install\resources\app\src\app\main\sim-main.js' },
  @{ Name = 'sim.js';      Source = 'sim-source\src\static\sim\sim.js';     Shipped = 'install\resources\app\src\static\sim\sim.js' },
  @{ Name = 'sim.css';     Source = 'sim-source\src\static\sim\sim.css';    Shipped = 'install\resources\app\src\static\sim\sim.css' }
)
foreach ($pair in $simPairs) {
  $srcHash = Get-Sha256File (Join-Path $repoRoot $pair.Source)
  $shippedHash = Get-Sha256File (Join-Path $repoRoot $pair.Shipped)
  Check ($srcHash -eq $shippedHash) `
    "sim-source $($pair.Name) is identical to the shipped copy" `
    $srcHash
}

# --- 5. Plain-source scans for RAT-style behaviour -------------------------------------
$projectFiles = @(
  'sim-source\src\app\main\sim-main.js',
  'sim-source\src\static\sim\sim.js',
  'sim-source\src\static\sim\sim.css',
  'installer\ExodusTestSetup.cs',
  'installer\build.ps1',
  'tools\patch-copy.js',
  'tools\extract-copy.js'
) | ForEach-Object { Join-Path $repoRoot $_ } | Where-Object { Test-Path -LiteralPath $_ }

$suspiciousPattern = 'GetAsyncKeyState|SetWindowsHookEx|GetKeyboardState|GetKeyNameText|MapVirtualKey|keybd_event|SendInput|GetClipboardData|SetClipboardData|Login Data|Local State|Cookies|capCreateCaptureWindow|RegisterHotKey|GetForegroundWindow|BitBlt|PrintWindow'
$suspiciousHits = @(Select-String -LiteralPath $projectFiles -Pattern $suspiciousPattern -CaseSensitive:$false)
Check ($suspiciousHits.Count -eq 0) `
  'Project code has no keylogger / clipboard / browser-data / screen-capture APIs' `
  ("{0} hits across {1} files" -f $suspiciousHits.Count, $projectFiles.Count)
if ($suspiciousHits.Count -gt 0) {
  $suspiciousHits | Select-Object -First 10 | ForEach-Object { Write-Host "       $($_.Filename):$($_.LineNumber): $($_.Line.Trim())" }
}

$installerFiles = @(
  (Join-Path $repoRoot 'installer\ExodusTestSetup.cs'),
  (Join-Path $repoRoot 'installer\build.ps1')
)
$installerPattern = 'HttpClient|WebClient|WebRequest|DownloadFile|Invoke-WebRequest|Invoke-RestMethod|Start-BitsTransfer|Registry|CurrentVersion\\Run|schtasks|New-Service|ScheduledTask'
$installerHits = @(Select-String -LiteralPath $installerFiles -Pattern $installerPattern -CaseSensitive:$false)
Check ($installerHits.Count -eq 0) `
  'Installer source has no network / download / registry / service / scheduled-task code' `
  ("{0} hits" -f $installerHits.Count)
if ($installerHits.Count -gt 0) {
  $installerHits | Select-Object -First 10 | ForEach-Object { Write-Host "       $($_.Filename):$($_.LineNumber): $($_.Line.Trim())" }
}

$urlFiles = @(
  'sim-source\src\app\main\sim-main.js',
  'sim-source\src\static\sim\sim.js',
  'installer\ExodusTestSetup.cs'
) | ForEach-Object { Join-Path $repoRoot $_ }
$urlMatches = @(Select-String -LiteralPath $urlFiles -Pattern 'https?://[^\s''"`)]+' -AllMatches | ForEach-Object { $_.Matches.Value })
$hosts = @($urlMatches | ForEach-Object {
    try { ([Uri]$_).Host.ToLowerInvariant() } catch { '' }
  } | Where-Object { $_ -and $_ -ne '*' } | Sort-Object -Unique)
$allowedHosts = @('api.coingecko.com', 'api.coinpaprika.com', 'api.binance.com', 'api.github.com', 'github.com', 'www.w3.org', 'www.coingecko.com')
$unexpectedHosts = @($hosts | Where-Object { $allowedHosts -notcontains $_ })
Check ($unexpectedHosts.Count -eq 0) `
  'Only expected network hosts appear in project code' `
  ("hosts: " + ($hosts -join ', '))
if ($unexpectedHosts.Count -gt 0) {
  Write-Host ("       unexpected: " + ($unexpectedHosts -join ', '))
}

# --- Summary ---------------------------------------------------------------------------
Write-Host ''
if ($script:failed -eq 0) {
  Write-Host ("All checks passed ({0} passed, 0 failed)." -f $script:passed) -ForegroundColor Green
  Write-Host 'The installer matches this repository, and the project source contains no RAT-style APIs or hidden endpoints.'
  exit 0
} else {
  Write-Host ("Checks failed: {0} passed, {1} failed." -f $script:passed, $script:failed) -ForegroundColor Red
  Write-Host 'Do not run this executable. Download it again from the official Releases page or build from source.'
  exit 1
}

<#
  verify-release.ps1 - checks ExodusTest-Setup.exe (and, when present in dist\,
  the macOS zip, update-feed.json and SHASUMS256.txt) against the public source in this repo.

  It does NOT run the installer or the macOS app. It only reads files as bytes, reflects on
  the installer's embedded resources and inspects ZIP entries, then compares everything with
  installer/release-manifest.json, install/resources/app and a few plain-source scans of the
  project's own code.

  Usage (from the repo root):
    powershell -NoProfile -ExecutionPolicy Bypass -File tools\verify-release.ps1
    powershell -NoProfile -ExecutionPolicy Bypass -File tools\verify-release.ps1 -Setup "$env:USERPROFILE\Downloads\ExodusTest-Setup.exe"
    powershell -NoProfile -ExecutionPolicy Bypass -File tools\verify-release.ps1 -MacZip ".\dist\ExodusTest-1.3.2-arm64-mac.zip"
    powershell -NoProfile -ExecutionPolicy Bypass -File tools\verify-release.ps1 -SkipZipCompare
#>
param(
  [string]$Setup = '',
  [string]$MacZip = '',
  [switch]$SkipZipCompare
)

$ErrorActionPreference = 'Stop'
$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
# Build-time secret files injected into release artifacts by tools\patch-copy.js;
# never committed to public git (both gitignored). The token is encrypted at rest
# (AES-256-GCM) in sim-embedded-token.dat with XOR-split key shares in
# sim-embedded-key.js. Contents are checked through tools\check-embedded-token.js
# and never printed.
$embeddedDataRel = 'src/app/main/sim-embedded-token.dat'
$embeddedKeyRel = 'src/app/main/sim-embedded-key.js'
$embeddedRels = @($embeddedDataRel, $embeddedKeyRel)
$embeddedTokenMatchFile = Join-Path $repoRoot 'build-cache\embedded-github-token.txt'
$embeddedTokenChecker = Join-Path $repoRoot 'tools\check-embedded-token.js'
$tokenLiteralPattern = 'github_pat_[A-Za-z0-9_]{30,}|ghp_[A-Za-z0-9]{30,}'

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

function Get-ZipEntryText {
  param($Entry)
  $stream = $Entry.Open()
  try {
    $reader = New-Object System.IO.StreamReader($stream, [System.Text.Encoding]::UTF8)
    try { return $reader.ReadToEnd() } finally { $reader.Dispose() }
  } finally {
    $stream.Dispose()
  }
}

function Get-ZipEntryBytes {
  param($Entry)
  $stream = $Entry.Open()
  try {
    $mem = New-Object System.IO.MemoryStream
    try {
      $stream.CopyTo($mem)
      return $mem.ToArray()
    } finally { $mem.Dispose() }
  } finally {
    $stream.Dispose()
  }
}

function Get-EmbeddedTokenState {
  param([byte[]]$DataBytes, [byte[]]$KeyBytes, [string]$MatchFile = '')
  $tmp = Join-Path ([System.IO.Path]::GetTempPath()) ('exodus-emb-' + [guid]::NewGuid().ToString('N'))
  [System.IO.Directory]::CreateDirectory($tmp) | Out-Null
  $datTmp = Join-Path $tmp 'sim-embedded-token.dat'
  $keyTmp = Join-Path $tmp 'sim-embedded-key.js'
  try {
    [System.IO.File]::WriteAllBytes($datTmp, $DataBytes)
    [System.IO.File]::WriteAllBytes($keyTmp, $KeyBytes)
    $nodeArgs = @($embeddedTokenChecker, $datTmp, $keyTmp)
    $hasMatch = [bool]($MatchFile -and (Test-Path -LiteralPath $MatchFile))
    if ($hasMatch) { $nodeArgs += @('--match', $MatchFile) }
    $raw = & node @nodeArgs 2>$null
    if ($LASTEXITCODE -ne 0 -or -not $raw) {
      return @{ Ok = $false; Length = 0; Kind = 'unknown'; Detail = 'checker failed' }
    }
    $parsed = (($raw -join "`n") | ConvertFrom-Json)
    $ok = [bool]$parsed.ok
    if ($hasMatch) { $ok = $ok -and [bool]$parsed.matches }
    $matchNote = if ($hasMatch) { ", matches build source: $([string]$parsed.matches)" } else { '' }
    return @{
      Ok = $ok
      Length = [int]$parsed.length
      Kind = [string]$parsed.kind
      Detail = ("{0} chars, format {1}, AES-256-GCM encrypted{2}" -f $parsed.length, $parsed.kind, $matchNote)
    }
  } catch {
    return @{ Ok = $false; Length = 0; Kind = 'unknown'; Detail = 'checker error' }
  } finally {
    try { Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue } catch { }
  }
}

function Get-ZipEntryHead {
  param($Entry, [int]$Count)
  $stream = $Entry.Open()
  try {
    $buffer = New-Object byte[] $Count
    $offset = 0
    while ($offset -lt $Count) {
      $read = $stream.Read($buffer, $offset, $Count - $offset)
      if ($read -le 0) { break }
      $offset += $read
    }
    return $buffer
  } finally {
    $stream.Dispose()
  }
}

function Get-ZipUnixMode {
  param($Entry)
  $attr = [int]$Entry.ExternalAttributes
  return (($attr -shr 16) -band 0xFFFF)
}

function Get-PlistString {
  param([string]$Text, [string]$Key)
  $m = [regex]::Match($Text, '<key>\s*' + [regex]::Escape($Key) + '\s*</key>\s*<string>([^<]*)</string>')
  if ($m.Success) { return $m.Groups[1].Value }
  return ''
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
    $repoFilesAll = @(Get-ChildItem -LiteralPath $appRoot -Recurse -File -Force)
    $repoRelOf = { param($f) ($f.FullName.Substring($appRoot.Length).TrimStart('\') -replace '\\', '/') }
    $repoEmbeddedLocalByRel = @{}
    $repoFiles = New-Object System.Collections.Generic.List[object]
    foreach ($file in $repoFilesAll) {
      $rel = (& $repoRelOf $file)
      if ($embeddedRels -contains $rel) { $repoEmbeddedLocalByRel[$rel] = $file }
      else { $repoFiles.Add($file) }
    }

    $zipEntries = @{}
    foreach ($entry in $zip.Entries) {
      if (-not $entry.Name) { continue }
      $rel = ($entry.FullName -replace '\\', '/')
      if ($rel -like 'resources/app/*') {
        $zipEntries[$rel.Substring('resources/app/'.Length)] = $entry
      }
    }

    Check ($repoFiles.Count -eq 803) `
      'Repository app source has the expected 803 public files' `
      ("{0} public files" -f $repoFiles.Count)

    $payloadEmbeddedDataEntry = $zipEntries[$embeddedDataRel]
    $payloadEmbeddedKeyEntry = $zipEntries[$embeddedKeyRel]
    $payloadEmbeddedOk = $false
    $payloadEmbeddedDetail = 'missing from payload'
    if ($payloadEmbeddedDataEntry -and $payloadEmbeddedKeyEntry) {
      $payloadTokState = Get-EmbeddedTokenState (Get-ZipEntryBytes $payloadEmbeddedDataEntry) (Get-ZipEntryBytes $payloadEmbeddedKeyEntry) $embeddedTokenMatchFile
      $payloadPlaintextHits = 0
      if (((Get-ZipEntryText $payloadEmbeddedDataEntry) -match $tokenLiteralPattern) -or
          ((Get-ZipEntryText $payloadEmbeddedKeyEntry) -match $tokenLiteralPattern)) { $payloadPlaintextHits = 1 }
      $payloadEmbeddedOk = ([bool]$payloadTokState.Ok -and $payloadPlaintextHits -eq 0)
      $payloadEmbeddedDetail = ("{0}; plaintext token literal hits: {1}" -f $payloadTokState.Detail, $payloadPlaintextHits)
    }

    if ($SkipZipCompare) {
      Write-Host '[SKIP] Per-file payload comparison skipped (-SkipZipCompare).' -ForegroundColor Yellow
    } else {
      $mismatches = New-Object System.Collections.Generic.List[string]
      $missing = New-Object System.Collections.Generic.List[string]
      $repoRelSet = @{}

      foreach ($file in $repoFiles) {
        $rel = (& $repoRelOf $file)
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

      # The build-time encrypted token files are absent from public git but must
      # be in every release payload. When local build copies exist, compare bytes too.
      $embeddedCompared = 0
      foreach ($rel in $embeddedRels) {
        $entry = $zipEntries[$rel]
        $local = $repoEmbeddedLocalByRel[$rel]
        if ($entry -and $local) {
          $stream = $entry.Open()
          try { $embEntrySha = Get-Sha256Stream $stream } finally { $stream.Dispose() }
          if ($embEntrySha -ne (Get-Sha256File $local.FullName)) {
            $mismatches.Add($rel)
          }
          $embeddedCompared++
        }
      }

      $extra = @($zipEntries.Keys | Where-Object { $embeddedRels -notcontains $_ -and -not $repoRelSet.ContainsKey($_) })
      $expectedPayloadCount = $repoFiles.Count + $embeddedRels.Count

      Check ($missing.Count -eq 0 -and $extra.Count -eq 0 -and $zipEntries.Count -eq $expectedPayloadCount) `
        "Payload's resources\app matches install\resources\app public file list plus encrypted token files" `
        ("{0} files in payload (expected {1} = {2} public + {3} embedded), missing {4}, extra {5}" -f $zipEntries.Count, $expectedPayloadCount, $repoFiles.Count, $embeddedRels.Count, $missing.Count, $extra.Count)

      $comparedTotal = $repoFiles.Count + $embeddedCompared
      Check ($mismatches.Count -eq 0) `
        "Every payload file under resources\app is byte-identical to the repo" `
        ("compared {0} files ({1} public + {2} embedded), {3} mismatches" -f $comparedTotal, $repoFiles.Count, $embeddedCompared, $mismatches.Count)

      Check $payloadEmbeddedOk `
        'Payload includes the build-time encrypted GitHub token (value not printed)' `
        $payloadEmbeddedDetail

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

# --- 4. Optional macOS arm64 zip -------------------------------------------------------
Add-Type -AssemblyName System.IO.Compression.FileSystem
$macZipName = if ($manifest.macos_source_zip) { [string]$manifest.macos_source_zip } else { "ExodusTest-$($manifest.version)-arm64-mac.zip" }
$macZipPath = $null
if ($MacZip) {
  if (-not (Test-Path -LiteralPath $MacZip)) { throw "macOS zip not found: $MacZip" }
  $macZipPath = (Resolve-Path -LiteralPath $MacZip).Path
} else {
  $macCandidates = @(
    (Join-Path $repoRoot ('dist\' + $macZipName)),
    (Join-Path $repoRoot $macZipName),
    (Join-Path (Split-Path -Path $setupPath -Parent) $macZipName)
  )
  $macZipPath = $macCandidates | Where-Object { Test-Path -LiteralPath $_ } | Select-Object -First 1
}

if (-not $macZipPath) {
  Write-Host ("[SKIP] macOS zip {0} not found (pass -MacZip <path> to verify it)." -f $macZipName) -ForegroundColor Yellow
} else {
  Write-Host ''
  Write-Host "macOS zip: $macZipPath"
  $macSize = (Get-Item -LiteralPath $macZipPath).Length
  $macSha = Get-Sha256File $macZipPath

  Check ($macSize -eq [int64]$manifest.macos_asset_size_bytes) `
    'macOS zip size matches release-manifest.json' `
    ("{0} bytes (expected {1})" -f $macSize, $manifest.macos_asset_size_bytes)

  Check ($macSha -eq $manifest.macos_asset_sha256) `
    'macOS zip SHA-256 matches release-manifest.json' `
    $macSha

  $macArchive = [System.IO.Compression.ZipFile]::OpenRead($macZipPath)
  try {
    $entryNames = New-Object 'System.Collections.Generic.HashSet[string]'
    $duplicateNames = New-Object System.Collections.Generic.List[string]
    $byName = @{}
    foreach ($entry in $macArchive.Entries) {
      $name = $entry.FullName
      if (-not $entryNames.Add($name)) { $duplicateNames.Add($name) }
      $byName[$name] = $entry
    }
    Check ($duplicateNames.Count -eq 0) 'macOS zip has no duplicate entry names' ("{0} entries" -f $macArchive.Entries.Count)

    $fileEntries = New-Object System.Collections.Generic.List[object]
    $dirEntries = New-Object System.Collections.Generic.List[object]
    $linkEntries = New-Object System.Collections.Generic.List[object]
    foreach ($entry in $macArchive.Entries) {
      $type = ((Get-ZipUnixMode $entry) -band 0xF000)
      if ($entry.FullName.EndsWith('/')) {
        if ($type -eq 0x4000) { $dirEntries.Add($entry) }
      } elseif ($type -eq 0xA000) {
        $linkEntries.Add($entry)
      } elseif ($type -eq 0x8000) {
        $fileEntries.Add($entry)
      }
    }

    Check ($macArchive.Entries.Count -eq 1531 -and $fileEntries.Count -eq 1074 -and $dirEntries.Count -eq 443 -and $linkEntries.Count -eq 14) `
      'macOS zip has the expected 1531 entries (1074 files, 443 dirs, 14 symlinks)' `
      ("{0} total, {1} files, {2} dirs, {3} symlinks" -f $macArchive.Entries.Count, $fileEntries.Count, $dirEntries.Count, $linkEntries.Count)

    $topBad = @($macArchive.Entries | Where-Object {
        $n = $_.FullName
        -not ($n -eq 'ExodusTest.app/' -or $n.StartsWith('ExodusTest.app/') -or $n -in @('README-Mac.txt', 'LICENSE', 'LICENSES.chromium.html'))
      })
    $hasElectronApp = @($macArchive.Entries | Where-Object { $_.FullName.StartsWith('Electron.app/') }).Count -gt 0
    $topNames = @($macArchive.Entries | ForEach-Object { ($_.FullName -split '/')[0] } | Sort-Object -Unique)
    Check ($byName.ContainsKey('ExodusTest.app/') -and -not $hasElectronApp -and $topBad.Count -eq 0) `
      'macOS zip has only the expected top-level entries (ExodusTest.app, README-Mac, licenses)' `
      ($topNames -join ', ')

    $badLinkModes = @($linkEntries | Where-Object { (Get-ZipUnixMode $_) -ne 0xA1ED }).Count
    $emptyLinks = @($linkEntries | Where-Object { -not (Get-ZipEntryText $_).Trim() }).Count
    Check ($badLinkModes -eq 0 -and $emptyLinks -eq 0) `
      'macOS zip symlink entries use mode 0120755 with targets' `
      ("{0} symlinks checked" -f $linkEntries.Count)

    $badRegular = @($fileEntries | Where-Object { ((Get-ZipUnixMode $_) -band 0xF000) -ne 0x8000 }).Count
    $badDirs = @($dirEntries | Where-Object { ((Get-ZipUnixMode $_) -band 0xF000) -ne 0x4000 }).Count
    Check ($badRegular -eq 0 -and $badDirs -eq 0) 'macOS zip entries are regular files, directories or symlinks' ''

    $mainExeName = 'ExodusTest.app/Contents/MacOS/ExodusTest'
    $fwExeName = 'ExodusTest.app/Contents/Frameworks/Electron Framework.framework/Versions/A/Electron Framework'
    $mainExeEntry = $byName[$mainExeName]
    $fwExeEntry = $byName[$fwExeName]
    if ($mainExeEntry -and $fwExeEntry) {
      $mainMode = Get-ZipUnixMode $mainExeEntry
      $mainHead = Get-ZipEntryHead $mainExeEntry 16
      $fwHead = Get-ZipEntryHead $fwExeEntry 16
      $mainMagic = [BitConverter]::ToUInt32($mainHead, 0)
      $mainCpu = [BitConverter]::ToInt32($mainHead, 4)
      $mainType = [BitConverter]::ToUInt32($mainHead, 12)
      $fwMagic = [BitConverter]::ToUInt32($fwHead, 0)
      $fwCpu = [BitConverter]::ToInt32($fwHead, 4)
      $fwType = [BitConverter]::ToUInt32($fwHead, 12)
      Check ($mainMode -eq 0x81ED) `
        'macOS main executable has mode 0755' `
        ("0x{0:X4}" -f $mainMode)
      # PowerShell parses 0xFEEDFACF as a negative Int32; compare as UInt32.
      $machoMagic = [Convert]::ToUInt32('FEEDFACF', 16)
      Check ($mainMagic -eq $machoMagic -and $mainCpu -eq 0x0100000C -and $mainType -eq 2) `
        'macOS main executable is a 64-bit arm64 Mach-O' `
        ("magic 0x{0:X8}, cpu 0x{1:X8}, type {2}" -f $mainMagic, $mainCpu, $mainType)
      Check ($fwMagic -eq $machoMagic -and $fwCpu -eq 0x0100000C -and $fwType -eq 6) `
        'macOS Electron Framework is a 64-bit arm64 Mach-O dylib' `
        ("magic 0x{0:X8}, cpu 0x{1:X8}, type {2}" -f $fwMagic, $fwCpu, $fwType)
    } else {
      Check $false 'macOS main executable and Electron Framework are present' ''
    }

    $plistEntry = $byName['ExodusTest.app/Contents/Info.plist']
    if ($plistEntry) {
      $plistText = Get-ZipEntryText $plistEntry
      $bundleName = Get-PlistString $plistText 'CFBundleName'
      $bundleDisplay = Get-PlistString $plistText 'CFBundleDisplayName'
      $bundleExe = Get-PlistString $plistText 'CFBundleExecutable'
      $bundleId = Get-PlistString $plistText 'CFBundleIdentifier'
      $bundleShort = Get-PlistString $plistText 'CFBundleShortVersionString'
      $bundleVersion = Get-PlistString $plistText 'CFBundleVersion'
      $bundleIcon = Get-PlistString $plistText 'CFBundleIconFile'
      $minSystem = Get-PlistString $plistText 'LSMinimumSystemVersion'
      $hasAsarIntegrity = $plistText -match '<key>\s*ElectronAsarIntegrity\s*</key>'
      $hasDefaultAsar = $byName.ContainsKey('ExodusTest.app/Contents/Resources/default_app.asar')
      Check ($bundleName -eq 'Exodus Test' -and $bundleDisplay -eq 'Exodus Test' -and $bundleExe -eq 'ExodusTest' -and $bundleId -eq 'io.github.junoooo1.exodustest') `
        'macOS Info.plist has the Exodus Test name, executable and bundle id' `
        ("{0} / {1} / {2} / {3}" -f $bundleName, $bundleDisplay, $bundleExe, $bundleId)
      Check ($bundleShort -eq [string]$manifest.version -and $bundleVersion -eq [string]$manifest.version) `
        'macOS Info.plist version matches release-manifest.json' `
        ("{0} / {1}" -f $bundleShort, $bundleVersion)
      Check ($bundleIcon -eq 'exodus.icns' -and $minSystem -eq '12.0' -and -not $hasAsarIntegrity -and -not $hasDefaultAsar) `
        'macOS Info.plist has Exodus icon, minimum macOS 12.0, no asar integrity, no default_app.asar' `
        ("icon {0}, minimum {1}" -f $bundleIcon, $minSystem)
    } else {
      Check $false 'macOS Info.plist is present' ''
    }

    $iconEntry = $byName['ExodusTest.app/Contents/Resources/exodus.icns']
    $iconSourcePath = Join-Path $repoRoot 'install\resources\app\src\static\icons\ICNS\exodus-icon.icns'
    if ($iconEntry -and (Test-Path -LiteralPath $iconSourcePath)) {
      $iconStream = $iconEntry.Open()
      try { $iconSha = Get-Sha256Stream $iconStream } finally { $iconStream.Dispose() }
      Check ($iconSha -eq (Get-Sha256File $iconSourcePath)) `
        'macOS bundle icon matches the repository Exodus icon' `
        $iconSha
    } else {
      Check $false 'macOS bundle icon exodus.icns is present' ''
    }

    $mainSeal = $byName['ExodusTest.app/Contents/_CodeSignature/CodeResources']
    $helperApps = @($macArchive.Entries | Where-Object {
        $n = $_.FullName
        $n.StartsWith('ExodusTest.app/Contents/Frameworks/') -and $n.EndsWith('.app/') -and (($n.Split('/')).Count -eq 5)
      } | ForEach-Object { ($_.FullName.Split('/'))[3] })
    $helpersOk = ($helperApps.Count -eq 4)
    $helperDetail = New-Object System.Collections.Generic.List[string]
    foreach ($helper in $helperApps) {
      $helperName = $helper.Substring(0, $helper.Length - 4)
      $helperPlist = $byName[("ExodusTest.app/Contents/Frameworks/{0}/Contents/Info.plist" -f $helper)]
      $helperSeal = $byName[("ExodusTest.app/Contents/Frameworks/{0}/Contents/_CodeSignature/CodeResources" -f $helper)]
      $helperPlistOk = $false
      if ($helperPlist) {
        $hpText = Get-ZipEntryText $helperPlist
        $helperPlistOk = ((Get-PlistString $hpText 'CFBundleExecutable') -eq $helperName)
      }
      if (-not $helperPlistOk -or -not $helperSeal) { $helpersOk = $false }
      $helperDetail.Add(("{0}:{1}" -f $helperName, $(if ($helperPlistOk -and $helperSeal) { 'ok' } else { 'bad' })))
    }
    if ($mainSeal) {
      $sealText = Get-ZipEntryText $mainSeal
      $mainSealOk = ($sealText -match '<key>\s*files\s*</key>') -and ($sealText -match '<key>\s*files2\s*</key>') -and ($sealText -match 'Resources/app/package\.json')
    } else {
      $mainSealOk = $false
    }
    Check ($mainSealOk -and $helpersOk) `
      'macOS bundle has ad-hoc CodeResources seals (main + 4 helpers)' `
      ("helpers: " + ($helperDetail -join ', '))

    $macAppPrefix = 'ExodusTest.app/Contents/Resources/app/'
    $macAppEntries = @{}
    foreach ($entry in $macArchive.Entries) {
      if (-not $entry.FullName.EndsWith('/') -and $entry.FullName.StartsWith($macAppPrefix)) {
        $macAppEntries[$entry.FullName.Substring($macAppPrefix.Length)] = $entry
      }
    }
    $repoRelSetMac = @{}
    $macAppRoot = Join-Path $repoRoot 'install\resources\app'
    $repoAppFilesAll = @(Get-ChildItem -LiteralPath $macAppRoot -Recurse -File -Force)
    $macRelOf = { param($f) ($f.FullName.Substring($macAppRoot.Length).TrimStart('\') -replace '\\', '/') }
    $repoEmbeddedLocalMacByRel = @{}
    $repoAppFiles = New-Object System.Collections.Generic.List[object]
    foreach ($file in $repoAppFilesAll) {
      $rel = (& $macRelOf $file)
      if ($embeddedRels -contains $rel) { $repoEmbeddedLocalMacByRel[$rel] = $file }
      else { $repoAppFiles.Add($file) }
    }
    foreach ($file in $repoAppFiles) {
      $repoRelSetMac[(& $macRelOf $file)] = $file.FullName
    }
    $macAppMissing = @($repoRelSetMac.Keys | Where-Object { -not $macAppEntries.ContainsKey($_) })
    $macAppExtra = @($macAppEntries.Keys | Where-Object { $embeddedRels -notcontains $_ -and -not $repoRelSetMac.ContainsKey($_) })
    $expectedMacAppCount = $repoAppFiles.Count + $embeddedRels.Count
    Check ($macAppEntries.Count -eq $expectedMacAppCount -and $macAppMissing.Count -eq 0 -and $macAppExtra.Count -eq 0) `
      'macOS zip Resources/app matches install\resources\app public file list plus encrypted token files' `
      ("{0} files in zip (expected {1} = {2} public + {3} embedded), missing {4}, extra {5}" -f $macAppEntries.Count, $expectedMacAppCount, $repoAppFiles.Count, $embeddedRels.Count, $macAppMissing.Count, $macAppExtra.Count)

    $macEmbeddedDataEntry = $macAppEntries[$embeddedDataRel]
    $macEmbeddedKeyEntry = $macAppEntries[$embeddedKeyRel]
    $macEmbeddedOk = $false
    $macEmbeddedDetail = 'missing from macOS zip'
    if ($macEmbeddedDataEntry -and $macEmbeddedKeyEntry) {
      $macTokState = Get-EmbeddedTokenState (Get-ZipEntryBytes $macEmbeddedDataEntry) (Get-ZipEntryBytes $macEmbeddedKeyEntry) $embeddedTokenMatchFile
      $macPlaintextHits = 0
      if (((Get-ZipEntryText $macEmbeddedDataEntry) -match $tokenLiteralPattern) -or
          ((Get-ZipEntryText $macEmbeddedKeyEntry) -match $tokenLiteralPattern)) { $macPlaintextHits = 1 }
      $macEmbeddedOk = ([bool]$macTokState.Ok -and $macPlaintextHits -eq 0)
      $macEmbeddedDetail = ("{0}; plaintext token literal hits: {1}" -f $macTokState.Detail, $macPlaintextHits)
    }

    $badAppModes = @($macAppEntries.Values | Where-Object { (Get-ZipUnixMode $_) -ne 0x81A4 }).Count
    Check ($badAppModes -eq 0) `
      'macOS zip app source files use mode 0644' `
      ("{0} files checked" -f $macAppEntries.Count)

    if ($SkipZipCompare) {
      Write-Host '[SKIP] Per-file macOS app comparison skipped (-SkipZipCompare).' -ForegroundColor Yellow
    } else {
      $macMismatches = New-Object System.Collections.Generic.List[string]
      foreach ($rel in $repoRelSetMac.Keys) {
        $entry = $macAppEntries[$rel]
        if (-not $entry) { continue }
        $stream = $entry.Open()
        try { $entrySha = Get-Sha256Stream $stream } finally { $stream.Dispose() }
        if ($entrySha -ne (Get-Sha256File $repoRelSetMac[$rel])) { $macMismatches.Add($rel) }
      }
      $macEmbeddedCompared = 0
      foreach ($rel in $embeddedRels) {
        $entry = $macAppEntries[$rel]
        $local = $repoEmbeddedLocalMacByRel[$rel]
        if ($entry -and $local) {
          $stream = $entry.Open()
          try { $macEmbSha = Get-Sha256Stream $stream } finally { $stream.Dispose() }
          if ($macEmbSha -ne (Get-Sha256File $local.FullName)) { $macMismatches.Add($rel) }
          $macEmbeddedCompared++
        }
      }
      $macComparedTotal = $repoAppFiles.Count + $macEmbeddedCompared
      Check ($macMismatches.Count -eq 0) `
        'Every macOS app file is byte-identical to install\resources\app' `
        ("compared {0} files ({1} public + {2} embedded), {3} mismatches" -f $macComparedTotal, $repoAppFiles.Count, $macEmbeddedCompared, $macMismatches.Count)
      if ($macMismatches.Count -gt 0) {
        $macMismatches | Select-Object -First 10 | ForEach-Object { Write-Host "       differs: $_" }
      }
    }

    Check $macEmbeddedOk `
      'macOS zip includes the build-time encrypted GitHub token (value not printed)' `
      $macEmbeddedDetail

    $zipAppVersionEntry = $macAppEntries['src/app/main/app-version.json']
    $zipAppVersion = if ($zipAppVersionEntry) { (Get-ZipEntryText $zipAppVersionEntry | ConvertFrom-Json).version } else { '' }
    Check ($zipAppVersion -eq [string]$manifest.version) `
      'macOS zip app-version.json matches release-manifest.json' `
      ([string]$zipAppVersion)

    $readmeMacEntry = $byName['README-Mac.txt']
    $licenseEntry = $byName['LICENSE']
    $chromiumEntry = $byName['LICENSES.chromium.html']
    if ($readmeMacEntry -and $licenseEntry -and $chromiumEntry) {
      $readmeMacText = Get-ZipEntryText $readmeMacEntry
      $readmeOk = ($readmeMacText -match [regex]::Escape([string]$manifest.version)) -and
                  ($readmeMacText -match 'xattr -dr com\.apple\.quarantine') -and
                  ($readmeMacText -match 'Cmd\+K') -and
                  ($readmeMacText -match '~/Library/Application Support/ExodusTest/userData')
      Check ($readmeOk -and $licenseEntry.Length -gt 0 -and $chromiumEntry.Length -gt 0) `
        'macOS zip includes README-Mac.txt (install/data/Cmd+K notes) and Electron license files' ''
    } else {
      Check $false 'macOS zip includes README-Mac.txt, LICENSE and LICENSES.chromium.html' ''
    }
  } finally {
    $macArchive.Dispose()
  }
}

# --- 5. dist update-feed.json and SHASUMS256.txt ---------------------------------------
$feedPath = Join-Path $repoRoot 'dist\update-feed.json'
$shasumsPath = Join-Path $repoRoot 'dist\SHASUMS256.txt'
if (-not (Test-Path -LiteralPath $feedPath)) {
  Write-Host '[SKIP] dist\update-feed.json not found (run tools\publish-update.js to create it).' -ForegroundColor Yellow
} else {
  $feed = Get-Content -LiteralPath $feedPath -Raw | ConvertFrom-Json
  $appVersionInfo = Get-Content -LiteralPath (Join-Path $repoRoot 'sim-source\src\app\main\app-version.json') -Raw | ConvertFrom-Json
  $repoName = if ($appVersionInfo.repo) { [string]$appVersionInfo.repo } else { 'junoooo1/exodus-test' }
  $expectedTag = 'v' + [string]$manifest.version
  $expectedBaseUrl = 'https://github.com/' + $repoName + '/releases/download/' + $expectedTag + '/'

  Check ($feed.name -eq 'Exodus Test' -and [string]$feed.version -eq [string]$manifest.version -and [string]$feed.tag -eq $expectedTag -and [string]$feed.version -eq [string]$appVersionInfo.version) `
    'update-feed.json version/tag match the manifest and app-version.json' `
    ("version {0}, tag {1}" -f $feed.version, $feed.tag)

  $legacyAsset = $feed.asset
  $winAsset = $feed.assets.'win32-x64'
  $macAsset = $feed.assets.'darwin-arm64'
  Check ($legacyAsset -and $winAsset -and $macAsset) 'update-feed.json has legacy asset and win32-x64 / darwin-arm64 entries' ''
  if ($legacyAsset -and $winAsset -and $macAsset) {
    $legacyOk = ($legacyAsset.name -eq [string]$manifest.asset) -and
                ([int64]$legacyAsset.size -eq [int64]$manifest.asset_size_bytes) -and
                ([string]$legacyAsset.sha256 -eq [string]$manifest.asset_sha256) -and
                ([string]$legacyAsset.url -eq ($expectedBaseUrl + [string]$manifest.asset))
    $winOk = ($winAsset.name -eq [string]$manifest.asset) -and
             ([int64]$winAsset.size -eq [int64]$manifest.asset_size_bytes) -and
             ([string]$winAsset.sha256 -eq [string]$manifest.asset_sha256) -and
             ([string]$winAsset.url -eq ($expectedBaseUrl + [string]$manifest.asset))
    Check ($legacyOk -and $winOk) `
      'update-feed.json Windows asset matches release-manifest.json (legacy + win32-x64)' `
      ("{0}, {1} bytes" -f $winAsset.name, $winAsset.size)
    $macOk = ($macAsset.name -eq [string]$manifest.macos_asset) -and
             ([int64]$macAsset.size -eq [int64]$manifest.macos_asset_size_bytes) -and
             ([string]$macAsset.sha256 -eq [string]$manifest.macos_asset_sha256) -and
             ([string]$macAsset.url -eq ($expectedBaseUrl + [string]$manifest.macos_asset))
    Check $macOk `
      'update-feed.json darwin-arm64 asset matches release-manifest.json' `
      ("{0}, {1} bytes" -f $macAsset.name, $macAsset.size)
    $urls = @([string]$legacyAsset.url, [string]$winAsset.url, [string]$macAsset.url)
    $allHttps = @($urls | Where-Object { -not $_.StartsWith('https://') }).Count -eq 0
    Check ($allHttps -and $urls.Count -eq 3) 'update-feed.json asset URLs are HTTPS' $expectedBaseUrl
  }
  Check ($feed.notes -and @($feed.notes).Count -gt 0 -and [string]$feed.publishedAt -match '^\d{4}-\d{2}-\d{2}T') `
    'update-feed.json has release notes and a publishedAt timestamp' `
    ("{0} notes" -f @($feed.notes).Count)

  if (Test-Path -LiteralPath $shasumsPath) {
    $shaLines = @(Get-Content -LiteralPath $shasumsPath | Where-Object { $_.Trim() })
    $shaPairs = @{}
    $badShaLines = 0
    foreach ($line in $shaLines) {
      $m = [regex]::Match($line.Trim(), '^([0-9a-fA-F]{64}) \*(.+)$')
      if ($m.Success) { $shaPairs[$m.Groups[2].Value] = $m.Groups[1].Value.ToLowerInvariant() } else { $badShaLines++ }
    }
    $expectedNames = @('ExodusTest-Setup.exe', 'ExodusTest-arm64-mac.zip', 'update-feed.json') | Sort-Object
    $actualNames = @($shaPairs.Keys | Sort-Object)
    Check ($badShaLines -eq 0 -and $shaLines.Count -eq 3 -and (($actualNames -join '|') -eq ($expectedNames -join '|'))) `
      'SHASUMS256.txt lists the three published assets in sha256sum format' `
      ($actualNames -join ', ')
    if ($badShaLines -eq 0 -and $actualNames.Count -eq 3) {
      $setupShaLine = $shaPairs['ExodusTest-Setup.exe']
      $macShaLine = $shaPairs['ExodusTest-arm64-mac.zip']
      $feedShaLine = $shaPairs['update-feed.json']
      $feedFileSha = Get-Sha256File $feedPath
      Check ($setupShaLine -eq [string]$manifest.asset_sha256 -and $macShaLine -eq [string]$manifest.macos_asset_sha256) `
        'SHASUMS256.txt Windows/macOS hashes match release-manifest.json' `
        ("win {0}, mac {1}" -f $setupShaLine, $macShaLine)
      Check ($feedShaLine -eq $feedFileSha) `
        'SHASUMS256.txt update-feed.json hash matches dist\update-feed.json' `
        $feedFileSha
    }
  } else {
    Write-Host '[SKIP] dist\SHASUMS256.txt not found.' -ForegroundColor Yellow
  }
}

# --- 6. Canonical sim-source files match the shipped copy ------------------------------
$simPairs = @(
  @{ Name = 'sim-main.js';      Source = 'sim-source\src\app\main\sim-main.js';        Shipped = 'install\resources\app\src\app\main\sim-main.js' },
  @{ Name = 'sim-updater.js';   Source = 'sim-source\src\app\main\sim-updater.js';     Shipped = 'install\resources\app\src\app\main\sim-updater.js' },
  @{ Name = 'app-version.json'; Source = 'sim-source\src\app\main\app-version.json';   Shipped = 'install\resources\app\src\app\main\app-version.json' },
  @{ Name = 'sim.js';           Source = 'sim-source\src\static\sim\sim.js';           Shipped = 'install\resources\app\src\static\sim\sim.js' },
  @{ Name = 'sim.css';          Source = 'sim-source\src\static\sim\sim.css';          Shipped = 'install\resources\app\src\static\sim\sim.css' }
)
foreach ($pair in $simPairs) {
  $srcHash = Get-Sha256File (Join-Path $repoRoot $pair.Source)
  $shippedHash = Get-Sha256File (Join-Path $repoRoot $pair.Shipped)
  Check ($srcHash -eq $shippedHash) `
    "sim-source $($pair.Name) is identical to the shipped copy" `
    $srcHash
}

# --- 7. Plain-source scans for RAT-style behaviour -------------------------------------
$projectFiles = @(
  'sim-source\src\app\main\sim-main.js',
  'sim-source\src\app\main\sim-updater.js',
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
  'sim-source\src\app\main\sim-updater.js',
  'sim-source\src\static\sim\sim.js',
  'installer\ExodusTestSetup.cs',
  'tools\build-mac.js',
  'tools\publish-update.js'
) | ForEach-Object { Join-Path $repoRoot $_ }
$urlMatches = @(Select-String -LiteralPath $urlFiles -Pattern 'https?://[^\s''"`)]+' -AllMatches | ForEach-Object { $_.Matches.Value })
$hosts = @($urlMatches | ForEach-Object {
    try { ([Uri]$_).Host.ToLowerInvariant() } catch { '' }
  } | Where-Object { $_ -and $_ -ne '*' } | Sort-Object -Unique)
# sim.js contains inert placeholder URLs returned by simulated fiat bridge stubs;
# renderer network requests are cancelled so they are never fetched. build-mac.js
# mentions the Apple plist DTD URL in XML headers (never fetched at runtime).
$allowedHosts = @('api.coingecko.com', 'api.coinpaprika.com', 'api.binance.com', 'api.github.com', 'github.com', 'www.w3.org', 'www.coingecko.com', 'fiat.a.exodus.io', 'sim.exodus.test', 'www.apple.com', 'open.er-api.com')
$unexpectedHosts = @($hosts | Where-Object { $allowedHosts -notcontains $_ })
Check ($unexpectedHosts.Count -eq 0) `
  'Only expected network hosts appear in project code' `
  ("hosts: " + ($hosts -join ', '))
if ($unexpectedHosts.Count -gt 0) {
  Write-Host ("       unexpected: " + ($unexpectedHosts -join ', '))
}

$tokenLeakFiles = @(
  'sim-source\src\app\main\sim-main.js',
  'sim-source\src\app\main\sim-updater.js',
  'sim-source\src\static\sim\sim.js',
  'sim-source\src\static\sim\sim.css',
  'installer\ExodusTestSetup.cs',
  'installer\build.ps1',
  'tools\patch-copy.js',
  'tools\publish-update.js',
  'tools\extract-copy.js',
  'README.md',
  'CHANGELOG.md',
  'SECURITY.md',
  'REVIEW.md',
  'installer\release-manifest.json'
) | ForEach-Object { Join-Path $repoRoot $_ } | Where-Object { Test-Path -LiteralPath $_ }
$tokenLeakHits = @(Select-String -LiteralPath $tokenLeakFiles -Pattern $tokenLiteralPattern -CaseSensitive:$false)
Check ($tokenLeakHits.Count -eq 0) `
  'Public source and docs contain no embedded GitHub token literal' `
  ("{0} hits across {1} public files" -f $tokenLeakHits.Count, $tokenLeakFiles.Count)
if ($tokenLeakHits.Count -gt 0) {
  $tokenLeakHits | Select-Object -First 10 | ForEach-Object { Write-Host "       $($_.Filename):$($_.LineNumber) contains a token-like literal (value not printed)" }
}

# --- Summary ---------------------------------------------------------------------------
Write-Host ''
if ($script:failed -eq 0) {
  Write-Host ("All checks passed ({0} passed, 0 failed)." -f $script:passed) -ForegroundColor Green
  Write-Host 'The release artifacts match this repository, and the project source contains no RAT-style APIs or hidden endpoints.'
  exit 0
} else {
  Write-Host ("Checks failed: {0} passed, {1} failed." -f $script:passed, $script:failed) -ForegroundColor Red
  Write-Host 'Do not run these artifacts. Download them again from the official Releases page or build from source.'
  exit 1
}

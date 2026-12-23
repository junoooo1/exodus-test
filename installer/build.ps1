param(
  [string]$OutFile = (Join-Path $PSScriptRoot '..\dist\ExodusTest-Setup.exe'),
  [string]$PayloadZip = '',
  [switch]$RebuildPayload
)

$ErrorActionPreference = 'Stop'
$root = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$installDir = Join-Path $root 'install'
$appExe = Join-Path $installDir 'ExodusTest.exe'
$entry = Join-Path $PSScriptRoot 'ExodusTestSetup.cs'

if (-not (Test-Path -LiteralPath $appExe)) {
  throw "Missing isolated app: $appExe. Build it first with: npm run extract; npm run patch"
}
if (-not (Test-Path -LiteralPath $entry)) {
  throw "Missing installer source: $entry"
}

$cscCandidates = @(
  (Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'),
  (Join-Path $env:WINDIR 'Microsoft.NET\Framework\v4.0.30319\csc.exe')
)
$csc = $cscCandidates | Where-Object { Test-Path -LiteralPath $_ } | Select-Object -First 1
if (-not $csc) { throw 'C# compiler (csc.exe from .NET Framework 4.x) was not found.' }

if (-not $PayloadZip) {
  $PayloadZip = Join-Path $PSScriptRoot '.build\payload.zip'
}
$payloadDir = Split-Path -Parent $PayloadZip
if (-not (Test-Path -LiteralPath $payloadDir)) {
  New-Item -ItemType Directory -Path $payloadDir -Force | Out-Null
}

# Always rebuild payload so releases never ship stale app files.
if ($true) {
  Add-Type -AssemblyName System.IO.Compression.FileSystem
  if (Test-Path -LiteralPath $PayloadZip) { Remove-Item -LiteralPath $PayloadZip -Force }
  Write-Host 'Compressing isolated app into payload.zip (about 20 seconds)...'
  [System.IO.Compression.ZipFile]::CreateFromDirectory(
    $installDir,
    $PayloadZip,
    [System.IO.Compression.CompressionLevel]::Optimal,
    $false
  )
}

$outDir = Split-Path -Parent $OutFile
if (-not (Test-Path -LiteralPath $outDir)) {
  New-Item -ItemType Directory -Path $outDir -Force | Out-Null
}
if (Test-Path -LiteralPath $OutFile) { Remove-Item -LiteralPath $OutFile -Force }

$cscArgs = @(
  '/nologo',
  '/target:winexe',
  '/optimize+',
  '/platform:anycpu',
  "/out:$OutFile",
  '/r:System.dll',
  '/r:System.Core.dll',
  '/r:System.Drawing.dll',
  '/r:System.Windows.Forms.dll',
  '/r:System.IO.Compression.dll',
  '/r:System.IO.Compression.FileSystem.dll',
  '/r:Microsoft.CSharp.dll'
)
$icon = Join-Path $installDir 'app.ico'
if (Test-Path -LiteralPath $icon) { $cscArgs += "/win32icon:$icon" }
$cscArgs += "/resource:$PayloadZip,payload.zip"
$cscArgs += $entry

Write-Host 'Compiling standalone installer...'
& $csc @cscArgs
if ($LASTEXITCODE -ne 0) { throw "csc.exe failed with exit code $LASTEXITCODE" }

$item = Get-Item -LiteralPath $OutFile
$hash = (Get-FileHash -LiteralPath $OutFile -Algorithm SHA256).Hash.ToLowerInvariant()
Write-Host ("Built:  {0}" -f $item.FullName)
Write-Host ("Size:   {0:N2} MB ({1} bytes)" -f ($item.Length / 1MB), $item.Length)
Write-Host ("SHA256: {0}" -f $hash)

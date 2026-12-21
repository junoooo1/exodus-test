param(
  [string]$InstallDir = (Join-Path $PSScriptRoot '..\install'),
  [string]$DataDir = (Join-Path $env:LOCALAPPDATA 'ExodusTest\userData')
)

$ErrorActionPreference = 'Stop'
$exe = Join-Path $InstallDir 'ExodusTest.exe'
if (-not (Test-Path -LiteralPath $exe)) { throw "Missing launcher: $exe" }
if (-not (Test-Path -LiteralPath $DataDir)) { New-Item -ItemType Directory -Path $DataDir -Force | Out-Null }

# --datadir is a whitelisted Exodus argument. It redirects app.getPath('userData').
& $exe "--datadir=$DataDir"

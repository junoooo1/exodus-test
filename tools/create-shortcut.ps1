param(
  [switch]$Remove,
  [string]$InstallDir = (Join-Path $PSScriptRoot '..\install'),
  [string]$DataDir = (Join-Path $env:LOCALAPPDATA 'ExodusTest\userData')
)

$ErrorActionPreference = 'Stop'
$name = 'Exodus Test'
$desktop = [Environment]::GetFolderPath('Desktop')
$link = Join-Path $desktop "$name.lnk"

if ($Remove) {
  if (Test-Path -LiteralPath $link) {
    Remove-Item -LiteralPath $link -Force
    Write-Output "Removed desktop shortcut: $link"
  } else {
    Write-Output "No desktop shortcut found at: $link"
  }
  return
}

$exe = Join-Path $InstallDir 'ExodusTest.exe'
if (-not (Test-Path -LiteralPath $exe)) { throw "Missing launcher: $exe" }
if (-not (Test-Path -LiteralPath $DataDir)) { New-Item -ItemType Directory -Path $DataDir -Force | Out-Null }

$shell = New-Object -ComObject WScript.Shell
$shortcut = $shell.CreateShortcut($link)
$shortcut.TargetPath = $exe
$shortcut.Arguments = '--datadir="' + $DataDir + '"'
$shortcut.WorkingDirectory = (Resolve-Path -LiteralPath $InstallDir).Path
# Use the app's own embedded Exodus icon (same icon as the original Exodus.exe).
$shortcut.IconLocation = "$exe,0"
$shortcut.Description = 'Exodus Test - isolated simulation, no real wallet or network'
$shortcut.Save()

Write-Output "Created desktop shortcut: $link"
Write-Output "Target: $exe"
Write-Output "Arguments: $($shortcut.Arguments)"

param(
  [string]$Output = (Join-Path $env:TEMP 'opencode\exodus-side-by-side.png'),
  [string]$RealDataDir = (Join-Path $env:LOCALAPPDATA 'ExodusCompare\userData'),
  [string]$RealExe = (Join-Path $env:LOCALAPPDATA 'exodus\Exodus.exe'),
  [string]$TestExe = (Join-Path $PSScriptRoot '..\install\ExodusTest.exe')
)

$ErrorActionPreference = 'Stop'

Add-Type -AssemblyName System.Drawing
Add-Type -AssemblyName System.Windows.Forms
Add-Type @'
using System;
using System.Runtime.InteropServices;
public static class WinApi2 {
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
}
'@

function Get-WindowImage([string]$processName) {
  $p = Get-Process -Name $processName -ErrorAction SilentlyContinue |
    Where-Object { $_.MainWindowHandle -ne [IntPtr]::Zero } |
    Select-Object -First 1
  if (-not $p) { throw "No window found for process: $processName" }

  [WinApi2+RECT]$rect = New-Object WinApi2+RECT
  [WinApi2]::ShowWindow($p.MainWindowHandle, 9) | Out-Null
  [WinApi2]::SetForegroundWindow($p.MainWindowHandle) | Out-Null
  Start-Sleep -Milliseconds 900
  [WinApi2]::GetWindowRect($p.MainWindowHandle, [ref]$rect) | Out-Null

  $w = $rect.Right - $rect.Left
  $h = $rect.Bottom - $rect.Top
  $bmp = New-Object System.Drawing.Bitmap($w, $h)
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.CopyFromScreen($rect.Left, $rect.Top, 0, 0, (New-Object System.Drawing.Size($w, $h)))
  $g.Dispose()
  return @{ Image = $bmp; Title = $p.MainWindowTitle; Size = "$w x $h" }
}

if (-not (Test-Path -LiteralPath $RealExe)) { throw "Missing real Exodus exe: $RealExe" }
if (-not (Test-Path -LiteralPath $TestExe)) { throw "Missing test Exodus exe: $TestExe" }
if (-not (Test-Path -LiteralPath $RealDataDir)) { New-Item -ItemType Directory -Path $RealDataDir -Force | Out-Null }

# Launch untouched real Exodus with a separate data directory; original wallet DB is not opened.
$realProc = Start-Process -FilePath $RealExe -ArgumentList @("--datadir=$RealDataDir") -PassThru
Start-Sleep -Seconds 12

# Make sure the test app is running too.
$testProc = Get-Process -Name 'ExodusTest' -ErrorAction SilentlyContinue |
  Where-Object { $_.MainWindowHandle -ne [IntPtr]::Zero } | Select-Object -First 1
if (-not $testProc) {
  $testData = Join-Path $env:LOCALAPPDATA 'ExodusTest\userData'
  if (-not (Test-Path -LiteralPath $testData)) { New-Item -ItemType Directory -Path $testData -Force | Out-Null }
  $testProc = Start-Process -FilePath $TestExe -ArgumentList @("--datadir=$testData") -PassThru
  Start-Sleep -Seconds 12
}

$real = Get-WindowImage 'Exodus'
$test = Get-WindowImage 'ExodusTest'

$pad = 16
$labelH = 34
$w = $real.Image.Width + $test.Image.Width + ($pad * 3)
$h = [Math]::Max($real.Image.Height, $test.Image.Height) + $labelH + ($pad * 2)
$canvas = New-Object System.Drawing.Bitmap($w, $h)
$g = [System.Drawing.Graphics]::FromImage($canvas)
$g.Clear([System.Drawing.Color]::FromArgb(18, 18, 24))
$font = New-Object System.Drawing.Font('Segoe UI', 12, [System.Drawing.FontStyle]::Bold)
$brush = [System.Drawing.Brushes]::White

$g.DrawString('REAL EXODUS (unmodified binary, separate --datadir)', $font, $brush, $pad, $pad / 2)
$g.DrawImage($real.Image, $pad, $labelH)

$x2 = $pad * 2 + $real.Image.Width
$g.DrawString('EXODUS TEST (patched copy, simulation panel)', $font, $brush, $x2, $pad / 2)
$g.DrawImage($test.Image, $x2, $labelH)

$dir = Split-Path $Output -Parent
if (-not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
$canvas.Save($Output, [System.Drawing.Imaging.ImageFormat]::Png)

$g.Dispose(); $canvas.Dispose(); $font.Dispose()
$real.Image.Dispose(); $test.Image.Dispose()

Write-Output "Saved side-by-side: $Output"
Write-Output "Real: $($real.Title) [$($real.Size)]"
Write-Output "Test: $($test.Title) [$($test.Size)]"
Write-Output "Real PID: $($realProc.Id); Test PID: $($testProc.Id)"

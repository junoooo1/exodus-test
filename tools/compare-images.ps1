param(
  [string]$ImagePath = (Join-Path $env:TEMP 'opencode\exodus-side-by-side.png'),
  [string]$LeftOut = (Join-Path $env:TEMP 'opencode\exodus-real.png'),
  [string]$RightOut = (Join-Path $env:TEMP 'opencode\exodus-test.png'),
  [string]$DiffOut = (Join-Path $env:TEMP 'opencode\exodus-diff.png'),
  [int]$Width = 1244,
  [int]$Height = 700,
  [int]$LeftX = 16,
  [int]$RightX = 1292,
  [int]$Y = 34
)

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing

$src = [System.Drawing.Bitmap]::FromFile($ImagePath)
try {
  $left = New-Object System.Drawing.Bitmap($Width, $Height)
  $right = New-Object System.Drawing.Bitmap($Width, $Height)
  $g1 = [System.Drawing.Graphics]::FromImage($left)
  $g2 = [System.Drawing.Graphics]::FromImage($right)
  $g1.DrawImage($src, (New-Object System.Drawing.Rectangle(0, 0, $Width, $Height)), (New-Object System.Drawing.Rectangle($LeftX, $Y, $Width, $Height)), [System.Drawing.GraphicsUnit]::Pixel)
  $g2.DrawImage($src, (New-Object System.Drawing.Rectangle(0, 0, $Width, $Height)), (New-Object System.Drawing.Rectangle($RightX, $Y, $Width, $Height)), [System.Drawing.GraphicsUnit]::Pixel)
  $g1.Dispose(); $g2.Dispose()
  $left.Save($LeftOut, [System.Drawing.Imaging.ImageFormat]::Png)
  $right.Save($RightOut, [System.Drawing.Imaging.ImageFormat]::Png)

  $diff = New-Object System.Drawing.Bitmap($Width, $Height)
  $changed = 0
  $minX = $Width; $minY = $Height; $maxX = 0; $maxY = 0
  for ($y = 0; $y -lt $Height; $y++) {
    for ($x = 0; $x -lt $Width; $x++) {
      $a = $left.GetPixel($x, $y)
      $b = $right.GetPixel($x, $y)
      $d = [Math]::Abs($a.R - $b.R) + [Math]::Abs($a.G - $b.G) + [Math]::Abs($a.B - $b.B)
      if ($d -gt 30) {
        $changed++
        if ($x -lt $minX) { $minX = $x }
        if ($x -gt $maxX) { $maxX = $x }
        if ($y -lt $minY) { $minY = $y }
        if ($y -gt $maxY) { $maxY = $y }
        $diff.SetPixel($x, $y, [System.Drawing.Color]::Red)
      } else {
        $diff.SetPixel($x, $y, [System.Drawing.Color]::FromArgb(30, 30, 36))
      }
    }
  }
  $diff.Save($DiffOut, [System.Drawing.Imaging.ImageFormat]::Png)
  $total = $Width * $Height
  $pct = [Math]::Round(100.0 * $changed / $total, 2)

  Write-Output "Compared: $($src.Width)x$($src.Height) source, crops ${Width}x${Height}"
  Write-Output "Changed pixels: $changed / $total ($pct%)"
  if ($changed -gt 0) { Write-Output "Difference bounds: x=$minX..$maxX y=$minY..$maxY" }
  Write-Output "Left : $LeftOut"
  Write-Output "Right: $RightOut"
  Write-Output "Diff : $DiffOut"

  $left.Dispose(); $right.Dispose(); $diff.Dispose()
} finally {
  $src.Dispose()
}

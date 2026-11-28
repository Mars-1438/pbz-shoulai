<#
    Turns the generated ink-wash sheet (black paper on white) into the panel
    backdrop the mod ships: the white surroundings become fully transparent and
    the black sheet stays opaque, so the torn edges and splatter read as ink over
    the live game instead of a flat rectangle.

    Alpha is derived from luminance: L >= 230 is transparent, L = 0 is opaque,
    with a gamma curve so the paper fibres at the torn edges keep a soft wisp
    instead of a hard cut. RGB is left untouched.

    Usage:
      powershell -NoProfile -ExecutionPolicy Bypass -File scripts\Convert-InkBackground.ps1 `
        -Source <generated.png> -Target assets\panel\panel-bg.png
#>
param(
    [Parameter(Mandatory = $true)][string]$Source,
    [Parameter(Mandatory = $true)][string]$Target,
    [double]$Cutoff = 230,
    [double]$Gamma = 0.8
)

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing

$src = (Resolve-Path -LiteralPath $Source).Path
$targetDir = Split-Path -Parent $Target
if (-not (Test-Path -LiteralPath $targetDir)) {
    New-Item -ItemType Directory -Path $targetDir -Force | Out-Null
}

$image = [System.Drawing.Image]::FromFile($src)
try {
    $w = $image.Width
    $h = $image.Height
    $out = New-Object System.Drawing.Bitmap($w, $h, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
    $rect = New-Object System.Drawing.Rectangle(0, 0, $w, $h)
    $inData = $image.LockBits($rect, [System.Drawing.Imaging.ImageLockMode]::ReadOnly,
        [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
    $outData = $out.LockBits($rect, [System.Drawing.Imaging.ImageLockMode]::WriteOnly,
        [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
    try {
        $bytes = $inData.Stride * $h
        $buffer = New-Object byte[] $bytes
        [System.Runtime.InteropServices.Marshal]::Copy($inData.Scan0, $buffer, 0, $bytes)

        # BGRA in memory. Luminance is the perceptual weighting, rounded once.
        for ($y = 0; $y -lt $h; $y++) {
            $row = $y * $inData.Stride
            for ($x = 0; $x -lt $w; $x++) {
                $i = $row + $x * 4
                $b = [int]$buffer[$i]
                $g = [int]$buffer[$i + 1]
                $r = [int]$buffer[$i + 2]
                $lum = 0.114 * $b + 0.587 * $g + 0.299 * $r
                if ($lum -ge $Cutoff) {
                    $a = 0
                } else {
                    $a = [int][Math]::Round([Math]::Pow(1.0 - $lum / $Cutoff, $Gamma) * 255.0)
                    if ($a -gt 255) { $a = 255 }
                }
                $buffer[$i + 3] = [byte]$a
            }
        }
        [System.Runtime.InteropServices.Marshal]::Copy($buffer, 0, $outData.Scan0, $bytes)
    } finally {
        $image.UnlockBits($inData)
        $out.UnlockBits($outData)
    }
    $out.Save($Target, [System.Drawing.Imaging.ImageFormat]::Png)
    $out.Dispose()
    Write-Output ("panel-bg {0}x{1} -> {2}" -f $w, $h, $Target)
} finally {
    $image.Dispose()
}

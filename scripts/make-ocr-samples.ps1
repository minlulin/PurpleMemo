# Builds two rendered OCR samples and their typed truth files.
#
# These are rendered pages, not photographs of paper: the truth is known
# exactly because this script drew the words. They measure whether the reader
# works at all and how it handles type, rotation and off-white paper; real
# photographed receipts are still the owner's samples to add.
#
#   powershell.exe -NoProfile -ExecutionPolicy Bypass -File scripts/make-ocr-samples.ps1
#
# Output: docs/ocr-samples/<name>.png and <name>.txt (UTF-8, no BOM).

$ErrorActionPreference = "Stop"
Add-Type -AssemblyName System.Drawing

$outDir = Join-Path $PSScriptRoot "..\docs\ocr-samples"
New-Item -ItemType Directory -Force -Path $outDir | Out-Null

function New-OcrSample {
    param(
        [string]$Name,
        [string[]]$Lines,
        [float]$FontSize = 28,
        [float]$Angle = 0,
        [System.Drawing.Color]$Background = [System.Drawing.Color]::White
    )

    $width = 1100
    $height = 700
    $bitmap = New-Object System.Drawing.Bitmap $width, $height
    $graphics = [System.Drawing.Graphics]::FromImage($bitmap)
    $graphics.Clear($Background)
    $graphics.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
    $graphics.TextRenderingHint = [System.Drawing.Text.TextRenderingHint]::AntiAliasGridFit

    if ($Angle -ne 0) {
        $graphics.TranslateTransform($width / 2, $height / 2)
        $graphics.RotateTransform($Angle)
        $graphics.TranslateTransform(-$width / 2, -$height / 2)
    }

    $font = New-Object System.Drawing.Font("Segoe UI", $FontSize, [System.Drawing.FontStyle]::Regular, [System.Drawing.GraphicsUnit]::Pixel)
    $brush = [System.Drawing.Brushes]::Black
    $lineHeight = [float]($FontSize * 1.75)
    $y = [float]($FontSize * 1.2)
    foreach ($line in $Lines) {
        $graphics.DrawString($line, $font, $brush, [float]($FontSize * 1.5), $y)
        $y += $lineHeight
    }

    $graphics.Dispose()
    $pngPath = Join-Path $outDir "$Name.png"
    $bitmap.Save($pngPath, [System.Drawing.Imaging.ImageFormat]::Png)
    $bitmap.Dispose()

    $textPath = Join-Path $outDir "$Name.txt"
    $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
    [System.IO.File]::WriteAllText($textPath, ($Lines -join "`n") + "`n", $utf8NoBom)
    Write-Output "wrote $Name.png and $Name.txt"
}

New-OcrSample -Name "receipt-en" -Lines @(
    "PURPLE MART",
    "Receipt No 0042",
    "Rice 2 kg 4500",
    "Cooking oil 6800",
    "Total 11300 kyat",
    "Paid by cash"
)

New-OcrSample -Name "note-en" -Lines @(
    "Morning market list",
    "Tomatoes 1200",
    "Onions 900",
    "Total 2100"
) -Angle 1.5 -Background ([System.Drawing.Color]::FromArgb(250, 247, 240))

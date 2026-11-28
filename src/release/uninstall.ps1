param(
    [string]$GameDir
)

$ErrorActionPreference = 'Stop'
$ModVersion = '__VERSION__'
$ModId = 'pbz-shoulai'

function Info([string]$Text) { Write-Host ('  ' + $Text) -ForegroundColor Gray }
function Step([string]$Text) { Write-Host ('  ' + $Text) -ForegroundColor Cyan }
function Good([string]$Text) { Write-Host ('  [完成] ' + $Text) -ForegroundColor Green }
function Warn([string]$Text) { Write-Host ('  [注意] ' + $Text) -ForegroundColor Yellow }
function Fail([string]$Text) {
    Write-Host ''
    Write-Host ('  [失败] ' + $Text) -ForegroundColor Red
    Write-Host ''
    exit 1
}

function Write-Head {
    Write-Host ''
    Write-Host ('  影之刃零 · 寿来 MOD  v' + $ModVersion + '  卸载器') -ForegroundColor White
    Write-Host '  ----------------------------------------------' -ForegroundColor DarkGray
    Write-Host ''
}

function Get-SteamLibraries {
    $libs = New-Object System.Collections.Generic.List[string]
    $steam = $null
    try { $steam = (Get-ItemProperty -Path 'HKCU:\Software\Valve\Steam' -Name SteamPath -ErrorAction Stop).SteamPath } catch { }
    if (-not $steam) {
        try { $steam = (Get-ItemProperty -Path 'HKLM:\SOFTWARE\WOW6432Node\Valve\Steam' -Name InstallPath -ErrorAction Stop).InstallPath } catch { }
    }
    if (-not $steam) {
        try { $steam = (Get-ItemProperty -Path 'HKLM:\SOFTWARE\Valve\Steam' -Name InstallPath -ErrorAction Stop).InstallPath } catch { }
    }
    if ($steam) {
        $steam = $steam -replace '/', '\'
        $libs.Add($steam)
        $vdf = Join-Path $steam 'steamapps\libraryfolders.vdf'
        if (Test-Path -LiteralPath $vdf) {
            foreach ($line in Get-Content -LiteralPath $vdf) {
                if ($line -match '"path"\s+"([^"]+)"') {
                    $p = $matches[1] -replace '\\\\', '\'
                    if (-not $libs.Contains($p)) { $libs.Add($p) }
                }
            }
        }
    }
    return $libs
}

function Find-RootFrom([string]$Path) {
    if ([string]::IsNullOrWhiteSpace($Path)) { return $null }
    $p = $Path.Trim().Trim('"')
    if (Test-Path -LiteralPath $p -PathType Leaf) {
        if ($p -match '(?i)\.exe$') { $p = Split-Path -Parent $p } else { return $null }
    }
    if (-not (Test-Path -LiteralPath $p -PathType Container)) { return $null }
    $p = [IO.Path]::GetFullPath($p).TrimEnd('\')
    for ($i = 0; $i -lt 4 -and $p; $i++) {
        if (Test-Path -LiteralPath (Join-Path $p 'ProjectPBZ\Binaries\Win64\8za_v2.exe')) { return $p }
        $next = Split-Path -Parent $p
        if (-not $next -or $next -eq $p) { break }
        $p = $next
    }
    return $null
}

function Find-GameRoot {
    $candidates = New-Object System.Collections.Generic.List[string]
    foreach ($lib in Get-SteamLibraries) {
        $candidates.Add((Join-Path $lib 'steamapps\common\PBZ'))
    }
    foreach ($c in @(
        'C:\SteamLibrary\steamapps\common\PBZ',
        'D:\SteamLibrary\steamapps\common\PBZ',
        'E:\SteamLibrary\steamapps\common\PBZ',
        'F:\SteamLibrary\steamapps\common\PBZ',
        'C:\Program Files (x86)\Steam\steamapps\common\PBZ',
        'D:\Steam\steamapps\common\PBZ'
    )) { $candidates.Add($c) }
    foreach ($c in $candidates) {
        $root = Find-RootFrom $c
        if ($root) { return $root }
    }
    return $null
}

function Select-ExeManually {
    Add-Type -AssemblyName System.Windows.Forms | Out-Null
    $dlg = New-Object System.Windows.Forms.OpenFileDialog
    $dlg.Title = '请选择影之刃零游戏目录下的 platform\steam\PBZ.exe'
    $dlg.Filter = 'PBZ.exe|PBZ.exe|所有文件|*.*'
    if ($dlg.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { return $dlg.FileName }
    return $null
}

function Remove-IniMod([string]$Path, [string]$Id) {
    if (-not (Test-Path -LiteralPath $Path)) { return }
    $lines = New-Object System.Collections.Generic.List[string]
    foreach ($line in [IO.File]::ReadAllLines($Path)) {
        if ($line -notmatch ('^\s*' + [regex]::Escape($Id) + '\s*=')) { $lines.Add($line) }
    }
    [IO.File]::WriteAllLines($Path, $lines, (New-Object System.Text.UTF8Encoding($false)))
}

function Remove-Ue4ssMods([string]$Path, [string[]]$Ids) {
    if (-not (Test-Path -LiteralPath $Path)) { return }
    $lines = New-Object System.Collections.Generic.List[string]
    foreach ($line in [IO.File]::ReadAllLines($Path)) {
        $remove = $false
        foreach ($id in $Ids) {
            if ($line -match ('^\s*' + [regex]::Escape($id) + '\s*:')) { $remove = $true }
        }
        if (-not $remove) { $lines.Add($line) }
    }
    $clean = New-Object System.Collections.Generic.List[string]
    $prevBlank = $false
    foreach ($line in $lines) {
        $blank = [string]::IsNullOrWhiteSpace($line)
        if ($blank -and $prevBlank) { continue }
        $clean.Add($line)
        $prevBlank = $blank
    }
    [IO.File]::WriteAllLines($Path, $clean, (New-Object System.Text.UTF8Encoding($false)))
}

function Remove-Ue4ssJson([string]$Path, [string[]]$Ids) {
    if (-not (Test-Path -LiteralPath $Path)) { return }
    $list = @()
    try {
        $text = [IO.File]::ReadAllText($Path)
        if (-not [string]::IsNullOrWhiteSpace($text)) {
            $parsed = ConvertFrom-Json $text
            foreach ($item in $parsed) { $list += $item }
        }
    } catch {
        Warn ('mods.json 解析失败，已跳过：' + $_.Exception.Message)
        return
    }
    $kept = @($list | Where-Object { $Ids -notcontains $_.mod_name })
    [IO.File]::WriteAllText($Path, ((ConvertTo-Json -InputObject @($kept) -Depth 5) + "`r`n"), (New-Object System.Text.UTF8Encoding($false)))
}

Write-Head

$GameRoot = $null
if ($GameDir) { $GameRoot = Find-RootFrom $GameDir }
if (-not $GameRoot) { $GameRoot = Find-GameRoot }
if (-not $GameRoot) {
    Warn '未自动找到游戏目录，请手动选择 platform\steam\PBZ.exe。'
    $exe = Select-ExeManually
    if ($exe) { $GameRoot = Find-RootFrom $exe }
}
if (-not $GameRoot) {
    Fail '没有定位到游戏目录。卸载已取消。'
}
Info ('游戏目录：' + $GameRoot)
Write-Host ''

$running = @()
foreach ($name in @('PBZ', '8za_v2')) {
    $running += @(Get-Process -Name $name -ErrorAction SilentlyContinue)
}
if ($running.Count -gt 0) {
    Fail '游戏正在运行。请先完全退出游戏，再卸载。'
}

$targets = @(
    'ProjectPBZ\PBZModLoader\mods\pbz-shoulai',
    'ProjectPBZ\Content\Paks\~mods\pbz-shoulai',
    'platform\steam\ue4ss\Mods\PBZShoulaiVoice',
    'platform\steam\ue4ss\Mods\PBZShoulaiNative'
)
$removed = 0
foreach ($rel in $targets) {
    $path = Join-Path $GameRoot $rel
    if (Test-Path -LiteralPath $path) {
        Step ('删除 ' + $rel)
        Remove-Item -LiteralPath $path -Recurse -Force
        $removed++
    }
}
if ($removed -eq 0) { Warn '没有找到已安装的 mod 文件，可能已经卸载过。' }

$modsIni = Join-Path $GameRoot 'ProjectPBZ\PBZModLoader\mods.ini'
$modsTxt = Join-Path $GameRoot 'platform\steam\ue4ss\Mods\mods.txt'
$modsJson = Join-Path $GameRoot 'platform\steam\ue4ss\Mods\mods.json'
$settingsPath = Join-Path $GameRoot 'platform\steam\ue4ss\UE4SS-settings.ini'

Remove-IniMod $modsIni $ModId
Remove-Ue4ssMods $modsTxt @('PBZShoulaiVoice', 'PBZShoulaiNative')
Remove-Ue4ssJson $modsJson @('PBZShoulaiVoice', 'PBZShoulaiNative')
Info '已从 mods.ini / mods.txt / mods.json 移除寿来 mod 的启用项。'

# Restore only the hook keys this package changed, using the manifest written
# at install time. Anything the user edited afterwards is left alone.
$manifest = $null
$backups = @(Get-ChildItem -LiteralPath $GameRoot -Directory -Filter '_mod_backup_*' -ErrorAction SilentlyContinue |
    Sort-Object LastWriteTime -Descending)
foreach ($dir in $backups) {
    $file = Join-Path $dir.FullName 'pbz-shoulai-install.json'
    if (Test-Path -LiteralPath $file) {
        try {
            $manifest = Get-Content -LiteralPath $file -Raw | ConvertFrom-Json
            break
        } catch { }
    }
}
if ($manifest -and $manifest.hooks -and (Test-Path -LiteralPath $settingsPath)) {
    $text = [IO.File]::ReadAllText($settingsPath)
    $restored = 0
    foreach ($hook in @($manifest.hooks)) {
        if (-not $hook.key -or $null -eq $hook.value) { continue }
        $pattern = '(?m)^(\s*' + [regex]::Escape($hook.key) + '\s*=\s*)\S+'
        $newText = [regex]::Replace($text, $pattern, ('${1}' + $hook.value))
        if ($newText -ne $text) { $restored++; $text = $newText }
    }
    if ($restored -gt 0) {
        [IO.File]::WriteAllText($settingsPath, $text, (New-Object System.Text.UTF8Encoding($false)))
        Info ('已恢复 ' + $restored + ' 个 UE4SS hook 的安装前取值。')
    }
} elseif (Test-Path -LiteralPath $settingsPath) {
    Warn '没有找到安装记录，UE4SS-settings.ini 的 hook 开关保持现状。'
}

$settingsFile = Join-Path $GameRoot 'ProjectPBZ\Content\Paks\~mods\pbz-shoulai-settings.json'
$statusFile = Join-Path $GameRoot 'ProjectPBZ\Content\Paks\~mods\pbz-shoulai-status.json'
if ((Test-Path -LiteralPath $settingsFile) -or (Test-Path -LiteralPath $statusFile)) {
    Write-Host ''
    Info '以下运行记录被保留（重新安装会继续沿用设置，可手动删除）：'
    if (Test-Path -LiteralPath $settingsFile) { Info ('  ' + $settingsFile) }
    if (Test-Path -LiteralPath $statusFile) { Info ('  ' + $statusFile) }
}

Write-Host ''
Good '卸载完成。'
Write-Host ''
Write-Host '  UE4SS 与 PBZModLoader 属于公共前置，未被删除；其他 mod 不受影响。' -ForegroundColor Gray
Write-Host ''
exit 0

param(
    [string]$GameDir
)

$ErrorActionPreference = 'Stop'
$ModVersion = '__VERSION__'
$Source = Join-Path $PSScriptRoot 'files'
$ModId = 'pbz-shoulai'
$HookKeys = @(
    'HookUObjectProcessEvent',
    'HookProcessInternal',
    'HookProcessLocalScriptFunction',
    'HookCallFunctionByNameWithArguments',
    'HookProcessConsoleExec',
    'HookUStructLink',
    'HookAActorTick',
    'HookGameViewportClientTick'
)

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
    Write-Host ('  影之刃零 · 寿来 MOD  v' + $ModVersion + '  安装器') -ForegroundColor White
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

# Accepts the game root, platform, platform\steam or PBZ.exe and climbs to the
# folder that holds ProjectPBZ\Binaries\Win64\8za_v2.exe.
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

function Set-IniMod([string]$Path, [string]$Id) {
    $lines = New-Object System.Collections.Generic.List[string]
    foreach ($line in [IO.File]::ReadAllLines($Path)) { $lines.Add($line) }
    for ($i = $lines.Count - 1; $i -ge 0; $i--) {
        if ($lines[$i] -match ('^\s*' + [regex]::Escape($Id) + '\s*=')) { $lines.RemoveAt($i) }
    }
    $section = -1
    for ($i = 0; $i -lt $lines.Count; $i++) {
        if ($lines[$i] -match '^\s*\[Mods\]\s*$') { $section = $i; break }
    }
    if ($section -ge 0) {
        $lines.Insert($section + 1, ($Id + '=1'))
    } else {
        if ($lines.Count -gt 0 -and $lines[$lines.Count - 1].Trim() -ne '') { $lines.Add('') }
        $lines.Add('[Mods]')
        $lines.Add($Id + '=1')
    }
    [IO.File]::WriteAllLines($Path, $lines, (New-Object System.Text.UTF8Encoding($false)))
}

function Set-Ue4ssJson([string]$Path, [string[]]$Ids) {
    if (-not (Test-Path -LiteralPath $Path)) { return }
    $list = @()
    try {
        $text = [IO.File]::ReadAllText($Path)
        if (-not [string]::IsNullOrWhiteSpace($text)) {
            # PS 5.1's ConvertFrom-Json emits the whole array as one object, so
            # enumerate it before touching entries.
            $parsed = ConvertFrom-Json $text
            foreach ($item in $parsed) { $list += $item }
        }
    } catch {
        Warn ('mods.json 解析失败，跳过该项（不影响 mods.txt）：' + $_.Exception.Message)
        return
    }
    foreach ($id in $Ids) {
        $found = $false
        foreach ($item in $list) {
            if ($item.mod_name -eq $id) { $item.mod_enabled = $true; $found = $true }
        }
        if (-not $found) { $list += [pscustomobject]@{ mod_name = $id; mod_enabled = $true } }
    }
    [IO.File]::WriteAllText($Path, ((ConvertTo-Json -InputObject @($list) -Depth 5) + "`r`n"), (New-Object System.Text.UTF8Encoding($false)))
}

function Set-Ue4ssMods([string]$Path, [string[]]$Ids) {
    $lines = New-Object System.Collections.Generic.List[string]
    foreach ($line in [IO.File]::ReadAllLines($Path)) {
        $remove = $false
        foreach ($id in $Ids) {
            if ($line -match ('^\s*' + [regex]::Escape($id) + '\s*:')) { $remove = $true }
        }
        if (-not $remove) { $lines.Add($line) }
    }
    $marker = -1
    for ($i = 0; $i -lt $lines.Count; $i++) {
        if ($lines[$i] -match '^\s*;\s*Built-in keybinds') { $marker = $i; break }
    }
    $block = New-Object System.Collections.Generic.List[string]
    foreach ($id in $Ids) { $block.Add($id + ' : 1') }
    if ($marker -ge 0) {
        if ($marker -gt 0 -and $lines[$marker - 1].Trim() -ne '') { $block.Insert(0, '') }
        $block.Add('')
        for ($i = 0; $i -lt $block.Count; $i++) { $lines.Insert($marker + $i, $block[$i]) }
    } else {
        if ($lines.Count -gt 0 -and $lines[$lines.Count - 1].Trim() -ne '') { $lines.Add('') }
        foreach ($line in $block) { $lines.Add($line) }
    }
    # Reinstalling must not pile up blank lines where the old ids were removed.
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

Write-Head

if (-not (Test-Path -LiteralPath $Source)) {
    Fail '安装文件缺失：找不到 files 文件夹。请重新解压整个压缩包后再运行。'
}

$GameRoot = $null
if ($GameDir) { $GameRoot = Find-RootFrom $GameDir }
if (-not $GameRoot) { $GameRoot = Find-GameRoot }
if (-not $GameRoot) {
    Warn '未自动找到游戏目录，请手动选择 platform\steam\PBZ.exe。'
    $exe = Select-ExeManually
    if ($exe) { $GameRoot = Find-RootFrom $exe }
}
if (-not $GameRoot) {
    Fail '没有定位到游戏目录（需要包含 ProjectPBZ\Binaries\Win64\8za_v2.exe）。安装已取消。'
}
Info ('游戏目录：' + $GameRoot)
Write-Host ''

$running = @()
foreach ($name in @('PBZ', '8za_v2')) {
    $running += @(Get-Process -Name $name -ErrorAction SilentlyContinue)
}
if ($running.Count -gt 0) {
    Fail '游戏正在运行。请先完全退出游戏（包括后台进程），再重新安装。'
}

$loaderDir = Join-Path $GameRoot 'ProjectPBZ\PBZModLoader'
$modsIni = Join-Path $loaderDir 'mods.ini'
$ue4ssDir = Join-Path $GameRoot 'platform\steam\ue4ss'
$modsTxt = Join-Path $ue4ssDir 'Mods\mods.txt'
$modsJson = Join-Path $ue4ssDir 'Mods\mods.json'
$settingsPath = Join-Path $ue4ssDir 'UE4SS-settings.ini'

$missing = New-Object System.Collections.Generic.List[string]
if (-not (Test-Path -LiteralPath $modsIni)) {
    $missing.Add('PBZModLoader：缺少 ProjectPBZ\PBZModLoader\mods.ini')
}
if (-not (Test-Path -LiteralPath (Join-Path $loaderDir 'compiler'))) {
    $missing.Add('PBZModLoader：缺少 ProjectPBZ\PBZModLoader\compiler 文件夹')
}
if (-not (Test-Path -LiteralPath (Join-Path $ue4ssDir 'UE4SS.dll'))) {
    $missing.Add('UE4SS：缺少 platform\steam\ue4ss\UE4SS.dll')
}
if (-not (Test-Path -LiteralPath $modsTxt)) {
    $missing.Add('UE4SS：缺少 platform\steam\ue4ss\Mods\mods.txt')
}
if ($missing.Count -gt 0) {
    Write-Host '  本 MOD 需要两个前置，当前游戏目录里没有装齐：' -ForegroundColor Yellow
    foreach ($item in $missing) { Write-Host ('    - ' + $item) -ForegroundColor Yellow }
    Write-Host ''
    Write-Host '  请先安装前置（压缩包在 mod前置 文件夹里）：' -ForegroundColor Gray
    Write-Host '    1) PBZModLoader11.12更.zip' -ForegroundColor Gray
    Write-Host '       按包内说明安装到：<游戏目录>\ProjectPBZ\PBZModLoader' -ForegroundColor DarkGray
    Write-Host '    2) ue4ss11.5更新.zip' -ForegroundColor Gray
    Write-Host '       把 ue4ss 文件夹复制到：<游戏目录>\platform\steam\ue4ss' -ForegroundColor DarkGray
    Write-Host '       把 dwmapi.dll 复制到：  <游戏目录>\platform\steam\' -ForegroundColor DarkGray
    Write-Host ''
    Write-Host '  前置装好并至少启动过一次游戏后，再运行本安装器。' -ForegroundColor Gray
    Fail '前置未安装完整，安装已取消（没有改动任何文件）。'
}

# The copy needs about the package's own size; keep a safety margin for logs.
$needBytes = 0L
foreach ($file in Get-ChildItem -LiteralPath $Source -Recurse -File) { $needBytes += $file.Length }
$driveName = [IO.Path]::GetPathRoot($GameRoot).TrimEnd('\', ':')
try {
    $freeBytes = (Get-PSDrive -Name $driveName -ErrorAction Stop).Free
} catch {
    $freeBytes = -1
}
if ($freeBytes -ge 0 -and $freeBytes -lt ($needBytes + 200MB)) {
    Fail ('磁盘空间不足：需要约 {0:N0} MB，可用 {1:N0} MB。' -f (($needBytes + 200MB) / 1MB), ($freeBytes / 1MB))
}
Info ('将复制约 {0:N0} MB 文件。' -f ($needBytes / 1MB))

$stamp = Get-Date -Format 'yyyyMMdd_HHmmss'
$backupDir = Join-Path $GameRoot ('_mod_backup_' + $stamp)
$backupMade = $false
foreach ($file in @($modsIni, $modsTxt, $modsJson, $settingsPath)) {
    if (-not (Test-Path -LiteralPath $file)) { continue }
    if (-not $backupMade) {
        New-Item -ItemType Directory -Path $backupDir -Force | Out-Null
        $backupMade = $true
    }
    $rel = $file.Substring($GameRoot.Length).TrimStart('\')
    $dst = Join-Path $backupDir $rel
    New-Item -ItemType Directory -Path (Split-Path -Parent $dst) -Force | Out-Null
    Copy-Item -LiteralPath $file -Destination $dst -Force
}
if ($backupMade) { Info ('原配置已备份到：' + $backupDir) }

# Record which hooks were on, so the uninstaller can put back exactly these.
$hookOriginals = @()
if (Test-Path -LiteralPath $settingsPath) {
    $settingsText = [IO.File]::ReadAllText($settingsPath)
    foreach ($key in $HookKeys) {
        $m = [regex]::Match($settingsText, ('(?m)^\s*' + [regex]::Escape($key) + '\s*=\s*(\S+)'))
        if ($m.Success) {
            $hookOriginals += [pscustomobject]@{ key = $key; value = $m.Groups[1].Value }
        }
    }
}

Step '正在复制 mod 文件（动作脚本、面板底图、全部语音、UE4SS 组件）...'
try {
    Copy-Item -Path (Join-Path $Source '*') -Destination $GameRoot -Recurse -Force -ErrorAction Stop
} catch {
    Fail ('复制失败：' + $_.Exception.Message + '。请确认游戏已退出；必要时右键安装器选择“以管理员身份运行”。')
}

$required = @(
    @{ Rel = 'ProjectPBZ\PBZModLoader\mods\pbz-shoulai\main.js'; Min = 1000000 },
    @{ Rel = 'ProjectPBZ\PBZModLoader\mods\pbz-shoulai\panel-bg.png'; Min = 100000 },
    @{ Rel = 'ProjectPBZ\Content\Paks\~mods\pbz-shoulai\voice\take01.wav'; Min = 10000 },
    @{ Rel = 'ProjectPBZ\Content\Paks\~mods\pbz-shoulai\voice\intro\intro.wav'; Min = 10000 },
    @{ Rel = 'platform\steam\ue4ss\Mods\PBZShoulaiVoice\Scripts\main.lua'; Min = 5000 },
    @{ Rel = 'platform\steam\ue4ss\Mods\PBZShoulaiVoice\Scripts\shoulai_voice_daemon.ps1'; Min = 5000 },
    @{ Rel = 'platform\steam\ue4ss\Mods\PBZShoulaiNative\Scripts\main.lua'; Min = 5000 }
)
foreach ($item in $required) {
    $path = Join-Path $GameRoot $item.Rel
    if (-not (Test-Path -LiteralPath $path)) { Fail ('安装不完整：缺少 ' + $item.Rel) }
    $size = (Get-Item -LiteralPath $path).Length
    if ($size -lt $item.Min) { Fail ('安装不完整：' + $item.Rel + ' 只有 ' + $size + ' 字节') }
}

Set-IniMod $modsIni $ModId
Set-Ue4ssMods $modsTxt @('PBZShoulaiVoice', 'PBZShoulaiNative')
Set-Ue4ssJson $modsJson @('PBZShoulaiVoice', 'PBZShoulaiNative')

$nativeCfg = Join-Path $GameRoot 'ProjectPBZ\Content\Paks\~mods\pbz-shoulai\native-config.txt'
if (-not (Test-Path -LiteralPath $nativeCfg)) {
    $cfg = @(
        '; PBZShoulaiNative',
        '; autoDeflect=1 applies the game GE_PerfectDeflect for the whole dance; 0 keeps it off.',
        'autoDeflect=0',
        'log=1'
    ) -join "`r`n"
    [IO.File]::WriteAllText($nativeCfg, $cfg + "`r`n", (New-Object System.Text.UTF8Encoding($false)))
}

# PuerTS routes every bone write through ProcessEvent; UE4SS's per-call
# bookkeeping on those hooks drops the frame rate hard. Only the engine tick
# and lifecycle hooks the voice/native companions need stay on.
$flipped = 0
if (Test-Path -LiteralPath $settingsPath) {
    $settingsText = [IO.File]::ReadAllText($settingsPath)
    foreach ($key in $HookKeys) {
        $pattern = '(?m)^(\s*' + [regex]::Escape($key) + '\s*=\s*)\S+'
        $newText = [regex]::Replace($settingsText, $pattern, '${1}0')
        if ($newText -ne $settingsText) {
            $flipped++
            $settingsText = $newText
        }
    }
    if ($flipped -gt 0) {
        [IO.File]::WriteAllText($settingsPath, $settingsText, (New-Object System.Text.UTF8Encoding($false)))
        Info ('已关闭 ' + $flipped + ' 个 UE4SS 高频 hook（原值已记录，卸载时恢复）。')
    }
} else {
    Warn '没有找到 UE4SS-settings.ini，跳过性能 hook 调整。'
}

if ($backupMade) {
    $manifest = [ordered]@{
        mod = $ModId
        version = $ModVersion
        installedAt = (Get-Date).ToString('yyyy-MM-dd HH:mm:ss')
        hooks = @($hookOriginals)
    }
    $manifestPath = Join-Path $backupDir 'pbz-shoulai-install.json'
    [IO.File]::WriteAllText($manifestPath, ($manifest | ConvertTo-Json -Depth 5), (New-Object System.Text.UTF8Encoding($false)))
}

Write-Host ''
Good '安装成功！'
Write-Host ''
Write-Host '  进入游戏后：' -ForegroundColor Gray
Write-Host '    1. 长按 L 约 1.2 秒，播完开场旁白即解锁；之后按 L 触发挥舞。' -ForegroundColor Gray
Write-Host '    2. 附近 10 米内有敌人时会与敌人共舞。' -ForegroundColor Gray
Write-Host '    3. Alt+F8（手柄 View）打开设置面板；Esc / B 返回游戏。' -ForegroundColor Gray
Write-Host '    4. 寿数回退到 66 天前会弹出二次确认，默认“取消”。' -ForegroundColor Gray
Write-Host ''
Write-Host '  如果进游戏没有声音或面板空白，请查看安装说明里的“日志”一节。' -ForegroundColor DarkGray
if ($backupMade) { Write-Host ('  本次备份：' + $backupDir) -ForegroundColor DarkGray }
Write-Host ''
exit 0

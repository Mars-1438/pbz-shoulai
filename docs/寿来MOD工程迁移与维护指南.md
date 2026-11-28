# 影之刃零 · 寿来 MOD 工程迁移与维护指南

> 适用版本：v1.0.0（2026-11-28）
> 配套阅读：[寿来MOD技术总览.md](寿来MOD技术总览.md)（原理、接口、运行期细节）
> 本文只回答一件事：**换一台 Windows 电脑后，要带什么、装什么、改哪几行、怎么验证、怎么继续发版。**

---

## 0. 先记住 8 件事

1. **工程不是自包含的。** 仓库里没有游戏、PBZModLoader、UE4SS；这三样必须在新电脑上另外准备。
2. **真正要维护的源只有六类**：`src/tools/mod-template.js`、`src/tools/out/bundle.json`、`mod/pbz-shoulai/voice/`、`assets/panel/`、`ue4ss-mod/`、`src/release/`。
3. **`main.js` 是构建产物，不要手改。** 改逻辑改模板，然后重新构建；直接改 `main.js` 会在下一次构建时被覆盖。
4. **动画以 `src/tools/out/bundle.json` 为准**（12 段、274 骨骼）。`src/out/bundle.json` 只有旧 8 段，**不是动画源**。
5. **但 `src/out/bundle.json` 不能删。** `build-mod.js` 用它是否存在来判断“自己在项目目录里还是临时目录里”；删掉后构建会静默跳过语音和 UE4SS 安装。
6. **开发机的 5 个游戏路径是硬编码的**，换电脑必须改；只安装发布包的玩家不需要改，安装器会自动找游戏目录。
7. **这个目录当前不是 git 仓库。** 改动前先复制一份 `main.js`、`bundle.json`、`voice/` 或整个工程做快照。
8. **验证顺序固定**：构建日志 → `node --check` → harness → 三份 `main.js` 哈希一致 → 重启游戏实测 → 再打包。

---

## 1. 工程构成：哪些是源，哪些是产物

### 1.1 一句话架构

- **玩法逻辑**：`src/tools/mod-template.js` 是源码，构建时把动画、语音时长、台词、敌人声线路由内联进去，生成 `main.js`。
- **动画数据**：`src/tools/out/bundle.json`，由 Mixamo FBX 离线烘焙得到；运行期由 `main.js` 播放。
- **语音数据**：`mod/pbz-shoulai/voice/`，包含玩家动作语音、旁白、敌人分类包和专属 Boss 包。
- **语音播放**：`ue4ss-mod/PBZShoulaiVoice/`，UE4SS Lua 启动隐藏 PowerShell 守护进程，用系统混音播放 WAV。
- **原生桥**：`ue4ss-mod/PBZShoulaiNative/`，只读 `DeflectComponent.ReceiveFrames`，通过 `bridge.txt` / `native.json` 与 JS 通信。
- **界面底图**：`assets/panel/panel-bg.png`，构建时复制到 mod 目录和游戏目录。
- **安装/卸载**：`src/release/` 是模板，`pack-release.js` 填充版本号并生成 `dist/` 发布包。

### 1.2 源与产物对照

| 路径 | 性质 | 能否手改 | 迁移时 |
|---|---|---|---|
| `src/tools/mod-template.js` | 运行期 JS 源码 | **可以，主要改这里** | 必带 |
| `src/tools/out/bundle.json` | 当前动画数据（12 段 / 274 骨骼） | 只有换动作时替换 | 必带，单独备份 |
| `src/tools/out/main.js` | 构建产物 | 不要手改 | 可带；可由模板重建 |
| `src/tools/harness.js` | 无游戏假环境测试 | 可以 | 必带 |
| `src/tools/build-mod.js` | 构建 + 部署脚本 | 换电脑要改路径 | 必带 |
| `src/tools/pack-release.js` | 发布打包脚本 | 换电脑要改部署路径 | 必带 |
| `mod/pbz-shoulai/main.js` | 构建产物，同时是发布包输入 | 不要手改 | 必带 |
| `mod/pbz-shoulai/voice/**` | 语音与字幕源（约 406 MB） | 加/换语音时改 | 必带 |
| `mod/pbz-shoulai/panel-bg.png` | 由 `assets/` 复制来的发布底图 | 不建议单独改 | 可由 `assets/` 重建 |
| `assets/panel/panel-bg.png` | 面板底图源文件 | 可以 | 必带 |
| `ue4ss-mod/PBZShoulaiVoice/**` | 语音守护 Lua/PS1/VBS | 可以 | 必带 |
| `ue4ss-mod/PBZShoulaiNative/**` | 原生桥 Lua | 可以 | 必带 |
| `src/release/**` | 安装器、卸载器、说明模板 | 可以 | 必带 |
| `scripts/Append-BossLines.py` | Boss 追加台词工具 | 可以 | 建议带 |
| `scripts/Pack-Project.ps1` | 发布包 zip 工具 | 一般不动 | 必带 |
| `clips/inplace/**` | 早期 8 个 FBX 和校验文件 | 只作参考 | 选带，不影响构建 |
| `src/out/**` | **旧版 8 段数据 + 项目根探针** | 不要当源 | **必须保留 `bundle.json`** |
| `dist/**` | 发布产物 | 不要手改 | 不必带，可重建 |
| `backups/`、`backup/`、`evidence/`、`probe/`、`reference/`、`catalog/` | 历史记录/证据 | 不需要 | 不必带 |

### 1.3 构建时实际读取的文件

`build-mod.js` 的输入只有这些：

1. `src/tools/mod-template.js`
2. `src/tools/out/bundle.json`（优先；不存在才回退到 `src/out/bundle.json`）
3. `mod/pbz-shoulai/voice/take*.wav`、`voice/lines/line*.wav`、`voice/lines/line-text.json`
4. `mod/pbz-shoulai/voice/enemy/*/line*.wav`、`enemy/map.json`、`enemy/names.json`、各包 `line-text.json`
5. `mod/pbz-shoulai/voice/intro/intro.json` + 对应 WAV
6. `assets/panel/panel-bg.png`
7. `ue4ss-mod/PBZShoulaiVoice`、`ue4ss-mod/PBZShoulaiNative`

**不读**：`docs/*.xlsx`、`clips/*.fbx`、`dist/`、`backups/`。  
所以日常构建不需要 Excel，也不需要重新做动作；只有“重新生成语音分类”或“换动作”才涉及那些外部素材。

---

## 2. 新电脑需要什么

### 2.1 操作系统与游戏

| 项目 | 要求 |
|---|---|
| 系统 | Windows 10/11 x64 |
| 游戏 | Steam 版《影之刃零 / Phantom Blade Zero》 |
| 项目基线 | UE 5.7.4，Steam build `26266538`（以 `docs/游戏与动捕侧清单.md` 记录为准） |
| 游戏根目录 | 包含 `ProjectPBZ\Binaries\Win64\8za_v2.exe` |
| 空间 | 工程约 1.2 GB；建议至少留 5 GB 给构建、stage 和 zip |

> 游戏升级后，UE 版本、PuerTS、UE4SS、类名和资产路径都可能变化。升级游戏后必须重新跑一遍本文第 4、8 节，不要假设旧包仍然可用。

### 2.2 游戏侧前置（不在仓库里）

发布说明要求的版本是 **PBZModLoader 11.12** 和 **UE4SS 11.5**：

| 前置 | 安装位置 | 检查点 |
|---|---|---|
| PBZModLoader 11.12 | `<游戏根>\ProjectPBZ\PBZModLoader` | 存在 `mods.ini`、`compiler` |
| UE4SS 11.5 | `<游戏根>\platform\steam\ue4ss` | 存在 `UE4SS.dll`、`Mods\mods.txt` |
| UE4SS 代理 DLL | `<游戏根>\platform\steam\dwmapi.dll` | 与 UE4SS 版本配套 |

发布说明中的原始包名是 `PBZModLoader11.12更.zip` 和 `ue4ss11.5更新.zip`。这两个包**没有放进本工程**；换电脑时从旧机器的游戏目录复制，或从原来的下载处重新取得。

注意：

- PBZModLoader 走 `version.dll`，UE4SS 走 `dwmapi.dll`，两者不是同一个代理，不要互相覆盖。
- UE4SS 的 `Mods/mods.txt` 和 `Mods/mods.json` 都要启用两个伴生模块；`build-mod.js` 会自动写，但游戏升级或重装后可能被重置。
- UE4SS 的 8 个高频 hook 必须保持关闭，只留 `HookEngineTick`。完整列表见第 8 节。
- 如果新电脑还装了其他 UE4SS mod，先确认没有 mod 名冲突；本工程使用 `PBZShoulaiVoice`、`PBZShoulaiNative`、`pbz-shoulai`。

### 2.3 开发工具

| 工具 | 版本/说明 | 用途 |
|---|---|---|
| Node.js | 20+；本机验证 `v24.16.0` | 构建、harness、打包 |
| Python | 3.13.x；本机 `C:\Users\cx\miniconda3\python.exe` 为 3.13.13 | `Append-BossLines.py`、`Tune-BossPack.py` |
| PowerShell | Windows 自带 5.1（本机 5.1.26100.9818） | 安装器、zip、UE4SS 守护脚本 |
| Git Bash | 可选 | 方便执行本文的 shell 命令 |
| 7-Zip | 可选 | 手工检查/解压大包 |

约束：

- **不要 `npm install`，不要 `pip install`。** Node 脚本只使用标准库和同目录本地模块；`Append-BossLines.py`/`Tune-BossPack.py` 只用 Python 标准库。
- `Process-SouhuiVoice.py` 是例外：它 `import openpyxl`，并依赖一个**仓库里不存在的** `mf_decode_batch.ps1` 来解码 MP3。它是“从原始 MP3 全量重建语音”的旧链路，不是日常维护必需项，详见第 5.2 节。
- 当前构建不需要 ffmpeg，也不需要 UE 编辑器。
- 必须确认 `powershell` 命令解析到 Windows PowerShell 5.1，而不是只有 `pwsh`。`pack-release.js` 里是 `spawnSync('powershell', ...)`。

#### Python 的 Windows Store 别名坑

在本机 Git Bash 里直接运行 `python3` 可能命中：

```text
C:\Users\cx\AppData\Local\Microsoft\WindowsApps\python3.exe
```

它是 Store 别名，不是真解释器，会直接退出。先确认真实路径：

```bash
python --version
python -c "import sys; print(sys.executable)"
```

如果输出的是 Store 提示，改用真实解释器的完整路径，例如：

```bash
"C:\Users\cx\miniconda3\python.exe" scripts/Append-BossLines.py "<源目录>"
```

新电脑上的路径会不同，按实际安装位置替换。也可以关闭“应用执行别名”里的 python/python3，但不建议为此改系统设置。

### 2.4 权限、编码与路径

- 游戏目录必须可写；如果 Steam 库在受保护目录，安装器可能需要管理员权限。
- **完整构建前先退出游戏。** UE4SS 的 `Mods` 和 `Content\Paks\~mods\pbz-shoulai\voice` 在游戏运行时会锁定，复制会失败或留下半套文件。
- 杀毒软件需要放行 `powershell.exe`、`wscript.exe` 和游戏目录；否则语音守护会被拦截，表现为“有字幕没声音”。
- PowerShell 5.1 读中文脚本依赖 **UTF-8 BOM**；安装器脚本由 `pack-release.js` 写成 BOM + CRLF，不要用其他编辑器改存成无 BOM。
- 路径建议短一些，例如 `D:\pbz-mod\pbz-execution-mod`。工程路径已经较深，再套几层中文目录容易触发 260 字符限制。
- `~mods` 是正常的 Unreal 目录名，不是用户主目录缩写。

---

## 3. 把工程复制到新电脑

### 3.1 推荐：整包复制，保留 `src/out` 探针

最稳妥的是用 `robocopy` 复制整个工程，只排除明确的生成物和历史证据：

```bat
robocopy "<旧电脑>\pbz-execution-mod" "<新电脑>\pbz-execution-mod" /E ^
  /XD dist backups backup evidence probe reference catalog __pycache__ ^
  /XF *.log harness-run.err
```

说明：

- **不要排除 `src/out`。** 它里面的 `bundle.json` 是 8 段旧数据，但也是 `build-mod.js` 判断项目根的标记文件；排除后构建会误判目录，静默跳过语音/UE4SS/面板。
- `dist` 约 637 MB，可以不带；需要时重新打包。
- `backups` 约 71 MB、`reference` 约 12 MB、`evidence`/`probe` 约 10 MB，都是历史记录，不是运行必需。
- 复制完成后确认 `mod/pbz-shoulai/voice` 至少约 406 MB，`src/tools/out/bundle.json` 约 1.6 MB。
- 如果 `docs/敌人Boss清单.xlsx` 正在被 Excel 占用，复制可能失败；**不要关闭或覆盖用户正在编辑的原文件**，可以先跳过该文件，稍后单独复制，或从 `敌人Boss清单-更新20261124.xlsx` 取用。

### 3.2 最小可维护清单

如果不想带 1.2 GB，可以只带下面这些（约 430–500 MB）：

```text
src/tools/mod-template.js
src/tools/build-mod.js
src/tools/harness.js
src/tools/pack-release.js
src/tools/out/bundle.json
src/tools/out/main.js
src/tools/fbx.js
src/tools/mixamo.js
src/tools/retarget.js
src/tools/fit.js
src/tools/bake.js              # 只在将来换动作时用；当前缺输入，见 5.3
src/out/bundle.json            # 项目根探针，必须保留
mod/pbz-shoulai/main.js
mod/pbz-shoulai/panel-bg.png
mod/pbz-shoulai/voice/**       # 约 406 MB
assets/panel/panel-bg.png
ue4ss-mod/PBZShoulaiVoice/**
ue4ss-mod/PBZShoulaiNative/**
src/release/**
scripts/Append-BossLines.py
scripts/Tune-BossPack.py
scripts/Pack-Project.ps1
docs/寿来MOD技术总览.md
docs/敌人声线分类.xlsx         # 仅将来重生成语音分类时需要
docs/敌人Boss清单*.xlsx         # 维护清单时需要
```

`clips/inplace/`、`docs/voice-backup-20261123/`、`backups/` 可以按需再带。

### 3.3 不要带、不要用的东西

- **`src/out/main.js`**：旧版 1.15 MB 构建产物，不是当前 12 段版本。不要拿它部署。
- **`src/out/bundle.json` 的内容**：只保留作探针，不要把它当动画源重新构建；它只有 c2–c9。
- `dist/` 里的旧 stage：每次 `pack-release.js` 都会先删再建，手改会被覆盖。
- 任何 `play*.txt`、`ack*.txt`、`ue4ss.txt`、`beat*.txt`、`*.pid`、`native_bridge.log`：运行期临时文件，发布时会被过滤，不要手工塞进语音源目录。

### 3.4 中文、长路径与压缩包

- 用 `robocopy` 或 7-Zip 保留目录结构；Windows 资源管理器解压大量小文件较慢，且可能因路径过长失败。
- 如果必须打成 zip 转移，先确认 `src/out/bundle.json` 在包内，再确认 `mod/pbz-shoulai/voice/enemy` 下有 39 个包目录、683 个 `lineNN.wav`。
- 不建议把工程放到 OneDrive 同步目录；语音守护、构建复制和文件锁都可能与同步冲突。

---

## 4. 第一次在新电脑上跑通

按下面顺序做，不要跳步。

### 4.1 先做基线快照

在改动任何文件前，至少复制：

```text
src/tools/out/bundle.json
src/tools/out/main.js
mod/pbz-shoulai/main.js
mod/pbz-shoulai/voice/          # 406 MB，建议整份
dist/影之刃零-寿来mod-v1.0.0.zip  # 如果旧电脑有
```

当前未改动版本的基线是：

| 文件 | 大小 | 哈希 |
|---|---:|---|
| `src/tools/out/main.js` | 2,202,705 B | md5 `f269c87a4cc20a32e3cb16aee9f5e099` |
| `mod/pbz-shoulai/main.js` | 2,202,705 B | md5 同上 |
| `src/tools/out/bundle.json` | 约 1.6 MB | 12 段 / 274 骨骼 |
| `mod/pbz-shoulai/voice/enemy` | 约 406 MB | 39 包 / 683 条 |

改动后哈希当然会变；这几个值只用于验证“复制过来的东西没被动过”。

### 4.2 改硬编码的游戏路径

开发机构建会直接写游戏目录，以下路径写死在脚本里。把 `<游戏根>` 换成新电脑的实际路径。

| 文件 | 行 | 常量 | 新值 |
|---|---:|---|---|
| `src/tools/build-mod.js` | 264 | `gameMods` | `<游戏根>\ProjectPBZ\PBZModLoader\mods` |
| `src/tools/build-mod.js` | 288 | `gameVoice` | `<游戏根>\ProjectPBZ\Content\Paks\~mods\pbz-shoulai\voice` |
| `src/tools/build-mod.js` | 297 | `ue4ssRoot` | `<游戏根>\platform\steam\ue4ss` |
| `src/tools/build-mod.js` | 361 | `contentDir` | `<游戏根>\ProjectPBZ\Content\Paks\~mods\pbz-shoulai` |
| `src/tools/build-mod.js` | 426 | `iniFile` | 由 `gameMods` 推导，改 264 即可 |
| `src/tools/pack-release.js` | 112 | `deployed` | `<游戏根>\ProjectPBZ\PBZModLoader\mods\pbz-shoulai\main.js` |

说明：

- `build-mod.js` 的 `iniFile` 是 `path.join(gameMods, '..', 'mods.ini')`，不需要单独改。
- `pack-release.js` 的 `deployed` 只用于“发布前确认游戏里跑的就是要打包的版本”。如果新电脑还没部署，文件不存在时它会跳过；但一旦部署过，路径不对就会误报哈希不一致，所以建议一次改对。
- `src/release/install.ps1` / `uninstall.ps1` **没有**硬编码游戏路径：它们从 Steam 注册表、`libraryfolders.vdf` 和常见库路径查找，也支持手动选 `PBZ.exe`。只安装发布包的玩家不需要改任何脚本。
- `scripts/Process-SouhuiVoice.py` 第 34 行还有一条指向旧电脑 `Downloads` 的镜像路径 `BATCH_COPY`；只有运行这条旧的全量语音处理链路时才需要改，日常构建不读它。

不要用“全局替换 `C:\SteamLibrary`”这种粗暴方式：`gameMods`、`gameVoice`、`ue4ssRoot` 的层级不同，逐条替换更安全。

### 4.3 确认动画包是 12 段

```bash
node -e "const b=require('./src/tools/out/bundle.json'); console.log(b.schema, b.clips.length, b.rig.length); console.log(b.clips.map(c=>c.id+':'+c.frames).join(' '))"
```

应输出类似：

```text
1 12 274
c10:311 c11:439 c12:315 c13:228 c2:104 c3:206 c4:106 c5:154 c6:118 c7:217 c8:195 c9:204
```

如果只有 8 段、没有 c10–c13，说明你拿到的是旧包或 `src/tools/out/bundle.json` 缺失，**先停下**，从备份恢复，不要继续构建。

### 4.4 先做一次 JS-only 构建

第一次在新机器上不要立刻全量复制 406 MB 语音。先只部署脚本：

```bash
cd "<工程根>"
PBZ_JS_ONLY=1 node src/tools/build-mod.js
```

PowerShell 写法：

```powershell
$env:PBZ_JS_ONLY = '1'
node src/tools/build-mod.js
Remove-Item Env:\PBZ_JS_ONLY
```

期望日志包含：

```text
main.js ... clips c10:311 c11:439 c12:315 c13:228 c2:104 ...
panel-bg.png ...
copied to project ...
js-only: skipped voice pack and UE4SS install
```

重点看两处：

1. `clips` 行必须有 **12 段**，不能只有 c2–c9。
2. `copied to project` 必须出现，且路径是项目下的 `mod/pbz-shoulai`，不是 `src/tools/mod/...`。

如果 `enemyPacks` 显示 `none`，说明 `voice/enemy` 或 `map.json` 没读对；此时先别进游戏，回去检查第 3 节。

### 4.5 确认三份 `main.js` 一致

构建会把同一份脚本写到：

```text
src/tools/out/main.js
mod/pbz-shoulai/main.js
<游戏根>/ProjectPBZ/PBZModLoader/mods/pbz-shoulai/main.js
```

Git Bash：

```bash
sha256sum src/tools/out/main.js mod/pbz-shoulai/main.js \
  "/c/<游戏根>/ProjectPBZ/PBZModLoader/mods/pbz-shoulai/main.js"
```

PowerShell：

```powershell
Get-FileHash src\tools\out\main.js, mod\pbz-shoulai\main.js, `
  "<游戏根>\ProjectPBZ\PBZModLoader\mods\pbz-shoulai\main.js" -Algorithm SHA256
```

三个哈希必须相同。不同则说明构建中途失败、游戏占用，或者 `projectRoot` 判断错了。

### 4.6 跑无游戏 harness

```bash
node --check src/tools/out/main.js
node src/tools/harness.js > harness-out.json
```

检查：

- `node --check` 无输出、退出码 0。
- harness 输出里 `"error": null`、`"timerError": null`。
- 没有未清理定时器、没有异常堆栈。

harness 用的是假 UE 环境，不能替代游戏内验证；它只负责在启动游戏前拦住明显的 JS 语法/空引用/定时器问题。

### 4.7 再做一次完整构建

确认游戏已退出，然后：

```bash
node src/tools/build-mod.js
```

这次会额外：

- 复制 `voice/` 到游戏 `Content\Paks\~mods\pbz-shoulai\voice`；
- 安装/更新 `PBZShoulaiVoice`、`PBZShoulaiNative`；
- 写 `mods.txt`、`mods.json`，确保两个模块启用；
- 关闭 8 个 UE4SS 高频 hook；
- 只在不存在时创建 `native-config.txt`（默认 `autoDeflect=0`）。

期望日志包含：

```text
voice 13 entries -> ...\voice
ue4ss voice mod installed -> ...
ue4ss native bridge installed -> ...
native config -> ...
copied to project ...
```

406 MB 语音复制可能需要几分钟；不要在中途关窗口或启动游戏。

### 4.8 进游戏验收

1. 完全退出游戏后重新启动（PuerTS/UE4SS 在启动时加载，热改不生效）。
2. 进入一个有关卡的场景，长按 **L** 约 1.2 秒，确认开场旁白并解锁。
3. 短按 **L**，确认 12 段动作能播放；10 米内有敌人时确认共舞、敌人语音和字幕。
4. `Alt+F8` 或手柄 **View** 打开面板，检查键位、动画、语音、战斗、寿数、高级各段能滚动/调整/返回。
5. 测试“回退至 66 天”的二次确认；读档/存档后寿数显示正常。
6. 退出游戏，检查：
   - `<游戏根>\ProjectPBZ\Content\Paks\~mods\pbz-shoulai\voice\ack.txt` 是否有新 token；
   - `voice\ue4ss.txt` 是否显示守护加载成功；
   - `%TEMP%\pbz_shoulai_voice_daemon.log` 是否有启动/播放/退出记录；
   - `<游戏根>\ProjectPBZ\Content\Paks\~mods\pbz-shoulai-status.json` 是否有最近状态。

只有以上都通过，才算新机器跑通。

---

## 5. 外部依赖与“缺失环节”

这一节是换机器最容易踩坑的地方。**工程里没有的东西，不要假设它能自动重建。**

### 5.1 游戏侧前置包

见第 2.2 节。再强调一次：

- 本仓库不含 PBZModLoader / UE4SS / `dwmapi.dll`。
- 不要用“更新版”替换已验证的 11.12 / 11.5；除非你准备重新做兼容性测试。
- 旧的 `mods.ini`、`mods.txt`、`mods.json` 不要整份覆盖新电脑；构建/安装器只合并自己需要的条目，保留其他 mod。

### 5.2 语音原始素材

#### 已有语音包是自包含的

日常构建只需要 `mod/pbz-shoulai/voice/`：

- `take01..take10.wav`：玩家动作语音；
- `lines/line01..line20.wav` + `line-text.json`：玩家台词；
- `intro/intro.wav` + `intro.json`：开场旁白；
- `enemy/<包>/lineNN.wav` + `line-text.json`：敌人/Boss 语音；
- `enemy/map.json`、`enemy/names.json`：类名路由和显示名。

**只要不改语音，就不需要原始 MP3、不需要 Excel、不需要解码器。**

#### 追加 Boss 台词

`scripts/Append-BossLines.py` 读取：

```text
<源目录>/<Boss>_单句_*.zip       # 0001_<文本>.wav ...
<源目录>/<Boss>_映射_*.csv       # 文本与时长
```

默认源目录是工程同级的：

```text
<工程父目录>\寿回-特殊boss\追加台词
```

也可以显式传：

```bash
"C:\Users\cx\miniconda3\python.exe" scripts/Append-BossLines.py "D:\语音源\追加台词"
```

注意当前脚本的行为：

- `BOSS_DIRS` 里列了 15 个 Boss；循环时**每个 Boss 都必须找到正好一个 zip 和一个 csv**，否则直接退出。也就是说，源目录要放齐 15 组，不能只放这次新增的两组。
- 对已存在的包，脚本把新句追加到现有 `line-text.json` 末尾；对不存在的包，则从整批创建。
- 它只写 `lineNN.wav` 和 `line-text.json`，**不写 `map.json` / `names.json`**。新增 Boss 时，类名路由和显示名要另外更新，见第 6.4 节。
- 前三句仍然是按 L 触发的共舞回声；第 4 句起进入舞后独白池。不要打乱行号。

#### 旧的全量语音重建链路（不推荐在新机器上跑）

`scripts/Process-SouhuiVoice.py` 用于从 64 条原始 MP3 重建 14 类声线包，并生成 `map.json`/`names.json`。它有以下外部依赖：

1. 输入目录 `%TEMP%\souhui_wav`，要求 48 kHz 立体声 WAV；
2. 这些 WAV 由 `mf_decode_batch.ps1` 从 MP3 解码得到，但**该脚本不在仓库里**；
3. `import openpyxl`，不是纯标准库；
4. 第 34 行 `BATCH_COPY` 指向旧电脑的 `Downloads\...\寿回-音频\处理后`。

因此：

- 不要把它当成日常构建步骤；
- 新机器没有 openpyxl/解码器时，它必然失败；
- 真要做全量重建，先补齐 MP3 解码脚本、openpyxl 和原始 MP3，再改 `BATCH_COPY`；
- 最稳妥的做法是**把当前 `mod/pbz-shoulai/voice/` 当作语音源文件保存**，不要依赖从 MP3 重来。

### 5.3 动画烘焙链路

当前 `src/tools/out/bundle.json` 是权威动画数据，包含 12 段、274 骨骼。它由 `src/tools/bake.js` 从 Mixamo FBX 烘焙而来，但：

- `bake.js` 需要 `src/tools/src/index.json`，该文件**当前不存在**；
- `src/tools/src/` 整个目录也不存在；
- `clips/inplace/` 只有早期 8 个 FBX，没有 c10–c13 的源 FBX；
- 因此**当前工程无法从零重烘焙出这 12 段**。

维护规则：

- 不要运行 `bake.js`，除非你已经找回 c10–c13 的 FBX 并重建 `src/tools/src/index.json`；
- 不要用 `src/out/bundle.json` 代替它；
- 把 `src/tools/out/bundle.json` 当成不可再生资产，单独备份（网盘/移动硬盘各一份）；
- 发布包里的 `main.js` 内联了 bundle，可作为最后的灾难恢复线索，但不应当作日常源。

### 5.4 运行期文件

这些文件不在工程里，在游戏目录：

| 文件 | 位置 | 作用 |
|---|---|---|
| `pbz-shoulai-settings.json` | `<游戏根>\ProjectPBZ\Content\Paks\~mods\` | 设置面板的持久化值 |
| `pbz-shoulai-status.json` | 同上 | 当前状态/动作/字幕调试信息 |
| `pbz-shoulai-probe.json` | 同上 | 探针输出（如启用） |
| `native-config.txt` | `...\~mods\pbz-shoulai\` | 原生桥开关，默认 `autoDeflect=0` |
| `ack.txt` / `ue4ss.txt` / `beat*.txt` | `...\~mods\pbz-shoulai\voice\` | 语音守护确认/心跳 |
| `bridge.txt` / `native.json` | `...\~mods\pbz-shoulai\` | 原生桥通信 |

迁移设置时，可以在新电脑首次安装后，把旧机器的 `pbz-shoulai-settings.json` 复制到同样位置；不复制就是默认设置。**不要复制 `ack.txt`、`play*.txt`、`*.pid`、`bridge.txt` 等运行期文件**。

---

## 6. 日常维护配方

### 6.1 改设置项、面板文字、键位、动作时序

改 `src/tools/mod-template.js`：

- 默认值：`DEFAULT_SETTINGS` 附近（约 551 行）；
- 动作延迟选项：`ACTION_DELAY_LIST`（约 476 行）；
- 面板结构：`PANEL_MAIN` / `PANEL_ADV`（约 741 / 794 行）；
- 键位、距离、冷却、镜头预算等常量：文件前部和各系统段。

然后：

```bash
PBZ_JS_ONLY=1 node src/tools/build-mod.js
node --check src/tools/out/main.js
node src/tools/harness.js
```

注意：运行期设置会覆盖默认值。如果改了 `DEFAULT_SETTINGS` 但游戏里看不到变化，先检查/移走 `Content\Paks\~mods\pbz-shoulai-settings.json`，或在面板里恢复默认。

### 6.2 改动作逻辑

仍然改 `mod-template.js`，重点在：

- L 动作/共舞生命周期；
- 骨骼写入与淡入淡出；
- 布料/部件清理；
- 字幕与语音时序。

改完必须跑 harness，并进游戏验证“动作结束、敌人死亡、暂停、切场景、连续按 L”这些边界。不要只测一次正常播放。

### 6.3 给现有 Boss 追加台词

1. 准备源目录，确保 15 个 Boss 的 `_单句_*.zip` 和 `_映射_*.csv` 都在（当前脚本的硬性要求）。
2. 运行：

   ```bash
   "C:\Users\cx\miniconda3\python.exe" scripts/Append-BossLines.py "<源目录>"
   ```

3. 检查输出末尾每个包的 `旧行数 -> 新行数 (+N)`。
4. 确认 `line-text.json` 行号和 WAV 数量一致。
5. 完整构建（不要用 `PBZ_JS_ONLY=1`，因为语音目录变了）：

   ```bash
   node src/tools/build-mod.js
   ```

6. 重启游戏，进 10 米内共舞，确认前三句回声、舞后独白和字幕。

如果只是替换某个已有 WAV、不改行数，可以只替换 `mod/pbz-shoulai/voice/enemy/<包>/lineNN.wav`，然后完整构建；但保持时长接近，否则台词节奏会错位。

### 6.4 新增一个 Boss 语音包

除了 6.3 的追加步骤，还要做路由：

1. 在 `scripts/Append-BossLines.py` 的 `BOSS_DIRS` 里增加：

   ```python
   '新Boss名': 'newboss_dir',
   ```

2. 运行追加脚本，生成 `mod/pbz-shoulai/voice/enemy/newboss_dir/`。
3. 在 `enemy/map.json` 里增加：
   - `labels.newboss_dir = "新Boss显示名"`；
   - `types` 里增加 `{ "dirs": ["newboss_dir"], "match": ["BP_Monster_实际类名"] }`。
4. 在 `enemy/names.json` 里增加：

   ```json
   { "match": ["BP_Monster_实际类名"], "name": "新Boss显示名", "boss": true }
   ```

5. 完整构建，重启游戏，在 10 米内测试共舞和字幕。

类名必须和游戏内实际 `BP_Monster_*` 对得上；`match` 是子串匹配，规则按最长类名优先。不要只写一个模糊的短类名，否则会误命中其他敌人。

如果你坚持用 `Process-SouhuiVoice.py` 从 Excel 全量重建，则 `map.json`/`names.json` 会由 `docs/敌人声线分类.xlsx` 重新生成；但先满足 5.2 的外部依赖，并备份现有语音。

### 6.5 换面板底图

1. 替换 `assets/panel/panel-bg.png`（建议透明 PNG，保持现有宽高比）。
2. 构建；`build-mod.js` 会复制到：
   - `src/tools/out/panel-bg.png`
   - `mod/pbz-shoulai/panel-bg.png`
   - 游戏 `PBZModLoader\mods\pbz-shoulai\panel-bg.png`
3. 运行期从 `Content\Paks\~mods\..\..\PBZModLoader\mods\pbz-shoulai\panel-bg.png` 导入，路径由 `panelAssetPath()` 计算。
4. 重启游戏；面板底图不会热加载。

### 6.6 换动作 / 加动作

这是当前工程**最脆弱**的部分：

- 当前 bundle 只有一份，且缺烘焙输入；
- 不能从 8 段旧包“补”出 12 段；
- 不要在未备份 bundle 的情况下运行 `bake.js`；
- 如果只是调整某段的播放参数（位移、相机、淡入淡出），改模板即可，不需要重烘焙；
- 真要替换动作，最低要求是找回对应 FBX、重建 `src/tools/src/index.json`，并验证 274 骨骼映射、帧率、骨盆位移和布料挂点。

### 6.7 改 UE4SS 伴生模块 / 原生桥

改 `ue4ss-mod/PBZShoulaiVoice` 或 `PBZShoulaiNative` 后：

1. 退出游戏；
2. 完整构建（让脚本复制到游戏 `ue4ss\Mods`）；
3. 确认 `mods.txt` / `mods.json` 仍启用；
4. 重启游戏；
5. 看 `%TEMP%\pbz_shoulai_voice_daemon.log`、`voice\ue4ss.txt`、`voice\ack.txt`、`native_bridge.log`。

只改 JS 时用 `PBZ_JS_ONLY=1`，不要碰 UE4SS 目录，避免游戏运行时文件被占用。

### 6.8 发版

1. 改 `src/tools/pack-release.js` 顶部的 `VERSION`。
2. 确认游戏目录里的 `main.js` 与 `mod/pbz-shoulai/main.js` 哈希一致（否则 `pack-release.js` 会拒绝）。
3. 运行：

   ```bash
   node src/tools/pack-release.js
   ```

   只想快速看 stage、不压缩：

   ```bash
   PACK_SKIP_ZIP=1 node src/tools/pack-release.js
   ```

4. 检查输出：`main.js` 大小/md5、语音包数量、stage 大小、zip SHA256。
5. 发布前在干净环境（至少是另一份游戏目录/另一台机器）跑一次 `安装_Install.bat`，确认安装器能找到游戏、能备份、能启动。
6. 保留上一版 zip；出问题可直接回滚。

### 6.9 回滚

没有 git 时，回滚靠快照：

- JS 问题：把备份的 `main.js` 复制回 `mod/pbz-shoulai/main.js` 和游戏目录，重启；
- 动画问题：恢复 `src/tools/out/bundle.json`，重新构建；
- 语音问题：恢复 `mod/pbz-shoulai/voice/`，完整构建；
- 安装器装坏：运行 `卸载_Uninstall.bat`，它会按安装清单恢复 hook 原值并移除目录/条目；再装上一版 zip。

---

## 7. 命令与基线速查

| 目的 | 命令 |
|---|---|
| 仅构建/部署 JS | `PBZ_JS_ONLY=1 node src/tools/build-mod.js` |
| 完整构建/部署（含语音+UE4SS） | `node src/tools/build-mod.js` |
| 语法检查 | `node --check src/tools/out/main.js` |
| 无游戏回归 | `node src/tools/harness.js > harness-out.json` |
| 生成发布 stage + zip | `node src/tools/pack-release.js` |
| 只生成 stage | `PACK_SKIP_ZIP=1 node src/tools/pack-release.js` |
| 追加 Boss 台词 | `"<真实python>" scripts/Append-BossLines.py "<源目录>"` |
| 单包调音 | `"<真实python>" scripts/Tune-BossPack.py --src <目录> --out <目录>` |

当前 v1.0.0 基线（未改动时）：

```text
bundle: 12 clips / 274 bones
main.js: 2,202,705 B / md5 f269c87a4cc20a32e3cb16aee9f5e099
voice/enemy: 39 packs / 683 lineNN.wav
dist zip: 225.9 MB / sha256 f9d73988ebfabd23875e623405e18c62229ada5316a92ba0cacac1451f4e67c5
```

这些数字会随任何改动变化；发版时以 `pack-release.js` 打印的新值为准，并记录到发布说明里。

---

## 8. 故障排查

| 现象 | 最可能原因 | 处理 |
|---|---|---|
| 构建日志只有 8 段 c2–c9 | `src/tools/out/bundle.json` 缺失/被替换，回退到了旧的 `src/out/bundle.json` | 从备份恢复 12 段 bundle；确认 `src/out/bundle.json` 仍在 |
| 构建没报错，但语音/UE4SS 没装 | `src/out/bundle.json` 被删，`projectRoot` 误判为 `src/tools` | 恢复 `src/out/bundle.json`；检查日志里 `voice ... ->` 和 `ue4ss ...` 是否存在 |
| 游戏里没有 mod | 游戏路径写错、`mods.ini` 没写 `pbz-shoulai=1`、构建时游戏占用 | 改 `build-mod.js` 路径；关游戏重跑；检查 `mods.ini` |
| 有动作没声音 | 语音守护没加载、PowerShell 被拦、`ack.txt` 无 token | 看 `voice\ue4ss.txt`、`ack.txt`、`%TEMP%\pbz_shoulai_voice_daemon.log`；放行 PowerShell/wscript；确认 `PBZShoulaiVoice` 在 `mods.txt`/`mods.json` |
| 有声音没字幕 | `line-text.json` / `intro.json` 缺失，或字体问题 | 看构建日志是否提示 `line text missing`；检查语音包内字幕 JSON；确认系统有楷体 |
| 面板空白/没有底图 | `panel-bg.png` 没在 `PBZModLoader\mods\pbz-shoulai\`，或 `assets/panel` 没复制 | 从 `assets/panel/panel-bg.png` 重新构建；确认游戏目录里文件存在 |
| 帧率从 120 掉到 20 | UE4SS 的 8 个高频 hook 被重新打开 | 检查 `UE4SS-settings.ini`，把 8 项设为 0，只留 `HookEngineTick`；重启 |
| Boss 衣物/肢体消失 | 清理逻辑被改坏、200 ms 扫描被关、部件复制不完整 | 回滚最近改动；不要禁用 200 ms 清理；用 harness + 游戏内多 Boss 回归 |
| 寿数不保存/显示不对 | 只看 harness、没在游戏内存档读档；存档字段是 int64/字符串 | 进游戏测试；按 `docs/寿来MOD技术总览.md` 的字符串级改法处理；不要用整数往返 |
| `pack-release` 报 deployed 哈希不一致 | 游戏里是旧 `main.js`，或 `deployed` 路径仍指向旧电脑 | 先完整构建；改 `pack-release.js:112` 到新路径 |
| `pack-release` 报 PowerShell 语法错误 | 安装器脚本被改存成无 BOM/错误换行 | 保持 `pack-release.js` 写出的 BOM+CRLF；不要用会改编码的编辑器 |
| `python3` 直接退出/打开商店 | Windows Store 别名 | 用真实 Python 完整路径（本机 `C:\Users\cx\miniconda3\python.exe`） |
| `Process-SouhuiVoice.py` 报 openpyxl/找不到解码目录 | 它是旧的全量重建链路，缺外部依赖 | 不要在日常维护中运行；把现有 `voice/` 当源；要重建先补齐 openpyxl、`mf_decode_batch.ps1` 和 MP3 |
| `bake.js` 报缺 `src/tools/src/index.json` | 烘焙输入没有随工程保存 | 预期行为；不要运行；保留 `src/tools/out/bundle.json` |
| 复制后语音数量不对/文件损坏 | zip 解压截断、长路径失败、复制时游戏占用 | 用 robocopy/7-Zip 重拷；核对 39 包/683 条；关游戏 |
| 改了默认值但游戏没变 | `pbz-shoulai-settings.json` 里的旧值覆盖默认 | 移走设置文件或在面板恢复默认，再重启 |

---

## 9. 迁移验收清单

复制到新电脑后，逐项打勾：

- [ ] 游戏根存在 `ProjectPBZ\Binaries\Win64\8za_v2.exe`
- [ ] PBZModLoader 11.12 存在 `mods.ini`、`compiler`
- [ ] UE4SS 11.5 存在 `UE4SS.dll`、`Mods\mods.txt`，`dwmapi.dll` 在 `platform\steam`
- [ ] Node 可用，`node --version` 为 20+
- [ ] 真实 Python 可用（不是 Store 别名）
- [ ] `powershell` 解析到 5.1
- [ ] 工程含 `src/tools/out/bundle.json`、`src/out/bundle.json`、`mod/pbz-shoulai/voice`
- [ ] 已改 `build-mod.js` 的 4 处路径和 `pack-release.js` 的 1 处路径
- [ ] bundle 校验为 12 段 / 274 骨骼，含 c10–c13
- [ ] JS-only 构建日志显示 12 段、`copied to project`
- [ ] 三份 `main.js` 哈希一致
- [ ] `node --check` 通过
- [ ] harness `error null`、`timerError null`
- [ ] 完整构建日志显示 voice/UE4SS/native 安装成功
- [ ] 重启游戏后长按 L、短按 L、共舞、面板、寿数都正常
- [ ] 语音 `ack.txt`/`ue4ss.txt` 有记录，守护日志无异常
- [ ] `pack-release.js` 能生成 stage/zip，哈希已记录
- [ ] 已保留上一版 `main.js`、bundle、voice 或发布 zip 作为回滚点

---

## 10. 维护边界与注意事项

1. **只改源，不改产物。** `main.js`、`mod/pbz-shoulai/main.js`、`panel-bg.png` 都是构建复制出来的；手改会在下次构建丢失。
2. **不要升级工具链“顺手”。** Node、Python、UE4SS、PBZModLoader 的版本变化都可能改变哈希/行为；先复制一份旧环境做对照。
3. **不要覆盖共享游戏资产。** 本 mod 只写 `PBZModLoader\mods\pbz-shoulai`、`Content\Paks\~mods\pbz-shoulai`、`ue4ss\Mods\PBZShoulaiVoice|Native` 和少量配置项；不要动其他 mod 的目录。
4. **每次改完都按同一顺序回归**：构建 → 三份哈希 → harness → 重启游戏 → L/共舞/面板/寿数 → 语音日志。不要只测一个点。
5. **保持文件编码**：PowerShell 5.1 中文脚本必须 BOM；JSON 用 UTF-8；WAV 保持构建读取的格式和时长。
6. **README 有历史内容，不要全信。** 根目录 `README.md` 保留了多轮开发记录，其中：
   - 早期的 Part A/Part B 分工已不是当前结构；
   - 有一处写“原生桥接管原生 PerformExecution”，与当前“只读、不 hook”的实现不一致；
   - 文中的 `main.js` 大小/md5 是历史轮次的值，不是当前基线。
   
   以 [寿来MOD技术总览.md](寿来MOD技术总览.md)、本文件和实际代码为准。
7. **`docs/本机环境审计.md` 是旧记录。** 它写于 2026-11-18，声称 Node/Python 不可用，已不符合当前环境；不要拿它判断新机器。
8. **不要关闭用户正在编辑的 Excel。** `docs/敌人Boss清单.xlsx` 等文件可能被占用；迁移时只读复制，冲突就跳过，稍后单独处理。

---

## 11. 建议的日常备份策略

至少保留三份：

1. **工程快照**：整个 `pbz-execution-mod`（排除 `dist`/`backups` 后可控制在约 500 MB）。
2. **不可再生资产**：`src/tools/out/bundle.json` + `mod/pbz-shoulai/voice/`（约 408 MB）。
3. **可运行发布包**：最近一版 `dist/影之刃零-寿来mod-vX.zip`，用于回滚和干净安装。

每次准备大改（换动作、改共舞清理、改语音路由、升级 UE4SS）前，先做一次快照；改完后把新的 `main.js` 哈希、bundle 段数、语音包数、zip SHA256 记到发布说明里。

---

*本文与 `docs/寿来MOD技术总览.md` 配套：前者讲“怎么搬、怎么维护”，后者讲“为什么这样实现、接口是什么”。*

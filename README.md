# 影之刃零 · 寿来 MOD

**Phantom Blade Zero — Shoulai Mod**

> 虚空大人从里武林找到了奇怪的东西，据说是借寿之术？

魂大人用了都说好！！

寿来！🖐️️😡🤚寿来！🖐️️😡🤚寿来！🖐️️😡🤚寿来！🖐️️😡🤚寿来！🖐️️😡🤚寿来！🖐️️😡🤚寿来！🖐️️😡🤚寿来！🖐️️😡🤚寿来！🖐️️😡🤚寿来！🖐️️😡🤚寿来！

<img width="1920" height="1280" alt="修复图片模糊错误字体 (2)" src="https://github.com/user-attachments/assets/cc1878cc-10ed-4f30-bb50-f37de8d9ae91" />


`Windows` · `UE 5.7.4` · `v1.0.0` · `单机 MOD`

[功能](#功能) · [操作](#操作) · [安装](#安装) · [从源码构建](#从源码构建) · [文档](#文档)

---

## 这个 MOD 是什么

前置：PBZModLoader（PuerTS）,UE4SS

这是一个基于 **PuerTS + UE4SS** 的《影之刃零》玩法 MOD。

它把「寿来」做成一套独立的 **L 键动作系统**：播放 12 段动捕动作；附近 10 米内有敌人时，敌人会与玩家共舞；玩家、敌人和专属 Boss 都有语音与字幕；附带一张水墨风设置面板，以及可选的寿数回退功能。

MOD **不替换原版处决**，原版处决和传送点解锁照常；也不修改游戏 pak 文件。寿数功能默认关闭，开启后会通过游戏存档接口修改剩余天数。

> 当前版本 **v1.0.0**，已在 Windows / Steam 版《影之刃零》上完成构建、harness 回归和游戏内测试。

---

## 功能

- **12 段寿来动作，274 骨骼，30 FPS**
  从 c10–c13 与 c2–c9 组成的动作序列，可在面板里选择动作长度和位移比例。

- **敌人共舞**
  10 米内的人形敌人会被拉入共舞；Boss 的衣物、毛发、挂件和武器会跟随替身，非人形敌人只播放玩家一侧。

- **三类语音，全部带字幕**
  玩家动作语音与台词、开场旁白、敌人声线；专属 Boss 有独立声线，前三句作为共舞回声，之后进入舞后独白池。当前包含 **39 套敌人声线 / 683 条台词**。

- **水墨风设置面板**
  `Alt+F8` 或手柄 `View` 打开，支持键盘和手柄；可调键位、动作长度、位移、敌人延迟、语音音量、寿数模式和高级细节。

- **寿数系统**
  可选「共舞后寿数 +1」；支持「回退至 66 天」，带二次确认，默认停在“取消”。

- **只读原生桥**
  `PBZShoulaiNative` 读取游戏的 `DeflectComponent` 状态，不 Hook `UFunction`；默认 `autoDeflect=0`，不改变原版战斗判定。

- **不替换原版处决**
  L 动作是独立演出，原版处决、传送点解锁和其他战斗流程保持原样。

---

## 操作

| 输入 | 行为 |
|---|---|
| **长按 L / 左摇杆按下（L3）约 1.2 秒** | 首次解锁，播放开场旁白；播完即解锁 |
| **短按 L / L3** | 播放寿来动作；10 米内有敌人则共舞 |
| **Alt+F8 / 手柄 View** | 打开或关闭设置面板 |
| **↑↓ / 十字键上下** | 选择面板项目 |
| **←→ / Enter / A** | 调整数值或确认 |
| **PageUp / PageDown / LB / RB** | 滚动面板 |
| **Esc / B** | 返回游戏或关闭面板 |

默认解锁方式是「仅首次」：成功解锁一次后会记住，之后启动游戏直接可用。可以在面板的「解锁方式」里改成「每次启动都要解锁」，也可以修改键盘/手柄触发键。

> 手柄默认是 **按下左摇杆（L3）**，不是拨动左摇杆。

---

## 安装

### 前置

本 MOD 不是整合包，需要先装好两个加载器：

| 前置 | 版本 | 安装位置 |
|---|---|---|
| PBZModLoader（PuerTS） | 11.12 | `<游戏目录>\ProjectPBZ\PBZModLoader` |
| UE4SS | 11.5 | `<游戏目录>\platform\steam\ue4ss` |
| UE4SS 代理 DLL | 与 UE4SS 配套 | `<游戏目录>\platform\steam\dwmapi.dll` |

游戏开发与测试基线：**UE 5.7.4 / Steam build 26266538**。游戏更新后如果 MOD 失效，通常需要等加载器或 MOD 适配。

### 安装步骤

1. 从 [Releases](https://github.com/Mars-1438/pbz-shoulai/releases/tag/v1.0.0) 下载 `pbz-shoulai-v1.0.0.zip`（约 226 MB）。
2. 解压到任意位置，**不要在压缩包里直接运行**。
3. 完全退出游戏，确认任务管理器里没有 `PBZ` / `8za_v2` 进程。
4. 双击 `安装_Install.bat`。
   - 安装器会自动从 Steam 库查找游戏目录；
   - 找不到时会提示手动选择 `<游戏目录>\platform\steam\PBZ.exe`；
   - 安装前会检查前置，缺哪个会直接提示，不会改动文件。
5. 启动游戏，进入关卡后长按 **L** 约 1.2 秒，播完开场旁白即可使用。

安装器会自动备份 `mods.ini`、`mods.txt`、`mods.json`、`UE4SS-settings.ini`，并关闭 8 个会影响帧率的 UE4SS 高频 hook。卸载时运行 `卸载_Uninstall.bat`，它会删除 MOD 文件并恢复本 MOD 改过的 hook 值；设置文件默认保留。

### 没有声音？

语音由后台隐藏的 PowerShell 进程通过系统混音播放，**不受游戏内音量滑条控制**。如果杀毒软件拦截了 `powershell.exe` / `wscript.exe`，请放行；否则会出现“有字幕、没声音”。

排查顺序：

1. `<游戏目录>\platform\steam\ue4ss\UE4SS.log`
2. `<游戏目录>\ProjectPBZ\Content\Paks\~mods\pbz-shoulai\voice\ue4ss.txt`
3. 同目录下的 `ack.txt`
4. `%TEMP%\pbz_shoulai_voice_daemon.log`

---

## 从源码构建

需要：

- Node.js 20+（本机验证 v24.16.0）
- PowerShell 5.1（Windows 自带）
- Python 3.13（仅追加/调音语音时需要）

不需要 `npm install` 或 `pip install`；构建脚本只使用标准库。

```bash
# 1. 只构建并部署 JS（适合改面板/逻辑）
PBZ_JS_ONLY=1 node src/tools/build-mod.js

# 2. 完整构建（包含语音和 UE4SS 伴生模块，先退出游戏）
node src/tools/build-mod.js

# 3. 无游戏回归
node --check src/tools/out/main.js
node src/tools/harness.js

# 4. 生成发布包
node src/tools/pack-release.js
```

> 源码仓库不包含约 406 MB 的语音包。需要完整构建时，请从 Release 包中解压 `mod/pbz-shoulai/voice` 到本地对应目录；缺少语音时构建会跳过语音安装，JS 与面板仍可正常构建。

构建前需要把 `src/tools/build-mod.js` 和 `src/tools/pack-release.js` 里的游戏路径改成自己机器的路径。完整迁移、路径替换和发版步骤见 [工程迁移与维护指南](docs/寿来MOD工程迁移与维护指南.md)。

---

## 项目结构

```text
src/tools/          PuerTS 运行时模板、构建、harness、发布脚本
mod/pbz-shoulai/    构建产物 main.js、面板底图（语音随 Release 包分发）
ue4ss-mod/          语音守护 PBZShoulaiVoice、只读原生桥 PBZShoulaiNative
assets/panel/       水墨面板底图源文件
src/release/        安装器、卸载器、发布说明模板
scripts/            语音追加/调音、项目打包脚本
docs/               技术总览、迁移维护、游戏与动捕侧文档
```

技术细节：

- [寿来MOD技术总览](docs/寿来MOD技术总览.md)：架构、接口、动作/语音/原生桥/UI/寿数系统。
- [工程迁移与维护指南](docs/寿来MOD工程迁移与维护指南.md)：换电脑、路径修改、构建、发版、排障。
- [游戏与动捕侧清单](docs/游戏与动捕侧清单.md)：游戏版本、动捕和资产管线要求。

---

## 已知限制

- 仅面向 **Windows / Steam 版**；其他平台或版本未验证。
- 游戏更新可能改变 UE 版本、PuerTS 或 UE4SS 接口，导致 MOD 失效。
- 语音走系统混音，不受游戏音量滑条控制，也不参与 Wwise 的空间衰减。
- 寿数功能默认关闭；开启后会改写游戏存档中的剩余天数，使用前请自行备份存档。
- 动画烘焙的完整输入没有随仓库提供，`src/tools/out/bundle.json` 是当前动作资产的权威版本；替换动作前请先阅读技术文档。
- 发布包体积较大（约 226 MB），建议通过 GitHub Releases 分发，不要直接提交到仓库。

---

## 声明

本项目与《影之刃零》官方及灵游坊无关。游戏本体、角色、语音及其他游戏素材的版权归原权利人所有；仓库不包含游戏本体。

本 MOD 免费分享，仅供学习交流使用，**请勿售卖**。代码部分未附带开源许可证；如需转载、二次开发或分发，请先联系作者。

**作者**：B 站 @登陆舱

感谢 PuerTS、UE4SS、PBZModLoader 以及动作/动捕工具链的作者。
感谢﻿@十一君Jun﻿ https://space.bilibili.com/470166715 ，的语音整合包
本地语音工作台git地址：https://github.com/Mars-1438/indextts2-longform-workbench

IndexTTS2.0超级优化版git地址：https://github.com/lfandrh/indextts2-studio

感谢﻿@小二今天吃啥啊﻿ https://space.bilibili.com/437528440 ，的动捕软件
项目地址：https://github.com/xiaoerofficial021-collab/FlowHMR-Windows
FlowHMR：https://github.com/flowhmr/flowhmr

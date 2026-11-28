影之刃零 · 寿来 MOD   v__VERSION__
Phantom Blade Zero - Shoulai Mod
============================================================

本 MOD 免费分享，仅供学习交流使用，请勿售卖。
作者：B 站 @登陆舱


【这个 MOD 是什么】
把「里武林邪术 · 借寿之术」搬进影之刃零：
- 按 L 播放寿来动作；附近 10 米内有敌人时会与敌人共舞；
- 玩家与敌人都有语音和字幕，专属 Boss 有独立声线；
- Alt+F8（手柄 View）打开水墨设置面板，可调动作长度、位移、语音等；
- 寿数可一键回退到 66 天（带二次确认）；
- 不会替换原版处决，原版处决与传送点解锁照常。


【前置：两个都必须装】
本 MOD 不是整合包，必须先装好下面两个加载器（压缩包在「mod前置」文件夹）：

1. PBZModLoader（PuerTS 脚本加载器）
   安装到：<游戏目录>\ProjectPBZ\PBZModLoader\
   装好后应存在：PBZModLoader\mods.ini、PBZModLoader\compiler\
   压缩包：PBZModLoader11.12更.zip（按包内说明安装）

2. UE4SS（Lua 加载器，负责语音与原生桥）
   安装到：<游戏目录>\platform\steam\ue4ss\
   同时把包内的 dwmapi.dll 放到：<游戏目录>\platform\steam\
   装好后应存在：ue4ss\UE4SS.dll、ue4ss\Mods\mods.txt
   压缩包：ue4ss11.5更新.zip

说明：<游戏目录> 通常是
  C:\SteamLibrary\steamapps\common\PBZ
或 Steam 库里的 ...\steamapps\common\PBZ。
游戏本体在 <游戏目录>\platform\steam\，脚本加载器在 <游戏目录>\ProjectPBZ\。


【安装步骤】
1. 把整个压缩包解压到任意位置（不要在压缩包里直接双击运行）。
2. 完全退出游戏（任务管理器里也不要留 PBZ / 8za_v2 进程）。
3. 双击「安装_Install.bat」。
   - 安装器会自动从 Steam 库查找游戏目录；
   - 找不到时会弹窗，请选择 <游戏目录>\platform\steam\PBZ.exe；
   - 安装前会检查两个前置，缺哪个会直接提示，不会改动任何文件。
4. 启动游戏，进入关卡后长按 L 约 1.2 秒。
   开场旁白播完即解锁；之后按 L 就能触发挥舞。


【安装器做了什么 / 文件都去了哪】
安装器把 files 文件夹合并复制到游戏目录：

  files\ProjectPBZ\PBZModLoader\mods\pbz-shoulai\
    -> <游戏目录>\ProjectPBZ\PBZModLoader\mods\pbz-shoulai\
       main.js          动作与面板主脚本
       panel-bg.png     水墨面板底图

  files\ProjectPBZ\Content\Paks\~mods\pbz-shoulai\
    -> <游戏目录>\ProjectPBZ\Content\Paks\~mods\pbz-shoulai\
       voice\           全部语音（动作、台词、敌人声线、开场旁白）
       native-config.txt  原生桥设置（默认 autoDeflect=0）

  files\platform\steam\ue4ss\Mods\PBZShoulaiVoice\
    -> <游戏目录>\platform\steam\ue4ss\Mods\PBZShoulaiVoice\
       后台语音守护（Lua + PowerShell + VBS）

  files\platform\steam\ue4ss\Mods\PBZShoulaiNative\
    -> <游戏目录>\platform\steam\ue4ss\Mods\PBZShoulaiNative\
       原生状态桥（只读，可选）

然后自动完成：
- 在 PBZModLoader\mods.ini 的 [Mods] 下写入 pbz-shoulai=1（保留其他条目）；
- 在 ue4ss\Mods\mods.txt 写入：
    PBZShoulaiVoice : 1
    PBZShoulaiNative : 1
  并在 ue4ss\Mods\mods.json 里同步启用（新版 UE4SS 以 JSON 为准）；
- 把 8 个 UE4SS 高频 hook 改为 0（见下方“为什么改 hook”）；
- 安装前把 mods.ini、mods.txt、mods.json、UE4SS-settings.ini 备份到
  <游戏目录>\_mod_backup_日期时间\。


【手动安装（不用安装器时）】
1. 按上面的对应关系，把 files 下的 4 个文件夹复制到游戏目录；
2. 打开 ProjectPBZ\PBZModLoader\mods.ini，在 [Mods] 下加一行：
     pbz-shoulai=1
3. 打开 platform\steam\ue4ss\Mods\mods.txt，加两行：
     PBZShoulaiVoice : 1
     PBZShoulaiNative : 1
   如果同目录有 mods.json，也在数组里加入：
     { "mod_name": "PBZShoulaiVoice", "mod_enabled": true },
     { "mod_name": "PBZShoulaiNative", "mod_enabled": true }
4. 打开 platform\steam\ue4ss\UE4SS-settings.ini，把下面 8 项改为 0：
     HookUObjectProcessEvent
     HookProcessInternal
     HookProcessLocalScriptFunction
     HookCallFunctionByNameWithArguments
     HookProcessConsoleExec
     HookUStructLink
     HookAActorTick
     HookGameViewportClientTick
   （不改也能用，但 120 帧下可能掉到 20 帧左右。）


【操作】
- 长按 L（约 1.2 秒）：第一次播放开场旁白，播完解锁。
- 短按 L：播放寿来动作；10 米内有敌人则共舞。
- Alt+F8 或手柄 View：打开 / 关闭设置面板。
- 面板内：↑↓ 选择，←→ / Enter 调整，PageUp / PageDown 滚动，
  Esc / B 返回游戏。
- 寿数回退：设置里「回退至 66 天」需再按一次确认，默认“取消”。


【注意事项】
- 游戏更新后，如果 L 没反应或 UE4SS 报签名错误，通常是加载器版本过期，
  等前置或本 MOD 更新。
- 语音由后台隐藏的 PowerShell 进程播放。杀毒软件若拦截，请允许
  powershell.exe 与 wscript.exe；这是 MOD 发声的唯一方式。
- 语音文件在 ~mods\pbz-shoulai\voice\ 下，可以替换，但要保持 WAV 文件名
  和时长一致，否则台词节奏会对不上（时长已写进 main.js）。
- 设置保存在 ~mods\pbz-shoulai-settings.json；第一次安装使用默认值。
- 诊断日志默认关闭。需要排查时把该文件里的 "diag" 改成 true，
  会额外生成 pbz-shoulai-status.json（体积较大）。
- 原生桥配置在 ~mods\pbz-shoulai\native-config.txt：
  autoDeflect=1 可让整段舞蹈保持完美格挡，默认 0 关闭。


【日志（出问题时看这里）】
- <游戏目录>\platform\steam\ue4ss\UE4SS.log
- <游戏目录>\ProjectPBZ\Content\Paks\~mods\pbz-shoulai\native_bridge.log
- %TEMP%\pbz_shoulai_voice_daemon.log
- %TEMP%\pbz_shoulai_voice_daemon2.log


【卸载】
1. 完全退出游戏；
2. 双击「卸载_Uninstall.bat」。
卸载器会删除 4 个 mod 文件夹、从 mods.ini / mods.txt / mods.json 移除启用项，
并按安装记录恢复 UE4SS hook 的原值。
UE4SS 与 PBZModLoader 属于公共前置，不会被删除，其他 mod 不受影响。
设置文件 pbz-shoulai-settings.json 默认保留；想彻底清干净可手动删除
~mods\pbz-shoulai-settings.json 和 pbz-shoulai-status.json。


============================================================
祝玩得开心。

# 寿来 MOD 技术总览

> 适用版本：v1.0.0（2026-11-28 构建）
> 对应 `main.js`：2,202,705 B，MD5 `f269c87a4cc20a32e3cb16aee9f5e099`
> 发布包：`dist/影之刃零-寿来mod-v1.0.0.zip`，约 225.9 MB，SHA256 `f9d73988ebfabd23875e623405e18c62229ada5316a92ba0cacac1451f4e67c5`
> 本文只描述“现在实际在跑的方案”，不包含已经删除的旧处决链路和已放弃的 cooked AnimSequence 路线。

---

## 1. 总体架构

这个 MOD 不是单一的 PuerTS 脚本，而是四层协作：

```
┌──────────────────────────────────────────────────────────────┐
│ 第 4 层：构建/发布（Node + Python + PowerShell，离线）        │
│  build-mod.js  harness.js  pack-release.js  Append-BossLines │
│  Process-SouhuiVoice.py  Pack-Project.ps1                    │
└──────────────────────────────────────────────────────────────┘
┌──────────────────────────────────────────────────────────────┐
│ 第 3 层：游戏内运行时                                         │
│  PuerTS JS（main.js）── 骨骼播放、动作编排、UI、设置、寿数    │
│      │ 文件协议                    │ 文件协议                 │
│      ▼                             ▼                          │
│  UE4SS Lua：PBZShoulaiVoice      UE4SS Lua：PBZShoulaiNative │
│  （启动/守护 PowerShell 播放器）  （只读原生桥：Deflect/CVar） │
│      │                                                       │
│      ▼                                                       │
│  两个隐藏 PowerShell 常驻进程（WAV 播放 + 声像/增益烘焙）     │
└──────────────────────────────────────────────────────────────┘
┌──────────────────────────────────────────────────────────────┐
│ 第 2 层：数据资产                                             │
│  clip bundle（base64 int16 四元数）／WAV 语音包／markdown 表  │
│  水墨面板 PNG／intro.json／map.json／names.json              │
└──────────────────────────────────────────────────────────────┘
┌──────────────────────────────────────────────────────────────┐
│ 第 1 层：游戏本体（ProjectPBZ）                               │
│  角色/骨骼/UMG/存档子系统/Wwise/DeflectComponent              │
│  通过 PuerTS 反射绑定与 UE4SS 对象查找访问                    │
└──────────────────────────────────────────────────────────────┘
```

### 1.1 为什么语音要离开引擎

游戏音频全部走 Wwise，`PostEvent` 不接受外部音频源，本版本也没有可用的 MediaPlayer 插件。因此自定义语音不进入 Wwise，而是：

1. JS 把“要播哪个 WAV、声像多少、增益多少”写成文本请求；
2. UE4SS Lua 在游戏外启动**两个**隐藏 PowerShell 常驻进程；
3. PowerShell 用 `System.Media.SoundPlayer` 从系统混音器播放，两个进程可真正同时出声；
4. 需要声像/距离衰减时，先用内嵌 C# 把 PCM 重采样成“已混音”的临时 WAV，再交给 SoundPlayer。

这样做的副作用是：语音不受游戏音量滑条控制，也不参与 Wwise 的空间衰减；声像和距离增益由 MOD 自己烘焙。好处是游戏原 Boss 语音完全不被覆盖，且能在同一时刻让玩家、敌人两个声道同时说话。

### 1.2 为什么原生桥不 Hook UFunction

UE4SS 的 `HookUObjectProcessEvent` 是全局钩子。舞蹈时每帧约 280 次骨骼写入都经 `ProcessEvent`，钩子的逐调用记账会把 120 FPS 压到 20 FPS。所以 `PBZShoulaiNative` 只做**对象读取 + CDO 字段写入**，不注册任何 UFunction Hook，原生处决逻辑保持原样执行。

---

## 2. 运行时入口与调度

### 2.1 启动

`main.js` 由 `PBZModLoader` 加载，开头只有两种 require：

```js
const UE = require('ue');
const puerts = require('puerts');
```

GameInstance 通过 PuerTS 的命令行参数表取得，这是拿到 UMG 与子系统的最稳入口：

```js
const gi = puerts.argv.getByName('GameInstance');
```

Pawn 获取依次尝试：

```js
UE.GameplayStatics.GetPlayerCharacter(gi, 0)
UE.GameplayStatics.GetPlayerPawn(gi, 0)
```

拿到稳定 Pawn 后延迟约 2 秒才启用完整演出，避免读档/切换关卡时绑定到临时 Pawn。

### 2.2 定时器

| 定时器 | 周期 | 作用 |
|---|---|---|
| `setInterval(poll, 250)` | 250 ms | 目标扫描、提示、自动台词窗口、状态落盘 |
| `setInterval(tickPlay, 16)` | 16 ms | 动作播放、姿态写入、镜头跟随、舞蹈执行 |
| 面板边缘轮询 | 33 ms | 键盘/手柄的按下沿检测 |

所有计时使用 `Date.now()` 墙钟，而不是引擎 DeltaTime。因此设置面板暂停世界时不会让舞蹈时间轴错位；反过来也意味着打开面板期间禁止开始新动作。

### 2.3 状态机

```
intro（未解锁，长按 L 播开场旁白）
  └─ finishIntro ─► idle
idle ──L/目标──► dance ──片段播完/被打断──► ending ──淡出完──► idle
```

- `showState`：`idle / dance / ending`
- `showKind`：`action`（现在的 L 动作）/ `attack`（F7 冒烟测试，旧链路保留给 harness）/ `exec`（仅测试）
- 生产环境中，任何未显式指定 kind 的调用都落到 `action`，旧处决触发不会复活。

### 2.4 按键

| 按键 | 作用 |
|---|---|
| `L`（可在面板改键） | 未解锁时长按 1.2 s 播开场；解锁后播放一段寿来动作 |
| 手柄左摇杆按下（默认） | 等价 L |
| `F2` | 无条件试播一段动作（测试） |
| `Alt+F2` | 跳到最近目标旁（仅 diag） |
| `F6` | 切换“武装/解除”状态（旧处决探针用） |
| `F7` | 攻击模式冒烟测试 |
| `F9` | dump 当前演出状态 |
| `F10` | 临时允许原生处决 15 s（测试） |
| `F11` | 跳向最近敌人（仅 diag） |
| `F3` | dump EasyCsv 反射接口（排查存档 IO） |
| `Alt+F8` / 手柄 View | 打开/关闭设置面板 |

按键读取优先 `PlayerController.IsInputKeyDown(UE.Key)`，失败时退回 `pc.PlayerInput.IsPressed(key)`。面板打开时，L/F2 等游戏键让位给面板。

---

## 3. 动作资产与骨骼播放

### 3.1 资产管线

```
Mixamo FBX
  → src/tools/fbx.js 解析（Node，无第三方依赖）
  → src/tools/retarget.js 重定向到 Hun 骨架
  → src/tools/bake.js 烘焙为 bundle.json
      每个 clip：id / fps / frames / bones / data(base64 int16 四元数) / pelvis(base64 int16 cm×10)
  → build-mod.js 把整包内联为 main.js 里的 __BUNDLE__
  → 运行时 prepare() 解码为 Int16 数组
```

`bundle.json` 里的 `data` 每个骨骼每帧 4 个 int16（四元数 ×32767），`pelvis` 每帧 6 个 int16（位移 XYZ + 旋转 XYZW 之外的髋部平移量，单位 0.1 cm）。解码函数是手写的 base64 LUT + 小端 int16。

### 3.2 朝向修正

只有两个片段在源视频里朝向相反，需要整体偏航：

```js
const CLIP_YAW_FIX = { c6: -111.6, c12: 102 };
```

修正通过 `quatFromYaw` 预乘到每根骨骼的四元数上，同时旋转髋部位移。其余片段保持烘焙原样，避免“修一个歪一片”。

### 3.3 运行时采样

每帧：

1. `frame += dt * clip.fps`；
2. 对每根骨骼取相邻两帧四元数做 `qSlerp`；
3. 髋部位移按 `settings.travel` 缩放后插值；
4. 若片段有 `yawQ`，对四元数与位移一起旋转；
5. 计算 `computePose(drivers, pelvisOffset)`，把世界姿态分解为相对父骨的局部变换；
6. `applyPose()` 把每根骨骼写入所有 `PoseableMeshComponent`。

写入使用一个复用的 `UE.Transform` 暂存对象，避免每骨每帧分配结构体导致 JS 堆抖动：

```js
tr.Translation = ...
tr.Rotation = ...
pair.comp.SetBoneTransformByName(name, tr, 1); // 1 = component space
```

### 3.4 替身（PoseableMeshComponent）

玩家与敌人共用同一套思路：原始骨骼网格只负责“隐藏”，屏幕上看到的是运行时创建的 `PoseableMeshComponent` 副本。

```js
const created = actor.AddComponentByClass(
    UE.PoseableMeshComponent.StaticClass(), true, new UE.Transform(), false);
created.SetSkinnedAssetAndUpdate(sourceMesh, true);
created.SetMaterial(i, source.GetMaterial(i));
created.SetComponentTickEnabled(true);
created.K2_SetWorldTransform(source.K2_GetComponentToWorld());
```

关键点：

- 副本必须保持 Tick，否则不渲染；
- 副本顶点姿态完全由 `SetBoneTransformByName` 驱动，不跑动画蓝图；
- 玩家副本挂在玩家 Pawn 上，随 Pawn 移动；
- 敌人副本只在创建时取一次世界变换，因为敌人整场被冻结，舞蹈靠组件空间姿态完成；
- 副本骨骼绑定姿势从敌人自己的骨架读取。舞蹈姿态用这些绑定偏移重建平移，所以大体型 Boss 不会缩成 Hun 的比例（`bindRatio` 只用于诊断）。

### 3.5 淡入淡出

- 开始：先 `captureLivePose('in')` 抓当前站姿，`BLEND_IN_MS = 360 ms` 内从站姿平滑过渡到片段第 0 帧；
- 结束：抓当前站姿，`BLEND_OUT_MS = 320 ms` 从最后一帧过渡回去；
- 淡出期间髋部位移保持舞蹈结束值，避免收尾时人物向前跳一下；
- 动作被移动/攻击打断时用 140 ms 的短淡出。

### 3.6 镜头跟随

片段本身带髋部位移。若把 Pawn 钉死，长位移片段（c11 约 4.6 m、c13 约 8.3 m）会走出画面。

运行时给每个 clip 预计算 `maxTravel`（髋部离原点的最远水平距离），跟随上限为：

```js
limit = max(400, clip.maxTravel * settings.travel + 150)
```

`trackPawn(pelvisOffset)` 按当前帧位移平移 Pawn，镜头自然跟随。片段结束后：

- L 动作：`returnActionHome()` 回到起始点，避免停在墙角；
- 其他演出：若总位移超过 `FAR_FOLLOW_CM` 也回起始点，否则保持镜头跟随结果。

### 3.7 布料与隐藏源

- 玩家衣物以“LeaderPose”方式跟随玩家身体副本；布料组件本身仍挂在 Pawn 上，由游戏自己的骨骼传播带动。
- 敌人衣物是独立骨骼组件，直接跟随 Boss 网格。舞蹈时把它们的 Leader 重新指向舞蹈副本，并用 `K2_AttachToComponent` 把组件挂到副本上，避免位移技能把衣服拖走。演出结束恢复原 Leader 与父子关系。
- 被隐藏的源网格若仍在 Tick，动画通知会继续生成 Niagara 与 Wwise 事件（衣服消失但特效还在）。因此对“有 AnimInstance 且已隐藏”的源组件调用 `SetComponentTickEnabled(false)`，退出时统一恢复。
- Boss 被冻结时还会：停控制器 Tick、停移动、停当前 Montage、`ASC.CancelAllAbilities()`、`AkGameplayStatics.StopActor(actor)` 静音。

---

## 4. L 动作与共舞生命周期

### 4.1 开场解锁

- 首次进入游戏 `modUnlocked = false`，所有玩法关闭；
- 长按 L 1.2 s → `startIntro()`：通过玩家声道播放 `voice/intro/intro.wav`，按 `intro.json` 的时间轴显示旁白字幕；
- 播完 `finishIntro()` 解锁；
- 解锁模式：
  - `once`：写进设置文件 `unlockedOnce=true`，以后不再播；
  - `each`：每次启动都重新长按播放。

### 4.2 按下 L

`gateKeyEdge()` → `customAction()`：

1. 若正在收尾，先 `finishShow()`；
2. 若正在舞蹈，把这次按键排队（`queueAction`），结束后补放；
3. 排除死亡、原生处决 Montage、面板打开；
4. `findActionTarget()` 找 10 m 内最近的有效敌人；
5. 有目标 → `startShow(actor, false, 'action')`；无目标 → `startShow(null, true, 'action')` 单人表演。

### 4.3 站位与朝向

- 若玩家与目标水平距离小于 `ACTION_MIN_GAP_CM = 500`，玩家沿“玩家→敌人”方向后退到 5 m，屏幕上不做黑场；
- `faceTarget()` / `faceSelf()` 让双方转向彼此；
- L 动作中敌人**原地起舞**，不为了凑间距而搬动 Boss；`DANCE_PARTNER_MIN_CM = 350` 的拉近逻辑只用于旧处决演出路径；
- 起始世界变换在转身之后才捕获，保证收尾时朝向一致。

### 4.4 共舞接入时机

- 按下 L 后敌人**立刻冻结**，防止它把正在挥的刀砍进舞蹈开场；
- 舞蹈副本在 `actionDelayMs`（默认 500 ms）后才创建，由 `tickProduct` 中的 `actionInfo.enemyAt` 触发；
- 创建成功后 `actionInfo.coDanced = true`，敌人语音与回声从这一刻启用；
- 非人形敌人（`nonHuman` 列表）不共舞，只跑玩家一侧。

### 4.5 敌人共舞的部件策略

`beginEnemyDance(actor)`：

1. 枚举敌人所有可见网格；
2. 排除布料网格与武器，剩下骨骼匹配数 ≥ `ENEMY_BONE_MIN = 10` 的才算“可舞身体”；
3. 每个身体建一个 `PoseableMeshComponent` 副本，复制材质、绑定骨骼、记录绑定姿势；
4. 布料/挂饰分两类：
   - 有自己 AnimInstance 的布料：Leader 重指向舞蹈副本 + 挂到副本；
   - 纯装饰/武器：保持原位或标记跳过；
5. 隐藏原始身体网格，显示副本；
6. 每 200 ms `enforceEnemyDance()`：
   - 重新隐藏被蓝图重新显示的原部件；
   - 重新挂回掉落的衣物；
   - 重新显示副本；
   - 每两次扫描做一次“同资产分身”清扫，处理位移技能留下的影子克隆；
7. `endEnemyDance()` 用 `K2_DestroyComponent` 销毁所有副本并恢复 Leader/父子关系。

舞蹈结束后，Boss 本体可能仍留有“同资产的分身”，这是当前策略的已知现象：优先保证收尾干净、不断肢，不为了消灭分身而误删本体。

### 4.6 结束

`finishShow()` 顺序：

1. 记录演出信息（片段、时长、目标、淡入淡出、位移、语音计划）；
2. 玩家回位或保留跟随结果；
3. 恢复布料 Leader、隐藏副本、恢复源网格 Tick；
4. 销毁敌人舞蹈副本；
5. 动作共舞成功时：
   - `startEnemyTalk()` 安排舞后独白；
   - `daysOnDance(target)` 触发寿数 +1；
6. 解锁敌人、解除玩家锁定、撤销/延时撤销无敌；
7. 清字幕、清提示、清声道。

---

## 5. 语音系统

### 5.1 声道

| 声道 | 请求文件 | 用途 |
|---|---|---|
| 玩家 | `voice/play.txt` | 动作台词、开场旁白、玩家“寿来！！” |
| 敌人 | `voice/play2.txt` | 敌人回声、舞后独白、野兽吠叫 |

停止分别用 `stop.txt` / `stop2.txt`。两个声道对应两个独立 PowerShell 进程，因此可以同时说话。

### 5.2 请求文件格式

每行一个字段，UTF-8 无 BOM：

```
<token>
<绝对路径.wav>
<pan -1..1>
<gain 0..1 或 >1>
[now]
```

- `token`：`时间戳-序号`，用于 ack 对账；
- `pan`：负左正右；
- `gain`：1 表示不处理，直接播放原文件；其他值触发 C# PCM 混音；
- 第五行 `now`：优先级请求，立即停当前声音并跳过 1 s 间隔。

守护进程轮询约 100 ms，播放后写 `ack.txt` / `ack2.txt`；停播写 `stop*.txt`。

### 5.3 PowerShell 守护进程

`ue4ss-mod/PBZShoulaiVoice/Scripts/shoulai_voice_daemon.ps1`：

- 启动参数带声道后缀，读写对应 `play*/stop*/ack*`；
- 内嵌 C# 类 `PbzVoicePcm.PanWav`：读 WAV → 按 pan 做等功率声像 → 按 gain 缩放 → 写临时 WAV；
- `System.Media.SoundPlayer` 播放，`Stop()` 停播；
- 若请求时上一首仍在播，默认等它播完 + 1 s 间隔再播；带 `now` 则先停再放；
- 每 5 s 写心跳文件；心跳过期且启动宽限期结束后自行退出；
- PID 写 `%TEMP%/pbz_shoulai_voice*.pid`，Lua 重启前按 PID + `IMAGENAME powershell.exe` 过滤清理，避免杀错进程；
- 临时混音 WAV 在停播/退出时删除。

Lua 侧 `PBZShoulaiVoice/main.lua` 负责：

- 从自身目录向上找到 `8za_v2.exe`，定位 `Content/Paks/~mods/pbz-shoulai/voice`；
- 用 `wscript.exe //B` 启动 VBS，VBS 再隐藏启动 PowerShell（无控制台窗口）；
- 心跳定时器每 5 s 检查两个进程，缺失就重启；
- 写 `ue4ss.txt` 报告启动结果。

### 5.4 语音包路由

数据全部在 `voice/enemy/`：

```
voice/enemy/
  map.json          默认包、非人形列表、类型→包、boss 短名
  names.json        类名→中文名、是否 Boss
  folders.txt       人工可读的包说明（构建不读）
  default/          line01..line20.wav + line-text.json
  hongyi/           line01..line30.wav + line-text.json
  ...
```

`map.json` 结构：

```json
{
  "default": ["default"],
  "nonHuman": ["BP_Monster_Dog", "..."],
  "labels": { "hongyi": "红衣女剑客", "dashixiong": "大师兄" },
  "types": [
    { "match": ["BP_Monster_EMei_Sword_Top"], "dirs": ["hongyi"] },
    { "match": ["BP_Monster_HuaShan_Blue", "BP_Monster_HuaShan_JianOu"], "dirs": ["dashixiong"] }
  ]
}
```

匹配规则：

- 目标类名做**子串**匹配，从上到下第一条命中生效；
- 更具体的长类名必须排在短类名之前；
- `dirs` 是候选池，实例按自身 key 固定抽一个包（同一敌人一辈子一个音色）；
- `labels` 是专属包的短名兜底；有 label 的包视为“专属 Boss 包”，解锁 1–3 句回声和 4 句以后独白；
- 普通敌人只重复自己的单句“寿回”，没有独白。

### 5.5 玩家台词

- `voice/take01..takeNN.wav`：动作台词池；
- `voice/lines/line01..line20.wav` + `line-text.json`：闲时上下文台词；
- 构建时用 WAV 头算出每条真实时长，内联为 `VOICE_MS` / `LINE_MS`；
- 选段逻辑：预测当前声道还要多久空出来（`channelStartDelay` = 剩余 + 120 ms），只有“延迟 + WAV 时长”能塞进片段剩余时间才播；否则本次跳过，不硬切。

### 5.6 敌人回声（共舞中）

- 专属 Boss 包：第 1–3 句循环，每次玩家开一段动作回一句；
- 普通敌人：固定同一句；
- 若上一句还没播完：
  - 专属 Boss 默认排队，等它播完再回，避免“同一声喊叫反复重启”；
  - 如果排队后会在舞蹈结束之后才播完，直接丢弃（`voice.echoSkip`）；
- 舞蹈结束立即 `stopEnemyChannel('show-end')` 清空敌人声道，再进入独白阶段。

### 5.7 舞后独白

`startEnemyTalk()`：

- 只对专属 Boss 包生效，且包内行数 > 3；
- 从第 `ENEMY_ECHO_LINES + 1 = 4` 句开始；
- 舞蹈结束后 `ENEMY_TALK_DELAY_MS = 2000 ms` 开始第一句；
- 之后每句播完再等 `ENEMY_TALK_INTERVAL_MS = 20000 ms` 掷一次 `enemyTalkChance`（默认 0.5）；
- 目标死亡、失效、玩家进入新演出时取消；
- 说话人姓名优先 `labels`，其次 `names.json`；普通敌人显示“敌人”。

### 5.8 声像与距离增益

`enemyVoiceMixFor(target)`：

```js
// 以摄像机 yaw 计算右向量，投影得到 pan
pan = (dx * -sin(yaw) + dy * cos(yaw)) / flat;   // 再夹到 ±0.8
gain = max(0.35, min(1, 1 - max(0, dist - 200) / 1800 * 0.65)) * voiceGain();
```

- 200 cm 内不衰减；
- 200 → 2000 cm 线性衰减到 0.35；
- 再乘面板音量 `voiceGain()`；
- 玩家声道不参与声像，始终居中。

### 5.9 字幕与语音对齐

PowerShell 轮询 + 间隔意味着“请求时刻”不等于“出声时刻”。运行时不直接显示字幕，而是维护一个 `pendingCaptions` 队列：

- 预计开始时刻 = `now + channelStartDelay(...)`；
- 到点才显示；
- 玩家与敌人同时说话时，敌人占底部双行，玩家移到左侧列，并在本次舞蹈内保持左列；
- 演出结束清空所有待显示字幕。

### 5.10 开场旁白

`voice/intro/intro.json`：

```json
{
  "file": "intro.wav",
  "endMs": 0,
  "lines": [
    { "s": 0, "e": 3000, "who": "魂", "text": "……" }
  ]
}
```

构建时内联为 `INTRO`；运行时用墙钟推进字幕，`endMs` 或最后一句 `e` 作为解锁时刻。

---

## 6. 原生桥（PBZShoulaiNative）

### 6.1 职责

只做两件 PuerTS 绑定拿不到的事：

1. 读取 `DeflectComponent.ReceiveFrames`（即将命中的攻击列表）；
2. 写入 `PBZCharacter_Player` CDO 的 `SetForcePerfectDeflectCVar`。

它不修改原生处决、不 Hook `ProcessEvent`。

### 6.2 文件协议

JS 每 5 s 写一次 `bridge.txt`：

```
v=1
seq=<递增序号>
gen=<演出代号>
state=idle|dance|ending
kind=action|attack|exec
armed=0|1
target=<目标类名或 none>
at=<毫秒时间戳>
```

Lua 每 2 个 Tick 写一次 `native.json`：

```json
{
  "v": 1,
  "gen": 0,
  "state": "...",
  "incoming": {
    "eta": 0.42,
    "isDodge": true,
    "strength": "Heavy",
    "handle": "...",
    "hit": 123.45
  },
  "count": 3,
  "cvar": false,
  "cvarErr": "",
  "gameTime": 123.4,
  "at": 1234567890
}
```

JS 每 150 ms 读一次 `native.json`，用于提示/诊断；核心玩法不依赖它也能跑。

### 6.3 Lua 实现

- 轮询：`LoopInGameThreadAfterFrames(6, body)`，旧版本退回 `LoopAsync(100)`；
- 找玩家：`FindFirstOf('PlayerController')` → `pc.Pawn` → `pc:GetWorld()`；
- 找 DeflectComponent：`FindAllOf('DeflectComponent')`，按 `GetOwner()` 地址与 Pawn 比对；
- 游戏时间：`StaticFindObject('/Script/Engine.Default__GameplayStatics')` → `GetTimeSeconds(world)`；
- 敌人帧：`ReceiveFrames:ForEach`，读 `HitGameTime`、`IsDodge/bIsDodge`、`DeflectStrength.TagName`；
- CDO：`StaticFindObject('/Script/ProjectPBZ.Default__PBZCharacter_Player')` → `SetForcePerfectDeflectCVar(bool)`；
- 地图切换：`RegisterLoadMapPreHook` / `RegisterLoadMapPostHook` 清状态、关 CVar；
- 配置：`native-config.txt`（`autoDeflect=0` 默认关闭，`log=1`）。

---

## 7. UI 系统

### 7.1 字幕

不使用 HUD 的现有字幕控件，而是自建一个全屏 `CanvasPanel`：

```js
const panel = new UE.CanvasPanel(gi);
const slot = new UE.GameViewportWidgetSlot();
slot.Offsets = new UE.Margin();
slot.ZOrder = 1000003;
slot.bAutoRemoveOnWorldRemoved = false;
viewport.AddWidget(panel, slot);
panel.SetVisibility(UE.ESlateVisibility.HitTestInvisible);
```

每个文本用锚点定位到画面比例，分辨率无关：

| 元素 | 锚点/顶部 | 字号 |
|---|---|---|
| 底部说话人 | 80% | 18 |
| 底部台词 | 84% | 22 |
| 左列说话人 | 47% | 16 |
| 左列台词 | 51% | 20 |

字体：

- 从游戏自带 TextStyle CDO 取 `Font`；
- 新建 `UE.SlateFontInfo`，复制 FontMaterial/OutlineSettings/LetterSpacing；
- 把 `FontObject` 换成 `ZH_FZKaiTi_Font`（楷体），`TypefaceFontName = 'Default'`；
- 白色字 + 2 px 黑色描边，近似原生对白样式。

布局有两套策略：

1. `canvas`：`AddChildToCanvas` + `SetAnchors/SetAlignment/SetAutoSize`；
2. `slot`：退回普通 `AddChild` + Slot 属性写入。

显示后 300 ms 做一次几何自检；若测量不到尺寸，自动换另一套策略重建一次，避免版本更新后字幕静默消失。

### 7.2 交互提示

`ensureOverlay()` 建立一个 ZOrder 更低的提示层，`setOverlay(text)` 用 `TextBlock` 显示“按 L 共舞”“动作结束后才能打开设置”等短提示。

### 7.3 设置面板

面板是“水墨纸”风格的单页半屏窗口：

- 底图：`panel-bg.png`，运行时用 `UE.KismetRenderingLibrary.ImportFileAsTexture2D(gi, absPath)` 导入为临时 `UTexture2D`；
- 窗口矩形：`PANEL_RECT = {x:0.20, y:0.195, w:0.60, h:0.610}`；
- 一个 `CanvasPanel`（ZOrder 1000004）承载底图、标题、行、滚动条和确认框；
- 所有行都是 `TextBlock`，选中项用【】和金色高亮；
- 列表可滚动（PageUp/PageDown、Home/End），高级设置整段可折叠；
- 纯键盘/手柄，不显示鼠标，不接鼠标点击。

输入：

- 打开后 `SetInputMode_GameAndUIEx` + `DisableInput` 拦游戏输入；
- 关闭后 `SetInputMode_GameOnly` + `EnableInput`；
- 暂停用 `SetGlobalTimeDilation(gi, 0.0001)`，不用 `SetGamePaused`，因为 MOD 自己全是墙钟定时器；
- 关闭面板恢复原时间膨胀值。

确认框：

- 危险操作（回退寿数到 66 天）弹二次确认；
- ←→ 选择，Enter/A 确认，Esc/B 取消。

设置持久化：

- 路径：`Content/Paks/~mods/pbz-shoulai-settings.json`；
- 读：`UE.EasyCsv.LoadStringFromLocalFile`（直接返回或 `$ref` 出参两种形态都试）；
- 写：`UE.EasyCsv.SaveStringToFileWithFullPath(JSON, absPath)`；
- 首次加载失败就用默认值，不阻塞启动。

主要设置项（与面板实际分组一致）：

| 分组 | 行/动作 | 说明 |
|---|---|---|
| 键位设置 | 键盘触发按键、手柄触发按键 | 长按解锁也使用同一个键 |
| 动画设置 | 动作长度、共舞范围 | 动作长度分短/中/长；共舞范围决定敌人是否一起起舞 |
| 语音设置 | 语音范围、音量大小 | 语音范围控制敌人是否开口；音量下次开口生效 |
| 战斗设置 | 无敌效果时长 | 动作结束后的额外无敌时间 |
| 寿数设置 | 寿数加成 | 关 / 每个敌人一次 / 每次共舞 +1 |
| 高级·动作细节 | 播放顺序、触发距离、敌方延迟、动作位移、Boss 动作位移 | 顺序/随机、10 m 触发、敌人加入延迟、位移保留比例 |
| 高级·界面设置 | 打开菜单时暂停、解锁方式 | 时间膨胀暂停；仅首次/每次开场 |
| 高级·语音与台词 | 语音冷却、舞后独白、闲时台词 | 独白最短间隔、真正开口概率、闲时自言自语概率 |
| 高级·寿数设置 | 回退至 66 天 | 二次确认后写绝对值 |
| 高级·显示 | 动作名称显示 | 左上角显示当前片段名，诊断用 |
| 底部动作 | 恢复默认设置 | 选项回默认；寿数记录与解锁状态保留 |

---

## 8. 寿数（RemainingDays）系统

### 8.1 数据来源

寿数只存在于高级存档的 JSON 里，没有常驻 Actor 字段。存档 `.sav` 是封闭容器，不能直接改文件，所以走游戏自己的子系统：

```js
UE.PBZSaveLoadSubsystem
  → SubsystemBlueprintLibrary.GetGameInstanceSubsystem(gi, cls)
  → 找不到再试 GetEngineSubsystem
```

读：

- `SaveJsonObjectToString()` 打印整份高级存档；
- 在文本中用正则找唯一的 `"RemainingDays": <int>`；
- 逐段解析顶层 section，取出 `"Player"` 的原文。

写：

- 不 `JSON.parse`/`stringify` 整份文档（int64 会经 JS double 丢精度）；
- 只替换 `RemainingDays` 的数字位；
- 把 `Player` 段原文塞进 `FJsonObjectWrapper.JsonString`；
- `SaveAdvancedObjectDataAndSync('Player', wrapper)`；
- `MarkAdvancedSaveDirty()` + `SaveAdvancedSaveGameNow()` 推入 `.sav`。

### 8.2 写入优先级

不同版本里真正持有实时字段的对象不同，`daysBump(count)` 依次尝试：

1. `daysBumpAttributes`：Pawn 的 AttributeSet；
2. `daysBumpPawn`：Pawn 自身字段；
3. `daysBumpRecords`：`PBZGameSystem.CycleRecords[]` 中 `RemainingDays` 与存档快照相等的记录，写入后读回验证；
4. `daysBumpSettlement`：`SettlementData.RemainingDays`。

每一步都带读回校验；失败不记账，下次还能重试。

### 8.3 模式

- `off`：不写；
- `once`：每个敌人 key 只加一次，key 存在设置文件 `daysDone` 里，最多 400 个；
- `every`：每次共舞成功都加 1。

只有“L 动作且敌人真正共舞”才算，单人动作不算。

### 8.4 回退至 66 天

- `DAYS_RESET_TARGET = 66`；
- 面板执行前弹确认框；
- 直接写绝对值 66，并读回验证；
- 已是 66 天则提示“当前已是 66 天”。

---

## 9. 文件与数据格式总表

| 文件 | 位置 | 生产者 | 消费者 | 用途 |
|---|---|---|---|---|
| `main.js` | `PBZModLoader/mods/pbz-shoulai/` | build-mod | PuerTS | 全部玩法逻辑 |
| `panel-bg.png` | 同上 | 设计资产 | main.js | 面板底图 |
| `pbz-shoulai-settings.json` | `Content/Paks/~mods/` | main.js | main.js | 设置持久化 |
| `pbz-shoulai-status.json` | 同上 | main.js | 调试/诊断 | 运行状态快照 |
| `bridge.txt` | `Content/Paks/~mods/pbz-shoulai/` | main.js | Native Lua | 演出意图 |
| `native.json` | 同上 | Native Lua | main.js | 原生命中/时间/CDO 状态 |
| `play.txt` / `stop.txt` | `.../voice/` | main.js | 玩家声道守护 | 播放/停止请求 |
| `play2.txt` / `stop2.txt` | 同上 | main.js | 敌人声道守护 | 播放/停止请求 |
| `ack.txt` / `ack2.txt` | 同上 | 守护进程 | 诊断 | 播放确认 |
| `pbz_shoulai_voice*.pid` | `%TEMP%` | 守护进程 | Voice Lua | 进程清理 |
| `pbz_shoulai_voice_beat*.txt` | `%TEMP%` | 守护进程 | Voice Lua | 心跳 |
| `map.json` | `.../voice/enemy/` | 人工/工具 | 构建 | 类名→语音包 |
| `names.json` | 同上 | 清单导出 | 构建 | 类名→中文名/Boss 标记 |
| `folders.txt` | 同上 | 人工 | 无 | 包说明 |
| `line-text.json` | 每个语音包内 | Append-BossLines | 构建 | 第 n 句字幕 |
| `intro.json` | `.../voice/intro/` | 人工 | 构建 | 开场旁白时间轴 |
| `native-config.txt` | `.../pbz-shoulai/` | 构建 | Native Lua | `autoDeflect` / `log` |
| `bundle.json` | `src/out/` | bake.js | build-mod | clip 包源数据 |
| `main.js` 内 `__BUNDLE__` | 构建产物 | build-mod | main.js | base64 动作包 |

---

## 10. 接口清单

### 10.1 PuerTS / UE 基础

| 接口 | 用途 |
|---|---|
| `require('ue')` / `require('puerts')` | 取引擎绑定与启动参数 |
| `puerts.argv.getByName('GameInstance')` | 取 GameInstance |
| `UE.GameplayStatics.GetPlayerCharacter/GetPlayerPawn/GetPlayerController` | 取玩家对象 |
| `UE.GameplayStatics.GetGlobalTimeDilation/SetGlobalTimeDilation` | 面板暂停 |
| `UE.KismetSystemLibrary.GetProjectContentDirectory` | 定位 Content 目录 |
| `UE.KismetSystemLibrary.ConvertToAbsolutePath` | 相对路径转绝对路径 |
| `UE.KismetSystemLibrary.IsValid` | 对象有效性 |
| `UE.KismetMathLibrary.FindLookAtRotation` | 测试跳转时的镜头朝向 |
| `UE.Object.Load(path)` | 加载 TextStyle CDO |
| `UE.EasyCsv.LoadStringFromLocalFile` | 读设置/桥文件 |
| `UE.EasyCsv.SaveStringToFileWithFullPath` | 写设置/请求/状态 |
| `new UE.Key(name)` | 构造按键 |
| `pc.IsInputKeyDown(key)` / `pc.PlayerInput.IsPressed(key)` | 按键读取 |
| `pc.DisableInput/EnableInput` | 面板拦输入 |
| `pc.SetControlRotation` | 测试用镜头朝向 |
| `pc.PlayerCameraManager.GetCameraLocation/GetCameraRotation` | 声像计算的摄像机位姿 |
| `UE.AkGameplayStatics.StopActor(actor)` | 停 Wwise 声音（冻结敌人/旧处决残响） |

### 10.2 角色与组件

| 接口 | 用途 |
|---|---|
| `actor.AddComponentByClass(UE.PoseableMeshComponent.StaticClass(), ...)` | 创建舞蹈替身 |
| `comp.SetSkinnedAssetAndUpdate(mesh, true)` | 给替身绑定骨骼网格 |
| `comp.GetSkinnedAsset()` / `GetSkeletalMeshAsset()` | 读源网格 |
| `comp.SetBoneTransformByName(name, tr, 1)` | 写骨骼组件空间姿态 |
| `comp.GetBoneTransformByName(name, 1)` | 读绑定姿势 |
| `comp.K2_DestroyComponent` | 销毁替身 |
| `comp.SetVisibility` / `SetHiddenInGame` / `IsVisible` | 显隐 |
| `comp.SetComponentTickEnabled` / `IsComponentTickEnabled` | 暂停隐藏源动画 |
| `comp.K2_GetComponentToWorld` / `K2_SetWorldTransform` | 世界变换 |
| `comp.GetNumMaterials/GetMaterial/SetMaterial` | 复制材质 |
| `comp.GetLeaderPoseComponent/SetLeaderPoseComponent` | 布料 Leader 重指向 |
| `comp.K2_AttachToComponent` / `SetRelativeTransform` / `GetRelativeTransform` | 布料挂接 |
| `comp.GetAttachParent/GetAttachSocketName` | 记录/恢复挂接 |
| `actor.K2_SetActorLocation` / `TeleportTo` | 站位调整 |
| `movement.StopMovementImmediately/DisableMovement` | 冻结敌人移动 |
| `ctrl.SetActorTickEnabled(false)` | 冻结敌人控制器 |
| `mesh.GetAnimInstance()` → `GetCurrentActiveMontage/StopAnimMontage` | 停敌人当前招式 |
| `ASC.CancelAllAbilities()` | 取消敌人已启动技能 |
| `new UE.HitResult()` | 传送碰撞检测 |

### 10.3 UMG / Slate

| 接口 | 用途 |
|---|---|
| `UE.CanvasPanel` | 字幕层、面板层 |
| `UE.GameViewportWidgetSlot` + `UE.Margin` | 全屏挂载 |
| `UE.TextBlock` | 所有文本 |
| `UE.Border` / `UE.Image` | 面板底板、滚动条 |
| `UE.Anchors` / `UE.Vector2D` | 比例锚点 |
| `UE.SlateFontInfo` / `UE.FontOutlineSettings` | 楷体 + 描边 |
| `UE.LinearColor` / `UE.SlateColor` | 颜色 |
| `UE.ESlateVisibility` | 显隐模式 |
| `UE.KismetRenderingLibrary.ImportFileAsTexture2D` | 导入面板 PNG |
| `UE.WidgetBlueprintLibrary.SetInputMode_GameAndUIEx/SetInputMode_GameOnly` | 面板输入模式 |

### 10.4 存档 / 寿数

| 接口 | 用途 |
|---|---|
| `UE.PBZSaveLoadSubsystem.StaticClass()` / `loadClassSafe('/Script/ProjectPBZ.PBZSaveLoadSubsystem')` | 取子系统类 |
| `UE.SubsystemBlueprintLibrary.GetGameInstanceSubsystem/GetEngineSubsystem` | 实例化子系统 |
| `sub.SaveJsonObjectToString()` | 读整份高级存档 JSON |
| `sub.SaveAdvancedObjectDataAndSync(id, wrapper)` | 写单个 section |
| `sub.SaveAdvancedObjectData(id, wrapper)` | 备用写接口 |
| `sub.MarkAdvancedSaveDirty()` / `SaveAdvancedSaveGameNow()` | 推入 `.sav` |
| `sub.GetAdvancedObjectJsonWrapper` / `GetAdvancedSaveJsonObject` | 旧版兼容读法 |
| `sub.SaveObjects` / `sub.SettlementData` | 实时对象/结算数据 |
| `PBZGameSystem.CycleRecords[].PBZCycleRecord.RemainingDays` | 周目寿数字段 |

### 10.5 UE4SS（Lua）

| 接口 | 用途 |
|---|---|
| `FindFirstOf('PlayerController')` | 找玩家控制器 |
| `FindAllOf('DeflectComponent')` | 找玩家的弹反组件 |
| `StaticFindObject('/Script/Engine.Default__GameplayStatics')` | 游戏时间 |
| `StaticFindObject('/Script/ProjectPBZ.Default__PBZCharacter_Player')` | 写 CDO CVar |
| `RegisterLoadMapPreHook/RegisterLoadMapPostHook` | 切图清理 |
| `LoopInGameThreadAfterFrames(6, fn)` / `LoopAsync(100, fn)` | 轮询调度 |
| `io.open` / `io.write` | 读写协议文件 |
| `os.execute` / `os.getenv` / `os.time` / `os.remove` | 启动守护、PID/心跳 |

### 10.6 系统层

| 接口 | 用途 |
|---|---|
| PowerShell `System.Media.SoundPlayer` | 播放 WAV |
| 内嵌 C# `PbzVoicePcm.PanWav` | PCM 声像/增益烘焙 |
| `wscript.exe //B` + VBS | 无窗口启动守护 |
| `taskkill /FI PID eq ... /FI IMAGENAME eq powershell.exe` | 安全清理旧进程 |
| `System.IO.Compression.ZipFile`（打包脚本） | 生成发布 zip |

---

## 11. 构建、测试、部署、发布

### 11.1 目录

```
pbz-execution-mod/
  src/tools/
    mod-template.js        源码（占位符）
    build-mod.js           内联 bundle/语音/面板并部署
    harness.js             Node 假 UE 回归
    pack-release.js        发布目录 + zip
    fbx.js / retarget.js / bake.js   动作管线
  src/out/
    bundle.json            动作源包
    main.js                构建产物
  mod/pbz-shoulai/
    main.js                项目副本
    panel-bg.png
    voice/                 WAV、map.json、names.json、intro
  ue4ss-mod/
    PBZShoulaiNative/Scripts/main.lua
    PBZShoulaiVoice/Scripts/main.lua + daemon.ps1 + daemon.vbs
  src/release/             install.ps1/uninstall.ps1/说明模板
  dist/                    发布包
  docs/                    清单与本文档
```

### 11.2 构建

```bash
PBZ_JS_ONLY=1 node src/tools/build-mod.js   # 只刷新 main.js（游戏运行中推荐）
node src/tools/build-mod.js                 # 全量：main.js + voice + UE4SS + mods.ini
```

`build-mod.js` 做这些事：

1. 读 `bundle.json`，丢弃超过 460 帧的源视频片段；
2. 读 `voice/take*.wav`、`lines/line*.wav`、`enemy/*/line*.wav`、`line-text.json`，用 WAV 头计算真实毫秒数；
3. 读 `map.json` / `names.json` / `intro.json`；
4. 把 `__BUNDLE__`、`__VOICE_MS__`、`__LINE_MS__`、`__LINE_TEXT__`、`__ENEMY_VOICE__`、`__INTRO__` 替换进模板；
5. 写 `src/out/main.js` 并复制到游戏 mod 目录与项目 `mod/pbz-shoulai/`；
6. 全量模式额外：
   - 复制 `voice/` 到 `Content/Paks/~mods/pbz-shoulai/voice`；
   - 安装 `PBZShoulaiVoice`、`PBZShoulaiNative`；
   - 更新 `mods.txt` / `mods.json`；
   - 关掉 8 个高开销 UE4SS Hook（`HookUObjectProcessEvent` 等）；
   - 首次生成 `native-config.txt`，之后不覆盖；
   - 更新 `mods.ini` 的 `pbz-shoulai=1`。

注意：`PBZ_JS_ONLY=1` 会跳过语音复制。新增/修改语音包后必须做一次全量构建，或手动同步 `voice/enemy` 到游戏目录。

### 11.3 回归（harness）

```bash
node src/tools/harness.js
```

它用一个最小假 UE 命名空间执行真正的 `out/main.js`：

- 假时钟：`Date.now = () => clock`，按需推进；
- 假 GameInstance / Pawn / Controller / 骨骼组件 / UMG / EasyCsv / 存档子系统；
- 记录骨骼写入次数、目标骨名、文件写入、字幕显示、语音请求；
- 覆盖：淡入淡出、单人动作、敌人共舞、语音路由、回声、舞后台词、寿数 +1、开场解锁、面板设置、状态落盘；
- 输出汇总 JSON 与断言失败列表。

发布前必须 harness 全绿，并且游戏内重启实测一次（脚本正确不等于画面正确）。

### 11.4 发布

```bash
node src/tools/pack-release.js
```

它会：

1. 校验 `mod/pbz-shoulai/main.js` 不含 `diag:true`、桥心跳是 5 s；
2. 校验已部署 `main.js` 与项目副本 MD5 一致（防止拿旧脚本打包）；
3. 统计敌人语音包数量；
4. 按参考 MOD 的结构 staging：
   ```
   files/ProjectPBZ/PBZModLoader/mods/pbz-shoulai/main.js
   files/ProjectPBZ/PBZModLoader/mods/pbz-shoulai/panel-bg.png
   files/ProjectPBZ/Content/Paks/~mods/pbz-shoulai/voice/...
   files/ProjectPBZ/Content/Paks/~mods/pbz-shoulai/native-config.txt
   files/platform/steam/ue4ss/Mods/PBZShoulaiVoice/...
   files/platform/steam/ue4ss/Mods/PBZShoulaiNative/...
   install.ps1 / uninstall.ps1 / .bat / 安装说明 / 版本信息
   ```
5. 过滤运行期临时文件（`play*.txt`、`stop*.txt`、`ack*.txt`、`*.pid`、`pan*.wav`、`bridge.txt`、`native.json` 等）；
6. 中文脚本写成 UTF-8 **带 BOM** + CRLF；
7. 用 PowerShell 5.1 语法解析器检查 `install.ps1` / `uninstall.ps1`；
8. 调 `scripts/Pack-Project.ps1` 生成 zip，并打印大小与 SHA256。

`install.ps1` 把 `files/` 镜像到游戏根目录；安装前把 `mods.ini`、`mods.txt`、`mods.json`、`UE4SS-settings.ini` 备份到 `_mod_backup_<时间戳>/`，并写入 hook 原值清单。`uninstall.ps1` 删除四个 MOD 目录、从三份 mod 列表里移除启用项，再按清单只恢复被安装器改过的 UE4SS hook 开关，不覆盖用户后来的编辑；`pbz-shoulai-settings.json` 与状态文件保留，方便重装后沿用设置。

### 11.5 游戏内验证流程

1. 关闭游戏（UE4SS 会锁住 `Mods` 与 `voice` 目录）；
2. 全量构建；
3. 启动游戏，长按 L 播开场；
4. 靠近敌人按 L：确认面对面、双方动作、语音、字幕、收尾回位；
5. 打开面板：确认键盘/手柄导航、暂停、确认框、设置保存；
6. 检查 `pbz-shoulai-status.json` 与 `ue4ss.txt` 无报错；
7. 重启游戏，确认设置持久化与“每个敌人一次”记账。

---

## 12. 已知限制与风险

1. **路径硬编码**：构建脚本写死 `C:\SteamLibrary\steamapps\common\PBZ`。换盘/换库需要改 `build-mod.js` 与 `pack-release.js`。
2. **必须重启游戏**：UE4SS 与 PuerTS 都在启动时加载，热改 `main.js` 后建议重启；UE4SS 目录在游戏运行时被占用。
3. **JS-only 构建不同步语音**：新增语音包后只跑 `PBZ_JS_ONLY=1` 会导致游戏里没有新 WAV。
4. **Wwise 之外播放**：自定义语音不受游戏音量滑条控制，也不参与游戏内空间衰减；声像是静态烘焙，镜头快速转动时不会实时更新。
5. **两个 PowerShell 进程**：需要系统允许 `wscript.exe` / PowerShell 执行；杀毒软件可能拦截隐藏进程（发布说明需提示加白）。
6. **字体依赖**：楷体来自游戏自带 `ZH_FZKaiTi_Font`；游戏更新移除该资产时字幕会退回默认字体。
7. **Canvas 布局依赖**：字幕有两套策略并带 300 ms 自检，但极端分辨率/UI 缩放仍可能错位；面板按 16:9 的 60% 宽窗口设计。
8. **骨骼接口差异**：`GetSkinnedAsset`/`GetSkeletalMeshAsset`、`GetLeaderPoseComponent` 等在不同引擎小版本可能缺失，代码里都有 fallback，但极端情况下会退化为“衣物不跟随”。
9. **敌人同舞残留分身**：位移类技能可能留下同资产影子克隆，当前策略会清扫一部分，但不保证全清；优先保证本体与收尾正确。
10. **寿数写入依赖存档子系统**：不同版本字段持有者不同，代码按 AttributeSet → Pawn → CycleRecords → SettlementData 依次尝试；全部失败时只记录，不破坏存档。
11. **UE4SS Hook 必须关闭**：若用户手动把 `HookUObjectProcessEvent` 改回 1，舞蹈帧率会骤降。
12. **发布包较大**：语音 WAV 未压缩进 pak，zip 约 226 MB；解压/安装需要预留空间。
13. **诊断模式**：`diag:true` 会高频写状态文件，发布构建会强制检查并拒绝打包。

---

## 13. 关键源码索引

| 功能 | 文件 | 关键函数/常量 |
|---|---|---|
| 启动与调度 | `src/tools/mod-template.js` | 顶部 require、`POLL_MS`、`TICK_MS`、`tickProduct` |
| clip 解码 | 同上 | `decode64`、`i16`、`prepare`、`CLIP_YAW_FIX` |
| 姿态计算 | 同上 | `qMul/qSlerp/qNorm`、`computePose`、`computeOffset` |
| 姿态写入 | 同上 | `applyPose`、`applyEnemyPose`、`scratchTransform` |
| 播放循环 | 同上 | `tickPlay`、`beginEnding`、`tickEnding`、`finishShow` |
| 玩家替身/布料 | 同上 | 副本创建、`bindClothLeaders`、`pinClothWorld`、`restoreClothLeaders` |
| 敌人共舞 | 同上 | `makeEnemyCopy`、`beginEnemyDance`、`enforceEnemyDance`、`endEnemyDance` |
| 冻结/站位 | 同上 | `freezeEnemy`、`spaceEnemyForDance`、`spacePlayerFromTarget`、`faceTarget` |
| L 触发 | 同上 | `gateKeyEdge`、`customAction`、`queueAction` |
| 开场解锁 | 同上 | `startIntro`、`tickIntro`、`finishIntro`、`INTRO_HOLD_MS` |
| 语音请求 | 同上 | `writeVoiceRequest`、`playerVoiceBody`、`playEnemyFile` |
| 语音路由 | 同上 | `enemyVoiceEntry`、`bossLabel`、`enemyNameFor` |
| 回声/独白 | 同上 | `startEnemyEcho`、`startEnemyTalk`、`enemyTalkLine` |
| 声像 | 同上 | `cameraView`、`enemyVoiceMixFor` |
| 字幕 | 同上 | `ensureSubtitleCanvas`、`attachSubtitlePart`、`setSubtitle`、`tickPendingCaption` |
| 面板 | 同上 | `ensurePanel`、`renderPanel`、`panelKeyEdge`、`panelPauseWorld` |
| 寿数 | 同上 | `daysSubsystemNow`、`daysReadString`、`daysWriteSection`、`daysBump`、`daysOnDance`、`resetDaysTo66` |
| 原生桥 JS 侧 | 同上 | `writeBridge`、`tickNativeBridge`、`BRIDGE_WRITE_MS` |
| 原生桥 Lua | `ue4ss-mod/PBZShoulaiNative/Scripts/main.lua` | `find_player`、`find_deflect`、`read_incoming`、`apply_cvar` |
| 语音 Lua | `ue4ss-mod/PBZShoulaiVoice/Scripts/main.lua` | 守护启动、心跳、重启 |
| 语音守护 | `ue4ss-mod/PBZShoulaiVoice/Scripts/shoulai_voice_daemon.ps1` | 轮询、`PanWav`、`SoundPlayer`、ack/heartbeat |
| 构建 | `src/tools/build-mod.js` | 占位符替换、语音包读取、UE4SS 安装、Hook 关闭 |
| 回归 | `src/tools/harness.js` | 假 UE、假时钟、断言 |
| 发布 | `src/tools/pack-release.js` | staging、校验、BOM/CRLF、zip |
| 语音入包 | `scripts/Append-BossLines.py` | 新增 boss 语音包、响度归一、字幕表 |
| 语音处理 | `scripts/Process-SouhuiVoice.py` | 解码/切分/归一 |
| 发布压缩 | `scripts/Pack-Project.ps1` | PowerShell 5.1 压缩 zip |

---

## 14. 新增一个专属 Boss 语音包的最小步骤

1. 在 `voice/enemy/<英文目录>/` 放入 `line01..lineN.wav`（44.1 kHz / 16-bit / 立体声）和 `line-text.json`；
2. 第 1–3 句写共舞回声，第 4 句起写舞后独白；普通敌人只需 1 句；
3. `map.json`：
   - `labels` 加短名；
   - `types` 加类名匹配（长类名在前）；
4. `names.json` 加中文名与 `boss: true`；
5. `folders.txt` 加一行说明；
6. 跑 `node src/tools/build-mod.js`（不要只跑 JS-only）；
7. harness → 游戏内实测 → `pack-release.js`。

当前已接入的专属包包括：风穴、少年左殇、红衣女剑客、大师兄等；红衣女剑客匹配 `BP_Monster_EMei_Sword_Top`，大师兄匹配 `BP_Monster_HuaShan_Blue` 与二阶段 `BP_Monster_HuaShan_JianOu`，两包均为 30 句（3 句回声 + 27 句后续，其中 17 句借寿反应、10 句专属独白）。

---

*本文档依据当前源码与实际构建产物整理；接口名称均来自运行代码，未列出的绑定不保证存在。*

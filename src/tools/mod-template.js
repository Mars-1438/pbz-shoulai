'use strict';
// 寿来 execution mod — runtime pose player.
// Loads a baked clip bundle, spawns a visible copy of the player's own skeletal
// mesh and drives its 274 bones at 30 fps. Status is mirrored to a JSON file and
// to a viewport TextBlock so the host can verify without reading loader.log.

const UE = require('ue');
const puerts = require('puerts');

const BUNDLE = __BUNDLE__;

const POLL_MS = 250;
const TICK_MS = 16;
const STABLE_MS = 2000;
const OFFSET_CM = 90;
const EXEC_OFFSET_CM = 0;
const STATUS_NAME = 'pbz-shoulai-status.json';
const PROBE_NAME = 'pbz-shoulai-probe.json';

let pollTimer = null;
let panelTimer = null;
let playTimer = null;
let widget = null;
let viewport = null;
let pawn = null;
let pawnSince = 0;
let started = false;
let frame = 0;
let lastTick = 0;
let statusTick = 0;
let lastStatusAt = 0;

const errors = [];
const stats = { created: 0, materials: 0, writes: 0, poseMs: 0, writeMs: 0, frames: 0,
    writeN: 0, writeSum: 0, writeMax: 0, frameN: 0, frameSum: 0, frameMsMax: 0 };
const pose = new Map();
const deltas = new Map();

function attempt(fn) {
    try { return fn(); } catch (_) { return undefined; }
}

function fail(key, error) {
    const text = key + ': ' + String(error && error.message || error).slice(0, 300);
    if (errors.indexOf(text) < 0) errors.push(text);
    if (errors.length > 8) errors.shift();
}

function describe(obj) {
    if (!obj) return '';
    return attempt(() => obj.GetFullName()) || attempt(() => obj.GetName()) || 'object';
}

function nameOf(value) {
    if (value === null || value === undefined) return '';
    return attempt(() => value.ToString()) || attempt(() => String(value)) || '';
}

function buildRig(table) {
    const byName = new Map();
    for (const bone of table) byName.set(bone.n, bone);
    const children = new Map();
    for (const bone of table) {
        if (!bone.p || bone.p === 'None') continue;
        const list = children.get(bone.p);
        if (list) list.push(bone.n); else children.set(bone.p, [bone.n]);
    }
    const order = [];
    const visit = name => {
        order.push(name);
        for (const child of children.get(name) || []) visit(child);
    };
    visit(table[0].n);
    return { byName, order };
}

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const B64_LUT = (() => {
    const table = [];
    for (let i = 0; i < 256; i++) table.push(-1);
    for (let i = 0; i < B64.length; i++) table[B64.charCodeAt(i)] = i;
    return table;
})();

function decode64(text) {
    const out = [];
    let acc = 0, bits = 0;
    for (let i = 0; i < text.length; i++) {
        const code = text.charCodeAt(i);
        if (code === 61) break;
        const value = B64_LUT[code];
        if (value < 0) continue;
        acc = (acc << 6) | value;
        bits += 6;
        if (bits >= 8) {
            bits -= 8;
            out.push((acc >> bits) & 255);
        }
    }
    return out;
}

function i16(bytes, offset) {
    const v = bytes[offset] | (bytes[offset + 1] << 8);
    return v >= 0x8000 ? v - 0x10000 : v;
}

// Takes recorded facing the wrong way need a whole-body spin. c6 was the first;
// c12 was captured from the opposite side and needs the same treatment, measured
// the way c6 was (source FBX Hips frame-0 rotation against the other takes).
// Every other take is left exactly as baked: their stance readings scatter, and
// rotating them by a measured amount distorted the choreography in game.
const CLIP_YAW_FIX = { c6: -111.6, c12: 102 };

function prepare(json) {
    const packed = {
        id: json.id,
        alias: json.alias || '',
        fps: json.fps,
        frames: json.frames,
        names: json.bones,
        data: decode64(json.data),
        pelvis: decode64(json.pelvis),
    };
    const yaw = CLIP_YAW_FIX[json.id] || 0;
    packed.yaw = yaw;
    packed.yawQ = yaw ? quatFromYaw(yaw) : null;
    // Furthest the hips ever travel from the take's own origin, in cm. The pawn
    // has to follow the whole walk or the camera freezes while the dancer keeps
    // going, so this is the follow budget instead of a fixed cap.
    let maxTravel = 0;
    for (let f = 0; f < packed.frames; f++) {
        const base = f * 6;
        const len = Math.hypot(i16(packed.pelvis, base) / 10, i16(packed.pelvis, base + 2) / 10);
        if (len > maxTravel) maxTravel = len;
    }
    packed.maxTravel = Math.round(maxTravel);
    return packed;
}

const rig = buildRig(BUNDLE.rig);
const HARNESS = typeof process !== 'undefined' && process.env && process.env.PBZ_MOD_HARNESS === '1';
const VOICE_ENABLED = !HARNESS || (typeof process !== 'undefined' && process.env &&
    process.env.PBZ_MOD_HARNESS_VOICE === '1');
const clips = BUNDLE.clips.map(prepare);
const DEV_CLIP_ID = 'c3';
let clip = clips.filter(item => item.id === DEV_CLIP_ID)[0] || clips[0];
let clipMs = Math.max(1500, Math.round((clip.frames / clip.fps) * 1000));
let lastClipId = HARNESS ? clip.id : '';

// Takes play in bundle order while testing; the harness stays on c3 so its pose
// baseline (pelvis offset at frame 0) remains the one the regression numbers were taken on.
let clipCursor = -1;
function pickClip() {
    if (HARNESS || clips.length < 2) {
        return clips.filter(item => item.id === DEV_CLIP_ID)[0] || clips[0];
    }
    clipCursor = (clipCursor + 1) % clips.length;
    return clips[clipCursor];
}

// ---------------------------------------------------------------- math

function qMul(a, b) {
    return [
        a[3] * b[0] + a[0] * b[3] + a[1] * b[2] - a[2] * b[1],
        a[3] * b[1] - a[0] * b[2] + a[1] * b[3] + a[2] * b[0],
        a[3] * b[2] + a[0] * b[1] - a[1] * b[0] + a[2] * b[3],
        a[3] * b[3] - a[0] * b[0] - a[1] * b[1] - a[2] * b[2],
    ];
}

function qRotate(q, v) {
    const x = q[0], y = q[1], z = q[2], w = q[3];
    const tx = 2 * (y * v[2] - z * v[1]);
    const ty = 2 * (z * v[0] - x * v[2]);
    const tz = 2 * (x * v[1] - y * v[0]);
    return [
        v[0] + w * tx + (y * tz - z * ty),
        v[1] + w * ty + (z * tx - x * tz),
        v[2] + w * tz + (x * ty - y * tx),
    ];
}

const IDENTITY = [0, 0, 0, 1];

function qSlerp(a, b, t) {
    let dot = a[0] * b[0] + a[1] * b[1] + a[2] * b[2] + a[3] * b[3];
    let bx = b[0], by = b[1], bz = b[2], bw = b[3];
    if (dot < 0) { dot = -dot; bx = -bx; by = -by; bz = -bz; bw = -bw; }
    if (dot > 0.9995) {
        const x = a[0] + (bx - a[0]) * t;
        const y = a[1] + (by - a[1]) * t;
        const z = a[2] + (bz - a[2]) * t;
        const w = a[3] + (bw - a[3]) * t;
        const n = Math.sqrt(x * x + y * y + z * z + w * w) || 1;
        return [x / n, y / n, z / n, w / n];
    }
    const theta = Math.acos(Math.min(1, dot));
    const sin = Math.sin(theta);
    const wa = Math.sin((1 - t) * theta) / sin;
    const wb = Math.sin(t * theta) / sin;
    return [a[0] * wa + bx * wb, a[1] * wa + by * wb, a[2] * wa + bz * wb, a[3] * wa + bw * wb];
}

function qConj(q) {
    return [-q[0], -q[1], -q[2], q[3]];
}

function qNorm(q) {
    const n = Math.sqrt(q[0] * q[0] + q[1] * q[1] + q[2] * q[2] + q[3] * q[3]) || 1;
    return [q[0] / n, q[1] / n, q[2] / n, q[3] / n];
}

// UE FRotator is degrees, applied yaw(Z) -> pitch(Y) -> roll(X).
function quatFromRotator(rot) {
    const d = Math.PI / 360;
    const sp = Math.sin((rot.Pitch || 0) * d), cp = Math.cos((rot.Pitch || 0) * d);
    const sy = Math.sin((rot.Yaw || 0) * d), cy = Math.cos((rot.Yaw || 0) * d);
    const sr = Math.sin((rot.Roll || 0) * d), cr = Math.cos((rot.Roll || 0) * d);
    return qNorm([cr * sp * sy - sr * cp * cy, -cr * sp * cy - sr * cp * sy, cr * cp * sy - sr * sp * cy, cr * cp * cy + sr * sp * sy]);
}

function readQuat(clipData, frameIndex, boneIndex, stride) {
    const offset = (frameIndex * stride + boneIndex) * 8;
    const x = i16(clipData, offset) / 32767;
    const y = i16(clipData, offset + 2) / 32767;
    const z = i16(clipData, offset + 4) / 32767;
    const w = i16(clipData, offset + 6) / 32767;
    const norm = Math.sqrt(x * x + y * y + z * z + w * w) || 1;
    return [x / norm, y / norm, z / norm, w / norm];
}

function computePoseInto(targetPose, targetDeltas, drivers, pelvisOffset) {
    targetPose.clear();
    targetDeltas.clear();
    for (const name of rig.order) {
        const ref = rig.byName.get(name);
        if (!ref) continue;
        if (!ref.p || ref.p === 'None') {
            targetDeltas.set(name, IDENTITY);
            targetPose.set(name, { t: ref.t, r: ref.r });
            continue;
        }
        const parent = targetPose.get(ref.p);
        const parentRef = rig.byName.get(ref.p);
        if (!parent || !parentRef) continue;
        const parentDelta = targetDeltas.get(ref.p) || IDENTITY;
        const own = drivers.get(name);
        const delta = own || parentDelta;
        const offset = qRotate(parentDelta, [
            ref.t[0] - parentRef.t[0],
            ref.t[1] - parentRef.t[1],
            ref.t[2] - parentRef.t[2],
        ]);
        let t = [parent.t[0] + offset[0], parent.t[1] + offset[1], parent.t[2] + offset[2]];
        if (pelvisOffset && name === 'pelvis') {
            t[0] += pelvisOffset[0];
            t[1] += pelvisOffset[1];
            t[2] += pelvisOffset[2];
        }
        targetDeltas.set(name, delta);
        targetPose.set(name, { t, r: qMul(delta, ref.r) });
    }
}

function computePose(drivers, pelvisOffset) {
    computePoseInto(pose, deltas, drivers, pelvisOffset);
}

// Same forward kinematics, but bone offsets come from the target's own bind
// pose instead of the Hun rig. The clip only supplies rotation deltas, so a
// boss with much longer bones (斧老大) keeps its proportions instead of being
// crushed to the player's bone lengths — the same rotation-only retarget
// PBZBossDuet does with its snapshot refs.
function computeEnemyPoseInto(binds, poseOut, deltasOut, drivers, pelvisOffset) {
    poseOut.clear();
    deltasOut.clear();
    for (const name of rig.order) {
        const bind = binds.get(name);
        if (!bind) continue;
        if (!bind.p || bind.p === 'None') {
            deltasOut.set(name, IDENTITY);
            // A skeleton root shift carries the whole mesh, including partial
            // head-only copies whose bind set has no pelvis.
            const at = pelvisOffset
                ? [bind.t[0] + pelvisOffset[0], bind.t[1] + pelvisOffset[1], bind.t[2] + pelvisOffset[2]]
                : bind.t;
            poseOut.set(name, { t: at, r: bind.r, s: bind.s });
            continue;
        }
        const parent = poseOut.get(bind.p);
        const parentBind = binds.get(bind.p);
        if (!parent || !parentBind) continue;
        const parentDelta = deltasOut.get(bind.p) || IDENTITY;
        const own = drivers.get(name);
        const delta = own || parentDelta;
        const offset = qRotate(parentDelta, [
            bind.t[0] - parentBind.t[0],
            bind.t[1] - parentBind.t[1],
            bind.t[2] - parentBind.t[2],
        ]);
        deltasOut.set(name, delta);
        poseOut.set(name, {
            t: [parent.t[0] + offset[0], parent.t[1] + offset[1], parent.t[2] + offset[2]],
            r: qMul(delta, bind.r),
            s: bind.s,
        });
    }
}

// ---------------------------------------------------------------- clip facing
// The Hun skeleton faces +Y in component space. A take recorded facing any
// other way is spun about the pelvis before playback (see CLIP_YAW_FIX).

function quatFromYaw(deg) {
    const half = (deg * Math.PI / 180) / 2;
    return [0, 0, Math.sin(half), Math.cos(half)];
}

// A ground dance must stay upright. FindLookAtRotation aims at the target's
// actor origin, so an enemy standing above or below the player (ledges, stairs,
// or overlapping capsules) pitches the pawn by tens of degrees; the copies are
// pinned to that rotation and read as lying face-up. Keep only the yaw.
function quatYawOnly(q) {
    const [x, y, z, w] = q;
    const yaw = Math.atan2(2 * (w * z + x * y), 1 - 2 * (y * y + z * z));
    const half = yaw / 2;
    return [0, 0, Math.sin(half), Math.cos(half)];
}

function faceYaw(looker, other) {
    const self = attempt(() => looker.K2_GetActorLocation());
    const them = attempt(() => other.K2_GetActorLocation());
    if (!self || !them) return;
    // At point-blank the direction is noise (and the Z gap dominates), so leave
    // the current facing alone instead of snapping to an arbitrary angle.
    const dx = them.X - self.X, dy = them.Y - self.Y;
    if (Math.hypot(dx, dy) < 15) return;
    const yaw = Math.atan2(dy, dx) * 180 / Math.PI;
    let rot = attempt(() => UE.KismetMathLibrary.MakeRotator(0, 0, yaw));
    if (!rot) {
        // Older bindings may lack MakeRotator; zeroing the look-at result gives
        // the same yaw without the pitch.
        rot = attempt(() => UE.KismetMathLibrary.FindLookAtRotation(self, them));
        if (rot) attempt(() => { rot.Pitch = 0; rot.Roll = 0; });
    }
    if (rot) attempt(() => looker.K2_SetActorRotation(rot, false));
}

// ---------------------------------------------------------------- scene

function ensureOverlay() {
    if (widget) return true;
    const gi = attempt(() => puerts.argv.getByName('GameInstance'));
    if (!gi) return false;
    return !!attempt(() => {
        viewport = UE.SubsystemBlueprintLibrary.GetEngineSubsystem(UE.GameViewportSubsystem.StaticClass());
        if (!viewport) throw new Error('viewport unavailable');
        widget = new UE.TextBlock(gi);
        widget.SetVisibility(UE.ESlateVisibility.HitTestInvisible);
        const color = new UE.SlateColor();
        const tint = new UE.LinearColor();
        tint.R = 0.7; tint.G = 1; tint.B = 0.7; tint.A = 1;
        color.SpecifiedColor = tint;
        widget.SetColorAndOpacity(color);
        const shadow = new UE.LinearColor();
        shadow.A = 1;
        widget.SetShadowColorAndOpacity(shadow);
        const slot = new UE.GameViewportWidgetSlot();
        const offsets = new UE.Margin();
        offsets.Left = 24; offsets.Top = 150; offsets.Right = 900; offsets.Bottom = 220;
        slot.Offsets = offsets;
        slot.ZOrder = 1000000;
        slot.bAutoRemoveOnWorldRemoved = false;
        if (!viewport.AddWidget(widget, slot)) throw new Error('AddWidget failed');
        return true;
    });
}

let overlayNote = '';
let overlayNoteAt = 0;

function paintOverlay(text) {
    if (!widget) return;
    const note = overlayNote && Date.now() - overlayNoteAt < 8000 ? ' | ' + overlayNote : '';
    attempt(() => widget.SetText(UE.KismetTextLibrary.Conv_StringToText(text + note)));
}

function setOverlay(text) {
    overlayNote = String(text || '');
    overlayNoteAt = Date.now();
    paintOverlay('');
}

// ---------------------------------------------------------------- settings & panel
// Alt+F8 (or the pad's View) opens the 4-page settings sheet described under
// "panel UI" further down. The list below is the data model: ids are what the
// runtime reads, labels are what the sheet draws.
const SETTINGS_NAME = 'pbz-shoulai-settings.json';
// The execution takeover is retired. Skipping the game's own PerformExecution
// removed the enemy without running its death/unlock flow, so teleport points
// tied to that kill never appeared; the L action covers the same showcase
// without touching combat. The mode list keeps one entry so an old settings file
// ("block"/"window") cannot re-arm the takeover, and the native execution runs
// exactly as the game intends.
const MODE_LIST = [
    { id: 'open', label: '原版处决（寿来处决已停用）' },
];
const TRIGGER_LIST = [
    { id: 'prompt', label: 'E 提示（旧处决提示，已停用）' },
    { id: 'manual', label: '仅手动 F2 动作' },
];
const SCAN_LIST = [
    { id: 'eco', label: '省电（低频检测）' },
    { id: 'normal', label: '标准（高频检测）' },
];
// Hip travel baked from the clip. Full keeps the recorded walking, in-place pins
// the dance to the pawn.
const TRAVEL_LIST = [
    { id: 0, label: '原地' },
    { id: 0.5, label: '一半' },
    { id: 1, label: '完整（默认，按原动作走位）' },
];
// The boss copies stay pinned to the partner's spot; this scales the clip's
// pelvis travel so the partner can walk with its half of the dance.
const BOSS_TRAVEL_LIST = [
    { id: 0, label: '原地' },
    { id: 0.5, label: '一半（默认）' },
    { id: 1, label: '完整（按原动作走位）' },
];
const ONOFF_LIST = [{ id: true, label: '开' }, { id: false, label: '关' }];
// Long-press unlock: 'once' is remembered across launches in the settings file;
// 'each' asks for the intro again every time the game starts.
const UNLOCK_MODE_LIST = [
    { id: 'once', label: '仅首次解锁（默认）' },
    { id: 'each', label: '每次启动都要解锁' },
];
// 0 doubles as the off switch: a 0% chance never fires, so one panel row carries
// both the switch and the slider the design asks for.
const EXEC_CHANCE_LIST = [
    { id: 0, label: '关' },
    { id: 0.1, label: '10%' },
    { id: 0.2, label: '20%' },
    { id: 0.35, label: '35%' },
    { id: 0.5, label: '50%' },
    { id: 0.7, label: '70%' },
    { id: 1, label: '100%（默认）' },
];
const COOLDOWN_LIST = [4, 6, 8, 10, 15].map(v => ({ id: v, label: v + ' 秒' }));
// Player-side attack (page 2). Damage ticks every 0.5 s while the attack clip
// runs; healing is the potion rule instead — one shot of a fixed share of max
// HP when the attack starts. LMB picks the target itself, so the mod owns both
// the damage and the trigger; the health-drop detector only remains as the
// fallback for a plain melee swing.
const ATTACK_DAMAGE_LIST = [60, 120, 200, 320].map(v => ({ id: v, label: v + '/跳' }));
const ATTACK_CLIP_LIST = [
    { id: 'short', label: '短段 c2/c4/c5' },
    { id: 'all', label: '全部段（顺序）' },
];
// L pool by baked hip travel (measured from each take's pelvis track):
//   tier 1  ≤ 50 cm   — c6 c7 c8 c9 c10 c12 (dance in place)
//   tier 2  ≤ 300 cm  — c2 c3 c4 c5          (a few steps)
//   tier 3  > 300 cm  — c11 530 cm, c13 835 cm (long walks)
// One row replaces the old 动画组 + 位移档位 pair: both only chose how far the
// take walks, so the length names the tier directly.
const ACTION_LEN_LIST = [
    { id: 'short', label: '短（原地小动作）' },
    { id: 'mid', label: '中（默认，含少量走位）' },
    { id: 'long', label: '长（含远距离走位）' },
];
// Independent action (page 2). L starts a dance of its own: nothing about the
// game's attack, skill or movement systems is replaced; the player is simply
// invulnerable while it plays, the enemy joins after a delay, and only the
// player's health changes.
const ACTION_DELAY_LIST = [
    { id: 0, label: '立即' },
    { id: 300, label: '0.3 秒' },
    { id: 500, label: '0.5 秒（默认）' },
    { id: 800, label: '0.8 秒' },
];
const ACTION_TAIL_LIST = [
    { id: 0, label: '关' },
    { id: 300, label: '0.3 秒' },
    { id: 500, label: '0.5 秒（默认）' },
    { id: 1000, label: '1 秒' },
];
// After the L dance the enemy keeps talking: one random line 2 s later, then a
// roll every 20 s. This is the chance that a 20 s roll actually speaks.
const ENEMY_TALK_CHANCE_LIST = [
    { id: 0, label: '关（只说第一句）' },
    { id: 0.25, label: '25%' },
    { id: 0.5, label: '50%（默认）' },
    { id: 0.75, label: '75%' },
    { id: 1, label: '100%' },
];
// LMB in 寿来攻击 now settles its own damage at range. The native Shachi
// ability is never activated, so the attack spends no 暗源 and plays none of the
// weapon sounds; "off" keeps the legacy melee hit-trigger path.
const RANGED_LIST = [
    { id: 'auto', label: '寿来（自身伤害）' },
    { id: 'off', label: '关（保留近战）' },
];
// 寿数 (remaining days) is the int `RemainingDays` of the save's cycle record.
// The trainer wrote it through the advanced-save JSON, which is also the only
// copy a mod can reach: no live actor carries it, and the .sav itself is a
// sealed custom container. Off by default — a write only happens after the
// player turns a mode on.
const DAYS_MODE_LIST = [
    { id: 'off', label: '关（不改寿数）' },
    { id: 'once', label: '每个敌人一次' },
    { id: 'every', label: '每次动作 +1' },
];
// The panel's own rows. "玩家和敌方" is the boolean the dance and voice code
// already read, so one list serves both switches.
const SCOPE_LIST = [{ id: true, label: '玩家和敌方' }, { id: false, label: '仅玩家' }];
const ORDER_LIST = [
    { id: 'seq', label: '顺序' },
    { id: 'random', label: '随机' },
];
const DANCE_RANGE_LIST = [
    { id: 200, label: '2 米' },
    { id: 300, label: '3 米' },
    { id: 500, label: '5 米' },
    { id: 1000, label: '10 米' },
];
const VOLUME_LIST = [
    { id: 0.3, label: '30%' },
    { id: 0.5, label: '50%' },
    { id: 0.7, label: '70%' },
    { id: 1, label: '100%' },
];
// Keyboard faces a short list instead of a "press any key" capture: the game's
// input stack still owns the keyboard, so a captured raw scancode could be a key
// the game itself reacts to. Gamepad sticks/buttons are safe to swap freely.
const KEY_LIST = [
    { id: 'L', label: 'L' },
    { id: 'J', label: 'J' },
    { id: 'K', label: 'K' },
    { id: 'H', label: 'H' },
    { id: 'U', label: 'U' },
    { id: 'Tab', label: 'Tab' },
];
const PAD_LIST = [
    { id: 'Gamepad_LeftThumbstick', label: 'L3（左摇杆按下）' },
    { id: 'Gamepad_RightThumbstick', label: 'R3（右摇杆按下）' },
    { id: 'Gamepad_DPad_Down', label: '十字键下' },
    { id: 'Gamepad_FaceButton_Top', label: 'Y' },
];

const DEFAULT_SETTINGS = {
    mode: 'open', trigger: 'prompt', scan: 'eco', diag: false, travel: 1, bossTravel: 0.5,
    actionVoice: true,
    enemyDance: true,
    enemyVoice: true,
    autoExecChance: 1,
    autoCooldownSec: 8,
    // The retired hit-triggered attack takeover stays at these constants only so
    // the harness can still drive the legacy snapshot path; nothing re-enables
    // its triggers at runtime.
    attackMode: false,
    attackDamage: 120,
    attackHealPct: 0.2,
    attackClip: 'short',
    attackInterrupt: true,
    attackWeapon: 'auto',
    actionMode: true,
    // The L showcase owns every take: the short pool only ever suited combat
    // pacing, and finding a glitch by segment needs the whole set.
    actionClip: 'mid',
    actionDelayMs: 500,
    actionInvulnTailMs: 500,
    enemyTalkChance: 0.5,
    daysMode: 'off',
    // Panel-owned: the dance trigger keys, the take order, the pairing reach and
    // the voice gain.
    keyboardKey: 'L',
    padKey: 'Gamepad_LeftThumbstick',
    actionOrder: 'seq',
    actionRangeCm: 1000,
    voiceVolume: 1,
    // The sheet freezes the world while it is up (time dilation, not
    // SetGamePaused: the mod's own polling runs on wall-clock timers).
    panelPause: true,
    // Segment/clip label in the top-left while the L action plays; diagnostics,
    // hidden unless the player turns it on in 高级设置.
    actionHint: false,
    // Unlock gate: 'once' remembers the long-press in the settings file,
    // 'each' repeats the intro on every launch.
    unlockMode: 'once',
    unlockedOnce: false,
};
const settings = Object.assign({}, DEFAULT_SETTINGS);
let settingsInfo = { load: '', save: '' };
let settingsLoaded = false;
let panelShown = false;
const namedKeys = new Map();

function settingsAbsolutePath() {
    const K = UE.KismetSystemLibrary;
    const root = attempt(() => K.GetProjectContentDirectory()) || '';
    if (!root) return '';
    const normalized = /[\\/]$/.test(root) ? root : root + '/';
    return attempt(() => K.ConvertToAbsolutePath(normalized + 'Paks/~mods/' + SETTINGS_NAME)) || '';
}

function namedKey(name) {
    if (namedKeys.has(name)) return namedKeys.get(name);
    let key = attempt(() => new UE.Key(name));
    if (!key) {
        key = attempt(() => new UE.Key());
        if (key) attempt(() => { key.KeyName = name; });
    }
    namedKeys.set(name, key || null);
    return key || null;
}

function pcKeyDown(pc, name) {
    if (!pc) return false;
    const key = namedKey(name);
    return key ? attempt(() => pc.IsInputKeyDown(key)) === true : false;
}

// EasyCsv's reader is LoadStringFromLocalFile(bool + out FString); F3 verified
// the shape, the rest stay as fallbacks for other builds.
function readTextFile(abs) {
    if (!abs) return '';
    const csv = typeof UE !== 'undefined' ? attempt(() => UE.EasyCsv) : null;
    if (!csv) return '';
    for (const fn of ['LoadStringFromLocalFile', 'LoadStringFromFile', 'LoadStringFromFullPath', 'ReadStringFromFile', 'LoadStringFromFileWithFullPath']) {
        if (typeof attempt(() => csv[fn]) !== 'function') continue;
        const direct = tryValue(() => csv[fn](abs));
        if (direct.ok && typeof direct.value === 'string' && direct.value) return direct.value;
        const tools = getRefTools();
        if (!tools.ref || !tools.unref) continue;
        const ref = tools.ref('');
        const call = tryValue(() => csv[fn](abs, ref));
        const text = attempt(() => tools.unref(ref));
        if (call.ok && typeof text === 'string' && text) return text;
    }
    return '';
}

function loadSettings() {
    if (settingsLoaded) return;
    settingsLoaded = true;
    const abs = settingsAbsolutePath();
    if (!abs) { settingsInfo.load = 'no path'; return; }
    const text = readTextFile(abs);
    if (!text) { settingsInfo.load = 'none'; return; }
    const data = attempt(() => JSON.parse(text));
    if (!data || typeof data !== 'object') { settingsInfo.load = 'bad json'; return; }
    if (MODE_LIST.some(item => item.id === data.mode)) settings.mode = data.mode;
    if (TRIGGER_LIST.some(item => item.id === data.trigger)) settings.trigger = data.trigger;
    if (SCAN_LIST.some(item => item.id === data.scan)) settings.scan = data.scan;
    if (typeof data.diag === 'boolean') settings.diag = data.diag;
    if (TRAVEL_LIST.some(item => item.id === data.travel)) settings.travel = data.travel;
    if (BOSS_TRAVEL_LIST.some(item => item.id === data.bossTravel)) settings.bossTravel = data.bossTravel;
    if (typeof data.actionVoice === 'boolean') settings.actionVoice = data.actionVoice;
    if (typeof data.enemyDance === 'boolean') settings.enemyDance = data.enemyDance;
    if (typeof data.enemyVoice === 'boolean') settings.enemyVoice = data.enemyVoice;
    if (EXEC_CHANCE_LIST.some(item => item.id === data.autoExecChance)) settings.autoExecChance = data.autoExecChance;
    if (COOLDOWN_LIST.some(item => item.id === data.autoCooldownSec)) settings.autoCooldownSec = data.autoCooldownSec;
    // attackMode/* are deliberately not read back: the legacy hit trigger is
    // retired, and an old settings file must not be able to revive it.
    if (typeof data.actionMode === 'boolean') settings.actionMode = data.actionMode;
    if (ACTION_LEN_LIST.some(item => item.id === data.actionClip)) settings.actionClip = data.actionClip;
    // Older files stored the 动画组 id 'all'; that was the middle tier.
    else if (data.actionClip === 'all') settings.actionClip = 'mid';
    if (ACTION_DELAY_LIST.some(item => item.id === data.actionDelayMs)) settings.actionDelayMs = data.actionDelayMs;
    if (ACTION_TAIL_LIST.some(item => item.id === data.actionInvulnTailMs)) settings.actionInvulnTailMs = data.actionInvulnTailMs;
    if (ENEMY_TALK_CHANCE_LIST.some(item => item.id === data.enemyTalkChance)) settings.enemyTalkChance = data.enemyTalkChance;
    if (DAYS_MODE_LIST.some(item => item.id === data.daysMode)) settings.daysMode = data.daysMode;
    if (KEY_LIST.some(item => item.id === data.keyboardKey)) settings.keyboardKey = data.keyboardKey;
    if (PAD_LIST.some(item => item.id === data.padKey)) settings.padKey = data.padKey;
    if (ORDER_LIST.some(item => item.id === data.actionOrder)) settings.actionOrder = data.actionOrder;
    if (DANCE_RANGE_LIST.some(item => item.id === data.actionRangeCm)) settings.actionRangeCm = data.actionRangeCm;
    if (VOLUME_LIST.some(item => item.id === data.voiceVolume)) settings.voiceVolume = data.voiceVolume;
    if (typeof data.panelPause === 'boolean') settings.panelPause = data.panelPause;
    if (typeof data.actionHint === 'boolean') settings.actionHint = data.actionHint;
    if (UNLOCK_MODE_LIST.some(item => item.id === data.unlockMode)) settings.unlockMode = data.unlockMode;
    if (typeof data.unlockedOnce === 'boolean') settings.unlockedOnce = data.unlockedOnce;
    if (Array.isArray(data.daysDone)) {
        for (const key of data.daysDone) {
            if (typeof key === 'string' && key) daysDone.add(key);
        }
    }
    settingsInfo.load = 'ok';
}

function saveSettings() {
    const abs = settingsAbsolutePath();
    if (!abs) { settingsInfo.save = 'no path'; return; }
    const saved = attempt(() => {
        UE.EasyCsv.SaveStringToFileWithFullPath(JSON.stringify({
            mode: settings.mode,
            trigger: settings.trigger,
            scan: settings.scan,
            diag: settings.diag,
            travel: settings.travel,
            bossTravel: settings.bossTravel,
            actionVoice: settings.actionVoice,
            enemyDance: settings.enemyDance,
            enemyVoice: settings.enemyVoice,
            autoExecChance: settings.autoExecChance,
            autoCooldownSec: settings.autoCooldownSec,
            actionMode: settings.actionMode,
            actionClip: settings.actionClip,
            actionDelayMs: settings.actionDelayMs,
            actionInvulnTailMs: settings.actionInvulnTailMs,
            enemyTalkChance: settings.enemyTalkChance,
            daysMode: settings.daysMode,
            keyboardKey: settings.keyboardKey,
            padKey: settings.padKey,
            actionOrder: settings.actionOrder,
            actionRangeCm: settings.actionRangeCm,
            voiceVolume: settings.voiceVolume,
            panelPause: settings.panelPause,
            actionHint: settings.actionHint,
            unlockMode: settings.unlockMode,
            unlockedOnce: settings.unlockedOnce,
            daysDone: Array.from(daysDone).slice(-400),
        }, null, 1), abs);
        return true;
    });
    settingsInfo.save = saved === true ? 'ok' : 'fail';
}

function settingLabel(list, id) {
    const hit = list.find(item => item.id === id);
    return hit ? hit.label : String(id);
}

// ---------------------------------------------------------------- panel model
// One scrolling sheet, not pages: everyday rows sit on top and the fine print
// lives in a collapsible 高级设置 block below. Every row carries a one-line hint
// so the option's meaning is on screen, and the right edge is a scrollbar where
// the retired 教程/关于 column used to be.
function panelRow(key, label, list, hint) { return { key, label, list, hint }; }

const PANEL_MAIN = {
    sections: [
        {
            name: '键位设置',
            rows: [
                panelRow('keyboardKey', '键盘触发按键', KEY_LIST,
                    '按这个键播放寿来动作；长按解锁开场也用这个键。'),
                panelRow('padKey', '手柄触发按键', PAD_LIST,
                    '手柄上的起舞键，和键盘键互不影响。'),
            ],
        },
        {
            name: '动画设置',
            rows: [
                panelRow('actionClip', '动作长度', ACTION_LEN_LIST,
                    '短＝原地小动作，中＝少量走位，长＝含远距离走位。'),
                panelRow('enemyDance', '共舞范围', SCOPE_LIST,
                    '决定敌人是否跟着一起起舞（只影响动画）。'),
            ],
        },
        {
            name: '语音设置',
            rows: [
                panelRow('enemyVoice', '语音范围', SCOPE_LIST,
                    '决定敌人是否开口回应；关掉后只有玩家出声。'),
                panelRow('voiceVolume', '音量大小', VOLUME_LIST,
                    '玩家与敌人语音共用的音量，下次开口生效。'),
            ],
        },
        {
            name: '战斗设置',
            rows: [
                panelRow('actionInvulnTailMs', '无敌效果时长', ACTION_TAIL_LIST,
                    '动作结束后的额外无敌时间，避免收招被反打。'),
            ],
        },
        {
            name: '寿数设置',
            rows: [
                panelRow('daysMode', '寿数加成', DAYS_MODE_LIST,
                    '共舞结束时给游戏内寿数 +1；关＝完全不写。'),
            ],
        },
    ],
    actions: [
        {
            id: 'reset', label: '恢复默认设置',
            hint: '所有选项回到默认；寿数记录与解锁状态保留。',
            run: () => resetPanelDefaults(),
        },
    ],
};

const PANEL_ADV = {
    sections: [
        {
            name: '动作细节',
            rows: [
                panelRow('actionOrder', '播放顺序', ORDER_LIST,
                    '顺序＝按片段表依次播放，随机＝每次抽一段。'),
                panelRow('actionRangeCm', '触发距离', DANCE_RANGE_LIST,
                    '这个距离内的敌人才会共舞；更远只放单人动作。'),
                panelRow('actionDelayMs', '敌方延迟', ACTION_DELAY_LIST,
                    '玩家起手后，敌人隔多久加入共舞。'),
                panelRow('travel', '动作位移', TRAVEL_LIST,
                    '动作自带的走位保留多少；「原地」＝不跟位移。'),
                panelRow('bossTravel', 'Boss 动作位移', BOSS_TRAVEL_LIST,
                    '共舞时 Boss 保留多少走位；默认一半。'),
            ],
        },
        {
            name: '界面设置',
            rows: [
                panelRow('panelPause', '打开菜单时暂停', ONOFF_LIST,
                    '打开设置时冻结游戏世界；关掉则边玩边调。'),
                panelRow('unlockMode', '解锁方式', UNLOCK_MODE_LIST,
                    '「仅首次」长按解锁一次后记住，之后启动即可用。'),
            ],
        },
        {
            name: '语音与台词',
            rows: [
                panelRow('autoCooldownSec', '语音冷却', COOLDOWN_LIST,
                    '舞后自动独白之间的最短间隔。'),
                panelRow('enemyTalkChance', '舞后独白', ENEMY_TALK_CHANCE_LIST,
                    '冷却到了之后，敌人真的开口的概率。'),
                panelRow('autoExecChance', '闲时台词', EXEC_CHANCE_LIST,
                    '平时随机自言自语一句的概率，关＝完全安静。'),
            ],
        },
        {
            name: '寿数设置',
            rows: [],
            actions: [
                {
                    id: 'daysReset', label: '回退至 66 天',
                    hint: '魂大人觉得邪术不好，把自己的寿命改回去。',
                    run: () => openPanelConfirm('确认回退寿数？',
                        '将把当前寿数直接改为 66 天。', () => resetDaysTo66()),
                },
            ],
        },
        {
            name: '显示',
            rows: [
                panelRow('actionHint', '动作名称显示', ONOFF_LIST,
                    '动作播放时在左上角显示当前片段名，诊断用。'),
            ],
        },
    ],
};

let panelAdvancedOpen = false;
let panelFocus = 0;

// One place applies a changed setting: the runtime reads these fields live, so
// applySettings only has to undo state that belonged to the old value.
function setPanelSetting(key, value) {
    if (settings[key] === value) return;
    settings[key] = value;
    applySettings();
    saveSettings();
    renderPanel();
    note('settings', { key, value });
    if (settings.diag) writeStatus('settings');
}

function cyclePanelRow(row, dir) {
    const at = row.list.findIndex(item => item.id === settings[row.key]);
    const list = row.list;
    const next = list[(at + (dir >= 0 ? 1 : -1) + list.length) % list.length];
    if (next) setPanelSetting(row.key, next.id);
}

function resetPanelDefaults() {
    // The per-enemy memory and the unlock record stay: they describe progress
    // through the intro, not a preference.
    const keepUnlocked = settings.unlockedOnce;
    Object.assign(settings, DEFAULT_SETTINGS);
    settings.unlockedOnce = keepUnlocked;
    applySettings();
    saveSettings();
    renderPanel();
    panelToastNow('已恢复默认设置');
    note('panel.defaults', {});
}

// The sheet's one absolute write: no ledger, no per-save memory. Whatever the
// live value is, move it to the fixed target through the same signed daysBump
// the +1 bonus uses, so every owner the game exposes lands on the same number.
const DAYS_RESET_TARGET = 66;

function daysResetDelta(now) {
    if (typeof now !== 'number' || !isFinite(now)) return null;
    return Math.round(DAYS_RESET_TARGET - now);
}

function resetDaysTo66() {
    const now = currentRemainingDays();
    const delta = daysResetDelta(now);
    let msg;
    let ok = true;
    if (delta === null) {
        msg = '读不到当前寿数，稍后再试';
        ok = false;
    } else if (delta === 0) {
        msg = '当前已是 66 天';
    } else if (daysBump(delta)) {
        const after = currentRemainingDays();
        msg = after === DAYS_RESET_TARGET
            ? '寿数已改为 66 天'
            : '已写入 66 天（当前显示 ' + (after === null ? '?' : after) + '）';
    } else {
        msg = '写入失败：' + (daysProbe.last || '被拒');
        ok = false;
    }
    if (settings.diag) writeStatus('days-reset', { days: daysSnapshot() });
    renderPanel();
    panelToastNow(msg);
    note('panel.daysReset', { now, delta, ok, msg, last: daysProbe.last });
}

// Mode/trigger changes must take effect immediately: dropping out of "block" has
// to restore the native execution anims the block removed, and any offer made by
// a mode we just left must not survive into the new one.
function applySettings() {
    if (settings.mode !== 'block') {
        clearExecutionInputBlock();
        if (blockActive) registerAll();
        blockActive = false;
        lastBlockAt = 0;
        enemyBlockActor = null;
        enemyBlockInfo = null;
    }
    if (settings.mode === 'open' || settings.trigger === 'manual') {
        offer = null;
        pendingExec = null;
        setPrompt('');
    }
    execSpecCache = [];
    execSpecsAt = 0;
    // The legacy attack trigger is retired; a ranged probe armed by an older
    // build is dropped on any settings change. Weapon slots are never written.
    if (ranged.active) disarmRanged('legacy-off');
    // 界面设置 rows re-apply live: toggling the pause row must freeze or
    // unfreeze right away, not on the next open.
    if (panelShown) panelPauseWorld(panelDilationSaved === null);
    // 动作名称显示 takes effect on the next segment too.
    paintShowHint();
    updatePrompt();
}

// ---------------------------------------------------------------- 寿数 (RemainingDays)
// The day count is the int `RemainingDays` of the player's cycle record. No
// live actor carries it: the save subsystem keeps every section as JSON, and the
// .sav file is a sealed custom container. So the mod edits the same advanced
// save the trainer did, through the game's own API — the .sav is never touched
// and nothing is injected into the process.
//
// Reads: GetAdvancedObjectJsonWrapper hands back an empty wrapper for every id
// in this build, but SaveJsonObjectToString() prints the whole document, and
// RemainingDays appears exactly once there (top-level "Player").
// Writes: the section text is cut out of that string and handed to
// SaveAdvancedObjectDataAndSync("Player", wrapper). The raw text is never run
// through JSON.parse/stringify — int64 fields would round-trip through a JS
// double; only the digits of RemainingDays are substituted.
const DAYS_CAP = 9999;
const DAYS_FIELD = 'remainingdays';
const DAYS_JSON_NAME = 'pbz-days-js.json';
const DAYS_SECTION_NAME = 'pbz-days-js-section.json';
const DAYS_STR_NAME = 'pbz-days-str.json';
const DAYS_PLAYER_NAME = 'pbz-days-player.json';
let daysSub = null;
let daysSubClass = '';
let daysProbeAt = 0;
let daysDumpedWhole = false;
let daysProbe = {
    state: 'idle', ids: [], section: '', field: '', value: null, hits: 0,
    writes: 0, last: '', dump: '', staged: null, verified: null,
};
const daysDone = new Set();

function daysSubsystemNow() {
    if (daysSub) return daysSub;
    let cls = attempt(() => UE.PBZSaveLoadSubsystem && UE.PBZSaveLoadSubsystem.StaticClass());
    if (!cls) cls = loadClassSafe('/Script/ProjectPBZ.PBZSaveLoadSubsystem').cls;
    daysSubClass = cls ? 'class' : 'none';
    if (!cls) return null;
    // The probe showed it sitting under BP_GameInstance_C, so the game-instance
    // lookup comes first; engine-subsystem is only a fallback.
    const gi = gameInstance || attempt(() => puerts.argv.getByName('GameInstance'));
    const lib = UE.SubsystemBlueprintLibrary;
    const found = attempt(() => gi && lib.GetGameInstanceSubsystem(gi, cls)) ||
        attempt(() => gi && gi.GetSubsystemByClass && gi.GetSubsystemByClass(cls)) ||
        attempt(() => lib.GetEngineSubsystem(cls)) || null;
    if (!found) return null;
    if (typeof attempt(() => found.GetAdvancedObjectJsonWrapper) !== 'function') return null;
    daysSubClass = 'bound';
    daysSub = found;
    return daysSub;
}

function daysNewWrapper() {
    for (const name of ['JsonObjectWrapper', 'FJsonObjectWrapper']) {
        const made = attempt(() => new UE[name]());
        if (made) return made;
    }
    return null;
}

function daysJsonText(wrapper) {
    if (!wrapper) return '';
    const raw = attempt(() => wrapper.JsonString);
    if (typeof raw === 'string') return raw;
    if (raw !== undefined && raw !== null) {
        const text = attempt(() => raw.ToString());
        if (typeof text === 'string') return text;
    }
    return '';
}

function daysSectionId(section) {
    return section && section.key !== undefined ? section.key : (section ? section.id : '');
}

function daysReadSection(section) {
    const sub = daysSubsystemNow();
    const tools = getRefTools();
    if (!sub || !tools.ref) return null;
    const holder = daysNewWrapper();
    if (!holder) return null;
    const ref = tools.ref(holder);
    const call = tryValue(() => sub.GetAdvancedObjectJsonWrapper(daysSectionId(section), ref));
    const out = attempt(() => tools.unref(ref));
    let text = daysJsonText(holder) || daysJsonText(out);
    let via = text ? 'api' : '';
    if (!text) {
        // The struct's JsonString read comes back empty in this build; the map
        // holds the same wrappers, so try the value straight from the map too.
        const map = attempt(() => sub.SaveObjects);
        const value = attempt(() => map && typeof map.Get === 'function' ? map.Get(daysSectionId(section)) : null);
        const fromMap = daysJsonText(value);
        if (fromMap) { text = fromMap; via = 'map'; }
        else if (!daysProbe.wrap) daysProbe.wrap = daysStructInfo(holder);
    }
    return { ok: call.ok, error: call.error || '', text, via };
}

// FJsonObjectWrapper comes back as an opaque object in this binding; record
// what its fields/methods actually are before guessing at property names.
function daysStructInfo(obj) {
    if (!obj) return { t: 'none' };
    return {
        t: typeof obj,
        ctor: String(attempt(() => obj.constructor && obj.constructor.name) || ''),
        json: typeof attempt(() => obj.JsonString),
        own: (attempt(() => Object.keys(obj)) || []).slice(0, 12),
        proto: (attempt(() => Object.getOwnPropertyNames(Object.getPrototypeOf(obj))) || []).slice(0, 16),
    };
}

// SaveJsonObjectToString returns the whole advanced save as an FString and needs
// no struct at all — the cleanest way in if the binding converts it to JS.
function daysReadString() {
    const sub = daysSubsystemNow();
    if (!sub) return '';
    const call = tryValue(() => sub.SaveJsonObjectToString());
    if (call.ok && typeof call.value === 'string' && call.value) {
        daysProbe.strVia = 'direct';
        return call.value;
    }
    daysProbe.strErr = call.ok ? 'ret ' + typeof call.value : 'call ' + call.error;
    const tools = getRefTools();
    if (!tools.ref) return '';
    const ref = tools.ref('');
    const call2 = tryValue(() => sub.SaveJsonObjectToString(ref));
    const out = attempt(() => tools.unref(ref));
    if (typeof out === 'string' && out) { daysProbe.strVia = 'ref'; return out; }
    if (call2.ok && typeof call2.value === 'string' && call2.value) { daysProbe.strVia = 'ret-ref'; return call2.value; }
    return '';
}

function daysReadWhole() {
    const sub = daysSubsystemNow();
    if (!sub) return '';
    const direct = tryValue(() => sub.GetAdvancedSaveJsonObject());
    if (direct.ok) {
        const text = daysJsonText(direct.value);
        if (text) { daysProbe.wholeVia = 'direct'; return text; }
        daysProbe.wholeErr = 'ret ' + (direct.value === undefined ? 'undefined' : typeof direct.value);
    } else {
        daysProbe.wholeErr = 'call ' + direct.error;
    }
    const tools = getRefTools();
    if (!tools.ref) return '';
    const holder = daysNewWrapper();
    if (!holder) return '';
    const ref = tools.ref(holder);
    tryValue(() => sub.GetAdvancedSaveJsonObject(ref));
    const out = attempt(() => tools.unref(ref));
    const text = daysJsonText(holder) || daysJsonText(out);
    if (text) daysProbe.wholeVia = 'ref';
    return text;
}

function daysSections(sub) {
    const out = [];
    const map = attempt(() => sub.SaveObjects);
    if (!map) return out;
    // PuerTS's TMap wrapper here exposes a sparse-index API (Num / GetMaxIndex /
    // IsValidIndex / GetKey / Get), not Keys()/ForEach — mapPairs never sees a
    // single pair. Enumerate by index first, then keep mapPairs as a fallback.
    if (typeof attempt(() => map.GetMaxIndex) === 'function' &&
        typeof attempt(() => map.GetKey) === 'function') {
        const num = attempt(() => typeof map.Num === 'function' ? map.Num() : 0) || 0;
        const max = attempt(() => map.GetMaxIndex());
        const top = Math.min(typeof max === 'number' && max > 0 ? max : num, 64);
        for (let i = 0; i <= top; i++) {
            if (attempt(() => map.IsValidIndex(i)) !== true) continue;
            const key = attempt(() => map.GetKey(i));
            const id = nameOf(key) || String(key === undefined ? '' : key);
            if (id) out.push({ id, key: key === undefined ? id : key });
        }
    }
    if (!out.length) {
        for (const pair of mapPairs(map)) {
            const id = nameOf(pair.key) || String(pair.key === undefined ? '' : pair.key);
            if (id) out.push({ id, key: pair.key });
        }
    }
    return out;
}

// What does PuerTS hand back for a TMap UPROPERTY here? mapPairs accepts several
// shapes; this records which one (if any) is live so a failed enumeration can be
// told apart from an empty save.
function daysMapInfo(map) {
    if (!map) return { t: 'none' };
    const info = { t: typeof map };
    info.isMap = typeof Map !== 'undefined' && map instanceof Map;
    info.ctor = String(attempt(() => map.constructor && map.constructor.name) || '');
    info.size = attempt(() => typeof map.size === 'number' ? map.size : undefined);
    info.num = attempt(() => typeof map.Num === 'function' ? map.Num() : undefined);
    info.keysFn = typeof attempt(() => map.Keys) === 'function';
    info.foreachFn = typeof attempt(() => map.ForEach) === 'function';
    info.entriesFn = typeof attempt(() => map.entries) === 'function';
    info.own = (attempt(() => Object.keys(map)) || []).slice(0, 12);
    info.proto = (attempt(() => Object.getOwnPropertyNames(Object.getPrototypeOf(map))) || []).slice(0, 16);
    return info;
}

// Recursive match so the field is found whatever its nesting is (a flat player
// section today, a cycle-record array tomorrow). Every hit carries its own setter.
function daysScan(node, hits, path) {
    if (!node || typeof node !== 'object') return hits;
    if (Array.isArray(node)) {
        for (let i = 0; i < node.length; i++) daysScan(node[i], hits, path + '[' + i + ']');
        return hits;
    }
    for (const key of Object.keys(node)) {
        const value = node[key];
        if (key.toLowerCase() === DAYS_FIELD && typeof value === 'number' && isFinite(value)) {
            hits.push({ path: path + '.' + key, value, set: next => { node[key] = next; } });
        } else if (value && typeof value === 'object') {
            daysScan(value, hits, path + '.' + key);
        }
    }
    return hits;
}

function daysDumpFile(name, text) {
    if (!text) return '';
    const K = UE.KismetSystemLibrary;
    const root = attempt(() => K.GetProjectContentDirectory()) || '';
    if (!root) return '';
    const normalized = /[\\/]$/.test(root) ? root : root + '/';
    const abs = attempt(() => K.ConvertToAbsolutePath(normalized + 'Paks/~mods/' + name)) || '';
    if (!abs) return '';
    if (attempt(() => { UE.EasyCsv.SaveStringToFileWithFullPath(text, abs); return true; }) !== true) return '';
    return abs;
}

// Read-only survey. The TMap enumeration can come back empty depending on the
// binding, so the whole advanced-save JSON is read first (it needs no section
// id); its top-level keys then double as ObjectId guesses. Everything here only
// reads and writes the dump files.
function daysProbeOnce(now, force) {
    if (!force && now - daysProbeAt < 15000) return daysProbe;
    daysProbeAt = now;
    const sub = daysSubsystemNow();
    if (!sub) {
        if (daysProbe.state !== 'found') daysProbe.state = 'no subsystem';
        return daysProbe;
    }
    if (daysProbe.state === 'found' || daysProbe.state === 'written' || daysProbe.state === 'ready' ||
        daysProbe.state === 'scanned' || daysProbe.state === 'no owner' ||
        daysProbe.state === 'live') return daysProbe;
    daysProbe.wrapper = daysNewWrapper() ? 'ok' : 'none';
    const whole = daysReadWhole();
    if (whole) {
        daysProbe.whole = whole.length;
        if (!daysDumpedWhole) {
            daysProbe.dump = daysDumpFile(DAYS_JSON_NAME, whole);
            daysDumpedWhole = true;
        }
        const data = attempt(() => JSON.parse(whole));
        if (data && typeof data === 'object') {
            daysProbe.wholeKeys = Object.keys(data).slice(0, 24);
            const hits = daysScan(data, [], '');
            daysProbe.wholeHits = hits.length;
            daysProbe.wholeField = hits.length ? hits[0].path + '=' + hits[0].value : '';
        } else {
            daysProbe.wholeKeys = ['(not json)'];
        }
    } else {
        daysProbe.whole = 0;
    }
    // Whole save as a plain FString; no struct involved.
    const text = daysReadString();
    if (text && text !== whole) {
        daysProbe.str = text.length;
        daysProbe.strDump = daysDumpFile(DAYS_STR_NAME, text);
        const data = attempt(() => JSON.parse(text));
        if (data && typeof data === 'object') {
            daysProbe.strKeys = Object.keys(data).slice(0, 24);
            const hits = daysScan(data, [], '');
            daysProbe.strHits = hits.length;
            daysProbe.strField = hits.length ? hits[0].path + '=' + hits[0].value : '';
        }
    } else {
        daysProbe.str = text.length;
    }
    const map = attempt(() => sub.SaveObjects);
    daysProbe.map = daysMapInfo(map);
    const sections = daysSections(sub);
    daysProbe.ids = sections.map(item => String(item.id)).slice(0, 16);
    const sectionTried = [];
    for (const section of sections.slice(0, 12)) {
        const got = daysReadSection(section);
        if (!got) { sectionTried.push(section.id + ':null'); continue; }
        if (!got.text) { sectionTried.push(section.id + ':0'); continue; }
        sectionTried.push(section.id + ':' + got.text.length + (got.via === 'map' ? 'm' : ''));
        daysProbe.bytes = Math.max(daysProbe.bytes || 0, got.text.length);
        const data = attempt(() => JSON.parse(got.text));
        const hits = data && typeof data === 'object' ? daysScan(data, [], '') : [];
        if (hits.length) {
            daysProbe.state = 'found';
            daysProbe.section = String(section.id);
            daysProbe.field = hits[0].path;
            daysProbe.value = hits[0].value;
            daysProbe.hits = hits.length;
            daysDumpFile(DAYS_SECTION_NAME, got.text);
            break;
        }
    }
    daysProbe.sectionTried = sectionTried;
    if (daysProbe.state === 'found') return daysProbe;
    // Whole-JSON top-level keys are the best guess at the section ids; the enum
    // names and the C++ type names are the fallbacks.
    const guesses = [];
    for (const key of (daysProbe.wholeKeys || [])) {
        if (typeof key === 'string' && key && key !== '(not json)') guesses.push(key);
    }
    for (const key of ['Player', 'NPC', 'Backpack', 'Switch', 'PlayerData', 'SavePlayer']) {
        if (guesses.indexOf(key) < 0) guesses.push(key);
    }
    const tried = [];
    for (const guess of guesses.slice(0, 10)) {
        const got = daysReadSection({ id: guess, key: guess });
        if (!got) { tried.push(guess + ':null'); continue; }
        if (!got.text) { tried.push(guess + ':0'); continue; }
        const data = attempt(() => JSON.parse(got.text));
        const hits = data && typeof data === 'object' ? daysScan(data, [], '') : [];
        tried.push(guess + ':' + got.text.length + (hits.length ? ' hit' + hits.length : ''));
        daysProbe.bytes = Math.max(daysProbe.bytes || 0, got.text.length);
        if (hits.length) {
            daysProbe.state = 'found';
            daysProbe.section = guess;
            daysProbe.field = hits[0].path;
            daysProbe.value = hits[0].value;
            daysProbe.hits = hits.length;
            daysDumpFile(DAYS_SECTION_NAME, got.text);
            break;
        }
    }
    daysProbe.guesses = tried;
    // Which ObjectIds does the section API actually know? The third (bool)
    // out-parameter answers that; a missing id explains a silent write.
    const valid = {};
    const dirty = {};
    for (const id of ['Player', 'None', 'PBZGameSystem', 'Inventory', 'EventPipeline']) {
        const got = daysCallBool('GetAdvancedObjectJsonWrapper', id);
        valid[id] = !got ? 'na'
            : (!got.ok ? 'err ' + got.error.slice(0, 40)
                : (got.ret ? (got.text ? 'yes+' + got.text.length : 'yes0') : 'false'));
        const dty = daysCallBool('GetDirtySectionCopy', id);
        dirty[id] = !dty ? 'na'
            : (!dty.ok ? 'err ' + dty.error.slice(0, 40)
                : (dty.ret ? (dty.text ? 'yes+' + dty.text.length : 'yes0') : 'false'));
    }
    daysProbe.valid = valid;
    daysProbe.dirty = dirty;
    if (daysProbe.state !== 'found') {
        daysProbe.state = sections.length ? 'no field' : 'no sections';
        // Per-section reads are dead in this build, so the whole-string route is
        // the only way in. The live scan is read-only and runs once; the save
        // that proves which object owns the field waits for an L press.
        if (settings.daysMode !== 'off') {
            if (daysLiveScan()) daysProbe.state = 'scanned';
        }
    }
    return daysProbe;
}

// Span of every top-level value in the printed advanced save, so one section can
// be written back exactly as it was (only the digits we mean to change differ).
function daysTopSections(text) {
    const out = {};
    let depth = 0, inStr = false, esc = false, expectKey = false, capturing = false;
    let key = null, keyStart = -1, valStart = -1;
    for (let i = 0; i < text.length; i++) {
        const c = text[i];
        if (inStr) {
            if (esc) esc = false;
            else if (c === '\\') esc = true;
            else if (c === '"') {
                inStr = false;
                if (capturing && key === null && depth === 1) key = text.slice(keyStart + 1, i);
                capturing = false;
            }
            continue;
        }
        if (c === '"') {
            inStr = true;
            if (depth === 1 && expectKey && key === null) { keyStart = i; capturing = true; }
            continue;
        }
        if (c === '{' || c === '[') {
            depth++;
            if (depth === 2 && key !== null && valStart < 0) valStart = i;
            if (depth === 1) expectKey = true;
            continue;
        }
        if (c === '}' || c === ']') {
            if (depth === 2 && key !== null && valStart >= 0) {
                out[key] = { start: valStart, end: i + 1, text: text.slice(valStart, i + 1) };
                key = null; valStart = -1;
            }
            depth--;
            if (depth === 0) break;
            continue;
        }
        if (depth === 1 && c === ':') { expectKey = false; continue; }
        if (depth === 1 && c === ',') { key = null; valStart = -1; expectKey = true; continue; }
    }
    return out;
}

function daysPlayerSection(text) {
    return daysTopSections(text || '')['Player'] || null;
}

function daysFindField(text) {
    const re = /"RemainingDays"\s*:\s*(-?\d+)/g;
    const hits = [];
    let m;
    while ((m = re.exec(text)) !== null) {
        hits.push({ at: m.index, raw: m[0], digits: m[1], value: parseInt(m[1], 10) });
    }
    return hits;
}

function daysValueIn(text) {
    const hits = daysFindField(text || '');
    return hits.length === 1 ? hits[0].value : null;
}

function daysWriteSection(objId, text) {
    const sub = daysSubsystemNow();
    if (!sub) return { ok: false, error: 'no subsystem' };
    const wrapper = daysNewWrapper();
    if (!wrapper) return { ok: false, error: 'no wrapper' };
    if (attempt(() => { wrapper.JsonString = text; return wrapper.JsonString === text; }) !== true) {
        return { ok: false, error: 'wrap write' };
    }
    const call = tryValue(() => sub.SaveAdvancedObjectDataAndSync(objId, wrapper));
    if (call.ok) return { ok: true, error: '' };
    const alt = tryValue(() => sub.SaveAdvancedObjectData(objId, wrapper));
    attempt(() => sub.MarkAdvancedSaveDirty());
    return { ok: false, error: call.error || '', alt: alt.ok, altError: alt.error || '' };
}

// Read-only probe of one ObjectId. These sections all take an explicit
// (ObjectId, JsonObjectWrapper&, bool& ReturnValue) and we used to call them with
// two arguments, so the bool that says "this id exists" was thrown away.
function daysCallBool(name, id) {
    const sub = daysSubsystemNow();
    const tools = getRefTools();
    if (!sub || !tools.ref || typeof attempt(() => sub[name]) !== 'function') return null;
    const wrapper = daysNewWrapper();
    if (!wrapper) return null;
    const wref = tools.ref(wrapper);
    const bref = tools.ref(false);
    const call = tryValue(() => sub[name](id, wref, bref));
    const out = attempt(() => tools.unref(wref));
    const flag = attempt(() => tools.unref(bref));
    return {
        ok: call.ok, error: call.error || '', ret: flag === true,
        text: daysJsonText(wrapper) || daysJsonText(out),
    };
}

// The in-memory JSON is what the section write touched; this pushes it to the
// .sav through the same save call the game uses at bells/teleports. A veto
// (death window, cutscene) just leaves it dirty for the next natural save.
function daysPersist() {
    const sub = daysSubsystemNow();
    if (!sub) return { ok: false, error: 'no subsystem' };
    attempt(() => sub.MarkAdvancedSaveDirty());
    const call = tryValue(() => sub.SaveAdvancedSaveGameNow());
    const ret = call.ok ? call.value : undefined;
    return { ok: call.ok && ret !== false, error: call.error || '', state: call.ok ? nameOf(ret) : '' };
}

// One byte-identical write of the Player section. It proves the section API
// accepts this text shape before any digit is changed, and records whether the
// game re-serializes it (same=false but same value is fine).
function daysRoundTrip(sec) {
    const wrote = daysWriteSection('Player', sec.text);
    const again = wrote.ok ? daysReadString() : '';
    const back = again ? daysPlayerSection(again) : null;
    const same = !!(back && back.text === sec.text);
    const value = back ? daysValueIn(back.text) : null;
    const before = attempt(() => JSON.parse(sec.text));
    const after = back ? attempt(() => JSON.parse(back.text)) : null;
    const keys = !!(before && after && typeof before === 'object' && typeof after === 'object' &&
        Object.keys(before).length === Object.keys(after).length);
    daysProbe.roundTrip = {
        ok: wrote.ok, err: wrote.error || '', bytes: again.length,
        back: !!back, same, value, keys,
        alt: wrote.alt === true, altError: wrote.altError || '',
    };
    if (same) daysDumpFile(DAYS_PLAYER_NAME, sec.text);
    return daysProbe.roundTrip;
}

// Which live save object actually carries the day counter? The per-ObjectId JSON
// API answers false for every id in this build (status.days.valid / .dirty), and
// the Player section is rebuilt from live data on save, so the object itself is
// the only writable handle. Read through attempt(): a class that does not
// declare a field just throws and is skipped.
const DAYS_PLAYER_FIELDS = ['RemainingDays', 'Dust', 'UltimateCharge', 'UltimateChargeCount', 'SpiritShadow'];

function daysSaveObject(id) {
    const sub = daysSubsystemNow();
    const map = sub && attempt(() => sub.SaveObjects);
    if (!map || typeof attempt(() => map.Get) !== 'function') return null;
    return attempt(() => map.Get(id)) || null;
}

function daysFindOwner(jsonValue) {
    const sub = daysSubsystemNow();
    if (!sub) return null;
    const candidates = [];
    for (const section of daysSections(sub)) {
        const obj = daysSaveObject(section.key !== undefined ? section.key : section.id);
        if (obj) candidates.push({ id: section.id, obj });
    }
    // The Player section may be emitted by a member of a save object, so the
    // player-side singletons are checked with the same field list.
    const gi = attempt(() => puerts.argv.getByName('GameInstance'));
    for (const [id, obj] of [
        ['Pawn', pawn],
        ['GameInstance', gi],
        ['PlayerState', attempt(() => pawn && pawn.PlayerState)],
        ['Controller', attempt(() => pawn && pawn.Controller)],
    ]) {
        if (obj) candidates.push({ id, obj });
    }
    const rows = [];
    for (const candidate of candidates) {
        const values = {};
        for (const field of DAYS_PLAYER_FIELDS) {
            const raw = attempt(() => candidate.obj[field]);
            if (typeof raw === 'number') values[field] = raw;
        }
        if (!Object.keys(values).length) continue;
        const row = {
            id: candidate.id,
            name: nameOf(candidate.obj),
            values,
            match: values.RemainingDays === jsonValue,
        };
        rows.push(row);
        if (row.match && !daysProbe.owner) daysProbe.owner = candidate.id;
    }
    daysProbe.owners = rows;
    return daysProbe.owner ? daysProbe.owner : null;
}

// The record struct is known to live on PBZGameSystem.CycleRecords, and that
// property serializes as {} in the advanced JSON, so its in-game shape has to be
// read directly. SettlementData on the save subsystem is checked too: it is the
// other struct that could carry the cycle.
function daysLiveScan() {
    const scan = {};
    const sys = daysSaveObject('PBZGameSystem');
    if (!sys) { daysProbe.liveScan = { error: 'no PBZGameSystem' }; return daysProbe.liveScan; }
    for (const field of ['CycleCount', 'DiedTimes', 'Day', 'HasGameTime', 'CurrentCycleGameTime']) {
        const v = attempt(() => sys[field]);
        if (typeof v === 'number' || typeof v === 'boolean') scan[field] = v;
    }
    const recs = attempt(() => sys.CycleRecords);
    if (recs === undefined) {
        scan.records = 'undef';
    } else if (Array.isArray(recs)) {
        scan.records = 'array';
        scan.length = recs.length;
        scan.rows = recs.slice(0, 6).map((row, i) => {
            const item = { i };
            for (const field of ['RemainingDays', 'DiedTimes', 'CompletionPercentage', 'GameTimeSeconds']) {
                const v = attempt(() => row[field]);
                if (typeof v === 'number') item[field] = v;
            }
            return item;
        });
    } else if (recs && typeof recs === 'object') {
        scan.records = 'object';
        scan.num = attempt(() => typeof recs.Num === 'function' ? recs.Num() : undefined);
        scan.proto = (attempt(() => Object.getOwnPropertyNames(Object.getPrototypeOf(recs))) || []).slice(0, 14);
    } else {
        scan.records = typeof recs;
    }
    const settle = attempt(() => { const sub = daysSubsystemNow(); return sub && sub.SettlementData; });
    if (settle && typeof settle === 'object') {
        const item = {};
        for (const field of ['RemainingDays', 'DiedTimes', 'CompletionPercentage']) {
            const v = attempt(() => settle[field]);
            if (typeof v === 'number') item[field] = v;
        }
        scan.settlement = Object.keys(item).length ? item : 'no fields';
        scan.settlementProto = (attempt(() => Object.getOwnPropertyNames(Object.getPrototypeOf(settle))) || []).slice(0, 14);
    } else {
        scan.settlement = settle === undefined ? 'undef' : typeof settle;
    }
    // PBZGameSystem.Attributes: the player attribute set the Player section is
    // serialized from; its shape decides whether 寿数 is write-through.
    const got = daysAttrs();
    if (got) {
        const item = {};
        for (const field of DAYS_PLAYER_FIELDS) {
            const v = got.read(field);
            if (typeof v === 'number') item[field] = v;
        }
        scan.attributes = { mode: got.mode, values: item };
        scan.attributesNum = attempt(() => typeof got.attrs.Num === 'function' ? got.attrs.Num() : undefined);
        scan.attributesOwn = (attempt(() => Object.getOwnPropertyNames(got.attrs)) || []).slice(0, 24);
        scan.attributesProto = (attempt(() => Object.getOwnPropertyNames(Object.getPrototypeOf(got.attrs))) || []).slice(0, 16);
    } else {
        scan.attributes = 'none';
    }
    // Read-only cross-check: does any save object or player singleton declare
    // RemainingDays, and does it equal the saved 寿数? Only the pawn did so far.
    const owners = attempt(() => { daysFindOwner(daysValueIn(daysReadString())); return daysProbe.owners; });
    scan.ownerHint = daysProbe.owner || '';
    scan.owners = owners || [];
    // The JSON has 20 top-level sections but SaveObjects enumerated 10 keys, so
    // some section ids may exist in the map without a continuous index. A direct
    // Get tells whether "Player" is one of them (it is the write target).
    scan.mapGet = {};
    for (const id of ['Player', 'BellManager', 'MapSubsystem', 'UIVisibilityManager', 'PBZDeathMeta',
        'BellSaveID', 'BossRecord', 'TutorialHint', 'MapLockCelebrated', 'AbilityNode_RenewalHun_Climax']) {
        scan.mapGet[id] = daysSaveObject(id) ? 'yes' : 'no';
    }
    // Same name hunt on the attribute set the pawn already uses for HP.
    const base = attempt(() => pawn && pawn.AttributeSetBase);
    if (base) {
        const names = attempt(() => propsOf(base, 80)) || [];
        const nums = {};
        for (const name of names) {
            if (!/day|life|remain|surviv|dead/i.test(name)) continue;
            const field = attempt(() => base[name]);
            const cur = field && attempt(() => field.CurrentValue);
            nums[name] = typeof cur === 'number' ? cur : typeof field === 'number' ? field : 'obj';
        }
        scan.attrBase = { names: names.filter(n => /day|life|remain|surviv|dead/i.test(n)), nums };
    } else {
        scan.attrBase = 'none';
    }
    // Read-only: ForceSave/TrySave take a SaveGameParam struct (fields scrolled
    // out of the exe: bSaveAdvanced, DisplayBellID, IoContext...). Knowing which
    // of them this build exports decides whether a dance can save on its own.
    scan.saveTypes = {};
    for (const name of ['PBZSaveGameParam', 'SaveGameParam', 'FPBZSaveGameParam', 'EPBZSaveReason']) {
        scan.saveTypes[name] = attempt(() => typeof UE[name]);
    }
    scan.saveParam = 'none';
    const ctor = attempt(() => UE.PBZSaveGameParam);
    if (typeof ctor === 'function') {
        const p = attempt(() => new ctor());
        scan.saveParam = p ? ((attempt(() => propsOf(p, 30)) || []).join(',') || 'empty') : 'new failed';
    }
    scan.saveFns = (attempt(() => propsOf(daysSubsystemNow(), 120)) || []).filter(n => /save|persist|dirty/i.test(n));
    daysProbe.liveScan = scan;
    return scan;
}

// The record array is a copy on read, so the row that the Player section is
// written from is the one whose RemainingDays equals the saved value; the copy
// goes back as a whole and a fresh read decides whether the engine kept it.
function daysBumpRecords(saved, count) {
    const sys = daysSaveObject('PBZGameSystem');
    if (!sys) { daysProbe.last = 'no PBZGameSystem'; return false; }
    const recs = attempt(() => sys.CycleRecords);
    if (!Array.isArray(recs) || !recs.length) { daysProbe.last = 'records ' + typeof recs; return false; }
    let index = -1;
    for (let i = 0; i < recs.length; i++) {
        const v = attempt(() => recs[i] && recs[i].RemainingDays);
        if (typeof v === 'number' && v === saved) { index = i; break; }
    }
    if (index < 0) { daysProbe.last = 'records ' + recs.length + ' no row=' + saved; return false; }
    const live = recs[index].RemainingDays;
    const after = Math.max(0, Math.min(DAYS_CAP, Math.round(live) + count));
    if (after === live) { daysProbe.last = 'cap ' + live; return true; }
    attempt(() => { recs[index].RemainingDays = after; });
    const put = attempt(() => { sys.CycleRecords = recs; return true; });
    const back = attempt(() => { const again = sys.CycleRecords; return again && again[index] && again[index].RemainingDays; });
    if (!put || back !== after) {
        attempt(() => { recs[index].RemainingDays = live; sys.CycleRecords = recs; });
        daysProbe.last = 'records readonly ' + (back === undefined || back === null ? '?' : back);
        return false;
    }
    const persist = daysPersist();
    const now = daysValueIn(daysReadString());
    daysProbe.verified = now;
    daysProbe.section = 'Player';
    daysProbe.field = '.Player.RemainingDays';
    daysProbe.value = after;
    daysProbe.writes += 1;
    daysProbe.state = 'written';
    daysProbe.last = 'ok records[' + index + '] ' + live + '->' + after +
        (now === after ? ' saved' : ' json ' + (now === null ? 'lost' : now)) +
        (persist.ok ? '' : ' save:' + persist.error);
    return true;
}

// Second candidate: the subsystem settlement struct, which has a matching setter.
function daysBumpSettlement(count) {
    const sub = daysSubsystemNow();
    const settle = sub && attempt(() => sub.SettlementData);
    const live = settle && attempt(() => settle.RemainingDays);
    if (typeof live !== 'number') return false;
    const after = Math.max(0, Math.min(DAYS_CAP, Math.round(live) + count));
    if (after === live) { daysProbe.last = 'cap ' + live; return true; }
    attempt(() => { settle.RemainingDays = after; });
    const put = attempt(() => sub.SetSettlementData(settle));
    const back = attempt(() => { const again = daysSubsystemNow().SettlementData; return again && again.RemainingDays; });
    if (!put || back !== after) {
        attempt(() => { settle.RemainingDays = live; sub.SetSettlementData(settle); });
        daysProbe.last = 'settlement readonly ' + (back === undefined || back === null ? '?' : back);
        return false;
    }
    const persist = daysPersist();
    const now = daysValueIn(daysReadString());
    daysProbe.verified = now;
    daysProbe.section = 'Player';
    daysProbe.field = '.Player.RemainingDays';
    daysProbe.value = after;
    daysProbe.writes += 1;
    daysProbe.state = 'written';
    daysProbe.last = 'ok settlement ' + live + '->' + after +
        (now === after ? ' saved' : ' json ' + (now === null ? 'lost' : now)) +
        (persist.ok ? '' : ' save:' + persist.error);
    return true;
}

// PBZGameSystem.Attributes was never inspected before 2026-11-26; the Player
// section of the advanced save is exactly the player attribute set, so this is
// the likeliest live owner of 寿数. Works both as a struct and as a map.
function daysAttrs() {
    const sys = daysSaveObject('PBZGameSystem');
    const attrs = sys && attempt(() => sys.Attributes);
    if (!attrs || typeof attrs !== 'object') return null;
    const getFn = attempt(() => attrs.Get);
    const mode = typeof getFn === 'function' ? 'map' : 'prop';
    const read = (field) => {
        const direct = attempt(() => attrs[field]);
        if (typeof direct === 'number') return direct;
        const viaMap = attempt(() => attrs.Get(field));
        return typeof viaMap === 'number' ? viaMap : null;
    };
    return { sys, attrs, mode, read };
}

function daysBumpAttributes(saved, count) {
    const got = daysAttrs();
    if (!got) return false;
    const live = got.read('RemainingDays');
    if (live === null) { daysProbe.last = 'attributes no field'; return false; }
    const after = Math.max(0, Math.min(DAYS_CAP, Math.round(live) + count));
    if (after === live) { daysProbe.last = 'cap ' + live; return true; }
    if (got.mode === 'prop') {
        attempt(() => { got.attrs.RemainingDays = after; });
        attempt(() => { got.sys.Attributes = got.attrs; });
    } else {
        attempt(() => got.attrs.Set('RemainingDays', after));
    }
    const back = got.read('RemainingDays');
    if (back !== after) {
        if (got.mode === 'prop') {
            attempt(() => { got.attrs.RemainingDays = live; got.sys.Attributes = got.attrs; });
        } else {
            attempt(() => got.attrs.Set('RemainingDays', live));
        }
        daysProbe.last = 'attributes readonly ' + (back === null ? '?' : back);
        return false;
    }
    // Keep the pawn mirror (what the HUD reads) on the same number.
    const mirror = attempt(() => pawn && pawn.RemainingDays);
    if (typeof mirror === 'number' && mirror === live) attempt(() => { pawn.RemainingDays = after; });
    const persist = daysPersist();
    const now = daysValueIn(daysReadString());
    daysProbe.verified = now;
    daysProbe.section = 'Player';
    daysProbe.field = '.Player.RemainingDays';
    daysProbe.value = after;
    daysProbe.live = after;
    daysProbe.writes += 1;
    daysProbe.state = now === after ? 'written' : 'live';
    daysProbe.last = 'ok attributes(' + got.mode + ') ' + live + '->' + after +
        (now === after ? ' saved' : ' json ' + (now === null ? 'lost' : now)) +
        (persist.ok ? ' s=' + persist.state : ' save:' + persist.error);
    return true;
}

// The pawn field carried the displayed 寿数 on 2026-11-26 (57 on both sides),
// so it is tried first. Readback after the write is from the engine, and the
// save is judged by whether the Player section follows.
function daysBumpPawn(saved, count) {
    const live = attempt(() => pawn && pawn.RemainingDays);
    if (typeof live !== 'number') return false;
    if (saved !== live && live !== daysProbe.live) {
        daysProbe.last = 'pawn ' + live + ' != saved ' + saved;
        return false;
    }
    const after = Math.max(0, Math.min(DAYS_CAP, Math.round(live) + count));
    if (after === live) { daysProbe.last = 'cap ' + live; return true; }
    const held = attempt(() => { pawn.RemainingDays = live; return pawn.RemainingDays; });
    if (held !== live) { daysProbe.last = 'pawn readonly ' + held; return false; }
    const before = daysReadString();
    attempt(() => { pawn.RemainingDays = after; });
    const back = attempt(() => pawn.RemainingDays);
    if (back !== after) {
        attempt(() => { pawn.RemainingDays = live; });
        daysProbe.last = 'pawn stuck ' + back;
        return false;
    }
    let now = daysValueIn(before);
    const via = 'pawn';
    const sub = daysSubsystemNow();
    const dirty0 = attempt(() => sub && sub.HasDirtyAdvancedSaveGame());
    // SaveAdvancedSaveGameNow serializes the JSON snapshot taken at load (it kept
    // writing 57 while the live value was 60 on 2026-11-26), so it is not called
    // here: the number stays live and the game's own save picks it up.
    const persist = { ok: true, state: 'game-save' };
    const final = daysValueIn(daysReadString());
    if (final !== null) now = final;
    const dirty1 = attempt(() => sub && sub.HasDirtyAdvancedSaveGame());
    daysProbe.verified = now;
    daysProbe.section = 'Player';
    daysProbe.field = '.Player.RemainingDays';
    daysProbe.value = after;
    daysProbe.live = after;
    daysProbe.writes += 1;
    daysProbe.state = now === after ? 'written' : 'live';
    daysProbe.last = 'ok ' + via + ' ' + live + '->' + after +
        (now === after ? ' json ok' : ' json ' + (now === null ? 'lost' : now)) +
        ' dirty ' + dirty0 + '->' + dirty1 +
        (persist.ok ? ' s=' + persist.state : ' save:' + persist.error);
    return true;
}

// The displayed 寿数, read in the same order daysBump tries to write it. The
// advanced-save text is the last resort: it is a save-time snapshot, so a live
// field always wins when one answers.
function currentRemainingDays() {
    const reads = [
        () => pawn && pawn.RemainingDays,
        () => { const got = daysAttrs(); return got ? got.read('RemainingDays') : null; },
        () => {
            const sub = daysSubsystemNow();
            const settle = sub && attempt(() => sub.SettlementData);
            return settle ? attempt(() => settle.RemainingDays) : null;
        },
        () => daysValueIn(daysReadString()),
    ];
    for (const read of reads) {
        const value = attempt(read);
        if (typeof value === 'number') return value;
    }
    return null;
}

// +count on the live field. The advanced-save text is only read for reporting:
// it is a save-time snapshot, which is why writing text into it never survived.
function daysBump(count) {
    if (!daysSubsystemNow()) { daysProbe.last = 'no subsystem'; return false; }
    const saved = daysValueIn(daysReadString());
    daysProbe.value = saved;
    const tried = [];
    for (const run of [() => daysBumpAttributes(saved, count), () => daysBumpPawn(saved, count),
        () => daysBumpRecords(saved, count), () => daysBumpSettlement(count)]) {
        const before = daysProbe.last;
        if (run()) return true;
        if (daysProbe.last !== before) tried.push(daysProbe.last);
    }
    daysProbe.last = tried.length ? tried.join(' / ') : 'no owner';
    return false;
}

function daysSnapshot() {
    return {
        mode: settings.daysMode,
        state: daysProbe.state,
        ids: daysProbe.ids.slice(0, 16),
        section: daysProbe.section,
        field: daysProbe.field,
        value: daysProbe.value,
        hits: daysProbe.hits,
        writes: daysProbe.writes,
        last: daysProbe.last,
        bytes: daysProbe.bytes || 0,
        dump: daysProbe.dump || '',
        wrapper: daysProbe.wrapper || '',
        whole: daysProbe.whole || 0,
        wholeVia: daysProbe.wholeVia || '',
        wholeErr: daysProbe.wholeErr || '',
        wholeHits: daysProbe.wholeHits || 0,
        wholeField: daysProbe.wholeField || '',
        wholeKeys: daysProbe.wholeKeys || [],
        str: daysProbe.str || 0,
        strVia: daysProbe.strVia || '',
        strErr: daysProbe.strErr || '',
        strKeys: daysProbe.strKeys || [],
        strHits: daysProbe.strHits || 0,
        strField: daysProbe.strField || '',
        sectionTried: daysProbe.sectionTried || [],
        guesses: daysProbe.guesses || [],
        valid: daysProbe.valid || null,
        dirty: daysProbe.dirty || null,
        map: daysProbe.map || null,
        wrap: daysProbe.wrap || null,
        roundTrip: daysProbe.roundTrip || null,
        owner: daysProbe.owner || '',
        owners: daysProbe.owners || [],
        live: daysProbe.live === undefined ? null : daysProbe.live,
        synced: daysProbe.synced === undefined ? null : daysProbe.synced,
        liveScan: daysProbe.liveScan || null,
        staged: daysProbe.staged === undefined ? null : daysProbe.staged,
        verified: daysProbe.verified === undefined ? null : daysProbe.verified,
        done: daysDone.size,
        cls: daysSubClass,
    };
}

// Called when the L dance ends with a co-dancing partner (the same condition the
// dance itself uses). "once" remembers the enemy key; a failed write is not
// remembered so the next dance can retry.
function daysOnDance(target) {
    const mode = settings.daysMode;
    if (mode !== 'once' && mode !== 'every') return;
    const key = target ? voiceActorKey(target) : 'none';
    if (mode === 'once' && daysDone.has(key)) {
        note('days.once', { key, skip: true });
        return;
    }
    // The per-enemy memory is moved only after a write actually lands, and it
    // lives in the settings file so a save/load cannot change it.
    const ok = daysBump(1);
    if (ok) {
        if (mode === 'once') {
            daysDone.add(key);
            if (daysDone.size > 400) daysDone.delete(daysDone.values().next().value);
        }
        saveSettings();
    }
    note('days.dance', {
        mode, key, ok, section: daysProbe.section,
        field: daysProbe.field, value: daysProbe.value, last: daysProbe.last,
    });
    if (settings.diag) writeStatus('days', { days: daysSnapshot() });
}

// ---------------------------------------------------------------- panel UI
// The sheet is one imported PNG (torn ink paper with a real alpha channel); the
// text, nav and footer are separate TextBlocks anchored at fractions of the
// frame, the same trick the subtitles use, so the layout holds at any aspect.
// All chrome is built once on first open and only its text/colour changes.
const PANEL_BG_FILE = 'panel-bg.png';
const PANEL_COLORS = {
    title: [0.97, 0.95, 0.90, 1],
    body: [0.93, 0.91, 0.86, 1],
    header: [0.83, 0.71, 0.48, 1],
    value: [0.80, 0.89, 0.92, 1],
    focus: [1.0, 0.84, 0.42, 1],
    dim: [0.70, 0.67, 0.61, 1],
};
// The sheet itself is a centred window over the frame: the ink art keeps its
// 1792:1024 ratio (0.60 of the width at 16:9), and every fraction below is
// relative to that window, not to the screen.
const PANEL_RECT = { x: 0.20, y: 0.195, w: 0.60, h: 0.610 };
// Everything below is a fraction of the window. The list is one column with a
// scrollbar on its right edge; the header block stays fixed above it.
const PANEL_UI = {
    titleX: 0.075, titleY: 0.062, titleSize: 34,
    subX: 0.090, subY: 0.142, subSize: 13.5,
    authorY: 0.182, authorSize: 10.5,
    labelX: 0.086, valueX: 0.600, hintX: 0.098,
    listTop: 0.238, listBottom: 0.848,
    sectionStep: 0.036, rowStep: 0.040, hintStep: 0.030,
    actionStep: 0.040, sectionGap: 0.020,
    headerSize: 15, rowSize: 13.5, hintSize: 10.5,
    scrollX: 0.938, scrollW: 0.008,
    footerX: 0.086, footerY: 0.891, footerSize: 10.5,
    backX: 0.905, backSize: 12,
    // Modal confirm inside the window: full-window shade, then a dark box.
    confirmX0: 0.26, confirmY0: 0.35, confirmX1: 0.74, confirmY1: 0.65,
    confirmTitleY: 0.405, confirmDetailY: 0.462,
    confirmChoiceY: 0.585, confirmNoX: 0.395, confirmYesX: 0.605,
};
let panelCanvas = null;
let panelRoot = null;
let panelCanvasBg = null;
let panelScrim = null;
let panelBuilt = false;
let panelChromeWidgets = [];
let panelHintWidget = null;
let panelBackWidget = null;
let panelScrollTrack = null;
let panelScrollThumb = null;
// { title, detail, choice, run } while a confirm dialog is up. choice 0 is 取消
// (the default) and 1 is 确认, so a stray Enter never writes anything.
let panelConfirm = null;
let panelConfirmShade = null;
let panelConfirmBox = null;
let panelConfirmTitle = null;
let panelConfirmDetail = null;
let panelConfirmNo = null;
let panelConfirmYes = null;
let panelDilationSaved = null;
const panelInputInfo = { mode: 'none' };
let panelToast = '';
let panelToastAt = 0;
let panelBgTexture = null;
const panelBgReport = { state: 'none', why: '', file: '' };
const panelTextCache = new Map();
// One descriptor per possible line; widgets are built once and repositioned on
// scroll / fold. panelSlots keeps each widget's canvas slot so the same widget
// can be moved without being added twice (which would draw it twice).
let panelPlan = [];
const panelSlots = new WeakMap();
let panelScrollPos = 0;
let panelScrollMax = 0;
let panelScrollContent = 1;

function panelAssetPath(name) {
    const K = UE.KismetSystemLibrary;
    const root = attempt(() => K.GetProjectContentDirectory()) || '';
    if (!root) return '';
    const normalized = /[\\/]$/.test(root) ? root : root + '/';
    return attempt(() => K.ConvertToAbsolutePath(
        normalized + '../PBZModLoader/mods/pbz-shoulai/' + name)) || '';
}

// The game ships no usable UI texture we may repackage, and cooking our own
// asset is a pak build. ImportFileAsTexture2D reads the PNG straight off disk
// into a transient UTexture2D instead (the PNG decoder ships in the exe).
function panelBackgroundTexture(gi) {
    if (panelBgTexture) return panelBgTexture;
    if (panelBgReport.state === 'failed') return null;
    const lib = attempt(() => UE.KismetRenderingLibrary);
    if (!lib || typeof attempt(() => lib.ImportFileAsTexture2D) !== 'function') {
        panelBgReport.state = 'failed';
        panelBgReport.why = 'no ImportFileAsTexture2D';
        return null;
    }
    const abs = panelAssetPath(PANEL_BG_FILE);
    panelBgReport.file = abs;
    if (!abs) { panelBgReport.state = 'failed'; panelBgReport.why = 'no path'; return null; }
    const tex = attempt(() => lib.ImportFileAsTexture2D(gi, abs));
    if (!tex) { panelBgReport.state = 'failed'; panelBgReport.why = 'import returned null'; return null; }
    panelBgTexture = tex;
    panelBgReport.state = 'ok';
    return tex;
}

function panelTint(part, rgba) {
    if (!part) return;
    const slate = attempt(() => new UE.SlateColor());
    const tint = attempt(() => new UE.LinearColor());
    if (!slate || !tint) return;
    tint.R = rgba[0]; tint.G = rgba[1]; tint.B = rgba[2]; tint.A = rgba[3];
    slate.SpecifiedColor = tint;
    attempt(() => part.SetColorAndOpacity(slate));
}

function panelText(part, text) {
    if (!part) return;
    if (panelTextCache.get(part) === text) return;
    panelTextCache.set(part, text);
    attempt(() => part.SetText(UE.KismetTextLibrary.Conv_StringToText(text)));
}

function panelVisible(part, visible) {
    if (!part) return;
    attempt(() => part.SetVisibility(visible
        ? UE.ESlateVisibility.HitTestInvisible : UE.ESlateVisibility.Collapsed));
}

// Keep the roots self hit-testable rather than HitTestInvisible: the latter
// prunes the whole subtree, and Slate then hands every click to the game.
// Nothing in the menu is clickable now, but this keeps the tree intact.
function panelVisibleRoot(part, visible) {
    if (!part) return;
    attempt(() => part.SetVisibility(visible
        ? UE.ESlateVisibility.SelfHitTestInvisible : UE.ESlateVisibility.Collapsed));
}

// Text/hit layout is expressed inside the centred panel window; the scrim is
// the only widget that covers the whole frame.
function panelHost(target) {
    return target || panelRoot || panelCanvas;
}

function makePanelText(gi, size, color) {
    const part = attempt(() => new UE.TextBlock(gi));
    if (!part) return null;
    attempt(() => part.SetVisibility(UE.ESlateVisibility.Collapsed));
    attempt(() => part.SetJustification(UE.ETextJustify.Left));
    // Install the font first: applyNativeStyle paints the style colour, so the
    // panel's own colour has to be written after it.
    applyNativeStyle(part, 'panel', size);
    panelTint(part, color);
    const shadow = attempt(() => new UE.LinearColor());
    if (shadow) {
        shadow.A = 1;
        attempt(() => part.SetShadowColorAndOpacity(shadow));
    }
    return part;
}

function panelPlace(part, x, y, alignX, alignY) {
    if (!part || !panelCanvas) return false;
    const slot = attempt(() => panelHost().AddChildToCanvas(part));
    if (!slot) return false;
    const anchors = attempt(() => new UE.Anchors());
    const align = attempt(() => new UE.Vector2D());
    const at = attempt(() => new UE.Vector2D());
    if (!anchors || !align || !at) return false;
    anchors.Minimum.X = x; anchors.Minimum.Y = y;
    anchors.Maximum.X = x; anchors.Maximum.Y = y;
    align.X = typeof alignX === 'number' ? alignX : 0;
    align.Y = typeof alignY === 'number' ? alignY : 0.5;
    at.X = 0; at.Y = 0;
    // Auto-size is the proven path for canvas text (see attachSubtitlePart).
    attempt(() => slot.SetAnchors(anchors));
    attempt(() => slot.SetAlignment(align));
    attempt(() => slot.SetAutoSize(true));
    attempt(() => slot.SetPosition(at));
    panelSlots.set(part, slot);
    return true;
}

// Move an already-placed widget: same point anchor, new fraction. Used by the
// scrolling list so nothing has to be added to the canvas twice.
function panelMove(part, x, y) {
    const slot = part ? panelSlots.get(part) : null;
    if (!slot) return false;
    const anchors = attempt(() => new UE.Anchors());
    if (!anchors) return false;
    anchors.Minimum.X = x; anchors.Minimum.Y = y;
    anchors.Maximum.X = x; anchors.Maximum.Y = y;
    attempt(() => slot.SetAnchors(anchors));
    return true;
}

// The scrim fills the frame; its own alpha does the shaping.
function panelFill(part, target) {
    if (!part || !panelCanvas) return false;
    const slot = attempt(() => panelHost(target).AddChildToCanvas(part));
    if (!slot) return false;
    const anchors = attempt(() => new UE.Anchors());
    if (anchors) {
        anchors.Minimum.X = 0; anchors.Minimum.Y = 0;
        anchors.Maximum.X = 1; anchors.Maximum.Y = 1;
        attempt(() => slot.SetAnchors(anchors));
    }
    const offsets = attempt(() => new UE.Margin());
    if (offsets) attempt(() => slot.SetOffsets(offsets));
    attempt(() => slot.SetAutoSize(false));
    return true;
}

function makePanelBackground(gi) {
    const image = attempt(() => new UE.Image(gi));
    if (!image) {
        panelBgReport.state = 'failed';
        panelBgReport.why = 'no Image widget';
        return null;
    }
    const tex = panelBackgroundTexture(gi);
    if (tex) {
        const ok = attempt(() => { image.SetBrushFromTexture(tex, false); return true; });
        if (!ok) {
            panelBgReport.state = 'failed';
            panelBgReport.why = 'SetBrushFromTexture failed';
        }
    }
    if (panelBgReport.state !== 'ok') {
        // Runtime import unavailable: a plain dark brush keeps the text legible.
        const brush = attempt(() => new UE.SlateBrush());
        const tint = attempt(() => new UE.SlateColor());
        const color = attempt(() => new UE.LinearColor());
        if (brush && tint && color) {
            color.R = 0.03; color.G = 0.035; color.B = 0.04; color.A = 0.94;
            tint.SpecifiedColor = color;
            attempt(() => { brush.TintColor = tint; });
            attempt(() => image.SetBrush(brush));
        }
    }
    attempt(() => image.SetVisibility(UE.ESlateVisibility.Collapsed));
    if (!panelFill(image)) return null;
    return image;
}

function panelColor(r, g, b, a) {
    const color = attempt(() => new UE.LinearColor());
    if (!color) return null;
    color.R = r; color.G = g; color.B = b; color.A = a;
    return color;
}

// A Border scrim under the ink sheet: it is pure Slate styling, so a menu is
// always legible even if the PNG import fails, and the reference mod's
// Border:SetBrushColor is the one backdrop this engine is known to honour.
function makePanelScrim(gi) {
    const border = attempt(() => new UE.Border(gi));
    if (!border) return null;
    const color = panelColor(0.02, 0.022, 0.03, 0.62);
    if (color) attempt(() => border.SetBrushColor(color));
    attempt(() => border.SetVisibility(UE.ESlateVisibility.Collapsed));
    if (!panelFill(border, panelCanvas)) return null;
    return border;
}

// Stretch a widget over a rectangle in window fractions. Everything menu-related
// lives in the same canvas as the text (panelRoot), so fractions line up.
function panelBand(part, x0, y0, x1, y1, target) {
    if (!part || !panelCanvas) return false;
    const slot = attempt(() => panelHost(target).AddChildToCanvas(part));
    if (!slot) return false;
    const anchors = attempt(() => new UE.Anchors());
    if (!anchors) return false;
    anchors.Minimum.X = x0; anchors.Minimum.Y = y0;
    anchors.Maximum.X = x1; anchors.Maximum.Y = y1;
    attempt(() => slot.SetAnchors(anchors));
    const offsets = attempt(() => new UE.Margin());
    if (offsets) attempt(() => slot.SetOffsets(offsets));
    attempt(() => slot.SetAutoSize(false));
    panelSlots.set(part, slot);
    return true;
}

function panelMoveBand(part, x0, y0, x1, y1) {
    const slot = part ? panelSlots.get(part) : null;
    if (!slot) return false;
    const anchors = attempt(() => new UE.Anchors());
    if (!anchors) return false;
    anchors.Minimum.X = x0; anchors.Minimum.Y = y0;
    anchors.Maximum.X = x1; anchors.Maximum.Y = y1;
    attempt(() => slot.SetAnchors(anchors));
    return true;
}

function panelBorderTint(part, rgba) {
    if (!part) return;
    const color = panelColor(rgba[0], rgba[1], rgba[2], rgba[3]);
    if (color) attempt(() => part.SetBrushColor(color));
}

// One descriptor per possible line, in display order. 高级设置 is a fold: its
// section lives after the header until the player expands it.
function panelDescriptorList() {
    const list = [];
    const pushSection = (section, adv) => {
        list.push({ kind: 'section', text: section.name, adv });
        for (const row of section.rows || []) list.push({ kind: 'row', row, adv });
        for (const action of section.actions || []) list.push({ kind: 'action', action, adv });
    };
    PANEL_MAIN.sections.forEach(section => pushSection(section, false));
    (PANEL_MAIN.actions || []).forEach(action => list.push({ kind: 'action', action, adv: false }));
    list.push({ kind: 'fold', adv: false });
    PANEL_ADV.sections.forEach(section => pushSection(section, true));
    return list;
}

function buildPanelPlan(gi) {
    panelPlan = [];
    for (const desc of panelDescriptorList()) {
        const entry = Object.assign({}, desc, {
            label: null, value: null, hint: null, header: null,
            y: null, hintY: null, focusIndex: -1,
        });
        if (desc.kind === 'section') {
            entry.header = makePanelText(gi, PANEL_UI.headerSize, PANEL_COLORS.header);
            if (entry.header) {
                panelText(entry.header, desc.text);
                panelPlace(entry.header, PANEL_UI.labelX, 0, 0, 0.5);
            }
        } else {
            entry.label = makePanelText(gi, PANEL_UI.rowSize,
                desc.kind === 'action' || desc.kind === 'fold' ? PANEL_COLORS.header : PANEL_COLORS.body);
            if (entry.label) {
                panelText(entry.label, desc.kind === 'fold' ? '高级设置'
                    : desc.row ? desc.row.label : desc.action.label);
                panelPlace(entry.label, PANEL_UI.labelX, 0, 0, 0.5);
            }
            if (desc.kind === 'row' || desc.kind === 'fold') {
                entry.value = makePanelText(gi, PANEL_UI.rowSize, PANEL_COLORS.value);
                if (entry.value) panelPlace(entry.value, PANEL_UI.valueX, 0, 0, 0.5);
            }
            entry.hint = makePanelText(gi, PANEL_UI.hintSize, PANEL_COLORS.dim);
            if (entry.hint) {
                panelText(entry.hint, desc.kind === 'fold'
                    ? '展开 / 收起动作、界面与台词的细项。'
                    : desc.row ? desc.row.hint : desc.action.hint);
                panelPlace(entry.hint, PANEL_UI.hintX, 0, 0, 0.5);
            }
        }
        panelPlan.push(entry);
    }
}

// Content coordinates: 0 is the top of the list, fractions of the window. Only
// mounted (non-folded) lines advance the cursor; the scroll offset is applied
// later when the widgets are moved.
function panelLayout() {
    let y = 0.002;
    let first = true;
    for (const entry of panelPlan) {
        if (entry.adv && !panelAdvancedOpen) {
            entry.y = null;
            entry.hintY = null;
            continue;
        }
        if (entry.kind === 'section' || entry.kind === 'fold') {
            if (!first) y += PANEL_UI.sectionGap;
            entry.y = y + 0.011;
            y += PANEL_UI.sectionStep;
            if (entry.kind === 'fold') {
                entry.hintY = y + 0.0085;
                y += PANEL_UI.hintStep;
            } else {
                entry.hintY = null;
            }
        } else if (entry.kind === 'row') {
            entry.y = y + 0.0105;
            y += PANEL_UI.rowStep;
            entry.hintY = y + 0.0085;
            y += PANEL_UI.hintStep;
        } else {
            entry.y = y + 0.0105;
            y += PANEL_UI.actionStep;
            entry.hintY = y + 0.0085;
            y += PANEL_UI.hintStep;
        }
        first = false;
    }
    panelScrollContent = Math.max(0.001, y);
    const listH = PANEL_UI.listBottom - PANEL_UI.listTop;
    panelScrollMax = Math.max(0, panelScrollContent - listH);
    if (panelScrollPos > panelScrollMax) panelScrollPos = panelScrollMax;
    if (panelScrollPos < 0) panelScrollPos = 0;
}

function panelFocusables() {
    return panelPlan.filter(entry => entry.y !== null
        && (entry.kind === 'row' || entry.kind === 'action' || entry.kind === 'fold'));
}

function panelScrollBy(delta) {
    if (!panelScrollMax) return;
    const next = Math.max(0, Math.min(panelScrollMax, panelScrollPos + delta));
    if (Math.abs(next - panelScrollPos) < 0.00005) return;
    panelScrollPos = next;
    renderPanel();
}

function panelEnsureFocusVisible() {
    const entry = panelFocusables()[panelFocus];
    if (!entry || entry.y === null) return;
    const listH = PANEL_UI.listBottom - PANEL_UI.listTop;
    const top = entry.y - panelScrollPos;
    const bottom = (entry.hintY != null ? entry.hintY : entry.y + 0.02) - panelScrollPos;
    if (top < 0.004) panelScrollPos = Math.max(0, panelScrollPos - (0.004 - top));
    else if (bottom > listH - 0.004) panelScrollPos = Math.min(panelScrollMax, panelScrollPos + (bottom - listH + 0.004));
}

function togglePanelAdvanced() {
    panelAdvancedOpen = !panelAdvancedOpen;
    // Collapsing leaves the focus index past the end; put it on the fold line.
    if (!panelAdvancedOpen) {
        const fold = panelFocusables().findIndex(entry => entry.kind === 'fold');
        if (fold >= 0) panelFocus = fold;
    }
    renderPanel();
    note('panel.advanced', { open: panelAdvancedOpen });
}

function makePanelScrollPart(gi, rgba) {
    const border = attempt(() => new UE.Border(gi));
    if (!border) return null;
    panelBorderTint(border, rgba);
    attempt(() => border.SetVisibility(UE.ESlateVisibility.Collapsed));
    if (!panelBand(border, PANEL_UI.scrollX, PANEL_UI.listTop,
        PANEL_UI.scrollX + PANEL_UI.scrollW, PANEL_UI.listBottom)) return null;
    return border;
}

function buildPanelChrome(gi) {
    const chrome = [];
    const add = (text, x, y, size, color, alignX) => {
        const part = makePanelText(gi, size, color);
        if (!part) return null;
        panelText(part, text);
        panelPlace(part, x, y, alignX, 0.5);
        chrome.push(part);
        return part;
    };
    add('寿来 MOD', PANEL_UI.titleX, PANEL_UI.titleY, PANEL_UI.titleSize, PANEL_COLORS.title, 0);
    add('里武林邪术-借寿之术', PANEL_UI.subX, PANEL_UI.subY, PANEL_UI.subSize, PANEL_COLORS.header, 0);
    add('作者：B 站 @登陆舱　·　本mod免费分享，仅供学习交流使用。',
        PANEL_UI.subX, PANEL_UI.authorY, PANEL_UI.authorSize, PANEL_COLORS.dim, 0);
    panelBackWidget = add('Esc / B 返回游戏', PANEL_UI.backX, PANEL_UI.footerY,
        PANEL_UI.backSize, PANEL_COLORS.body, 1);
    panelHintWidget = add('', PANEL_UI.footerX, PANEL_UI.footerY,
        PANEL_UI.footerSize, PANEL_COLORS.dim, 0);
    panelScrollTrack = makePanelScrollPart(gi, [0.92, 0.90, 0.84, 0.14]);
    panelScrollThumb = makePanelScrollPart(gi, [0.80, 0.78, 0.72, 0.45]);
    panelChromeWidgets = chrome;
}

// A yes/no box in the same window coordinates as the rows. The shade goes over
// the whole sheet so the list reads as disabled while the choice is up.
function buildPanelConfirm(gi) {
    const shade = attempt(() => new UE.Border(gi));
    if (shade) {
        panelBorderTint(shade, [0, 0, 0, 0.55]);
        attempt(() => shade.SetVisibility(UE.ESlateVisibility.Collapsed));
        if (panelBand(shade, 0, 0, 1, 1)) panelConfirmShade = shade;
    }
    const box = attempt(() => new UE.Border(gi));
    if (box) {
        panelBorderTint(box, [0.05, 0.055, 0.065, 0.97]);
        attempt(() => box.SetVisibility(UE.ESlateVisibility.Collapsed));
        if (panelBand(box, PANEL_UI.confirmX0, PANEL_UI.confirmY0,
            PANEL_UI.confirmX1, PANEL_UI.confirmY1)) panelConfirmBox = box;
    }
    const line = (size, color, y) => {
        const part = makePanelText(gi, size, color);
        if (!part) return null;
        attempt(() => part.SetJustification(UE.ETextJustify.Center));
        panelPlace(part, 0.5, y, 0.5, 0.5);
        return part;
    };
    panelConfirmTitle = line(19, PANEL_COLORS.title, PANEL_UI.confirmTitleY);
    panelConfirmDetail = line(12, PANEL_COLORS.dim, PANEL_UI.confirmDetailY);
    panelConfirmNo = makePanelText(gi, 14.5, PANEL_COLORS.body);
    if (panelConfirmNo) panelPlace(panelConfirmNo, PANEL_UI.confirmNoX, PANEL_UI.confirmChoiceY, 0.5, 0.5);
    panelConfirmYes = makePanelText(gi, 14.5, PANEL_COLORS.header);
    if (panelConfirmYes) panelPlace(panelConfirmYes, PANEL_UI.confirmYesX, PANEL_UI.confirmChoiceY, 0.5, 0.5);
}

function openPanelConfirm(title, detail, run) {
    panelConfirm = { title: title, detail: detail, choice: 0, run: run };
    renderPanel();
}

function closePanelConfirm() {
    if (!panelConfirm) return;
    panelConfirm = null;
    renderPanel();
}

// Enter/Space/A on the highlighted option: 取消 just closes, 确认 closes and
// runs the stored action (which renders again with its own toast).
function applyPanelConfirm() {
    const pending = panelConfirm;
    if (!pending) return;
    panelConfirm = null;
    if (pending.choice === 1 && typeof pending.run === 'function') {
        note('panel.confirm', { choice: 'yes' });
        pending.run();
    } else {
        note('panel.confirm', { choice: 'no' });
        renderPanel();
    }
}

function ensurePanel() {
    if (panelBuilt) return true;
    if (!viewport && !ensureOverlay()) return false;
    if (!viewport) return false;
    const built = attempt(() => {
        const gi = puerts.argv.getByName('GameInstance');
        if (!gi) throw new Error('no gi');
        const canvas = new UE.CanvasPanel(gi);
        const slot = new UE.GameViewportWidgetSlot();
        // Stretch anchors + zero margins: the canvas covers the frame.
        slot.Offsets = new UE.Margin();
        slot.ZOrder = 1000004;
        slot.bAutoRemoveOnWorldRemoved = false;
        attempt(() => canvas.SetVisibility(UE.ESlateVisibility.Collapsed));
        if (!viewport.AddWidget(canvas, slot)) throw new Error('AddWidget canvas failed');
        panelCanvas = canvas;
        panelScrim = makePanelScrim(gi);
        // The window the art and every row live in; panelHost() routes the rest
        // of the build here, so the panel only covers PANEL_RECT.
        const root = attempt(() => new UE.CanvasPanel(gi));
        if (root) {
            attempt(() => root.SetVisibility(UE.ESlateVisibility.Collapsed));
            panelBand(root, PANEL_RECT.x, PANEL_RECT.y,
                PANEL_RECT.x + PANEL_RECT.w, PANEL_RECT.y + PANEL_RECT.h);
        }
        panelRoot = root || null;
        panelCanvasBg = makePanelBackground(gi);
        buildPanelPlan(gi);
        buildPanelChrome(gi);
        buildPanelConfirm(gi);
        return true;
    });
    if (built) {
        panelBuilt = true;
        note('panel.build', { bg: panelBgReport.state, why: panelBgReport.why || '' });
    }
    return !!built;
}

function panelHintText() {
    if (panelToast && Date.now() - panelToastAt < 4000) return panelToast;
    if (panelConfirm) return '←→ 选择　Enter 确认　Esc / B 取消　（手柄：十字键 / A / B）';
    return '↑↓ 选择　←→ / Enter 调整　PageUp / PageDown 滚动　Esc / B 关闭　（手柄：十字键 / A / B）';
}

function panelToastNow(text) {
    panelToast = text || '';
    panelToastAt = Date.now();
    if (panelShown) renderPanel();
}

function renderPanel() {
    if (!ensurePanel()) return;
    panelLayout();
    const focusables = panelFocusables();
    if (panelFocus >= focusables.length) panelFocus = 0;
    if (panelFocus < 0) panelFocus = 0;
    focusables.forEach((entry, i) => { entry.focusIndex = i; });
    const listH = PANEL_UI.listBottom - PANEL_UI.listTop;
    const top = PANEL_UI.listTop;
    const bottom = PANEL_UI.listBottom;
    for (const entry of panelPlan) {
        const mounted = panelShown && entry.y !== null;
        const y = entry.y === null ? -1 : top + entry.y - panelScrollPos;
        const hintY = entry.hintY === null ? -1 : top + entry.hintY - panelScrollPos;
        if (entry.kind === 'section') {
            const visible = mounted && y > top - 0.006 && y < bottom + 0.006;
            panelText(entry.header, entry.text);
            panelVisible(entry.header, visible);
            if (visible) panelMove(entry.header, PANEL_UI.labelX, y);
            continue;
        }
        const focused = mounted && entry.focusIndex === panelFocus;
        const rowVisible = mounted && y > top - 0.012 && y < bottom + 0.012;
        const hintVisible = mounted && hintY > top - 0.012 && hintY < bottom + 0.012;
        let label = '';
        let value = '';
        if (entry.kind === 'row') {
            label = entry.row.label;
            const text = settingLabel(entry.row.list, settings[entry.row.key]);
            value = focused ? ('【' + text + '】') : text;
        } else if (entry.kind === 'action') {
            label = entry.action.label;
            value = focused ? '【执行】' : '';
        } else {
            label = '高级设置';
            value = panelAdvancedOpen ? (focused ? '【收起】' : '收起') : (focused ? '【展开】' : '展开');
        }
        panelText(entry.label, label);
        panelTint(entry.label, focused ? PANEL_COLORS.focus
            : (entry.kind === 'row' ? PANEL_COLORS.body : PANEL_COLORS.header));
        panelVisible(entry.label, rowVisible);
        if (rowVisible) panelMove(entry.label, PANEL_UI.labelX, y);
        if (entry.value) {
            panelText(entry.value, value);
            panelTint(entry.value, focused ? PANEL_COLORS.focus : PANEL_COLORS.value);
            panelVisible(entry.value, rowVisible && !!value);
            if (rowVisible) panelMove(entry.value, PANEL_UI.valueX, y);
        }
        panelText(entry.hint, entry.kind === 'fold'
            ? '展开 / 收起动作、界面与台词的细项。'
            : ((entry.row ? entry.row.hint : entry.action.hint) || ''));
        panelVisible(entry.hint, hintVisible);
        if (entry.hint && hintVisible) panelMove(entry.hint, PANEL_UI.hintX, hintY);
    }
    const needScroll = panelScrollMax > 0.0005;
    panelVisible(panelScrollTrack, panelShown && needScroll);
    panelVisible(panelScrollThumb, panelShown && needScroll);
    if (needScroll && panelShown) {
        panelMoveBand(panelScrollTrack, PANEL_UI.scrollX, top,
            PANEL_UI.scrollX + PANEL_UI.scrollW, bottom);
        const thumbH = Math.max(0.035, listH * (listH / panelScrollContent));
        const lift = Math.max(0.0001, listH - thumbH);
        const thumbY = top + (panelScrollMax ? (panelScrollPos / panelScrollMax) * lift : 0);
        // The bar is an indicator only now: keys drive the scroll position.
        panelBorderTint(panelScrollThumb, [0.80, 0.78, 0.72, 0.45]);
    }
    const confirmOpen = panelShown && panelConfirm !== null;
    panelVisible(panelConfirmShade, confirmOpen);
    panelVisible(panelConfirmBox, confirmOpen);
    panelVisible(panelConfirmTitle, confirmOpen);
    panelVisible(panelConfirmDetail, confirmOpen);
    panelVisible(panelConfirmNo, confirmOpen);
    panelVisible(panelConfirmYes, confirmOpen);
    if (confirmOpen) {
        panelText(panelConfirmTitle, panelConfirm.title);
        panelText(panelConfirmDetail, panelConfirm.detail);
        panelText(panelConfirmNo, panelConfirm.choice === 0 ? '【取消】' : '取消');
        panelText(panelConfirmYes, panelConfirm.choice === 1 ? '【确认】' : '确认');
        panelTint(panelConfirmNo, panelConfirm.choice === 0 ? PANEL_COLORS.focus : PANEL_COLORS.body);
        panelTint(panelConfirmYes, panelConfirm.choice === 1 ? PANEL_COLORS.focus : PANEL_COLORS.header);
    }
    for (const part of panelChromeWidgets) panelVisible(part, panelShown);
    panelText(panelHintWidget, panelShown ? panelHintText() : '');
    panelVisible(panelScrim, panelShown);
    panelVisible(panelCanvasBg, panelShown);
    panelVisibleRoot(panelRoot, panelShown);
    panelVisibleRoot(panelCanvas, panelShown);
}

// Move/look are ignored while the sheet is up so the character does not walk
// around behind a paused-looking menu; the mod reads keys directly, so its own
// navigation keeps working. Reset (not just "false") is used on close so a
// counter left over from the game cannot keep the player frozen.
function panelIgnoreInput(on) {
    const pc = attempt(() => UE.GameplayStatics.GetPlayerController(gameInstance, 0));
    if (!pc) return false;
    if (on) {
        attempt(() => pc.SetIgnoreMoveInput(true));
        attempt(() => pc.SetIgnoreLookInput(true));
    } else {
        attempt(() => pc.ResetIgnoreMoveInput());
        attempt(() => pc.ResetIgnoreLookInput());
    }
    return true;
}

// GameAndUI still forwards clicks and Escape to the game, so the pawn's (and
// the controller's) input bindings are switched off while the sheet is up.
// Key state keeps updating in UPlayerInput, so the mod's own polling still sees
// every key; only the game's bindings go quiet.
const panelBlocked = { pawn: false, pc: false };

function panelPawnNow(pc) {
    return attempt(() => pc.Pawn) || attempt(() => pc.K2_GetPawn()) || null;
}

function panelBlockGameInput(on) {
    const pc = attempt(() => UE.GameplayStatics.GetPlayerController(gameInstance, 0));
    if (!pc) return;
    if (on) {
        const pawnRef = panelPawnNow(pc);
        if (pawnRef && attempt(() => { pawnRef.DisableInput(pc); return true; }) === true) {
            panelBlocked.pawn = true;
        }
        if (attempt(() => { pc.DisableInput(pc); return true; }) === true) panelBlocked.pc = true;
    } else {
        const pawnRef = panelPawnNow(pc);
        if (panelBlocked.pawn && pawnRef) attempt(() => pawnRef.EnableInput(pc));
        if (panelBlocked.pc) attempt(() => pc.EnableInput(pc));
        panelBlocked.pawn = false;
        panelBlocked.pc = false;
    }
}

// GameAndUI (not UIOnly) because the mod polls keys directly and the same
// controller keeps feeding Alt+F8 / arrows / View; the cursor stays hidden and
// there are no clickable widgets. GameOnly on close hands input back exactly as
// the reference mod does.
function panelInputMode(on) {
    const pc = attempt(() => UE.GameplayStatics.GetPlayerController(gameInstance, 0));
    if (!pc) return false;
    if (on) {
        // Keyboard-only sheet: the cursor stays hidden so a stray click can
        // never land on the game or on a row.
        attempt(() => { pc.bShowMouseCursor = false; });
        const lib = attempt(() => UE.WidgetBlueprintLibrary);
        let ok = false;
        if (lib && typeof attempt(() => lib.SetInputMode_GameAndUIEx) === 'function') {
            const lock = attempt(() => UE.EMouseLockMode) ? UE.EMouseLockMode.DoNotLock : 0;
            ok = attempt(() => { lib.SetInputMode_GameAndUIEx(pc, panelCanvas, lock, false, false); return true; }) === true;
            if (!ok) {
                ok = attempt(() => { lib.SetInputMode_GameAndUIEx(pc, panelCanvas, 0, false, false); return true; }) === true;
            }
        }
        panelInputInfo.mode = ok ? 'gameandui' : 'keys-only';
    } else {
        const lib = attempt(() => UE.WidgetBlueprintLibrary);
        if (lib && typeof attempt(() => lib.SetInputMode_GameOnly) === 'function') {
            attempt(() => lib.SetInputMode_GameOnly(pc, false));
        }
        attempt(() => { pc.bShowMouseCursor = false; });
        panelInputInfo.mode = 'game';
    }
    return true;
}

// Time dilation instead of SetGamePaused: the pause menu has to keep responding,
// and every mod timer here is a wall-clock JS interval. 0.0001 is the engine's
// own minimum global dilation, i.e. a full freeze without stopping ticks.
function panelPauseWorld(on) {
    const gs = attempt(() => UE.GameplayStatics);
    if (!gs) return false;
    if (on) {
        if (!settings.panelPause) return false;
        if (panelDilationSaved !== null) return true;
        const saved = attempt(() => gs.GetGlobalTimeDilation(gameInstance));
        panelDilationSaved = (typeof saved === 'number' && isFinite(saved) && saved > 0) ? saved : 1;
        attempt(() => gs.SetGlobalTimeDilation(gameInstance, 0.0001));
        return true;
    }
    if (panelDilationSaved === null) return false;
    attempt(() => gs.SetGlobalTimeDilation(gameInstance, panelDilationSaved));
    panelDilationSaved = null;
    return true;
}

function openPanel() {
    if (panelShown) return;
    // The dance is wall-clock driven, so a freeze here would desync every
    // timestamp it keeps. Ask the player to wait out the few seconds instead.
    if (showState !== 'idle' || introState) { setOverlay('动作结束后才能打开设置'); return; }
    if (!ensurePanel()) { setOverlay('面板初始化失败'); return; }
    panelShown = true;
    panelFocus = 0;
    panelScrollPos = 0;
    panelToast = '';
    panelConfirm = null;
    panelKeyPrev.clear();
    panelIgnoreInput(true);
    // Show the sheet before handing it focus: a collapsed widget cannot take
    // the GameAndUI focus widget argument.
    renderPanel();
    panelInputMode(true);
    panelBlockGameInput(true);
    panelPauseWorld(true);
    note('panel.open', {
        bg: panelBgReport.state, why: panelBgReport.why || '',
        input: panelInputInfo.mode, paused: panelDilationSaved !== null,
        blocked: { pawn: panelBlocked.pawn, pc: panelBlocked.pc },
    });
    if (settings.diag) writeStatus('panel-open');
}

function closePanel() {
    if (!panelShown) return;
    panelShown = false;
    panelConfirm = null;
    panelPauseWorld(false);
    panelBlockGameInput(false);
    panelInputMode(false);
    panelIgnoreInput(false);
    // A render with panelShown false hides every line and the bar.
    renderPanel();
    panelKeyPrev.clear();
    note('panel.close', {});
}

function togglePanel() {
    if (panelShown) closePanel();
    else openPanel();
}

function pollKey(pc, name) {
    if (!pc) return false;
    const key = namedKey(name);
    if (!key) return false;
    if (attempt(() => pc.IsInputKeyDown(key)) === true) return true;
    // Some game states stop feeding the controller-level poll but still route
    // the key through PlayerInput; the same fallback the action keys use.
    const input = attempt(() => pc.PlayerInput);
    return input ? attempt(() => input.IsPressed(key)) === true : false;
}

const PANEL_TRACKED_KEYS = [
    'LeftAlt', 'RightAlt', 'F7', 'F8', 'PageUp', 'PageDown', 'Home', 'End',
    'Enter', 'SpaceBar', 'Up', 'Down', 'Left', 'Right', 'Escape',
    'Gamepad_DPad_Up', 'Gamepad_DPad_Down', 'Gamepad_DPad_Left', 'Gamepad_DPad_Right',
    'Gamepad_FaceButton_Bottom', 'Gamepad_FaceButton_Right',
    'Gamepad_LeftShoulder', 'Gamepad_RightShoulder', 'Gamepad_Special_Left',
];
const panelKeyPrev = new Map();
let panelAltF8 = false;

function panelKeyEdges(pc) {
    const edges = new Map();
    for (const name of PANEL_TRACKED_KEYS) {
        const down = pollKey(pc, name);
        edges.set(name, down && panelKeyPrev.get(name) !== true);
        panelKeyPrev.set(name, down);
    }
    return edges;
}

function applyPanelFocus(dir) {
    const entry = panelFocusables()[panelFocus];
    if (!entry) return;
    if (entry.kind === 'row') {
        cyclePanelRow(entry.row, dir);
        renderPanel();
    } else if (entry.kind === 'fold') {
        const want = dir > 0;
        if (panelAdvancedOpen !== want) togglePanelAdvanced();
    } else if (entry.kind === 'action' && typeof entry.action.run === 'function') {
        renderPanel();
        entry.action.run();
    }
}

function panelKeyEdge() {
    if (!gameInstance) return;
    const pc = attempt(() => UE.GameplayStatics.GetPlayerController(gameInstance, 0));
    if (!pc) return;
    const edges = panelKeyEdges(pc);
    const alt = pollKey(pc, 'LeftAlt') || pollKey(pc, 'RightAlt');
    const combo = alt && pollKey(pc, 'F8');
    if (combo && !panelAltF8) togglePanel();
    panelAltF8 = combo;
    // View is the pad's open/close key: a gamepad player has no Alt+F8. The
    // opener's frame already cleared the edge table, so the same press cannot
    // immediately close it again.
    if (edges.get('Gamepad_Special_Left')) { togglePanel(); return; }
    if (!panelShown) return;
    if (panelConfirm) {
        if (edges.get('Escape') || edges.get('Gamepad_FaceButton_Right')) {
            closePanelConfirm();
            return;
        }
        const pick = ((edges.get('Right') || edges.get('Gamepad_DPad_Right')) ? 1 : 0)
            - ((edges.get('Left') || edges.get('Gamepad_DPad_Left')) ? 1 : 0);
        if (pick !== 0) {
            panelConfirm.choice = pick > 0 ? 1 : 0;
            renderPanel();
        }
        if (edges.get('Enter') || edges.get('SpaceBar') || edges.get('Gamepad_FaceButton_Bottom')) {
            applyPanelConfirm();
        }
        return;
    }
    if (edges.get('Escape') || edges.get('Gamepad_FaceButton_Right')) { closePanel(); return; }
    const listH = PANEL_UI.listBottom - PANEL_UI.listTop;
    if (edges.get('PageDown') || edges.get('F7') || edges.get('Gamepad_RightShoulder')) {
        panelScrollBy(listH * 0.7);
    }
    if (edges.get('PageUp') || edges.get('Gamepad_LeftShoulder')) {
        panelScrollBy(-listH * 0.7);
    }
    if (edges.get('Home')) panelScrollBy(-1);
    if (edges.get('End')) panelScrollBy(1);
    const focusables = panelFocusables();
    if (focusables.length > 0) {
        if (edges.get('Up') || edges.get('Gamepad_DPad_Up')) {
            panelFocus = (panelFocus - 1 + focusables.length) % focusables.length;
            panelEnsureFocusVisible();
            renderPanel();
        }
        if (edges.get('Down') || edges.get('Gamepad_DPad_Down')) {
            panelFocus = (panelFocus + 1) % focusables.length;
            panelEnsureFocusVisible();
            renderPanel();
        }
    }
    const dir = ((edges.get('Right') || edges.get('Gamepad_DPad_Right')) ? 1 : 0)
        - ((edges.get('Left') || edges.get('Gamepad_DPad_Left')) ? 1 : 0);
    const confirm = edges.get('Enter') || edges.get('SpaceBar')
        || edges.get('Gamepad_FaceButton_Bottom');
    if (dir !== 0 || confirm) applyPanelFocus(dir !== 0 ? dir : 1);
}

function fillTransform(tr, t, r, s) {
    tr.Translation.X = t[0];
    tr.Translation.Y = t[1];
    tr.Translation.Z = t[2];
    tr.Rotation.X = r[0];
    tr.Rotation.Y = r[1];
    tr.Rotation.Z = r[2];
    tr.Rotation.W = r[3];
    tr.Scale3D.X = s[0];
    tr.Scale3D.Y = s[1];
    tr.Scale3D.Z = s[2];
    return tr;
}

function makeTransform(t, r, s) {
    return fillTransform(new UE.Transform(), t, r, s);
}

function place(pair) {
    const world = attempt(() => pair.source.K2_GetComponentToWorld());
    if (!world && !showAnchor) return;
    // The pawn walks with the dance to carry the camera; the copies stay pinned to
    // the origin captured at show start, because the pose already contains that
    // travel. Reading the live component world here would apply it twice.
    const t = showAnchor ? showAnchor.t : [world.Translation.X, world.Translation.Y, world.Translation.Z];
    const q = showAnchor ? showAnchor.q : (() => {
        const r = world.Rotation;
        return [r.X, r.Y, r.Z, r.W];
    })();
    const tr = makeTransform(
        [t[0] + offsetWorld[0], t[1] + offsetWorld[1], t[2] + offsetWorld[2]],
        q, [1, 1, 1]);
    attempt(() => pair.comp.K2_SetWorldTransform(tr));
}

function computeOffset() {
    offsetWorld = [0, 0, 0];
    const primary = copies[0];
    const world = primary && attempt(() => primary.source.K2_GetComponentToWorld());
    if (!world && !showAnchor) return;
    const cm = execActive ? EXEC_OFFSET_CM : OFFSET_CM;
    const q = showAnchor ? showAnchor.q : (() => {
        const r = world.Rotation;
        return [r.X, r.Y, r.Z, r.W];
    })();
    const right = qRotate(q, [0, 1, 0]);
    offsetWorld = [right[0] * cm, right[1] * cm, right[2] * cm];
}

// Move the pawn (and the camera riding it) by the pose's horizontal travel each
// frame, while the copies stay at the pinned origin. Without this the dancer
// walked out of frame and finishShow teleported the pawn back into view; the
// jump at the end was the camera catching up to that teleport.
function trackPawn(pelvisOffset) {
    if (!showAnchor || !pawnTrack || pawnTrack.ok === false || !pawnTrack.anchor) return;
    const d = qRotate(showAnchor.q, [pelvisOffset[0], pelvisOffset[1], 0]);
    const len = Math.hypot(d[0], d[1]);
    if (len > (pawnTrack.limit || 400)) return;
    const prev = pawnTrack.applied;
    if (Math.hypot(d[0] - prev[0], d[1] - prev[1]) < 0.5) return;
    const base = pawnTrack.anchor;
    const dest = makeVector(base.X + d[0], base.Y + d[1], base.Z);
    const hit = attempt(() => new UE.HitResult()) || null;
    const moved = tryValue(() => pawn.K2_SetActorLocation(dest, false, hit, true));
    if (moved.ok && moved.value !== false) {
        pawnTrack.applied = [d[0], d[1]];
        pawnTrack.via = 'K2_SetActorLocation';
        pawnTrack.fails = 0;
    } else {
        pawnTrack.fails = (pawnTrack.fails || 0) + 1;
        if (pawnTrack.fails >= 3) pawnTrack.ok = false;
    }
}

function makeVector(x, y, z) {
    const v = attempt(() => new UE.Vector()) || { X: 0, Y: 0, Z: 0 };
    v.X = x; v.Y = y; v.Z = z;
    return v;
}

// Restoring the sources drops the character back at the execution spot, which
// reads as a teleport backwards after a clip that walks. Carry the pawn to the
// dancer's last foot position instead: the pelvis travel is baked in component
// space, so rotate it into the world by the mesh component's own rotation.
function repositionPlayer() {
    const ox = lastPelvisOffset[0];
    const oy = lastPelvisOffset[1];
    if (Math.hypot(ox, oy) < 3) return { moved: 0, ok: true, skipped: 'short' };
    const primary = copies[0];
    const world = primary && attempt(() => primary.source.K2_GetComponentToWorld());
    const here = attempt(() => pawn.K2_GetActorLocation());
    if (!world || !here) return { moved: 0, ok: false };
    const r = world.Rotation;
    const d = qRotate([r.X, r.Y, r.Z, r.W], [ox, oy, 0]);
    let dx = d[0], dy = d[1];
    const len = Math.hypot(dx, dy);
    if (len > 400) { dx *= 400 / len; dy *= 400 / len; }
    const dest = makeVector(here.X + dx, here.Y + dy, here.Z);
    const rot = attempt(() => pawn.K2_GetActorRotation());
    const hit = attempt(() => new UE.HitResult()) || null;
    const shapes = [
        ['K2_SetActorLocation', () => pawn.K2_SetActorLocation(dest, false, hit, false)],
        ['SetActorLocation', () => pawn.SetActorLocation(dest, false, hit, false)],
        ['TeleportTo', () => pawn.TeleportTo(dest, rot, false, false)],
    ];
    let via = '';
    for (const [name, fn] of shapes) {
        if (tryValue(fn).ok) { via = name; break; }
    }
    return { moved: Math.round(Math.hypot(dx, dy)), via, ok: !!via };
}

function captureActionHome() {
    const loc = attempt(() => pawn.K2_GetActorLocation());
    if (!loc) return null;
    return { loc: { X: loc.X, Y: loc.Y, Z: loc.Z } };
}

// The L take is not part of the native movement system: the clip's baked travel
// can end the camera metres away, inside a wall, or off a ledge. Putting the pawn
// back where it started is the predictable outcome the user asked for.
// The heading is deliberately kept: the face-off turned the body toward the
// partner, and writing the pre-show yaw back in the same frame the copies are
// swapped read as a full spin on uneven ground.
function stopPawnMotion() {
    const cm = movementOf(pawn);
    attempt(() => cm && cm.StopMovementImmediately());
    const velocity = attempt(() => cm && cm.Velocity);
    if (!velocity) return;
    velocity.X = 0;
    velocity.Y = 0;
    velocity.Z = 0;
    attempt(() => { cm.Velocity = velocity; });
}

function pawnLocation() {
    return attempt(() => pawn && pawn.K2_GetActorLocation());
}

// Teleport to an exact spot and confirm the body actually sits there. The
// teleport ignores collision, so the wall the dance walked through cannot keep
// the body; the movement component is stopped first so leftover velocity cannot
// slide it back into the corner on the next tick, and one retry covers the
// depenetration push a capsule gets when it was embedded.
function settlePawnHome(home, reason) {
    if (!home) return { mode: 'restore-home', ok: false, reason: reason || '' };
    stopPawnMotion();
    const dest = makeVector(home.X, home.Y, home.Z);
    const rot = attempt(() => pawn.K2_GetActorRotation());
    const shapes = [
        ['K2_SetActorLocation', () => pawn.K2_SetActorLocation(dest, false, attempt(() => new UE.HitResult()) || null, true)],
        ['SetActorLocation', () => pawn.SetActorLocation(dest, false, attempt(() => new UE.HitResult()) || null, false)],
        ['TeleportTo', () => pawn.TeleportTo(dest, rot, false, false)],
    ];
    let via = '';
    for (const [name, fn] of shapes) {
        const moved = tryValue(fn);
        if (moved.ok && moved.value !== false) { via = name; break; }
    }
    const distTo = () => {
        const here = pawnLocation();
        return here ? Math.round(Math.hypot(here.X - home.X, here.Y - home.Y, here.Z - home.Z)) : -1;
    };
    let dist = distTo();
    if (dist > 40) {
        attempt(() => pawn.TeleportTo(dest, rot, false, false));
        dist = distTo();
    }
    stopPawnMotion();
    note('show.home', { reason: reason || '', via, dist, ok: dist >= 0 && dist <= 40 });
    return {
        mode: 'restore-home', ok: dist >= 0 && dist <= 40, via, dist,
        home: { X: Math.round(home.X), Y: Math.round(home.Y), Z: Math.round(home.Z) },
    };
}

function returnActionHome() {
    if (!actionHome) return { mode: 'restore-home', ok: false, reason: 'no-home' };
    return settlePawnHome(actionHome.loc, 'action');
}

const copies = [];   // { comp, source, bones }
let offsetWorld = [0, 0, 0];
let lastPelvisOffset = [0, 0, 0];
let showAnchor = null;    // dancer origin captured at show start: { t, q }
let pawnTrack = null;     // camera follow: { anchor, applied, via, fails, ok }
// A follow longer than this ends with the body put back on its start spot:
// metres of walk can park it inside a wall, and a short one still reads as a
// step rather than a teleport, so those keep the natural end position.
const FAR_FOLLOW_CM = 300;
// Where the player stood before the L take. Several takes carry metres of baked
// travel, so starting flush against a wall ends inside it; the pawn is put back
// here when the action ends.
let actionHome = null;
let sourcesReport = null;
let componentsReport = null;
let hairReport = null;

function listSkeletons() {
    const out = [];
    const primary = attempt(() => pawn.GetMesh()) || attempt(() => pawn.Mesh);
    if (primary) out.push(primary);
    const cls = attempt(() => UE.SkeletalMeshComponent.StaticClass());
    const found = cls ? (attempt(() => pawn.K2_GetComponentsByClass(cls)) ||
        attempt(() => pawn.GetComponentsByClass(cls))) : null;
    const count = found ? (attempt(() => found.Num()) || 0) : 0;
    for (let i = 0; i < count; i++) {
        const candidate = attempt(() => found.Get(i));
        if (!candidate) continue;
        const name = describe(candidate);
        if (out.some(item => describe(item) === name)) continue;
        out.push(candidate);
    }
    return out;
}

function collectBones(source) {
    const names = new Set();
    const total = attempt(() => source.GetNumBones()) || 0;
    for (let i = 0; i < total; i++) {
        const name = attempt(() => source.GetBoneName(i));
        const text = name !== undefined && name !== null ? String(name) : '';
        if (text) names.add(text);
    }
    return names;
}

// Weapon meshes (knife, scabbard, drawn blade) are separate skeletal components on
// the same pawn. They are not part of the dance, so they are never cloned and the
// originals are hidden for the show instead of riding on the dancer's back.
const WEAPON_PATTERN = /knife|scab|blade|sword|katana|weapon|dagger|sheath/i;
let weaponSources = [];
// Cloth components are the game's own ChaosCloth sims. Cloning them produced a
// collapsed black mass (and the double clone left hands and feet buried in it),
// so they stay live and are leader-posed to the dancing body copy instead — the
// same contract beginEnemyDance uses for a boss's clothes.
let liveCloth = [];

function componentAssetName(comp) {
    for (const getter of ['GetSkinnedAsset', 'GetSkeletalMeshAsset', 'GetClothAsset', 'GetStaticMesh', 'GetMesh']) {
        if (attempt(() => typeof comp[getter]) !== 'function') continue;
        const asset = attempt(() => comp[getter]());
        const name = asset ? describe(asset) : '';
        if (name) return name;
    }
    return '';
}

function looksLikeWeapon(comp) {
    if (!comp) return false;
    const texts = [
        describe(comp),
        componentAssetName(comp),
        nameOf(attempt(() => comp.GetAttachSocketName())),
    ];
    if (!texts.some(text => text && WEAPON_PATTERN.test(text))) return false;
    // A body, head or cloth mesh can carry a weapon-ish name (an armour piece
    // called …Blade…, a boss mesh called …_Sword). Anything that shares the dance
    // rig is part of the body: hiding it deleted the boss's torso in game.
    return bodyBoneHits(comp) < BODY_BONE_MIN;
}

// The body, head and clothing all share the Hun skeleton, so their bone sets
// overlap the dance rig. A knife or scabbard carries its own little skeleton and
// scores zero here; cloning one of those produced a mesh that never got posed
// and sat frozen at the spot the dance started.
const BODY_BONE_MIN = 8;

function bodyBoneHits(comp) {
    if (!comp) return 0;
    let hits = 0;
    for (const name of collectBones(comp)) {
        if (rig.byName.has(name)) hits++;
    }
    return hits;
}

function isDanceRigged(comp) {
    return bodyBoneHits(comp) >= BODY_BONE_MIN;
}

function collectWeaponSources() {
    const out = [];
    const seen = new Set();
    for (const pair of copies) seen.add(describe(pair.source));
    const clothKeys = new Set(liveCloth.map(item => describe(item.comp)));
    const add = comp => {
        if (!comp) return;
        const key = describe(comp);
        if (!key || seen.has(key) || clothKeys.has(key)) return;
        if (!looksLikeWeapon(comp)) return;
        seen.add(key);
        out.push(comp);
    };
    for (const source of weaponSources) add(source);
    for (const className of ['SkeletalMeshComponent', 'StaticMeshComponent']) {
        const cls = attempt(() => UE[className] && UE[className].StaticClass());
        const list = cls ? (attempt(() => pawn.K2_GetComponentsByClass(cls)) ||
            attempt(() => pawn.GetComponentsByClass(cls))) : null;
        const count = list ? (attempt(() => list.Num()) || 0) : 0;
        for (let i = 0; i < count; i++) add(attempt(() => list.Get(i)));
    }
    // Hide every mesh the dance did not clone, whatever it is named. A weapon
    // that slipped past the keyword list used to stay visible for the whole show.
    // Live cloth is the exception: it is the visible garment, driven by bones.
    for (const className of ['SkeletalMeshComponent', 'StaticMeshComponent']) {
        const cls = attempt(() => UE[className] && UE[className].StaticClass());
        const list = cls ? (attempt(() => pawn.K2_GetComponentsByClass(cls)) ||
            attempt(() => pawn.GetComponentsByClass(cls))) : null;
        const count = list ? (attempt(() => list.Num()) || 0) : 0;
        for (let i = 0; i < count; i++) {
            const comp = attempt(() => list.Get(i));
            if (!comp) continue;
            const key = describe(comp);
            if (!key || seen.has(key) || clothKeys.has(key)) continue;
            seen.add(key);
            out.push(comp);
        }
    }
    return out;
}

function scanSkeletons() {
    const report = [];
    for (const source of listSkeletons()) {
        report.push({
            name: describe(source),
            asset: describe(attempt(() => source.GetSkinnedAsset())),
            bones: attempt(() => source.GetNumBones()) || 0,
            materials: attempt(() => source.GetNumMaterials()) || 0,
            visible: attempt(() => source.IsVisible()),
            hidden: attempt(() => source.bHiddenInGame),
            socket: nameOf(attempt(() => source.GetAttachSocketName())),
            parent: describe(attempt(() => source.GetAttachParent())),
        });
    }
    return report;
}

function scanAllComponents() {
    const cls = attempt(() => UE.ActorComponent.StaticClass());
    const found = cls ? (attempt(() => pawn.K2_GetComponentsByClass(cls)) ||
        attempt(() => pawn.GetComponentsByClass(cls))) : null;
    const count = found ? (attempt(() => found.Num()) || 0) : 0;
    const out = [];
    for (let i = 0; i < count && i < 60; i++) {
        const c = attempt(() => found.Get(i));
        if (!c) continue;
        out.push(describe(c) + ' [' + (attempt(() => c.GetClass().GetName()) || '?') + ']');
    }
    return out;
}

// Everything we hide or clone is decided per mesh component, so the status needs
// the full picture: what each component is, whether it shares the dance skeleton,
// and whether it became a copy or a prop we hide for the show.
function meshInventory() {
    const out = [];
    const seen = new Set();
    for (const className of ['SkeletalMeshComponent', 'StaticMeshComponent', 'ChaosClothComponent']) {
        const cls = attempt(() => UE[className] && UE[className].StaticClass());
        if (!cls) continue;
        const list = attempt(() => pawn.K2_GetComponentsByClass(cls)) ||
            attempt(() => pawn.GetComponentsByClass(cls));
        const count = list ? (attempt(() => list.Num()) || 0) : 0;
        for (let i = 0; i < count; i++) {
            const comp = attempt(() => list.Get(i));
            if (!comp) continue;
            const key = describe(comp);
            if (!key || seen.has(key)) continue;
            seen.add(key);
            out.push({
                name: key,
                cls: nameOf(attempt(() => comp.GetClass().GetName())),
                asset: componentAssetName(comp),
                bones: attempt(() => comp.GetNumBones()) || 0,
                rig: bodyBoneHits(comp),
                copy: copies.some(pair => describe(pair.source) === key),
                prop: weaponSources.some(item => describe(item) === key),
                visible: attempt(() => comp.IsVisible()),
            });
        }
    }
    return out;
}

function listClothSources(known) {
    const out = [];
    const knownNames = new Set();
    for (const item of known) {
        knownNames.add(describe(item));
        if (item.source) knownNames.add(describe(item.source));
        if (item.comp) knownNames.add(describe(item.comp));
    }
    for (const className of ['SkinnedMeshComponent', 'ChaosClothComponent']) {
        const cls = attempt(() => UE[className] && UE[className].StaticClass());
        if (!cls) continue;
        const found = attempt(() => pawn.K2_GetComponentsByClass(cls)) ||
            attempt(() => pawn.GetComponentsByClass(cls));
        const count = found ? (attempt(() => found.Num()) || 0) : 0;
        for (let i = 0; i < count; i++) {
            const candidate = attempt(() => found.Get(i));
            if (!candidate) continue;
            const name = describe(candidate);
            if (knownNames.has(name)) continue;
            if (out.some(item => describe(item) === name)) continue;
            out.push(candidate);
        }
        if (out.length) break;
    }
    return out;
}

function pickAsset(source) {
    for (const getter of ['GetClothAsset', 'GetSkinnedAsset', 'GetSkeletalMeshAsset']) {
        const asset = attempt(() => source[getter]());
        if (asset) return { asset, getter };
    }
    return { asset: null, getter: '' };
}

function bindAsset(comp, asset) {
    const calls = ['SetClothAssetAndUpdate', 'SetClothAsset',
        'SetSkinnedAssetAndUpdate', 'SetSkeletalMeshAsset', 'SetSkeletalMesh'];
    for (const name of calls) {
        if (attempt(() => typeof comp[name]) !== 'function') continue;
        if (attempt(() => { comp[name](asset); return true; })) return name;
        if (attempt(() => { comp[name](asset, true); return true; })) return name + '+bool';
    }
    return '';
}

function setRelative(comp, tr) {
    if (!tr) return false;
    if (attempt(() => { comp.K2_SetRelativeTransform(tr, false, false); return true; })) return true;
    if (attempt(() => { comp.SetRelativeTransform(tr); return true; })) return true;
    return false;
}

// Live props stay attached to the boss, so world placement is the only frame
// that does not depend on which component happens to be the parent.
function setWorld(comp, world) {
    if (!comp || !world) return false;
    if (attempt(() => { comp.K2_SetWorldTransform(transformToUE(world), false, false); return true; }) === true) return true;
    const parent = attempt(() => comp.GetAttachParent());
    const parentWorld = transformOf(attempt(() => parent && parent.K2_GetComponentToWorld()));
    if (!parentWorld) return false;
    return setRelative(comp, transformToUE(trMul(trInv(parentWorld), world)));
}

// Props (hat, cards) are one-bone meshes with no dance driver. Their live component
// hangs off a socket on the body, so its relative transform is measured against the
// socket, not the mesh; attach a copy by the socket-inclusive offset instead, or it
// lands at the body origin and disappears inside the dancer.
function transformOf(world) {
    const r = world && world.Rotation;
    const t = world && world.Translation;
    if (!r || !t || typeof r.W !== 'number' || typeof t.X !== 'number') return null;
    return { t: [t.X, t.Y, t.Z], r: qNorm([r.X, r.Y, r.Z, r.W]) };
}

function trMul(a, b) {
    const moved = qRotate(a.r, b.t);
    return {
        t: [a.t[0] + moved[0], a.t[1] + moved[1], a.t[2] + moved[2]],
        r: qMul(a.r, b.r),
    };
}

function trInv(a) {
    const r = qConj(a.r);
    const moved = qRotate(r, a.t);
    return { t: [-moved[0], -moved[1], -moved[2]], r };
}

function relativeTo(comp, parent) {
    const own = transformOf(attempt(() => comp && comp.K2_GetComponentToWorld()));
    const base = transformOf(attempt(() => parent && parent.K2_GetComponentToWorld()));
    if (own && base) return trMul(trInv(base), own);
    return transformOf(attempt(() => comp && comp.GetRelativeTransform()));
}

function transformToUE(rel) {
    return fillTransform(new UE.Transform(), rel.t, rel.r, [1, 1, 1]);
}

// A socket names the bone it rides (hatSocket -> hat, Head_Socket -> Head); fall
// back to a bone the prop's own skeleton shares with the dance rig.
function propFollowBone(pair) {
    const socket = nameOf(attempt(() => pair.source.GetAttachSocketName()));
    const bare = socket.replace(/[_\s-]*socket$/i, '');
    if (bare && rig.byName.has(bare)) return bare;
    for (const name of pair.bones || []) if (rig.byName.has(name)) return name;
    return 'Head';
}

function createClothCopy(source) {
    let comp = null;
    let via = '';
    const cls = attempt(() => source.GetClass());
    if (cls) {
        comp = attempt(() => pawn.AddComponentByClass(cls, true, new UE.Transform(), false));
        if (comp) via = 'class';
    }
    if (!comp) {
        comp = attempt(() => pawn.AddComponentByClass(
            UE.PoseableMeshComponent.StaticClass(), true, new UE.Transform(), false));
        if (comp) via = 'poseable';
    }
    if (!comp) return null;
    const picked = pickAsset(source);
    const bound = picked.asset ? bindAsset(comp, picked.asset) : '';
    keepCopyVisible(comp);
    let materials = 0;
    const count = attempt(() => source.GetNumMaterials()) || 0;
    for (let i = 0; i < count; i++) {
        const material = attempt(() => source.GetMaterial(i));
        if (material) { attempt(() => comp.SetMaterial(i, material)); materials++; }
    }
    attempt(() => comp.SetVisibility(true, true));
    attempt(() => comp.SetHiddenInGame(false, false));
    attempt(() => comp.SetComponentTickEnabled(true));
    return { comp, via, bound, picked, materials };
}

function ensureHair(bodyPair) {
    const sources = listClothSources(copies);
    const report = [];
    if (!sources.length) return report;
    const byName = new Map(copies.map(pair => [describe(pair.source), pair]));
    for (const source of sources) {
        const socket = nameOf(attempt(() => source.GetAttachSocketName())) || 'None';
        const parentName = describe(attempt(() => source.GetAttachParent()));
        const target = byName.get(parentName) || bodyPair;
        const entry = {
            name: describe(source),
            cls: nameOf(attempt(() => source.GetClass().GetName())),
            asset: describe(pickAsset(source).asset),
            getter: pickAsset(source).getter,
            bones: attempt(() => source.GetNumBones()) || 0,
            materials: attempt(() => source.GetNumMaterials()) || 0,
            visible: attempt(() => source.IsVisible()),
            socket,
            parent: parentName,
            created: '',
            bound: '',
            mode: '',
        };
        // Cloth shares the body skeleton. A knife/scabbard also answers the cloth
        // sweep but has its own rig, and a copy of it would never be posed.
        if (looksLikeWeapon(source)) {
            entry.created = 'prop';
            entry.mode = 'hidden';
            report.push(entry);
            if (!weaponSources.some(item => describe(item) === describe(source))) weaponSources.push(source);
            continue;
        }
        if (isClothMesh(source)) {
            // Live cloth: keep the game's own component and hand it the dancing
            // body's bones when the show starts. Cloning the cloth produced a
            // collapsed black mass, and a second clone (the PoseableMesh path)
            // buried the hands and feet inside it.
            const leader = attempt(() => source.GetLeaderPoseComponent()) ||
                attempt(() => source.LeaderPoseComponent) || null;
            liveCloth.push({
                comp: source,
                source,
                target: (leader && byName.get(describe(leader))) || target || bodyPair,
                leaderName: leader ? describe(leader) : '',
                leaderOld: leader || null,
                leaderSwapTarget: '',
                pinWorld: null,
                relBefore: null,
                parentOld: null,
                socketOld: 'None',
                attachedToCopy: false,
            });
            entry.created = 'live';
            entry.mode = 'leader';
            report.push(entry);
            continue;
        }
        const made = createClothCopy(source);
        if (!made) {
            entry.created = 'failed';
            report.push(entry);
            fail('hair', 'cannot create copy of ' + entry.name);
            continue;
        }
        entry.created = made.via;
        entry.bound = made.bound || 'none';
        let mode = 'world';
        if (!isDanceRigged(source)) {
            const attached = attempt(() => made.comp.K2_AttachToComponent(target.comp, 'None', 2, 2, 2, false));
            const relative = attached && attempt(() => source.GetRelativeTransform());
            if (relative && setRelative(made.comp, relative)) mode = 'attach';
        } else if (socket !== 'None') {
            const attached = attempt(() => made.comp.K2_AttachToComponent(target.comp, socket, 2, 2, 2, false));
            mode = attached ? 'socket' : 'world';
        } else {
            const attached = attempt(() => made.comp.K2_AttachToComponent(target.comp, 'None', 2, 2, 2, false));
            if (attached) {
                const relative = attempt(() => source.GetRelativeTransform());
                mode = setRelative(made.comp, relative) ? 'attach' : 'socket';
            }
        }
        if (!isDanceRigged(source) && mode !== 'attach') {
            entry.created = 'prop';
            entry.mode = 'hidden';
            report.push(entry);
            attempt(() => pawn.K2_DestroyComponent(made.comp));
            if (!weaponSources.some(item => describe(item) === describe(source))) weaponSources.push(source);
            continue;
        }
        entry.mode = mode;
        copies.push({
            comp: made.comp,
            source,
            bones: collectBones(source),
            materials: made.materials,
            mode: mode === 'world' ? 'world' : 'socket',
            socket,
            hair: true,
        });
        report.push(entry);
    }
    return report;
}

function bindClothLeaders() {
    // A show that was torn down without finishing must not leave a garment
    // parented to a dead copy; restore first so the offsets measured below are
    // the pawn's own.
    if (liveCloth.some(item => item.leaderSwapTarget)) restoreClothLeaders();
    for (const item of liveCloth) {
        const comp = item.comp;
        if (!comp || attempt(() => comp.IsValid()) === false) continue;
        const target = item.target || copies[0];
        if (!target) continue;
        const swapped = attempt(() => { comp.SetLeaderPoseComponent(target.comp, true, true); return true; }) === true;
        if (swapped) {
            // Same stale-bounds risk as the body copy: the leader pose moves the
            // garment's bones without moving its component origin.
            keepCopyVisible(comp);
            item.leaderSwapTarget = describe(target.comp);
            item.pinWorld = attempt(() => comp.K2_GetComponentToWorld()) || null;
            item.relBefore = attempt(() => comp.GetRelativeTransform()) || null;
            item.parentOld = attempt(() => comp.GetAttachParent()) || null;
            item.socketOld = nameOf(attempt(() => comp.GetAttachSocketName())) || 'None';
            // The garment hangs off the pawn, which walks to carry the camera,
            // while the body copy stays pinned and the pose carries the travel.
            // Correcting its component world every frame (the old pin) meant
            // teleporting a simulating ChaosCloth each tick: on the long takes
            // (c11 4.6 m, c13 8.3 m) the skirt tore open at the waist. Re-parent
            // it onto the pinned copy instead, with its offset measured in the
            // body mesh's own frame, so its frame never moves and only the leader
            // pose animates the cloth.
            const bodyWorld = transformOf(attempt(() => target.source.K2_GetComponentToWorld()));
            const clothWorld = transformOf(attempt(() => comp.K2_GetComponentToWorld()));
            const relToBody = bodyWorld && clothWorld ? trMul(trInv(bodyWorld), clothWorld) : null;
            let attached = false;
            if (relToBody) {
                attached = attempt(() => {
                    comp.K2_AttachToComponent(target.comp, 'None', 2, 2, 2, false);
                    return setRelative(comp, transformToUE(relToBody));
                }) === true;
                if (!attached) {
                    attempt(() => comp.K2_AttachToComponent(item.parentOld, item.socketOld, 2, 2, 2, false));
                    setRelative(comp, item.relBefore);
                }
            }
            item.attachedToCopy = attached;
        }
        // The body copy is the visible dancer; hiding the original body must
        // not take the garment with it.
        attempt(() => comp.SetVisibility(true, false));
        attempt(() => comp.SetHiddenInGame(false, false));
    }
}

function pinClothWorld() {
    for (const item of liveCloth) {
        // Re-parented garments keep one stable frame; only the fallback path
        // still needs the per-frame world correction.
        if (item.attachedToCopy) continue;
        if (!item.pinWorld || !item.leaderSwapTarget) continue;
        if (attempt(() => item.comp.IsValid()) === false) continue;
        attempt(() => item.comp.K2_SetWorldTransform(item.pinWorld));
    }
}

function restoreClothLeaders() {
    for (const item of liveCloth) {
        if (!item.leaderSwapTarget) continue;
        if (attempt(() => item.comp.IsValid()) === false) continue;
        attempt(() => item.comp.SetLeaderPoseComponent(item.leaderOld, true, true));
        if (item.attachedToCopy && item.parentOld) {
            attempt(() => item.comp.K2_AttachToComponent(item.parentOld, item.socketOld, 2, 2, 2, false));
            if (item.relBefore) setRelative(item.comp, item.relBefore);
        }
        // The pin left a growing relative offset; the component rides the pawn again.
        else if (item.relBefore) setRelative(item.comp, item.relBefore);
        item.leaderSwapTarget = '';
        item.pinWorld = null;
        item.relBefore = null;
        item.parentOld = null;
        item.socketOld = 'None';
        item.attachedToCopy = false;
    }
}

// A PoseableMesh keeps the static asset bounds at its component origin, while
// the dance pose carries metres of hip travel inside the component (c11 4.6 m,
// c13 8.3 m). Once the posed body is metres away from that origin the frustum
// test rejects it and the body stops drawing, yet small props (hat, knife) and
// Niagara FX on the same actor still render — the 'only the hat is left' case.
// It also explains the camera dependency: up close the stale origin is still in
// view. Enlarge the bounds and switch distance culling off.
const COPY_BOUNDS_SCALE = 100;
function keepCopyVisible(comp) {
    const bounds = attempt(() => { comp.SetBoundsScale(COPY_BOUNDS_SCALE); return true; }) === true;
    const cull = attempt(() => { comp.SetCullDistance(0); return true; }) === true;
    return { bounds, cull };
}

function createCopy(source) {
    const skinned = attempt(() => source.GetSkinnedAsset());
    if (!skinned) return null;
    const created = attempt(() => pawn.AddComponentByClass(
        UE.PoseableMeshComponent.StaticClass(), true, new UE.Transform(), false));
    if (!created) { fail('add', 'AddComponentByClass returned nothing'); return null; }
    const bind = attempt(() => { created.SetSkinnedAssetAndUpdate(skinned, true); return ''; });
    if (bind === undefined) { fail('bind', 'SetSkinnedAssetAndUpdate threw'); return null; }
    const bounds = keepCopyVisible(created);
    let materials = 0;
    const count = attempt(() => source.GetNumMaterials()) || 0;
    for (let i = 0; i < count; i++) {
        const material = attempt(() => source.GetMaterial(i));
        if (material) { attempt(() => created.SetMaterial(i, material)); materials++; }
    }
    attempt(() => created.SetVisibility(true, true));
    attempt(() => created.SetHiddenInGame(false, false));
    attempt(() => created.SetComponentTickEnabled(true));
    return { comp: created, source, bones: collectBones(source), materials, bounds };
}

function ensureCopies() {
    if (copies.length && copies.every(pair => attempt(() => pair.comp.IsValid()) !== false)) return true;
    destroyCopies();
    weaponSources = [];
    const sources = listSkeletons();
    if (!sources.length) { fail('mesh', 'no skeletal mesh on pawn'); return false; }
    for (const source of sources) {
        if (attempt(() => source.IsVisible()) === false) continue;
        // Cloth stays live (ensureHair repoints its leader). A PoseableMesh clone
        // of a cloth component cannot simulate and only adds a static black shell.
        if (isClothMesh(source)) continue;
        if (looksLikeWeapon(source)) {
            if (!weaponSources.some(item => describe(item) === describe(source))) weaponSources.push(source);
            continue;
        }
        const pair = createCopy(source);
        if (pair) copies.push(pair);
    }
    if (!copies.length) return false;
    const body = copies[0];
    body.mode = 'world';
    const drop = [];
    for (let i = 1; i < copies.length; i++) {
        const pair = copies[i];
        const socket = nameOf(attempt(() => pair.source.GetAttachSocketName())) || 'None';
        const parentName = describe(attempt(() => pair.source.GetAttachParent()));
        const target = copies.find(item => describe(item.source) === parentName) || body;
        if (!isDanceRigged(pair.source)) {
            // No dance driver touches this copy. Keep the socket-inclusive offset
            // the live prop has on the parent mesh and let followProps() carry it
            // with the bone its socket rides; posing its single bone with the full
            // body pose added the head position on top of the socket and threw the
            // hat out of view.
            const baseRel = relativeTo(pair.source, target.source);
            if (baseRel) attempt(() => pair.comp.K2_AttachToComponent(target.comp, 'None', 2, 2, 2, false));
            if (baseRel && setRelative(pair.comp, transformToUE(baseRel))) {
                pair.mode = 'attach';
                pair.socket = '';
                pair.baseRel = baseRel;
                pair.follow = propFollowBone(pair);
            } else {
                drop.push(pair);
            }
            continue;
        }
        if (socket !== 'None') {
            const attached = attempt(() => pair.comp.K2_AttachToComponent(target.comp, socket, 2, 2, 2, false));
            pair.socket = socket;
            pair.mode = attached ? 'socket' : 'world';
            if (!attached) fail('attach', describe(pair.source) + ' socket=' + socket);
        } else {
            pair.mode = 'world';
            pair.socket = '';
        }
    }
    // A prop that cannot even ride along would sit frozen where the dance began;
    // hide it with the weapons instead of showing a stuck mesh.
    for (const pair of drop) {
        const at = copies.indexOf(pair);
        if (at > 0) copies.splice(at, 1);
        if (!weaponSources.some(item => describe(item) === describe(pair.source))) weaponSources.push(pair.source);
        attempt(() => pawn.K2_DestroyComponent(pair.comp));
        fail('attach', describe(pair.source) + ' prop');
    }
    hairReport = ensureHair(body);
    stats.created = copies.length;
    stats.materials = copies.reduce((sum, pair) => sum + pair.materials, 0);
    setCopiesVisible(false);
    return true;
}

function destroyCopies() {
    // Leader swaps must be undone while the targets still exist.
    restoreClothLeaders();
    for (const pair of copies) {
        attempt(() => pawn.K2_DestroyComponent(pair.comp));
        attempt(() => pair.comp.K2_DestroyComponent(pawn));
    }
    copies.length = 0;
    liveCloth = [];
}

// ---------------------------------------------------------------- execution window

const EXEC_PATTERN = /_(?:S|B|G)Ex_/i;
let execActive = false;
let lastMontage = '';
let hiddenSources = [];
let hideReport = null;
let hideDiag = null;
let weaponHideAt = 0;
let gameInstance = null;
let keyE = null;
let sawE = false;
let lastEPress = 0;
let eDownPrev = false;

function makeKeyE() {
    if (keyE) return keyE;
    let key = attempt(() => new UE.Key('E'));
    if (!key) key = attempt(() => new UE.Key());
    if (key) attempt(() => { key.KeyName = 'E'; });
    keyE = key || null;
    return keyE;
}

function keyHeldE() {
    if (!gameInstance) return null;
    const pc = attempt(() => UE.GameplayStatics.GetPlayerController(gameInstance, 0));
    if (!pc) return null;
    const key = makeKeyE();
    if (!key) return null;
    const input = attempt(() => pc.PlayerInput);
    if (input) {
        const held = attempt(() => input.IsPressed(key));
        if (held !== undefined && held !== null) return held === true;
        const just = attempt(() => input.WasInputKeyJustPressed(key));
        if (just !== undefined && just !== null) return just === true;
    }
    const down = attempt(() => pc.IsInputKeyDown(key));
    if (down !== undefined && down !== null) return down === true;
    return attempt(() => pc.WasInputKeyJustPressed(key)) === true;
}

let bindTried = false;
let bindResult = null;
let bindCount = 0;
let bindSeen = 0;

function bindExecuteKey() {
    if (bindTried) return;
    bindTried = true;
    const pc = attempt(() => UE.GameplayStatics.GetPlayerController(gameInstance, 0));
    const input = pc ? attempt(() => pc.InputComponent) : null;
    const report = { pc: describe(pc), input: describe(input) };
    bindResult = report;
    if (!input) return;
    report.hasBindKey = typeof input.BindKey;
    if (typeof input.BindKey !== 'function') return;
    const nameArg = attempt(() => UE.KismetStringLibrary.Conv_StringToName('E')) || 'E';
    report.name = attempt(() => UE.KismetStringLibrary.Conv_NameToString(nameArg)) || String(nameArg);
    const handler = () => {
        bindCount++;
        sawE = true;
        lastEPress = Date.now();
        note('input.bindE', lastEPress);
    };
    const call = tryValue(() => input.BindKey(nameArg, 0, handler));
    report.ok = call.ok;
    report.err = call.error || '';
    report.ret = simple(call.value);
    if (!call.ok) {
        const call2 = tryValue(() => input.BindKey('E', 0, handler));
        report.okString = call2.ok;
        report.errString = call2.error || '';
    }
}

let inputProbe = null;

function probeInput() {
    if (!gameInstance) return;
    const pc = attempt(() => UE.GameplayStatics.GetPlayerController(gameInstance, 0));
    const report = {
        pc: describe(pc),
        playerInput: pc ? attempt(() => describe(pc.PlayerInput)) : '',
        inputComp: pc ? attempt(() => describe(pc.InputComponent)) : '',
        styles: [],
        calls: [],
    };
    if (!pc) { inputProbe = report; return; }
    const tryKey = (tag, fn) => {
        const made = tryValue(fn);
        const entry = { style: tag, ok: made.ok, err: made.error || '' };
        const key = made.ok ? made.value : null;
        if (key) {
            entry.key = describe(key);
            entry.keyName = attempt(() => describe(key.KeyName));
            entry.valid = attempt(() => key.IsValid && key.IsValid());
            const input = attempt(() => pc.PlayerInput);
            if (input) {
                for (const fnName of ['IsPressed', 'WasInputKeyJustPressed', 'GetKeyValue']) {
                    if (typeof input[fnName] !== 'function') { entry[fnName] = 'missing'; continue; }
                    const call = tryValue(() => input[fnName](key));
                    entry[fnName] = call.ok ? call.value : 'ERR ' + call.error;
                }
            }
            for (const fnName of ['IsInputKeyDown', 'WasInputKeyJustPressed']) {
                if (typeof pc[fnName] !== 'function') { entry['pc.' + fnName] = 'missing'; continue; }
                const call = tryValue(() => pc[fnName](key));
                entry['pc.' + fnName] = call.ok ? call.value : 'ERR ' + call.error;
            }
        }
        report.styles.push(entry);
    };
    tryKey('keyE', () => makeKeyE());
    tryKey('ctor-string', () => new UE.Key('E'));
    tryKey('ctor-empty', () => {
        const key = new UE.Key();
        key.KeyName = 'E';
        return key;
    });
    inputProbe = report;
}

function montageName() {
    if (!animInstance) {
        const mesh = attempt(() => pawn && pawn.Mesh);
        if (mesh) animInstance = attempt(() => mesh.GetAnimInstance()) || null;
    }
    if (!animInstance) return '';
    const montage = attempt(() => animInstance.GetCurrentActiveMontage());
    return montage ? describe(montage) : '';
}

function hideSources() {
    hiddenSources = [];
    hideReport = [];
    hideDiag = { roots: 0, children: 0, via: '', propagated: 0 };
    const seen = new Set();
    const copyKeys = new Set(copies.map(pair => describe(pair.comp)));
    // Live cloth is the visible garment: it must not be hidden with the body,
    // and the body's visibility propagation must not reach it.
    const clothKeys = new Set(liveCloth.map(item => describe(item.comp)));
    const clothParents = new Set();
    for (const item of liveCloth) {
        const parent = describe(attempt(() => item.comp.GetAttachParent()));
        if (parent && parent !== 'None') clothParents.add(parent);
    }
    const list = [];
    const add = src => {
        if (!src) return;
        const key = describe(src);
        if (!key || seen.has(key) || copyKeys.has(key) || clothKeys.has(key)) return;
        seen.add(key);
        list.push(src);
    };
    for (const pair of copies) add(pair.source);
    for (const weapon of collectWeaponSources()) add(weapon);
    const actorRoots = attachedActorRoots();
    for (const root of actorRoots) add(root);
    hideDiag.roots = list.length;
    // A held weapon can be a separate actor whose mesh is socketed under the
    // body mesh. No pawn component sweep returns it, so follow the attachment
    // tree and hide everything that hangs off the body.
    const queue = list.slice();
    while (queue.length) {
        const parent = queue.shift();
        for (const child of attachChildList(parent)) {
            const key = describe(child);
            if (!key || seen.has(key) || copyKeys.has(key) || clothKeys.has(key)) continue;
            seen.add(key);
            list.push(child);
            queue.push(child);
            hideDiag.children++;
        }
    }
    for (let i = 0; i < list.length; i++) {
        const src = list[i];
        const key = describe(src);
        const isCopySource = copies.some(pair => describe(pair.source) === key);
        if (!isCopySource && !weaponSources.some(item => describe(item) === key)) weaponSources.push(src);
        // A weapon the game itself had hidden (e.g. a swapped-out blade) must stay
        // hidden after the dance; only the visibility we changed gets reverted.
        hiddenSources.push({
            src,
            weapon: !isCopySource,
            root: i < hideDiag.roots,
            visible: attempt(() => src.IsVisible()) !== false,
        });
        hideReport.push({ name: key, before: attempt(() => src.IsVisible()) });
    }
    for (const src of list) {
        attempt(() => src.SetVisibility(false, false));
    }
    // Engine-side propagation is the net that catches a socketed prop whose
    // child list could not be read; copies are re-shown right after this call.
    // A body that parents live cloth is skipped: propagation would blank the
    // garment even though it stays posed to the dancing copy.
    for (const pair of copies) {
        if (clothParents.has(describe(pair.source))) continue;
        if (attempt(() => { pair.source.SetVisibility(false, true); return true; }) === true) hideDiag.propagated++;
    }
    for (const item of liveCloth) {
        attempt(() => item.comp.SetVisibility(true, false));
        attempt(() => item.comp.SetHiddenInGame(false, false));
    }
    for (let i = 0; i < list.length; i++) {
        hideReport[i].after = attempt(() => list[i].IsVisible());
    }
}

function attachChildList(comp) {
    if (!comp) return [];
    const out = [];
    const seen = new Set();
    const push = (list, via) => {
        if (!list) return;
        const count = attempt(() => list.Num()) || 0;
        for (let i = 0; i < count && i < 64; i++) {
            const child = attempt(() => list.Get(i));
            const key = child && describe(child);
            if (!key || seen.has(key)) continue;
            seen.add(key);
            out.push(child);
            if (!hideDiag.via) hideDiag.via = via;
        }
    };
    push(attempt(() => comp.AttachChildren), 'AttachChildren');
    push(attempt(() => comp.GetAttachChildren && comp.GetAttachChildren()), 'GetAttachChildren');
    return out;
}

function attachedActorRoots() {
    const out = [];
    const pushActor = actor => {
        const root = actor && (attempt(() => actor.RootComponent) ||
            attempt(() => actor.K2_GetRootComponent()));
        if (root) out.push(root);
    };
    const collect = list => {
        if (!list) return;
        const count = attempt(() => list.Num()) || 0;
        for (let i = 0; i < count && i < 32; i++) pushActor(attempt(() => list.Get(i)));
    };
    const children = attempt(() => pawn.Children);
    if (children) collect(children);
    const arr = [];
    const filled = attempt(() => pawn.GetAttachedActors(arr, true, true));
    if (filled !== undefined) {
        if (Array.isArray(arr)) arr.slice(0, 32).forEach(pushActor);
        else collect(arr);
    }
    return out;
}

function restoreSources() {
    // Propagate from the roots first so child components hidden through
    // SetVisibility(..., true) come back, then restore every recorded component
    // to the exact state it had before the show.
    for (const item of hiddenSources) {
        if (!item.root || attempt(() => item.src.IsValid()) === false) continue;
        attempt(() => item.src.SetVisibility(item.visible !== false, true));
    }
    for (const item of hiddenSources) {
        if (attempt(() => item.src.IsValid()) === false) continue;
        attempt(() => item.src.SetVisibility(item.visible !== false, false));
    }
    hiddenSources = [];
}

// ---------------------------------------------------------------- target enemy

const TARGET_KEYS = [
    'GetCurrentTarget', 'CurrentTarget', 'GetTarget', 'Target', 'TargetActor',
    'GetTargetActor', 'LockTarget', 'GetLockTarget', 'LockedTarget', 'GetLockedTarget',
    'SoftTarget', 'GetSoftTarget', 'FocusTarget', 'GetFocusTarget', 'CurrentLockTarget',
    'GetCurrentLockTarget', 'CurrentEnemy', 'GetCurrentEnemy', 'TargetedActor',
    'GetTargetedActor', 'LockedActor', 'GetLockedActor', 'SoftLockTarget',
    'CurrentSoftLockTarget', 'CurrentTargetActor', 'GetCurrentTargetActor',
    'FocusActor', 'GetFocusActor', 'FocusedActor', 'GetTargetCharacter',
    'TargetCharacter', 'GetVictim', 'GetCurrentVictim', 'TargetInfo', 'GetTargetInfo',
    'HasTarget', 'bHasTarget',
];

const DEATH_KEYS = [
    'IsDead', 'bIsDead', 'IsDying', 'bIsDying', 'Dead', 'IsDeath', 'GetIsDead',
    'GetIsDying', 'IsAlive', 'bIsAlive', 'bDeathStarted',
];

const HEALTH_KEYS = [
    'Health', 'CurrentHealth', 'HP', 'Hp', 'GetHealth', 'GetCurrentHealth',
    'GetHp', 'GetHP', 'GetHealthPercent', 'HealthPercent', 'CurrentHP',
];

let targetComp = null;
let enemyScan = null;

function tryValue(fn) {
    try { return { ok: true, value: fn() }; }
    catch (error) { return { ok: false, error: String(error && error.message || error).slice(0, 200) }; }
}

function readRaw(obj, key) {
    const raw = attempt(() => obj[key]);
    if (raw === undefined || raw === null) return undefined;
    if (typeof raw === 'function') return attempt(() => raw.call(obj));
    return raw;
}

function readProp(obj, key) {
    const raw = attempt(() => obj[key]);
    if (raw === undefined || raw === null) return undefined;
    if (typeof raw === 'function') return undefined;
    return raw;
}

function isActorLike(value) {
    if (!value || typeof value !== 'object') return false;
    const loc = attempt(() => value.K2_GetActorLocation());
    return !!loc && typeof loc.X === 'number';
}

function actorDistance(actor) {
    const loc = attempt(() => actor.K2_GetActorLocation());
    const base = attempt(() => pawn.K2_GetActorLocation());
    if (!loc || !base) return -1;
    const dx = loc.X - base.X, dy = loc.Y - base.Y, dz = loc.Z - base.Z;
    return Math.round(Math.sqrt(dx * dx + dy * dy + dz * dz));
}

function componentsOf(actor) {
    const out = [];
    const base = attempt(() => UE.ActorComponent.StaticClass());
    const list = base ? attempt(() => actor.K2_GetComponentsByClass(base)) : null;
    const count = list ? (attempt(() => list.Num()) || 0) : 0;
    for (let i = 0; i < count; i++) {
        const comp = attempt(() => list.Get(i));
        if (comp) out.push(comp);
    }
    return out;
}

function findTargetComp() {
    if (targetComp) return targetComp;
    for (const comp of componentsOf(pawn)) {
        if (/targeting|target/i.test(describe(comp))) { targetComp = comp; break; }
    }
    return targetComp;
}

function findEnemyTarget() {
    const report = { via: '', comp: '', compCls: '', keys: {}, scan: null, dist: -1, target: '' };
    const comp = findTargetComp();
    report.comp = describe(comp);
    report.compCls = comp ? nameOf(attempt(() => comp.GetClass().GetName())) : '';
    for (const key of ['LockViewTarget', 'LockedActor', 'LockTargetActor', 'TargetActor',
        'CurrentTarget', 'PBZTargeting', 'TargetingComponent', 'LockOnTarget', 'AimTarget']) {
        const raw = readProp(pawn, key);
        if (raw === undefined) continue;
        if (typeof raw !== 'object') { report.keys['pawn.' + key] = simple(raw); continue; }
        report.keys['pawn.' + key] = describe(raw);
    }
    const sources = [];
    if (comp) sources.push({ tag: 'targeting', obj: comp });
    if (execComp) sources.push({ tag: 'exec', obj: execComp });
    sources.push({ tag: 'pawn', obj: pawn });
    for (const source of sources) {
        for (const key of TARGET_KEYS) {
            const raw = readRaw(source.obj, key);
            if (raw === undefined) continue;
            if (typeof raw !== 'object') continue;
            const named = describe(raw);
            report.keys[source.tag + '.' + key] = named;
            if (raw === pawn) continue;
            if (!isActorLike(raw)) continue;
            report.via = source.tag + '.' + key;
            report.target = named;
            report.dist = actorDistance(raw);
            enemyScan = report;
            return { actor: raw, report };
        }
    }
    const scan = scanEnemyPawns();
    report.scan = scan.report;
    enemyScan = report;
    if (scan.actor) {
        report.via = 'nearest';
        report.target = describe(scan.actor);
        report.dist = actorDistance(scan.actor);
        return { actor: scan.actor, report };
    }
    return { actor: null, report };
}

// The world holds thousands of actors; an Actor-class sweep returned ~2.7k
// entries and then ran describe()+component scans on every one of them. That was
// the multi-frame hitch seen when an enemy reached the execution threshold or
// broke guard (both paths called this scan on demand). Sweep Character/Pawn
// instead, only inspect actors inside reach, and cache the result briefly so two
// callers in the same frame share one pass.
let scanCache = null;
let scanCacheAt = 0;

// maxDist widens the sweep for the mod-owned ranged attack; candidates stay at
// the melee dance range, so a wide pass cannot leak a far enemy into the E offer.
function scanEnemyPawns(force, maxDist) {
    const now = Date.now();
    if (!force && scanCache && now - scanCacheAt < 400) return scanCache;
    scanCacheAt = now;
    const reach = Math.max(500, Number(maxDist) || 0);
    const report = { probes: [], styles: [], found: 0, near: [], ref: 'none' };
    const result = { report, actor: null, candidates: [] };
    const gs = UE.GameplayStatics;
    if (!gs) return result;
    const context = pawn || gameInstance;
    if (!context) return result;
    let list = [];
    for (const label of ['Character', 'Pawn', 'Actor']) {
        const cls = attempt(() => UE[label] && UE[label].StaticClass());
        if (!cls) continue;
        const arr = [];
        const r = tryValue(() => gs.GetAllActorsOfClass(context, cls, arr));
        let items = null;
        if (arr.length === 1 && arr[0] && typeof arr[0].Num === 'function') {
            const n = attempt(() => arr[0].Num()) || 0;
            const tmp = [];
            for (let i = 0; i < n; i++) tmp.push(attempt(() => arr[0].Get(i)));
            items = tmp.filter(Boolean);
        } else if (arr.length) {
            items = arr;
        }
        report.probes.push({ tag: label, ok: r.ok, err: r.error || '', n: items ? items.length : arr.length });
        if (items && items.length) { list = items; break; }
    }
    if (!list.length) { scanCache = result; return result; }
    const seen = new Set();
    let best = null;
    let bestDist = 1e9;
    for (const item of list) {
        if (!item || item === pawn) continue;
        const named = attempt(() => item.GetName()) || '';
        if (named && seen.has(named)) continue;
        if (named) seen.add(named);
        const dist = actorDistance(item);
        if (dist < 0) continue;
        if (dist > reach) {
            if (dist <= 2000 && report.near.length < 6) report.near.push({ name: named, dist, skip: 'far' });
            continue;
        }
        const tags = componentsOf(item).map(comp => describe(comp));
        const skel = tags.some(tag => /SkeletalMesh|ChaosCloth/.test(tag) && !/StaticMesh/.test(tag));
        const death = tags.some(tag => /Death Component/i.test(tag));
        const attr = tags.some(tag => /Attribute Component/i.test(tag));
        const charMesh = tags.some(tag => /CharacterMesh0|SkeletalMesh/.test(tag));
        const isChar = death && attr && charMesh;
        if (report.near.length < 12) report.near.push({ name: named, dist, skel, death, attr, isChar });
        if (isChar && dist < bestDist) { bestDist = dist; best = item; }
        if (isChar && dist <= DANCE_RANGE_CM && result.candidates.length < 6) {
            result.candidates.push({ actor: item, dist });
        }
    }
    report.styles.push({ style: 'near', n: list.length, chosen: best ? describe(best) : '' });
    report.found = report.near.length;
    result.actor = best;
    scanCache = result;
    return result;
}

function ascii(text) {
    return String(text === undefined || text === null ? '' : text).replace(/[^\x20-\x7E]/g, '?');
}

function methodNames(obj, limit) {
    const out = [];
    const seen = new Set();
    const scan = proto => {
        if (!proto) return;
        let names = [];
        try { names = Object.getOwnPropertyNames(proto); } catch (_) { names = []; }
        for (const name of names) {
            if (seen.has(name) || name === 'constructor') continue;
            seen.add(name);
            let desc = null;
            try { desc = Object.getOwnPropertyDescriptor(proto, name); } catch (_) { desc = null; }
            const callable = !!desc && typeof desc.value === 'function';
            if (callable) out.push(name);
            if (out.length >= limit) return;
        }
    };
    scan(attempt(() => Object.getPrototypeOf(obj)));
    scan(obj);
    return out;
}

function enemyState(actor) {
    const out = { name: ascii(describe(actor)) };
    const comps = componentsOf(actor);
    out.comps = comps.map(comp => ascii(describe(comp)));
    for (const comp of comps) {
        const tag = describe(comp);
        if (/death/i.test(tag)) {
            for (const key of DEATH_KEYS) {
                const value = readProp(comp, key);
                if (value !== undefined) out['death.' + key] = value;
            }
        }
        if (/attribute|health|stat/i.test(tag)) {
            for (const key of HEALTH_KEYS) {
                const value = readProp(comp, key);
                if (value !== undefined) out['attr.' + key] = value;
            }
        }
    }
    for (const key of ['bIsDead', 'IsDead', 'bIsAlive']) {
        const value = readProp(actor, key);
        if (value !== undefined) out['actor.' + key] = value;
    }
    return out;
}

function isDeadState(state) {
    if (!state) return false;
    for (const key of Object.keys(state)) {
        if (/\.(IsDead|bIsDead|IsDying|bIsDying|Dead|IsDeath)$/.test(key) && state[key] === true) return true;
        if (/\.(IsAlive|bIsAlive)$/.test(key) && state[key] === false) return true;
        if (/attr\./i.test(key) && typeof state[key] === 'number' && state[key] <= 0) return true;
    }
    return false;
}

function poseSample() {
    const body = copies[0];
    if (!body) return null;
    const expected = pose.get('Head');
    const got = attempt(() => body.comp.GetBoneLocationByName('Head', 1));
    return {
        expected: expected ? expected.t.map(v => Math.round(v)).join(',') : '',
        actual: got ? [Math.round(got.X), Math.round(got.Y), Math.round(got.Z)].join(',') : 'na',
    };
}

function probeKeyState() {
    if (!gameInstance) return;
    const pc = attempt(() => UE.GameplayStatics.GetPlayerController(gameInstance, 0));
    if (!pc) return;
    const key = makeKeyE();
    if (!key) return;
    const down = attempt(() => pc.IsInputKeyDown(key));
    const just = attempt(() => pc.WasInputKeyJustPressed(key));
    const time = attempt(() => pc.GetInputKeyTimeDown(key));
    if (down === true || just === true || (typeof time === 'number' && time > 0)) {
        note('input.raw', { down, just, time });
    }
}

// ---------------------------------------------------------------- playback

// ---------------------------------------------------------------- transitions
// The dance replaces the live pose in one frame, so both ends snap. Capture the
// player's component-space rotations, then cross-fade in from that pose to the
// clip and out from the last frame back to the captured pose. A failed capture
// (binding missing) degrades to the previous hard cut.
const BLEND_IN_MS = 360;
const BLEND_OUT_MS = 320;
let blendIn = null;
let outBlend = null;
let lastDrivers = null;
let fadeReport = { in: 0, out: 0 };
// Which binding answered the live-pose read, and how many bones it could not
// read at all. A zero capture is why the fades could silently become hard cuts.
let fadeDiag = { in: {}, out: {} };

function resetFadeDiag(slot) {
    fadeDiag[slot] = { methods: {}, missing: 0, sample: [] };
}

function fadeTally(slot, via) {
    const box = fadeDiag[slot] || (fadeDiag[slot] = { methods: {}, missing: 0, sample: [] });
    box.methods[via] = (box.methods[via] || 0) + 1;
}

function fadeMiss(slot, name) {
    const box = fadeDiag[slot] || (fadeDiag[slot] = { methods: {}, missing: 0, sample: [] });
    box.missing++;
    if (box.sample.length < 4) box.sample.push(name);
}

function componentWorldQuat(comp) {
    const world = attempt(() => comp.K2_GetComponentToWorld());
    const r = world && world.Rotation;
    if (!r || typeof r.W !== 'number') return null;
    return qNorm([r.X, r.Y, r.Z, r.W]);
}

// PuerTS may export the bone-space enum, or the old integer values may have to
// stand in; resolving once keeps both paths working.
let boneSpaces = null;

function boneSpace(which) {
    if (!boneSpaces) {
        const spaces = attempt(() => UE.EBoneSpaces) || {};
        boneSpaces = {
            component: typeof spaces.ComponentSpace === 'number' ? spaces.ComponentSpace : 1,
            world: typeof spaces.WorldSpace === 'number' ? spaces.WorldSpace : 0,
        };
    }
    return boneSpaces[which];
}

function readBoneQuat(comp, name, slot) {
    const tr = attempt(() => comp.GetBoneTransformByName(name, boneSpace('component')));
    if (tr && tr.Rotation && typeof tr.Rotation.W === 'number') {
        fadeTally(slot, 'transform');
        return qNorm([tr.Rotation.X, tr.Rotation.Y, tr.Rotation.Z, tr.Rotation.W]);
    }
    const local = attempt(() => comp.GetBoneRotationByName(name, boneSpace('component')));
    if (local && typeof local.Pitch === 'number') {
        fadeTally(slot, 'rotator.local');
        return quatFromRotator(local);
    }
    // Lives hidden through the dance, but its world pose still evaluates; turn
    // that into component space with the mesh's own transform.
    const world = attempt(() => comp.GetBoneRotationByName(name, boneSpace('world')));
    if (world && typeof world.Pitch === 'number') {
        const q = quatFromRotator(world);
        const compQ = componentWorldQuat(comp);
        fadeTally(slot, compQ ? 'rotator.world' : 'rotator.world.raw');
        return compQ ? qNorm(qMul(qConj(compQ), q)) : q;
    }
    fadeMiss(slot, name);
    return null;
}

function readBoneLocation(comp, name) {
    const local = attempt(() => comp.GetBoneLocationByName(name, boneSpace('component')));
    if (local && typeof local.X === 'number') return [local.X, local.Y, local.Z];
    const world = attempt(() => comp.GetBoneLocationByName(name, boneSpace('world')));
    if (!world || typeof world.X !== 'number') return null;
    const at = attempt(() => comp.K2_GetComponentToWorld());
    const compQ = componentWorldQuat(comp);
    if (!at || !at.Translation || !compQ) return [world.X, world.Y, world.Z];
    return qRotate(qConj(compQ), [
        world.X - at.Translation.X, world.Y - at.Translation.Y, world.Z - at.Translation.Z,
    ]);
}

// The live skeletal mesh exposes no bone readers to the script, but a poseable
// copy can pull its evaluated pose in with CopyPoseFromSkeletalComponent and then
// answer the same component-space reads. Both fades are built on that snapshot:
// blend the dance out of the player's current pose at the start and back into it
// at the end. If the call is missing the fades degrade to the old hard cut.
function captureLivePose(slot) {
    resetFadeDiag(slot);
    const body = copies[0];
    if (!body || !clip) return null;
    fadeDiag[slot].source = describe(body.source);
    const ok = attempt(() => { body.comp.CopyPoseFromSkeletalComponent(body.source); return true; });
    fadeDiag[slot].copy = ok ? 'poseable' : 'missing';
    if (!ok) {
        fadeDiag[slot].bones = 0;
        return null;
    }
    const out = new Map();
    for (const name of clip.names) {
        const ref = rig.byName.get(name);
        if (!ref) continue;
        const q = readBoneQuat(body.comp, name, slot);
        if (q) out.set(name, qMul(q, qConj(ref.r)));
    }
    fadeDiag[slot].bones = out.size;
    return out.size >= 10 ? out : null;
}

function captureLivePelvis() {
    const body = copies[0];
    const ref = rig.byName.get('pelvis');
    if (!body || !ref) return null;
    const loc = readBoneLocation(body.comp, 'pelvis');
    if (!loc) return null;
    return [loc[0] - ref.t[0], loc[1] - ref.t[1], loc[2] - ref.t[2]];
}

// Props are placed from the live world offset and the live pose of the bone their
// socket rides. Measuring the per-frame delta from that same pose (not the bind
// pose) keeps the hat exactly on the head on the first frame whatever stance the
// player was in when the dance began.
function capturePropBases() {
    const body = copies[0];
    if (!body) return;
    for (const pair of copies) {
        if (pair.mode !== 'attach' || !pair.baseRel) continue;
        const name = pair.follow || 'Head';
        const live = relativeTo(pair.source, body.source);
        if (live) pair.baseRel = live;
        const at = readBoneLocation(body.comp, name);
        const q = readBoneQuat(body.comp, name, 'in');
        pair.baseHead = at && q ? { t: at, r: q } : null;
    }
}

function smoothBlend(raw) {
    const t = Math.max(0, Math.min(1, raw));
    return t * t * (3 - 2 * t);
}

function blendDrivers(drivers, from, t) {
    const out = new Map();
    for (const [name, q] of drivers) {
        const a = from.get(name);
        out.set(name, a ? qSlerp(a, q, t) : q);
    }
    return out;
}

let scratchTransform = null;

// A prop copy is not in the dance skeleton, so it is moved as a whole: apply the
// delta of the bone its socket rides to the offset it had at bind.
function followProps() {
    for (const pair of copies) {
        if (pair.mode !== 'attach' || !pair.baseRel) continue;
        const name = pair.follow || 'Head';
        const ref = rig.byName.get(name);
        const at = pose.get(name);
        const delta = deltas.get(name);
        if (!ref || !at || !delta) continue;
        let move;
        if (pair.baseHead) {
            const now = { t: at.t, r: at.r };
            move = trMul(now, trInv(pair.baseHead));
        } else {
            const bindShift = qRotate(delta, ref.t);
            move = {
                t: [at.t[0] - bindShift[0], at.t[1] - bindShift[1], at.t[2] - bindShift[2]],
                r: delta,
            };
        }
        setRelative(pair.comp, transformToUE(trMul(move, pair.baseRel)));
    }
}

function applyPose() {
    const started = Date.now();
    // One scratch transform for every bone: SetBoneTransformByName copies it, and
    // allocating a struct per write churned the JS heap hundreds of times a frame.
    if (!scratchTransform) scratchTransform = new UE.Transform();
    const tr = scratchTransform;
    for (const pair of copies) {
        if (pair.mode !== 'world') continue;
        const filter = pair.bones && pair.bones.size ? pair.bones : null;
        for (const name of rig.order) {
            if (filter && !filter.has(name)) continue;
            const state = pose.get(name);
            if (!state) continue;
            const ref = rig.byName.get(name);
            fillTransform(tr, state.t, state.r, ref.s || [1, 1, 1]);
            pair.comp.SetBoneTransformByName(name, tr, 1);
        }
    }
    followProps();
    applyEnemyPose(tr);
    stats.writeMs = Date.now() - started;
    stats.writeN++;
    stats.writeSum += stats.writeMs;
    if (stats.writeMs > stats.writeMax) stats.writeMax = stats.writeMs;
}

function tickPlay() {
    if (!copies.length) return;
    const tickStart = Date.now();
    if (probeKeyEdge()) runProbe('F8');
    if (fontProbeKeyEdge()) dumpNativeFonts();
    gateKeyEdge();
    const now = Date.now();
    tickProduct(now);
    if (showState === 'ending') {
        tickEnding(now);
    } else if (showState === 'dance') {
        const dt = lastTick ? Math.min(0.1, (now - lastTick) / 1000) : 0;
        // The gap between ticks is the real frame time, which shows whether the
        // drop happens inside our writes or elsewhere in the engine.
        if (lastTick) {
            const gap = now - lastTick;
            stats.frameN++;
            stats.frameSum += gap;
            if (gap > stats.frameMsMax) stats.frameMsMax = gap;
        }
        lastTick = now;
        frame += dt * clip.fps;
        if (frame < clip.frames) {
            const index = Math.max(0, Math.min(clip.frames - 1, Math.floor(frame)));
            const next = Math.min(index + 1, clip.frames - 1);
            const alpha = Math.min(1, Math.max(0, frame - index));
            const stride = clip.names.length;
            let drivers = new Map();
            for (let i = 0; i < stride; i++) {
                const a = readQuat(clip.data, index, i, stride);
                let q = next === index || alpha <= 0 ? a : qSlerp(a, readQuat(clip.data, next, i, stride), alpha);
                // c6 is spun onto the pawn's forward; all other takes stay as baked.
                if (clip.yawQ) q = qMul(clip.yawQ, q);
                drivers.set(clip.names[i], q);
            }
            const base = index * 6;
            const nextBase = next * 6;
            const lerp = k => i16(clip.pelvis, base + k) / 10 * (1 - alpha) + i16(clip.pelvis, nextBase + k) / 10 * alpha;
            const travel = settings.travel;
            let pelvisOffset = [lerp(0) * travel, lerp(2) * travel, lerp(4)];
            if (clip.yawQ) pelvisOffset = qRotate(clip.yawQ, pelvisOffset);
            if (blendIn) {
                const raw = (now - blendIn.start) / blendIn.ms;
                if (raw >= 1) {
                    blendIn = null;
                } else {
                    const t = smoothBlend(raw);
                    drivers = blendDrivers(drivers, blendIn.from, t);
                    if (blendIn.pelvis) {
                        const fromPelvis = blendIn.pelvis;
                        pelvisOffset = pelvisOffset.map((value, i) => fromPelvis[i] * (1 - t) + value * t);
                    }
                }
            }
            lastDrivers = drivers;
            lastPelvisOffset = pelvisOffset;
            // Walk the pawn with the dancer so the camera follows instead of
            // watching the copies leave the pawn behind. Uses the blended offset,
            // so the move ramps in with the cross-fade.
            trackPawn(pelvisOffset);
            const t0 = Date.now();
            computePose(drivers, pelvisOffset);
            stats.poseMs = Date.now() - t0;
            computeOffset();
            applyPose();
            stats.writes++;
            stats.frames = index;
            for (const pair of copies) {
                if (pair.mode !== 'world') continue;
                place(pair);
            }
            pinClothWorld();
            if (settings.diag && stats.writes % 30 === 0) probeExec();
        } else {
            beginEnding(now);
        }
    }
    if (settings.diag && now - lastStatusAt > 2500) {
        lastStatusAt = now;
        probeInput();
        writeStatus();
    }
    if (settings.diag) tickWatch();
    const tickMs = Date.now() - tickStart;
    perf.tickN++;
    perf.tickSum += tickMs;
    if (tickMs > perf.tickMax) perf.tickMax = tickMs;
}

// ---------------------------------------------------------------- status

function writeStatus(phase, extra) {
    const K = UE.KismetSystemLibrary;
    const root = attempt(() => K.GetProjectContentDirectory()) || '';
    if (!root) return;
    const normalized = /[\\/]$/.test(root) ? root : root + '/';
    const absolute = attempt(() => K.ConvertToAbsolutePath(normalized + 'Paks/~mods/' + STATUS_NAME)) || '';
    if (!absolute) return;
    const payload = {
        phase: phase || 'playing',
        mod: 'pbz-shoulai',
        settings: { ...settings },
        settingsInfo,
        clip: clip.id,
        clipIndex: clips.indexOf(clip) + 1,
        clipAlias: clip.alias,
        clipYaw: clip.yaw || 0,
        clipMs,
        clips: clips.length,
        frame: stats.frames,
        frames: clip.frames,
        created: stats.created,
        tick: copies[0] ? attempt(() => copies[0].comp.IsComponentTickEnabled()) : null,
        visibleCopies: copies.filter(pair => attempt(() => pair.comp.IsVisible()) === true).length,
        materials: stats.materials,
        writes: stats.writes,
        poseMs: stats.poseMs,
        writeMs: stats.writeMs,
        writeAvg: stats.writeN ? Number((stats.writeSum / stats.writeN).toFixed(2)) : 0,
        writeMax: stats.writeMax,
        frameMsAvg: stats.frameN ? Number((stats.frameSum / stats.frameN).toFixed(1)) : 0,
        frameMsMax: stats.frameMsMax,
        copies: sourcesReport,
        components: componentsReport,
        meshes: meshInventory(),
        hair: hairReport,
        // Which live garment got the leader swap and whether it could be
        // re-parented onto the pinned dancer (fallback: per-frame world pin).
        cloth: liveCloth.map(item => ({
            name: describe(item.comp),
            leader: item.leaderSwapTarget,
            attached: item.attachedToCopy,
        })),
        hide: hideDiag,
        exec: {
            comp: describe(execComp),
            cls: execComp ? nameOf(attempt(() => execComp.GetClass().GetName())) : '',
            montage: lastMontage,
            active: execActive,
            hidden: hideReport,
            sample: execActive ? poseSample() : null,
            input: { sawE, last: lastEPress },
            now: execNow,
            log: execLog.slice(-40),
        },
        target: enemyScan,
        show: productSnapshot(),
        probe: probeSummary,
        voice: voiceReport,
        days: daysSnapshot(),
        enemyVoice: {
            echoLine: enemyEchoIndex,
            last: enemyVoice
                ? {
                    dir: enemyVoice.dir || '', file: enemyVoice.file || '',
                    echo: enemyVoice.echo !== false, name: enemyVoice.name || '',
                }
                : null,
            talk: enemyTalk ? {
                name: enemyTalk.name, dir: enemyTalk.dir,
                line: enemyTalk.last, lines: enemyTalk.lines,
                played: enemyTalk.played, startAt: enemyTalk.startAt, nextAt: enemyTalk.nextAt,
                hideAt: enemyTalk.hideAt, chance: settings.enemyTalkChance,
                intervalMs: ENEMY_TALK_INTERVAL_MS,
            } : null,
        },
        autoVoice: autoVoiceSnapshot(Date.now()),
        attack: attackSnapshot(Date.now()),
        ranged: rangedSnapshot(Date.now()),
        watch: Object.fromEntries(watchLast),
        gate: gateSnapshot(),
        block: blockSnapshot(),
        widgets: widgetHideReport,
        perf: perfSnapshot(),
        inputProbe,
        bind: bindResult,
        errors,
        at: new Date().toISOString(),
    };
    if (extra) for (const key of Object.keys(extra)) payload[key] = extra[key];
    attempt(() => UE.EasyCsv.SaveStringToFileWithFullPath(JSON.stringify(payload, null, 1), absolute));
}

function perfSnapshot() {
    const out = {
        idleN: perf.idleN,
        idleAvg: perf.idleN ? Number((perf.idleSum / perf.idleN).toFixed(2)) : 0,
        idleMax: perf.idleMax,
        danceN: perf.danceN,
        danceAvg: perf.danceN ? Number((perf.danceSum / perf.danceN).toFixed(2)) : 0,
        danceMax: perf.danceMax,
        tickN: perf.tickN,
        tickAvg: perf.tickN ? Number((perf.tickSum / perf.tickN).toFixed(2)) : 0,
        tickMax: perf.tickMax,
        scanN: perf.scanN,
        scanAvg: perf.scanN ? Number((perf.scanSum / perf.scanN).toFixed(2)) : 0,
        scanMax: perf.scanMax,
        blockN: perf.blockN,
        blockAvg: perf.blockN ? Number((perf.blockSum / perf.blockN).toFixed(2)) : 0,
        blockMax: perf.blockMax,
        windowN: perf.windowN,
        windowAvg: perf.windowN ? Number((perf.windowSum / perf.windowN).toFixed(2)) : 0,
        windowMax: perf.windowMax,
        abilityN: perf.abilityN,
        abilityAvg: perf.abilityN ? Number((perf.abilitySum / perf.abilityN).toFixed(2)) : 0,
        abilityMax: perf.abilityMax,
        inputN: perf.inputN,
        inputAvg: perf.inputN ? Number((perf.inputSum / perf.inputN).toFixed(2)) : 0,
        inputMax: perf.inputMax,
    };
    perf.idleN = 0; perf.idleSum = 0; perf.idleMax = 0;
    perf.danceN = 0; perf.danceSum = 0; perf.danceMax = 0;
    perf.tickN = 0; perf.tickSum = 0; perf.tickMax = 0;
    perf.scanN = 0; perf.scanSum = 0; perf.scanMax = 0;
    perf.blockN = 0; perf.blockSum = 0; perf.blockMax = 0;
    perf.windowN = 0; perf.windowSum = 0; perf.windowMax = 0;
    perf.abilityN = 0; perf.abilitySum = 0; perf.abilityMax = 0;
    perf.inputN = 0; perf.inputSum = 0; perf.inputMax = 0;
    return out;
}

// ---------------------------------------------------------------- execution probe

const EXEC_KEYS = [
    'IsExecuting', 'bIsExecuting', 'Executing', 'bExecuting', 'IsInExecution',
    'IsExecutionPlaying', 'bIsInExecution', 'ExecutionState', 'ExecState',
    'GetIsExecuting', 'GetExecuting', 'IsPlayingExecution', 'GetExecutionState',
    'CurrentTarget', 'ExecutionTarget', 'GetExecutionTarget', 'Target',
    'CurrentVictim', 'Victim', 'bCanExecute',
];

const ANIM_KEYS = [
    'GetCurrentActiveMontage', 'GetActiveMontage', 'GetCurrentMontage',
    'CurrentMontage', 'Montage_GetCurrentSection',
];

let execComp = null;
let animInstance = null;
const execNow = {};
const execPrev = new Map();
const execLog = [];

function findExecComponent() {
    if (execComp) return execComp;
    const cls = attempt(() => UE.PBZExecutionComponent && UE.PBZExecutionComponent.StaticClass());
    if (cls) {
        const found = attempt(() => pawn.K2_GetComponentsByClass(cls));
        if (found && (attempt(() => found.Num()) || 0) > 0) {
            execComp = attempt(() => found.Get(0));
            if (execComp) return execComp;
        }
    }
    const base = attempt(() => UE.ActorComponent.StaticClass());
    const list = base ? attempt(() => pawn.K2_GetComponentsByClass(base)) : null;
    const count = list ? (attempt(() => list.Num()) || 0) : 0;
    for (let i = 0; i < count; i++) {
        const candidate = attempt(() => list.Get(i));
        if (candidate && describe(candidate) === 'Execution Component') {
            execComp = candidate;
            break;
        }
    }
    return execComp;
}

// The native prompt above the enemy is a WidgetComponent owned by the execution
// component. Unregistering anims normally keeps it from spawning at all; this is
// the belt-and-braces pass for weapons whose sets could not be unregistered.
const WIDGET_CHANNELS = ['Execution', 'ExecutionA', 'Counter', 'Special', 'Execute'];
let widgetHideReport = null;

function mapKeys(map) {
    const out = [];
    const keys = attempt(() => map.Keys());
    if (!keys) return out;
    if (Array.isArray(keys)) return keys.slice(0, 20);
    if (typeof keys.Num === 'function') {
        const count = Math.min(attempt(() => keys.Num()) || 0, 20);
        for (let i = 0; i < count; i++) out.push(attempt(() => keys.Get(i)));
        return out;
    }
    if (typeof keys[Symbol.iterator] === 'function') {
        for (const key of keys) {
            out.push(key);
            if (out.length >= 20) break;
        }
    }
    return out;
}

// A visible execution widget is attached to the enemy the game wants executed;
// its owner is the only safe target source when SelectedTarget is empty.
let lastWidgetOwner = null;
function execWidgetOwner(comp) {
    if (!comp) return null;
    const map = attempt(() => comp.ExecutionWidgets);
    if (!map) return null;
    const inspect = widget => {
        if (!widget) return null;
        if (attempt(() => widget.IsVisible()) !== true) return null;
        return attempt(() => widget.GetOwner()) || null;
    };
    for (const channel of WIDGET_CHANNELS) {
        const owner = inspect(attempt(() => map.Get(channel)));
        if (owner) { lastWidgetOwner = { actor: owner, at: Date.now() }; return owner; }
    }
    for (const key of mapKeys(map)) {
        if (WIDGET_CHANNELS.includes(String(key))) continue;
        const owner = inspect(attempt(() => map.Get(key)));
        if (owner) { lastWidgetOwner = { actor: owner, at: Date.now() }; return owner; }
    }
    return null;
}

// Our own hiding turns IsVisible off for up to 200 ms, so fall back to the owner
// seen on the last visible frame instead of losing the target.
function widgetOwnerCandidate() {
    const live = execWidgetOwner(findExecComponent());
    if (live) return validateCandidate({ actor: live });
    if (lastWidgetOwner && Date.now() - lastWidgetOwner.at < 2000) {
        const cached = validateCandidate({ actor: lastWidgetOwner.actor });
        if (cached) return cached;
    }
    return null;
}

function hideExecWidgets(comp) {
    if (!comp) return 0;
    const map = attempt(() => comp.ExecutionWidgets);
    if (!map) return 0;
    const hit = [];
    const hide = (label, widget) => {
        if (!widget) return;
        if (attempt(() => widget.IsVisible()) === false) {
            hit.push(label + ':hidden');
            return;
        }
        attempt(() => widget.SetVisibility(false, true));
        attempt(() => widget.SetHiddenInGame(true, false));
        hit.push(label + ':hid');
    };
    for (const channel of WIDGET_CHANNELS) {
        const widget = attempt(() => map.Get(channel));
        if (widget) hide(channel, widget);
    }
    const keys = mapKeys(map);
    for (const key of keys) {
        const label = String(key);
        if (WIDGET_CHANNELS.includes(label)) continue;
        const widget = attempt(() => map.Get(key));
        if (widget) hide(label, widget);
    }
    widgetHideReport = { num: simple(attempt(() => map.Num())), keys: keys.map(String), hit };
    return hit.length;
}

function simple(value) {
    if (value === null || value === undefined) return null;
    const kind = typeof value;
    if (kind === 'boolean' || kind === 'number' || kind === 'string') return value;
    return describe(value);
}

function readKey(obj, key) {
    const raw = attempt(() => obj[key]);
    if (raw === undefined || raw === null) return undefined;
    if (typeof raw === 'function') return simple(attempt(() => raw.call(obj)));
    return simple(raw);
}

function note(key, value) {
    const text = JSON.stringify(value);
    const prev = execPrev.get(key);
    if (prev === text) return;
    execPrev.set(key, text);
    execNow[key] = value;
    execLog.push({ t: Date.now(), k: key, v: value });
    if (execLog.length > 250) execLog.shift();
}

function probeExec() {
    const comp = findExecComponent();
    if (comp) {
        for (const key of EXEC_KEYS) {
            const value = readProp(comp, key);
            if (value !== undefined) note('exec.' + key, value);
        }
    }
    if (!animInstance) {
        const mesh = attempt(() => pawn.Mesh);
        if (mesh) animInstance = attempt(() => mesh.GetAnimInstance()) || null;
    }
    if (animInstance) {
        for (const key of ANIM_KEYS) {
            const value = readKey(animInstance, key);
            if (value !== undefined) note('anim.' + key, value);
        }
    }
}



// ---------------------------------------------------------------- probe (read-only)

const PROBE_WEAPONS = [
    { path: '/PBZCombatAsset/ActorData/Players/Hun/Weapon/BaiShanFengLeiJian/Weapon_Hun_BaiShanFengLeiJian.Weapon_Hun_BaiShanFengLeiJian', group: 'DualHanded' },
    { path: '/PBZCombatAsset/ActorData/Players/Hun/Weapon/BaiYing/Weapon_Hun_BaiYing.Weapon_Hun_BaiYing', group: 'TwoHanded' },
    { path: '/PBZCombatAsset/ActorData/Players/Hun/Weapon/Long/Weapon_Hun_ChiRen.Weapon_Hun_ChiRen', group: 'TwoHanded' },
    { path: '/PBZCombatAsset/ActorData/Players/Hun/Weapon/ChiZheCanJian/Weapon_Hun_ChiZheCanJian.Weapon_Hun_ChiZheCanJian', group: 'SingleHanded' },
    { path: '/PBZCombatAsset/ActorData/Players/Hun/Weapon/ChiZheCanJian/Weapon_Hun_ChiZheZuiJian.Weapon_Hun_ChiZheZuiJian', group: 'SingleHanded' },
    { path: '/PBZCombatAsset/ActorData/Players/Hun/Weapon/ChaosBlade/Weapon_Hun_CiGuHunDunJian.Weapon_Hun_CiGuHunDunJian', group: 'SingleHanded' },
    { path: '/PBZCombatAsset/ActorData/Players/Hun/Weapon/Double/Weapon_Hun_Double.Weapon_Hun_Double', group: 'DualHanded' },
    { path: '/PBZCombatAsset/ActorData/Players/Hun/Weapon/DualHook/Weapon_Hun_DualHook.Weapon_Hun_DualHook', group: 'DualHanded' },
    { path: '/PBZCombatAsset/ActorData/Players/Hun/Weapon/GuiTouBlade/Weapon_Hun_GuiTouBlade.Weapon_Hun_GuiTouBlade', group: 'TwoHanded' },
    { path: '/PBZCombatAsset/ActorData/Players/Hun/Weapon/HeiMoShang/Weapon_Hun_HeiMoShang.Weapon_Hun_HeiMoShang', group: 'SingleHanded' },
    { path: '/PBZCombatAsset/ActorData/Players/Hun/Weapon/HeiMoShang/Weapon_Hun_HeiMoShang_Prologue.Weapon_Hun_HeiMoShang_Prologue', group: 'SingleHanded' },
    { path: '/PBZCombatAsset/ActorData/Players/Hun/Weapon/Horizontal/Weapon_Hun_Horizontal.Weapon_Hun_Horizontal', group: 'TwoHanded' },
    { path: '/PBZCombatAsset/ActorData/Players/Hun/Weapon/Iron/Weapon_Hun_Iron.Weapon_Hun_Iron', group: 'SingleHanded' },
    { path: '/PBZCombatAsset/ActorData/Players/Hun/Weapon/JadeDualChakram/Weapon_Hun_JadeDual.Weapon_Hun_JadeDual', group: 'DualHanded' },
    { path: '/PBZCombatAsset/ActorData/Players/Hun/Weapon/JadeDualChakram/Weapon_Hun_JadeDual_Evaluation.Weapon_Hun_JadeDual_Evaluation', group: 'DualHanded' },
    { path: '/PBZCombatAsset/ActorData/Players/Hun/Weapon/Jigsaw/Weapon_Hun_Jigsaw.Weapon_Hun_Jigsaw', group: 'TwoHanded' },
    { path: '/PBZCombatAsset/ActorData/Players/Hun/Weapon/Double/Weapon_Hun_JueYing.Weapon_Hun_JueYing', group: 'DualHanded' },
    { path: '/PBZCombatAsset/ActorData/Players/Hun/Weapon/Long/Weapon_Hun_Long.Weapon_Hun_Long', group: 'TwoHanded' },
    { path: '/PBZCombatAsset/ActorData/Players/Hun/Weapon/LuanYing/Weapon_Hun_LuanYing_Evolution.Weapon_Hun_LuanYing_Evolution', group: 'SingleHanded' },
    { path: '/PBZCombatAsset/ActorData/Players/Hun/Weapon/Placeholder/Weapon_Hun_MoQie.Weapon_Hun_MoQie', group: 'TwoHanded' },
    { path: '/PBZCombatAsset/ActorData/Players/Hun/Weapon/PoJun/Weapon_Hun_PoJun.Weapon_Hun_PoJun', group: 'TwoHanded' },
    { path: '/PBZCombatAsset/ActorData/Players/Hun/Weapon/ShuangYue/Weapon_Hun_ShuangYue.Weapon_Hun_ShuangYue', group: 'DualHanded' },
    { path: '/PBZCombatAsset/ActorData/Players/Hun/Weapon/SlitheringSword/Weapon_Hun_SlitheringSword.Weapon_Hun_SlitheringSword', group: 'SingleHanded' },
    { path: '/PBZCombatAsset/ActorData/Players/Hun/Weapon/SnakeDual/Weapon_Hun_SnakeDual.Weapon_Hun_SnakeDual', group: 'DualHanded' },
    { path: '/PBZCombatAsset/ActorData/Players/Hun/Weapon/Tang/Weapon_Hun_Tang.Weapon_Hun_Tang', group: 'SingleHanded' },
    { path: '/PBZCombatAsset/ActorData/Players/Hun/Weapon/Tang/Weapon_Hun_Tang_HorseCartCombat.Weapon_Hun_Tang_HorseCartCombat', group: 'SingleHanded' },
    { path: '/PBZCombatAsset/ActorData/Players/Hun/Weapon/BronzeSword/Weapon_Hun_TianXuanQingTongJian.Weapon_Hun_TianXuanQingTongJian', group: 'SingleHanded' },
    { path: '/PBZCombatAsset/ActorData/Players/Hun/Weapon/WoodenSword/Weapon_Hun_WoodenSword.Weapon_Hun_WoodenSword', group: 'SingleHanded' },
    { path: '/PBZCombatAsset/ActorData/Players/Hun/Weapon/Placeholder/Weapon_Hun_XieHuo.Weapon_Hun_XieHuo', group: 'TwoHanded' },
    { path: '/PBZCombatAsset/ActorData/Players/Hun/Weapon/XieShan/Weapon_Hun_XieShan.Weapon_Hun_XieShan', group: 'DualHanded' },
    { path: '/PBZCombatAsset/ActorData/Players/Hun/Weapon/YanYueDao/Weapon_Hun_YanYueDao.Weapon_Hun_YanYueDao', group: 'TwoHanded' },
    { path: '/PBZCombatAsset/ActorData/Players/Hun/Weapon/WoodenSword/Weapon_Hun_Young_WoodenSword.Weapon_Hun_Young_WoodenSword', group: 'SingleHanded' },
    { path: '/PBZCombatAsset/ActorData/Players/Hun/Weapon/YuuBlade/Weapon_Hun_YuuBlade.Weapon_Hun_YuuBlade', group: 'DualHanded' },
    { path: '/PBZCombatAsset/ActorData/Players/Hun/Weapon/ZhanMaBlade/Weapon_Hun_ZhanMaBlade.Weapon_Hun_ZhanMaBlade', group: 'TwoHanded' },
    { path: '/PBZCombatAsset/ActorData/Players/Hun/Weapon/Placeholder/Weapon_Hun_ZhuGuangBaoQi.Weapon_Hun_ZhuGuangBaoQi', group: 'SingleHanded' },
    { path: '/PBZCombatAsset/ActorData/Players/Hun/Weapon/ZiMingJian/Weapon_Hun_ZiMingJian.Weapon_Hun_ZiMingJian', group: 'SingleHanded' },
];

const AUTO_PROBE = false;
const PROBE_MAX_TIMELINES = 64;
const PROBE_MAX_ACTIONS_PER_ABILITY = 3000;
const PROBE_MAX_ACTIONS_TOTAL = 24000;
const PROBE_CHANNELS = ['Execution', 'Execute', 'Simple', 'SimpleExecution', 'Boss',
    'BossExecution', 'Special', 'Counter', 'ExecutionA'];

let ascComp = null;
let probeRunning = false;
let probeQueued = false;
let probeDone = false;
let probeSummary = null;
let startedAt = 0;
let keyF8 = null;
let f8Prev = false;

function probeAbsolutePath() {
    const K = UE.KismetSystemLibrary;
    const root = attempt(() => K.GetProjectContentDirectory()) || '';
    if (!root) return '';
    const normalized = /[\\/]$/.test(root) ? root : root + '/';
    return attempt(() => K.ConvertToAbsolutePath(normalized + 'Paks/~mods/' + PROBE_NAME)) || '';
}

function saveProbe(payload) {
    const absolute = probeAbsolutePath();
    if (!absolute) return false;
    return attempt(() => {
        UE.EasyCsv.SaveStringToFileWithFullPath(JSON.stringify(payload, null, 1), absolute);
        return true;
    }) === true;
}

function pathOf(obj) {
    if (!obj) return '';
    return attempt(() => String(UE.KismetSystemLibrary.GetPathName(obj))) || describe(obj);
}

function tagName(tag) {
    if (!tag) return '';
    const name = attempt(() => tag.TagName);
    return name === undefined || name === null ? '' : String(name);
}

function tagsOf(container) {
    const out = [];
    if (!container) return out;
    const list = attempt(() => container.GameplayTags) || container;
    if (!list || typeof list.Num !== 'function') return out;
    const count = attempt(() => list.Num()) || 0;
    for (let i = 0; i < count; i++) {
        const name = tagName(attempt(() => list.Get(i)));
        if (name) out.push(name);
    }
    return out;
}

function shortClass(obj) {
    if (!obj) return '';
    const cls = attempt(() => obj.GetClass());
    return cls ? (nameOf(attempt(() => cls.GetName())) || pathOf(cls)) : '';
}

function valueOfProp(raw) {
    if (raw === undefined || raw === null) return undefined;
    const kind = typeof raw;
    if (kind === 'string' || kind === 'number' || kind === 'boolean') return raw;
    if (kind !== 'object') return undefined;
    // Only read GameplayTag.TagName. Never pass arbitrary struct/delegate wrappers
    // to reflection helpers: a non-UObject pointer there crashes the game.
    const tag = attempt(() => raw.TagName);
    if (tag !== undefined && tag !== null && tag !== '') return String(tag);
    return undefined;
}

function propsAndValues(obj, limit) {
    const out = {};
    for (const name of propsOf(obj, limit)) {
        if (/Event|Delegate|Frame/i.test(name)) continue;
        const value = valueOfProp(attempt(() => obj[name]));
        if (value !== undefined) out[name] = value;
    }
    return out;
}

function propsOf(obj, limit) {
    const out = [];
    if (!obj) return out;
    const seen = new Set();
    let proto = attempt(() => Object.getPrototypeOf(obj));
    for (let depth = 0; proto && depth < 4 && out.length < limit; depth++) {
        let names = [];
        try { names = Object.getOwnPropertyNames(proto); } catch (_) { names = []; }
        for (const name of names) {
            if (seen.has(name) || name === 'constructor') continue;
            seen.add(name);
            let desc = null;
            try { desc = Object.getOwnPropertyDescriptor(proto, name); } catch (_) { desc = null; }
            if (desc && (typeof desc.get === 'function' || typeof desc.set === 'function')) out.push(name);
            if (out.length >= limit) return out;
        }
        proto = attempt(() => Object.getPrototypeOf(proto));
    }
    return out;
}

function findAsc() {
    if (!pawn) return null;
    const direct = readProp(pawn, 'AbilitySystemComponent') || attempt(() => pawn.AbilitySystemComponent);
    if (direct) { ascComp = direct; return ascComp; }
    if (typeof pawn.GetAbilitySystemComponent === 'function') {
        const viaFn = attempt(() => pawn.GetAbilitySystemComponent());
        if (viaFn) { ascComp = viaFn; return ascComp; }
    }
    for (const comp of componentsOf(pawn)) {
        if (/AbilitySystem/i.test(describe(comp))) { ascComp = comp; break; }
    }
    return ascComp;
}

function abilitySpecs(asc) {
    const container = attempt(() => asc.ActivatableAbilities);
    const items = container ? attempt(() => container.Items) : null;
    if (!items || typeof items.Num !== 'function') return [];
    const count = Math.min(attempt(() => items.Num()) || 0, 600);
    const out = [];
    for (let i = 0; i < count; i++) {
        const spec = attempt(() => items.Get(i));
        if (spec) out.push(spec);
    }
    return out;
}

function executionActionInfo(action, clsName) {
    const out = { cls: clsName, path: pathOf(action) };
    for (const key of ['ExecutionEnabled', 'ExecutionStartTimeOffset', 'FrightenDelay',
        'EnableExecutionDelay', 'HasCamera', 'HasHighlight', 'CameraDistanceMul']) {
        const value = readProp(action, key);
        if (value !== undefined) out[key] = simple(value);
    }
    for (const key of ['ExecutionInput', 'ExecutionAbility', 'ExecutedAbility', 'TargetGE']) {
        const value = readProp(action, key);
        if (value !== undefined && value !== null) out[key] = pathOf(value);
    }
    for (const key of ['ExecutionType', 'ExecutionEvent', 'ExecutionDurationTag', 'TargetingHandlerTag']) {
        const value = readProp(action, key);
        if (value !== undefined && value !== null) out[key] = tagName(value);
    }
    return out;
}

function legoInfo(ability, budget) {
    const timelines = attempt(() => ability.Timelines);
    if (!timelines || typeof timelines.Num !== 'function') return null;
    const count = attempt(() => timelines.Num()) || 0;
    const report = { timelines: count, actions: 0, executionActions: [] };
    let scanned = 0;
    for (let t = 0; t < count && t < PROBE_MAX_TIMELINES; t++) {
        const timeline = attempt(() => timelines.Get(t));
        if (!timeline) continue;
        const events = attempt(() => timeline.Actions);
        const size = events && typeof events.Num === 'function' ? (attempt(() => events.Num()) || 0) : 0;
        report.actions += size;
        for (let i = 0; i < size; i++) {
            if (scanned >= PROBE_MAX_ACTIONS_PER_ABILITY || budget.used >= PROBE_MAX_ACTIONS_TOTAL) {
                report.truncated = true;
                return report;
            }
            scanned++;
            budget.used++;
            const event = attempt(() => events.Get(i));
            const action = event ? attempt(() => event.Action) : null;
            if (!action) continue;
            const clsName = shortClass(action);
            if (!/Execution/i.test(clsName)) continue;
            report.executionActions.push(executionActionInfo(action, clsName));
        }
    }
    return report;
}

function passiveInfo(ability) {
    const container = attempt(() => ability.AttackerDisableSimpleExecutionTags);
    if (!container) return null;
    return {
        cls: shortClass(ability),
        owner: describe(ability),
        disableTags: tagsOf(container),
        thresholdBonus: simple(readProp(ability, 'NonBreakExecutionHealthThresoldBonus')),
        xueWeak: simple(readProp(ability, 'XueDiZiWeakExecutionThreshold')),
        xueLow: simple(readProp(ability, 'XueDiZiLowHealthExecutionThreshold')),
        shachiHealth: simple(readProp(ability, 'ShachiWeaponBreakExecutionHealthThreshold')),
        shachiWindow: simple(readProp(ability, 'ShachiWeaponBreakExecutionWindowDuration')),
        shachiWidget: simple(readProp(ability, 'ShachiWeaponBreakExecutionWidgetDuration')),
        canWeakEffect: pathOf(attempt(() => ability.CanWeakExecuteEffect)),
        canLowEffect: pathOf(attempt(() => ability.CanLowHealthExecuteEffect)),
    };
}

function weaponInfo(spec) {
    const asset = attempt(() => UE.Object.Load(spec.path));
    if (!asset || attempt(() => UE.KismetSystemLibrary.IsValid(asset)) !== true) {
        return { path: spec.path, group: spec.group, error: 'load failed' };
    }
    const entries = attempt(() => asset.ExecutionAnims);
    if (!entries || typeof entries.Num !== 'function') {
        return { path: spec.path, group: spec.group, error: 'no ExecutionAnims' };
    }
    const count = attempt(() => entries.Num()) || 0;
    const rows = [];
    for (let i = 0; i < count; i++) {
        const entry = attempt(() => entries.Get(i));
        if (!entry) { rows.push({ error: 'empty entry' }); continue; }
        rows.push({
            channel: String(attempt(() => entry.Channel) || ''),
            execType: tagName(attempt(() => entry.ExecutionType)),
            ability: pathOf(attempt(() => entry.ExecutionAbility)),
            executedAbility: pathOf(attempt(() => entry.ExecutedAbility)),
            executorRequired: tagsOf(attempt(() => entry.ExecutorRequiredTags)),
            executorIgnored: tagsOf(attempt(() => entry.ExecutorIgnoredTags)),
            targetRequired: tagsOf(attempt(() => entry.TargetRequiredTags)),
            targetIgnored: tagsOf(attempt(() => entry.TargetIgnoredTags)),
            needsNav: simple(readProp(entry, 'bRequiresNavigation')),
            needsWeapon: simple(readProp(entry, 'bRequiresEquippedWeapon')),
            continuous: tagName(attempt(() => entry.ContinuousExecutionTargetingType)),
        });
    }
    return { path: spec.path, group: spec.group, count, rows };
}

function healthInfo(actor) {
    const out = { hasAttributeSetBase: false };
    const attr = attempt(() => actor.AttributeSetBase);
    if (!attr) return out;
    out.hasAttributeSetBase = true;
    const hp = attempt(() => attr.Health);
    if (hp) {
        out.current = simple(attempt(() => hp.CurrentValue));
        out.base = simple(attempt(() => hp.BaseValue));
        if (typeof out.current === 'number' && typeof out.base === 'number' && out.base > 0) {
            out.ratio = Math.round((out.current / out.base) * 1000) / 1000;
        }
    }
    return out;
}

function execComponentInfo() {
    const comp = findExecComponent();
    if (!comp) return { error: 'not found' };
    const out = {
        name: describe(comp),
        cls: shortClass(comp),
        props: propsOf(comp, 80),
        methods: methodNames(comp, 80),
        bSkipLegacyAnimSet: simple(readProp(comp, 'bSkipLegacyAnimSet')),
        navigationMaxDist: simple(readProp(comp, 'NavigationProjectionMaxDistSq2D')),
    };
    const keep = attempt(() => comp.KeepAliveClasses);
    if (keep && typeof keep.Num === 'function') {
        out.keepAliveClasses = [];
        const count = Math.min(attempt(() => keep.Num()) || 0, 60);
        for (let i = 0; i < count; i++) out.keepAliveClasses.push(pathOf(attempt(() => keep.Get(i))));
    }
    const weapons = attempt(() => comp.WeaponsComponent);
    if (weapons) {
        out.weapons = { name: describe(weapons), cls: shortClass(weapons), props: propsOf(weapons, 60) };
        for (const key of ['ActorConfig', 'GlobalConfig', 'AbilitySystem', 'AbilityInput', 'Mesh']) {
            const value = readProp(weapons, key);
            if (value) out.weapons[key] = pathOf(value);
        }
    }
    for (const key of ['ExecutionWidgets', 'LastAnimData', 'TargetPoints', 'SelectedTarget', 'OverrideTargetPoint']) {
        const value = attempt(() => comp[key]);
        if (value && typeof value.Num === 'function') out[key + '.num'] = simple(attempt(() => value.Num()));
    }
    return out;
}

function configInfo(path) {
    const out = { path, ok: false };
    if (!path) return out;
    const asset = attempt(() => UE.Object.Load(path));
    if (!asset) { out.error = 'load failed'; return out; }
    out.ok = true;
    out.props = propsOf(asset, 90);
    out.values = propsAndValues(asset, 60);
    out.tags = {};
    for (const field of ['ExecutorIgnoredTags', 'ExecutorRequiredTags', 'TargetIgnoredTags',
        'TargetRequiredTags', 'TargetWidgetHiddenTags', 'ExecutorBlockedTags']) {
        const names = tagsOf(attempt(() => asset[field]));
        if (names.length) out.tags[field] = names;
    }
    return out;
}

function channelsInfo() {
    const out = {};
    const comp = findExecComponent();
    if (!comp) { out.error = 'no component'; return out; }
    if (typeof comp.GetResolvedExecutionType !== 'function') {
        out.error = 'no GetResolvedExecutionType';
        return out;
    }
    for (const channel of PROBE_CHANNELS) {
        const tag = attempt(() => comp.GetResolvedExecutionType(channel));
        const name = tagName(tag);
        out[channel] = name || '(empty)';
        if (name && typeof comp.HasExecutionType === 'function') {
            out[channel + '.has'] = simple(attempt(() => comp.HasExecutionType(tag)));
        }
    }
    return out;
}

function targetInfo() {
    const found = findEnemyTarget();
    const actor = found.actor;
    if (!actor) return { found: false, report: found.report };
    const state = enemyState(actor);
    const out = {
        found: true,
        name: describe(actor),
        cls: shortClass(actor),
        dist: actorDistance(actor),
        health: healthInfo(actor),
        seen: state,
        via: found.report.via,
        near: found.report.scan ? (found.report.scan.near || []) : [],
    };
    for (const comp of componentsOf(actor)) {
        const tag = describe(comp);
        if (/death/i.test(tag)) {
            out.deathComponent = {
                name: tag,
                props: propsOf(comp, 60),
                values: propsAndValues(comp, 40),
                methods: methodNames(comp, 60),
            };
            continue;
        }
        if (/attribute/i.test(tag)) {
            out.attributeComponent = { name: tag, props: propsOf(comp, 40) };
        }
    }
    return out;
}

function performInfo(asc) {
    const out = [];
    for (const spec of abilitySpecs(asc)) {
        const ability = attempt(() => spec.Ability);
        if (!ability) continue;
        const cls = shortClass(ability);
        if (!/Execution|SpecialAttack|Shachi|Perform/i.test(cls)) continue;
        const entry = {
            cls,
            level: simple(readProp(spec, 'Level')),
            active: simple(readProp(spec, 'ActiveCount')),
            tags: tagsOf(attempt(() => spec.DynamicAbilityTags)),
            props: propsAndValues(ability, 70),
        };
        const abilityTags = {};
        for (const field of ['ActivationBlockedTags', 'ActivationRequiredTags', 'ActivationOwnedTags',
            'BlockAbilitiesWithTag', 'CancelAbilitiesWithTag', 'SourceBlockedTags']) {
            const names = tagsOf(attempt(() => ability[field]));
            if (names.length) abilityTags[field] = names;
        }
        entry.abilityTags = abilityTags;
        const nonRep = attempt(() => spec.NonReplicatedInstances);
        const rep = attempt(() => spec.ReplicatedInstances);
        entry.instances = {
            nonReplicated: nonRep && typeof nonRep.Num === 'function' ? simple(attempt(() => nonRep.Num())) : null,
            replicated: rep && typeof rep.Num === 'function' ? simple(attempt(() => rep.Num())) : null,
        };
        const sample = nonRep && typeof nonRep.Num === 'function' && (attempt(() => nonRep.Num()) || 0) > 0
            ? attempt(() => nonRep.Get(0)) : null;
        if (sample) {
            entry.instanceProps = propsAndValues(sample, 60);
            const timelines = attempt(() => sample.Timelines);
            entry.instanceTimelines = timelines && typeof timelines.Num === 'function'
                ? simple(attempt(() => timelines.Num())) : null;
        }
        out.push(entry);
    }
    return out;
}

// ---------------------------------------------------------------- product: dance execution
// While armed, native execution anim sets stay unregistered. The game's ExecutionComponent
// SelectedTarget is the executable ground truth; E near that enemy starts the dance, the
// enemy is held frozen, and a native GE_Kill finishes it when the clip ends.
const DANCE_RANGE_CM = 400;
// The L action is its own move and reaches farther than the melee execution: a
// boss up to 10 m away still answers it, and stays where it stands. The panel's
// 触发距离 row overrides it; the constant stays as the fallback for a bad value.
const ACTION_RANGE_CM = 1000;
function actionRangeCm() {
    const value = Number(settings.actionRangeCm);
    return Number.isFinite(value) && value > 0 ? value : ACTION_RANGE_CM;
}
// Guard against a missing end signal, not a length limit: one take runs 439
// frames (~14.6 s), so the cutoff sits above it.
const DANCE_MAX_MS = 16000;
let armed = true;
let showState = 'idle';
let danceTarget = null;
let danceStartedAt = 0;
let danceHealth0 = null;
let danceWatchAt = 0;
let lastCandidate = null;
let candidateTick = 0;
let idleScanAt = 0;
let idleTickAt = 0;
let activeScanAt = 0;
let lastLockScanAt = 0;
let danceScanAt = 0;
let danceAudioAt = 0;
let widgetAt = 0;
const perf = {
    idleN: 0, idleSum: 0, idleMax: 0,
    danceN: 0, danceSum: 0, danceMax: 0,
    tickN: 0, tickSum: 0, tickMax: 0,
    scanN: 0, scanSum: 0, scanMax: 0,
    blockN: 0, blockSum: 0, blockMax: 0,
    windowN: 0, windowSum: 0, windowMax: 0,
    abilityN: 0, abilitySum: 0, abilityMax: 0,
    inputN: 0, inputSum: 0, inputMax: 0,
};

function timed(key, fn) {
    const t = Date.now();
    try {
        return fn();
    } finally {
        const ms = Date.now() - t;
        perf[key + 'N']++;
        perf[key + 'Sum'] += ms;
        if (ms > perf[key + 'Max']) perf[key + 'Max'] = ms;
    }
}
let blockSets = null;
let blockActive = false;
let lastBlockAt = 0;
let lastBlockCount = 0;
let lastKill = null;
let nativeLeaks = 0;
let allowUntil = 0;
let promptWidget = null;
const PROMPT_TEXT = '【E】寿来 · 处决之舞';
let promptText = '';
let promptShown = false;
let subtitleLead = null;
let subtitleBody = null;
// The player's own line while the partner is also talking: the same pair, moved
// to the left edge so the two speakers never share one column.
let subtitleLeftLead = null;
let subtitleLeftBody = null;
let subtitleLeftShown = false;
// Once both speakers have shared the screen in one L dance, the protagonist's
// pair stays at the left edge until that dance ends: snapping back down when a
// partner line finishes read as the subtitle jumping around mid-show.
let subtitleLeftHold = false;
let subtitleShown = false;
let subtitleLeadText = '';
let subtitleBodyText = '';
// While a partner line owns the bottom pair, the player's own chant moves to the
// left column; the bottom pair returns to 魂/寿来 once the line is over.
let enemyCaptionUntil = 0;
// What was actually installed: canvas vs viewport slot, the anchors/margins
// used, the measured widget size and the font asset. Reported in status so a
// wrong screen position or an invisible pair can be diagnosed without a
// screenshot.
let subtitleLayout = null;
let subtitleFontName = '';
// The subtitle pair sits near the bottom of the frame: the speaker's name on its
// own line, a fixed small gap, then the spoken line. Row tops are frame
// fractions measured against the game's own subtitles in a 2560x1440 capture:
// the native speaker name starts at ~80%, its body at ~84%. The name used to sit
// at 78% (2% high); the body was already aligned.
const SUBTITLE_NAME_TOP_PCT = 0.80;
const SUBTITLE_BODY_TOP_PCT = 0.84;
const SUBTITLE_ROW_HEIGHT_PCT = 0.04;
const SUBTITLE_NAME_SIZE = 18;
const SUBTITLE_BODY_SIZE = 22;
// The left column (player answering while the enemy line also runs) is a touch
// smaller than the bottom pair and anchored 6% in, vertically around mid-frame.
const SUBTITLE_LEFT_X_PCT = 0.06;
const SUBTITLE_LEFT_NAME_TOP_PCT = 0.47;
const SUBTITLE_LEFT_BODY_TOP_PCT = 0.51;
const SUBTITLE_LEFT_NAME_SIZE = 16;
const SUBTITLE_LEFT_BODY_SIZE = 20;
const SUBTITLE_LEAD = '魂';
// Two different chants: the protagonist calls 寿来, the enemy answers 寿回.
const SUBTITLE_BODY = '寿来！！寿来！！';
const ENEMY_ECHO_BODY = '寿回！！寿回！！';
// Fallback only: the speaker is the enemy's own name from the xlsx name table.
const ENEMY_SPEAKER = '敌人';
// The enemy's line borrows one chant slot; short enough to fit between takes and
// long enough to read as a taunt.
const ENEMY_LINE = 9;
let lastCanExec = null;
let lastExecActive = 0;
let execSpecCache = [];
let execSpecsAt = 0;
let abilityBlock = null;
let blockInputAt = 0;
const learnedExecIds = new Set();

let gateCanPerform = null;
let gateRefMode = 'none';
let gateKeyF9 = null, gateKeyF10 = null, gateKeyF6 = null, gateKeyF2 = null, gateKeyF7 = null, gateKeyF11 = null, gateKeyF3 = null, gateKeyL = null;
let gateF9Prev = false, gateF10Prev = false, gateF6Prev = false, gateF2Prev = false, gateF7Prev = false, gateF11Prev = false, gateF3Prev = false, gateLPrev = false;
let actionKeyResult = '';
// Last F2 edge: when a press does nothing the status file must say whether the
// key was even seen, whether Alt was stuck and which show state swallowed it.
const f2Diag = { at: 0, down: false, alt: false, state: '', result: '' };

// ------------------------------------------------ player-side attack (寿来攻击)
const ATTACK_TICK_MS = 500;
const ATTACK_CLIP_IDS = ['c2', 'c4', 'c5'];
const ATTACK_RETRIGGER_MS = 800;
// Below the game's low-health execution threshold the bar stops accepting
// ordinary damage; two zero-drop DoT ticks under this ratio hand the kill over.
const ATTACK_FLOOR_RATIO = 0.55;
// The mod-owned ranged attack reaches across the arena; the melee fallback keeps
// the old 4 m dance range.
const RANGED_TARGET_CM = 3000;
// Without a lock, an enemy inside this distance is left to the native melee
// swing: the mod commits the dance only when the press would otherwise be a
// ranged shot.
const RANGED_MELEE_YIELD_CM = 350;
// Movement cancels an attack dance at any time: WASD covers the keyboard, and the
// pawn's velocity covers the stick and any other locomotion source (arrow keys
// are deliberately left out: they are camera keys here and must not cancel).
const RANGED_MOVE_KEYS = ['W', 'A', 'S', 'D'];
let showKind = 'exec';        // 'exec' (E dance), 'attack' (legacy hit trigger) or 'action' (L)
let attackInfo = null;
// The independent L action: it only owns its own clip, the player's invulnerability
// (plus the configured tail) and the delayed co-dance. Nothing native is replaced.
let actionInfo = null;
let invulnUntil = 0;
let attackCooldownUntil = 0;
let attackScanAt = 0;
let lastSwingAt = 0;
// Set for the one startShow call that follows an LMB ranged trigger. The mod now
// owns that damage, so the dance starts on the press instead of waiting for the
// target's health drop.
let pendingRangedStart = false;
let pendingRangedVia = '';
const swingPrev = new Map();
const hitPrev = new Map();

// The attack reuses the dance takes; the short pool keeps combat pacing. A
// dedicated attack clip can be added later and selected here by id.
function pickAttackClip() {
    if (HARNESS) return clips.filter(item => item.id === DEV_CLIP_ID)[0] || clips[0];
    const pool = settings.attackClip === 'short'
        ? clips.filter(item => ATTACK_CLIP_IDS.indexOf(item.id) >= 0)
        : clips;
    const list = pool.length ? pool : clips;
    const fresh = list.filter(item => item.id !== lastClipId);
    const pick = fresh.length ? fresh : list;
    return pick[Math.floor(Math.random() * pick.length)];
}

// Travel tier of one take, from the hip track baked at load time. The threshold
// gaps are wide (max is 32 / 217 / 835 cm), so a re-bake cannot silently move a
// take into another tier without crossing a whole band.
const TRAVEL_TIER_MAX_CM = [50, 300];
function clipTravelTier(item) {
    const cm = Number(item.maxTravel) || 0;
    if (cm <= TRAVEL_TIER_MAX_CM[0]) return 1;
    if (cm <= TRAVEL_TIER_MAX_CM[1]) return 2;
    return 3;
}

// One dial now: 短 = tier 1 only, 中 = tier 1+2, 长 = everything.
function actionClipPool() {
    const tier = settings.actionClip === 'short' ? 1 : (settings.actionClip === 'long' ? 3 : 2);
    const pool = clips.filter(item => clipTravelTier(item) <= tier);
    return pool.length ? pool : clips;
}

// The L action plays the pool in the panel's chosen order: 顺序 walks every
// take so a glitch can be tied to the segment named in the label, 随机 draws
// afresh without repeating the previous take.
let actionSeq = 0;
let lastActionClip = '';
function pickActionClip() {
    if (HARNESS) return clips.filter(item => item.id === DEV_CLIP_ID)[0] || clips[0];
    const list = actionClipPool();
    let pick;
    if (settings.actionOrder === 'random' && list.length > 1) {
        pick = list[Math.floor(Math.random() * list.length)];
        if (pick && pick.id === lastActionClip) {
            const at = list.indexOf(pick);
            pick = list[(at + 1) % list.length];
        }
    } else {
        pick = list[actionSeq % list.length];
        actionSeq = (actionSeq + 1) % list.length;
    }
    if (pick) lastActionClip = pick.id;
    return pick;
}

function gateSelectedCount() {
    const comp = findExecComponent();
    if (!comp) return null;
    const map = attempt(() => comp.SelectedTarget);
    if (!map || typeof map.Num !== 'function') return null;
    return simple(attempt(() => map.Num()));
}

function gateTagOfRef(ref) {
    const direct = attempt(() => ref.TagName);
    if (direct) return String(direct);
    let out = null;
    if (typeof $unref === 'function') out = attempt(() => $unref(ref));
    else if (puerts && typeof puerts.$unref === 'function') out = attempt(() => puerts.$unref(ref));
    const name = out ? attempt(() => out.TagName) : null;
    if (name) return String(name);
    const value = attempt(() => ref.value);
    const inner = value ? attempt(() => value.TagName) : null;
    return inner ? String(inner) : '';
}

function gateCanPerformNow() {
    const comp = findExecComponent();
    if (!comp || typeof comp.CanPerformExecution !== 'function') return { error: 'no fn' };
    let ref = null;
    try {
        const holder = new UE.GameplayTag();
        if (typeof $ref === 'function') { ref = $ref(holder); gateRefMode = 'global'; }
        else if (puerts && typeof puerts.$ref === 'function') { ref = puerts.$ref(holder); gateRefMode = 'module'; }
    } catch (error) {
        return { error: 'ref: ' + String(error && error.message || error).slice(0, 120) };
    }
    if (!ref) return { error: 'no $ref' };
    const call = tryValue(() => comp.CanPerformExecution('Execution', ref));
    const out = { ok: call.ok, err: call.error || '' };
    if (call.ok) {
        out.can = call.value === true;
        out.tag = gateTagOfRef(ref);
    }
    return out;
}

function entriesToArray(entries) {
    const out = [];
    if (!entries || typeof entries.Num !== 'function') return out;
    const count = attempt(() => entries.Num()) || 0;
    for (let i = 0; i < count; i++) {
        const item = attempt(() => entries.Get(i));
        if (item) out.push(item);
    }
    return out;
}

function loadBlockSets() {
    const out = { weapons: [], actor: null };
    for (const spec of PROBE_WEAPONS) {
        const asset = attempt(() => UE.Object.Load(spec.path));
        if (!asset) continue;
        const list = entriesToArray(attempt(() => asset.ExecutionAnims));
        if (!list.length) continue;
        out.weapons.push({ asset, key: spec.path.split('/').pop() });
    }
    const comp = findExecComponent();
    const cfgPath = comp ? pathOf(attempt(() => comp.ActorConfig)) : '';
    const cfg = cfgPath ? attempt(() => UE.Object.Load(cfgPath)) : null;
    if (cfg) {
        const sets = [];
        for (const pair of [['ExecutorExecutionAnims', 0], ['TargetExecutionAnims', 1]]) {
            const list = entriesToArray(attempt(() => cfg[pair[0]]));
            if (list.length) sets.push({ role: pair[1], count: list.length });
        }
        if (sets.length) out.actor = { asset: cfg, path: cfgPath, sets };
    }
    return out;
}

function applyBlock() {
    if (allowUntil > Date.now()) return 0;
    const comp = findExecComponent();
    if (!comp || typeof comp.UnregisterExecutionAnims !== 'function') return 0;
    if (!blockSets) blockSets = loadBlockSets();
    let ok = 0;
    for (const item of blockSets.weapons) {
        if (tryValue(() => comp.UnregisterExecutionAnims(item.asset)).ok) ok++;
    }
    if (blockSets.actor) {
        if (tryValue(() => comp.UnregisterExecutionAnims(blockSets.actor.asset)).ok) ok++;
    }
    lastBlockAt = Date.now();
    lastBlockCount = ok;
    blockActive = ok > 0;
    return ok;
}

function registerAll() {
    const comp = findExecComponent();
    const out = { weapons: [], actor: [] };
    if (!comp || typeof comp.RegisterExecutionAnims !== 'function') { out.error = 'no fn'; return out; }
    for (const spec of PROBE_WEAPONS) {
        const asset = attempt(() => UE.Object.Load(spec.path));
        if (!asset) continue;
        const list = entriesToArray(attempt(() => asset.ExecutionAnims));
        if (!list.length) continue;
        const call = tryValue(() => comp.RegisterExecutionAnims(asset, list, 0));
        out.weapons.push({ key: spec.path.split('/').pop(), n: list.length, ok: call.ok, err: call.error || '' });
    }
    const cfgPath = pathOf(attempt(() => comp.ActorConfig));
    const cfg = cfgPath ? attempt(() => UE.Object.Load(cfgPath)) : null;
    if (cfg) {
        for (const pair of [['ExecutorExecutionAnims', 0], ['TargetExecutionAnims', 1]]) {
            const list = entriesToArray(attempt(() => cfg[pair[0]]));
            if (!list.length) continue;
            const call = tryValue(() => comp.RegisterExecutionAnims(cfg, list, pair[1]));
            out.actor.push({ role: pair[1], n: list.length, ok: call.ok, err: call.error || '' });
        }
    }
    return out;
}

// Per-enemy execution data (the yellow "GEx" executions) is resolved from the
// target's own config when E is pressed, so the weapon/player-wide block never
// covered it. Unregister that config for as long as it is our offer target.
let enemyBlockInfo = null;
let enemyBlockAt = 0;
let enemyBlockActor = null;
const enemyCfgCache = new Map();

function executionActorConfigOf(actor) {
    if (!actor) return null;
    const key = describe(actor);
    if (enemyCfgCache.has(key)) return enemyCfgCache.get(key);
    let cfg = attempt(() => actor.ActorConfig) || null;
    if (!cfg) {
        const getter = attempt(() => actor.GetExecutionActorConfig);
        if (typeof getter === 'function') cfg = attempt(() => actor.GetExecutionActorConfig()) || null;
    }
    if (!cfg) {
        for (const comp of componentsOf(actor)) {
            if (!/Execution/i.test(describe(comp))) continue;
            cfg = attempt(() => comp.ActorConfig) || null;
            if (cfg) break;
        }
    }
    if (enemyCfgCache.size > 24) enemyCfgCache.delete(enemyCfgCache.keys().next().value);
    enemyCfgCache.set(key, cfg);
    return cfg;
}

// Per-actor throttle: a nearby sweep and the offer path can both target the same
// enemy in one tick range, and the elite path re-registers its anim set when it
// becomes executable, so one shared "last actor" gate let the re-registration win.
const enemyBlockAtMap = new Map();
function blockEnemyExec(actor, now, force) {
    if (!actor) return;
    const key = describe(actor);
    const last = enemyBlockAtMap.get(key) || 0;
    if (!force && now - last < 1000) return;
    if (enemyBlockAtMap.size > 32) enemyBlockAtMap.delete(enemyBlockAtMap.keys().next().value);
    enemyBlockAtMap.set(key, now);
    enemyBlockActor = actor;
    enemyBlockAt = now;
    const comp = findExecComponent();
    if (!comp || typeof comp.UnregisterExecutionAnims !== 'function') { enemyBlockInfo = { err: 'no fn' }; return; }
    const cfg = executionActorConfigOf(actor);
    if (!cfg) { enemyBlockInfo = { err: 'no cfg', target: describe(actor) }; return; }
    let call = tryValue(() => comp.UnregisterExecutionAnims(cfg));
    const path = pathOf(cfg);
    if (!call.ok && path) {
        const asset = attempt(() => UE.Object.Load(path));
        if (asset) call = tryValue(() => comp.UnregisterExecutionAnims(asset));
    }
    enemyBlockInfo = { target: describe(actor), path, ok: call.ok, err: call.error || '' };
}

// In block mode the elite ("GEx") data is re-registered by the enemy itself the
// moment it becomes executable, so waiting for our own offer to notice it leaves a
// window where E still starts the native execution. Keep every character within
// reach unregistered on a short cycle; the scan that finds them is the same one
// the low-HP fallback already pays for, just reused.
let nearbyTargets = [];
let nearbyScanAt = 0;
let nearbyBlockAt = 0;
function refreshNearbyExecTargets() {
    const scan = scanEnemyPawns();
    const list = (scan.candidates || [])
        .filter(item => item.actor && item.dist <= DANCE_RANGE_CM)
        .sort((a, b) => a.dist - b.dist)
        .slice(0, 3);
    nearbyTargets = list;
}
function guardNearbyExecTargets(now) {
    if (!nearbyTargets.length) return;
    if (now - nearbyBlockAt < 600) return;
    nearbyBlockAt = now;
    for (const item of nearbyTargets) blockEnemyExec(item.actor, now, true);
}

// ---------------------------------------------------------------- native text style
// The game draws its HUD with CommonUI text styles. Copying a style's
// FSlateFontInfo and colours is what makes the overlay match the native look:
// same typeface, outline and drop shadow, no guessed font asset names. Each
// slot falls back to the regular style, then to the built-in font.
const NATIVE_STYLE_PATHS = {
    prompt: [
        '/Game/PBZContent/UI/Foundation/Text/TextStyle_input.Default__TextStyle_input_C',
        '/Game/PBZContent/UI/Foundation/Text/TextStyle_Regular.Default__TextStyle_Regular_C',
    ],
    subtitle: [
        '/Game/PBZContent/UI/Foundation/Text/Textstyle_dialogue.Default__Textstyle_dialogue_C',
        '/Game/PBZContent/UI/Foundation/Text/Textstyle_narrative.Default__Textstyle_narrative_C',
        '/Game/PBZContent/UI/Foundation/Text/TextStyle_Regular.Default__TextStyle_Regular_C',
    ],
    panel: [
        '/Game/PBZContent/UI/Foundation/Text/TextStyle_SystemRegular.Default__TextStyle_SystemRegular_C',
        '/Game/PBZContent/UI/Foundation/Text/TextStyle_Regular.Default__TextStyle_Regular_C',
    ],
};
const nativeStyles = new Map();
let nativeStyleReport = {};
const nativeFontReport = {};
// The dialogue style is a GuDianKeBenSong face; the kai face ships with the
// system text styles (ZH_FZKaiTi_Font). The subtitle borrows that FontObject so
// the two lines render in 楷体 while keeping the dialogue style's colours.
const SUBTITLE_KAI_STYLES = [
    '/Game/PBZContent/UI/Foundation/Text/TextStyle_SystemRegular.Default__TextStyle_SystemRegular_C',
    '/Game/PBZContent/UI/Foundation/Text/Textstyle_systemnarrative.Default__Textstyle_systemnarrative_C',
];
const subtitleKai = { tried: false, font: null, source: '' };

function kaiFontObject() {
    if (subtitleKai.tried) return subtitleKai.font;
    subtitleKai.tried = true;
    for (const path of SUBTITLE_KAI_STYLES) {
        const cdo = attempt(() => UE.Object.Load(path));
        const font = cdo ? attempt(() => cdo.Font) : null;
        const object = font ? attempt(() => font.FontObject) : null;
        if (object) {
            subtitleKai.font = object;
            subtitleKai.source = path.split('/').pop();
            break;
        }
    }
    return subtitleKai.font;
}

function nativeStyle(kind) {
    if (nativeStyles.has(kind)) return nativeStyles.get(kind);
    let found = null;
    const tried = [];
    for (const path of NATIVE_STYLE_PATHS[kind] || []) {
        const cdo = attempt(() => UE.Object.Load(path));
        tried.push({ path: path.split('/').pop(), ok: !!cdo });
        if (cdo) { found = cdo; break; }
    }
    nativeStyleReport[kind] = { loaded: !!found, tried };
    nativeStyles.set(kind, found || null);
    return found;
}

// UTextBlock::GetFont hands back a struct copy in some bindings and nothing in
// others, so the font is built into a fresh FSlateFontInfo from the style asset
// and installed in one call. That is also the reliable way to swap in the kai
// FontObject: assigning through a GetFont copy did nothing in-game.
function installFont(widget, style, kind, size) {
    const font = attempt(() => new UE.SlateFontInfo());
    const report = { size };
    if (!font) {
        report.error = 'no SlateFontInfo';
        return report;
    }
    const source = style ? attempt(() => style.Font) : null;
    if (source) {
        attempt(() => { font.FontObject = source.FontObject; });
        attempt(() => { font.FontMaterial = source.FontMaterial; });
        attempt(() => { font.TypefaceFontName = source.TypefaceFontName; });
        attempt(() => { font.OutlineSettings = source.OutlineSettings; });
        attempt(() => { font.LetterSpacing = source.LetterSpacing; });
        report.fromStyle = true;
    }
    if (kind === 'subtitle' || kind === 'panel') {
        const kai = kaiFontObject();
        if (kai) {
            attempt(() => { font.FontObject = kai; });
            // The kai asset names its single face "Default"; keeping the dialogue
            // style's typeface would request a face the asset does not carry.
            attempt(() => { font.TypefaceFontName = 'Default'; });
            if (kind === 'subtitle') subtitleFontName = describe(kai);
            report.kai = describe(kai);
        }
        // White text with a thin black outline, comparable to the native
        // dialogue style now that the glyphs are small. A fresh outline struct
        // avoids mutating the style asset shared with the HUD.
        const outline = attempt(() => new UE.FontOutlineSettings());
        if (outline) {
            attempt(() => { outline.OutlineSize = 2; });
            const black = attempt(() => new UE.LinearColor());
            if (black) {
                black.R = 0; black.G = 0; black.B = 0; black.A = 1;
                attempt(() => { outline.OutlineColor = black; });
            }
            attempt(() => { font.OutlineSettings = outline; });
            report.outline = 2;
        }
    }
    attempt(() => { font.Size = size; });
    report.set = tryValue(() => widget.SetFont(font)).ok;
    return report;
}

function applyNativeStyle(widget, kind, size) {
    if (!widget) return false;
    const style = nativeStyle(kind);
    nativeFontReport[kind] = installFont(widget, style, kind, size);
    if (!style) return false;
    const color = attempt(() => style.Color);
    if (color) {
        const slate = attempt(() => new UE.SlateColor());
        if (slate) {
            attempt(() => { slate.SpecifiedColor = color; });
            attempt(() => widget.SetColorAndOpacity(slate));
        }
    }
    if (attempt(() => style.bUsesDropShadow) === true) {
        const shadow = attempt(() => style.ShadowColor);
        if (shadow) attempt(() => widget.SetShadowColorAndOpacity(shadow));
        const offset = attempt(() => style.ShadowOffset);
        if (offset) attempt(() => widget.SetShadowOffset(offset));
    }
    return true;
}

// ---------------------------------------------------------------- prompt

function ensurePrompt() {
    if (promptWidget) return true;
    if (!viewport && !ensureOverlay()) return false;
    if (!viewport) return false;
    return !!attempt(() => {
        const gi = puerts.argv.getByName('GameInstance');
        if (!gi) throw new Error('no gi');
        const widgetText = new UE.TextBlock(gi);
        widgetText.SetVisibility(UE.ESlateVisibility.Collapsed);
        const color = new UE.SlateColor();
        const tint = new UE.LinearColor();
        tint.R = 1; tint.G = 0.82; tint.B = 0.3; tint.A = 1;
        color.SpecifiedColor = tint;
        widgetText.SetColorAndOpacity(color);
        const shadow = new UE.LinearColor();
        shadow.A = 1;
        widgetText.SetShadowColorAndOpacity(shadow);
        attempt(() => widgetText.SetJustification(UE.ETextJustify.Center));
        applyNativeStyle(widgetText, 'prompt', 34);
        const slot = new UE.GameViewportWidgetSlot();
        const offsets = new UE.Margin();
        offsets.Left = 600; offsets.Top = 780; offsets.Right = 1800; offsets.Bottom = 860;
        slot.Offsets = offsets;
        slot.ZOrder = 1000001;
        slot.bAutoRemoveOnWorldRemoved = false;
        if (!viewport.AddWidget(widgetText, slot)) throw new Error('AddWidget failed');
        promptWidget = widgetText;
        return true;
    });
}

function setPrompt(text) {
    if (!promptWidget) return;
    if (!text) {
        if (promptShown) {
            attempt(() => promptWidget.SetVisibility(UE.ESlateVisibility.Collapsed));
            promptShown = false;
        }
        return;
    }
    if (text !== promptText) {
        promptText = text;
        attempt(() => promptWidget.SetText(UE.KismetTextLibrary.Conv_StringToText(text)));
    }
    if (!promptShown) {
        attempt(() => promptWidget.SetVisibility(UE.ESlateVisibility.HitTestInvisible));
        promptShown = true;
    }
}

// Subtitles are drawn by the mod itself: the game's subtitle flow needs a
// TArray<FText> plus priority and cannot be built reliably from PuerTS. The
// pair reproduces the screenshot layout: speaker name centred above, spoken
// line below, white text with a heavy soft black outline, kai typeface.
// The font (kai face, size, outline) is installed by installFont in one
// SetFont call; this only paints the colours.
function applySubtitleLook(part) {
    const white = attempt(() => new UE.LinearColor());
    if (white) {
        white.R = 1; white.G = 1; white.B = 1; white.A = 1;
        const slate = attempt(() => new UE.SlateColor());
        if (slate) {
            attempt(() => { slate.SpecifiedColor = white; });
            attempt(() => part.SetColorAndOpacity(slate));
        }
    }
    const shadow = attempt(() => new UE.LinearColor());
    if (shadow) {
        shadow.R = 0; shadow.G = 0; shadow.B = 0; shadow.A = 0.9;
        attempt(() => part.SetShadowColorAndOpacity(shadow));
        attempt(() => {
            const offset = new UE.Vector2D();
            offset.X = 2; offset.Y = 2;
            part.SetShadowOffset(offset);
        });
    }
}

function viewportPixelSize() {
    const lib = attempt(() => UE.WidgetLayoutLibrary);
    if (!lib || typeof attempt(() => lib.GetViewportSize) !== 'function') return null;
    const v = attempt(() => lib.GetViewportSize(gameInstance));
    const x = v ? Number(attempt(() => v.X)) : NaN;
    const y = v ? Number(attempt(() => v.Y)) : NaN;
    return x > 0 && y > 0 ? { x: Math.round(x), y: Math.round(y) } : null;
}

// A viewport widget slot uses the viewport's stretch anchors, so its offsets are
// margins from the frame edges, not a size: Left + Right = width leaves a slot
// of zero width, and a centre-justified line inside it never draws (one build
// showed half glyphs at the left edge, the next at the frame centre showed
// nothing at all). The pair is drawn in a UCanvasPanel that fills the frame,
// each line anchored at (0.5, topPct) with Alignment (0.5, 0) and auto-size:
// the position is a fraction of the canvas and therefore independent of the
// frame size in Slate units (GetViewportSize reports physical pixels, and a DPI
// scale would make those two disagree). Without the canvas bindings the pair
// falls back to a full-width viewport slot, which is also correct because the
// symmetric margins now leave a real box.
const SUBTITLE_SIDE_PCT = 0.08;
let subtitleCanvas = null;
let subtitleStrategy = '';     // 'canvas' | 'slot', written by placeSubtitlePart
let subtitleForce = '';        // the other strategy after a zero-size self-check
let subtitleCheckAt = 0;       // when the current pair was made visible
let subtitleChecked = false;   // geometry sampled once per show
let subtitleRetry = 0;         // switch strategies at most once per show

// Laid-out widgets report their real size; one that was added but never arranged
// reports zero. This is the only in-engine proof that the lines actually draw.
function widgetPixelSize(widget) {
    if (!widget) return null;
    const geo = attempt(() => widget.GetCachedGeometry());
    if (!geo) return null;
    const size = attempt(() => geo.GetLocalSize()) || attempt(() => geo.GetAbsoluteSize());
    if (!size) return null;
    const x = Number(attempt(() => size.X));
    const y = Number(attempt(() => size.Y));
    if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
    return [Math.round(x), Math.round(y)];
}

function ensureSubtitleCanvas() {
    if (subtitleCanvas) return true;
    if (!viewport && !ensureOverlay()) return false;
    if (!viewport) return false;
    return !!attempt(() => {
        const gi = puerts.argv.getByName('GameInstance');
        if (!gi) throw new Error('no gi');
        const panel = new UE.CanvasPanel(gi);
        const slot = new UE.GameViewportWidgetSlot();
        // Stretch anchors plus zero margins: the canvas covers the whole frame.
        slot.Offsets = new UE.Margin();
        slot.ZOrder = 1000003;
        slot.bAutoRemoveOnWorldRemoved = false;
        if (!viewport.AddWidget(panel, slot)) throw new Error('AddWidget canvas failed');
        attempt(() => panel.SetVisibility(UE.ESlateVisibility.HitTestInvisible));
        subtitleCanvas = panel;
        return true;
    });
}

function attachSubtitlePart(part, topPct, xPct, alignX) {
    const panel = subtitleCanvas;
    const x = typeof xPct === 'number' ? xPct : 0.5;
    const ax = typeof alignX === 'number' ? alignX : 0.5;
    let slot = attempt(() => panel.AddChildToCanvas(part));
    if (!slot) {
        attempt(() => panel.AddChild(part));
        slot = attempt(() => part.Slot) || null;
    }
    if (!slot) return null;
    const anchors = attempt(() => new UE.Anchors());
    const align = attempt(() => new UE.Vector2D());
    const at = attempt(() => new UE.Vector2D());
    if (!anchors || !align || !at) return null;
    anchors.Minimum.X = x;
    anchors.Minimum.Y = topPct;
    anchors.Maximum.X = x;
    anchors.Maximum.Y = topPct;
    align.X = ax;
    align.Y = 0;
    at.X = 0;
    at.Y = 0;
    const out = {
        anchors: attempt(() => { slot.SetAnchors(anchors); return true; }) === true,
        align: attempt(() => { slot.SetAlignment(align); return true; }) === true,
        autoSize: attempt(() => { slot.SetAutoSize(true); return true; }) === true,
        position: attempt(() => { slot.SetPosition(at); return true; }) === true,
    };
    // Property writes for builds whose slot exposes the layout only as data.
    if (!out.anchors) attempt(() => { slot.Anchors = anchors; });
    if (!out.align) attempt(() => { slot.Alignment = align; });
    if (!out.autoSize) attempt(() => { slot.bAutoSize = true; });
    return out;
}

function placeSubtitlePart(part, topPct, xPct, alignX) {
    const x = typeof xPct === 'number' ? xPct : 0.5;
    const ax = typeof alignX === 'number' ? alignX : 0.5;
    if (subtitleForce !== 'slot' && ensureSubtitleCanvas()) {
        const placed = attachSubtitlePart(part, topPct, x, ax);
        // Only the confirmed anchor + alignment + auto-size layout is trusted;
        // a half-applied slot would draw at the canvas origin and the geometry
        // self-check could not tell that apart from a good one.
        if (placed && placed.anchors && placed.align && placed.autoSize) {
            subtitleStrategy = 'canvas';
            return { how: 'canvas', topPct, anchor: [x, topPct], ...placed };
        }
        attempt(() => subtitleCanvas.RemoveChild(part));
        if (subtitleForce === '')
            note('subtitle.canvasFail', { topPct, panel: describe(subtitleCanvas), placed });
    }
    const slot = attempt(() => new UE.GameViewportWidgetSlot());
    const margin = attempt(() => new UE.Margin());
    if (!slot || !margin) return null;
    const view = viewportPixelSize() || { x: 1920, y: 1080 };
    // A centred pair keeps equal side margins; the left column keeps 6% on the
    // left and lets the box grow to the right.
    const side = Math.round(view.x * SUBTITLE_SIDE_PCT);
    const left = x === 0.5 ? side : Math.round(view.x * x);
    const top = Math.round(view.y * topPct);
    const height = Math.max(1, Math.round(view.y * SUBTITLE_ROW_HEIGHT_PCT));
    const bottom = Math.max(0, view.y - top - height);
    margin.Left = left;
    margin.Top = top;
    margin.Right = side;
    margin.Bottom = bottom;
    slot.Offsets = margin;
    slot.ZOrder = 1000003;
    slot.bAutoRemoveOnWorldRemoved = false;
    if (attempt(() => viewport.AddWidget(part, slot)) !== true) return null;
    subtitleStrategy = 'slot';
    return { how: 'slot', topPct, view, offsets: [left, top, side, bottom] };
}

function makeSubtitlePart(gi, text, size, justify) {
    const part = new UE.TextBlock(gi);
    part.SetVisibility(UE.ESlateVisibility.Collapsed);
    const justifyOk = attempt(() => { part.SetJustification(justify); return true; }) === true;
    if (!justifyOk && justify) attempt(() => { part.Justification = justify; });
    applyNativeStyle(part, 'subtitle', size);
    applySubtitleLook(part);
    attempt(() => part.SetText(UE.KismetTextLibrary.Conv_StringToText(text)));
    return part;
}

function ensureSubtitle() {
    if (subtitleBody) return true;
    if (!viewport && !ensureOverlay()) return false;
    if (!viewport) return false;
    return !!attempt(() => {
        const gi = puerts.argv.getByName('GameInstance');
        if (!gi) throw new Error('no gi');
        const center = attempt(() => UE.ETextJustify.Center);
        // Name line above, spoken line below, each anchored on its own row.
        subtitleLead = makeSubtitlePart(gi, SUBTITLE_LEAD, SUBTITLE_NAME_SIZE, center);
        subtitleBody = makeSubtitlePart(gi, SUBTITLE_BODY, SUBTITLE_BODY_SIZE, center);
        const lead = placeSubtitlePart(subtitleLead, SUBTITLE_NAME_TOP_PCT);
        const body = placeSubtitlePart(subtitleBody, SUBTITLE_BODY_TOP_PCT);
        if (!lead || !body) {
            // Leave nothing behind that a later call would mistake for a placed pair.
            subtitleLead = null;
            subtitleBody = null;
            throw new Error('subtitle placement failed');
        }
        // The left column is optional: if its placement fails the two speakers
        // simply keep sharing the bottom pair (the pre-left-pair behaviour).
        const left = attempt(() => UE.ETextJustify.Left) || attempt(() => UE.ETextJustify.Center);
        subtitleLeftLead = makeSubtitlePart(gi, SUBTITLE_LEAD, SUBTITLE_LEFT_NAME_SIZE, left);
        subtitleLeftBody = makeSubtitlePart(gi, SUBTITLE_BODY, SUBTITLE_LEFT_BODY_SIZE, left);
        const leftLead = placeSubtitlePart(subtitleLeftLead, SUBTITLE_LEFT_NAME_TOP_PCT,
            SUBTITLE_LEFT_X_PCT, 0);
        const leftBody = placeSubtitlePart(subtitleLeftBody, SUBTITLE_LEFT_BODY_TOP_PCT,
            SUBTITLE_LEFT_X_PCT, 0);
        if (!leftLead || !leftBody) {
            removeSubtitleLeftParts();
        }
        subtitleLeftShown = false;
        subtitleLeadText = SUBTITLE_LEAD;
        subtitleBodyText = SUBTITLE_BODY;
        subtitleLayout = {
            strategy: subtitleStrategy,
            view: viewportPixelSize(),
            top: { name: SUBTITLE_NAME_TOP_PCT, body: SUBTITLE_BODY_TOP_PCT },
            left: { x: SUBTITLE_LEFT_X_PCT, name: SUBTITLE_LEFT_NAME_TOP_PCT, body: SUBTITLE_LEFT_BODY_TOP_PCT },
            row: SUBTITLE_ROW_HEIGHT_PCT,
            lead, body,
            size: { name: SUBTITLE_NAME_SIZE, body: SUBTITLE_BODY_SIZE },
            leftSize: { name: SUBTITLE_LEFT_NAME_SIZE, body: SUBTITLE_LEFT_BODY_SIZE },
        };
        return true;
    });
}

function removeSubtitleLeftParts() {
    for (const part of [subtitleLeftLead, subtitleLeftBody]) {
        if (!part) continue;
        attempt(() => { if (subtitleCanvas) subtitleCanvas.RemoveChild(part); });
        attempt(() => { if (viewport) viewport.RemoveWidget(part); });
    }
    subtitleLeftLead = null;
    subtitleLeftBody = null;
    subtitleLeftShown = false;
}

// Every show rebuilds the pair. Reusing one pair across world reloads and
// resolution changes left a second show with stale widgets that accepted
// SetText and never drew.
function rebuildSubtitle() {
    if (!viewport && !ensureOverlay()) return false;
    for (const part of [subtitleLead, subtitleBody]) {
        if (!part) continue;
        attempt(() => { if (subtitleCanvas) subtitleCanvas.RemoveChild(part); });
        attempt(() => { if (viewport) viewport.RemoveWidget(part); });
    }
    removeSubtitleLeftParts();
    subtitleLead = null;
    subtitleBody = null;
    subtitleLeadText = '';
    subtitleBodyText = '';
    return ensureSubtitle();
}

// The player's line at the left edge, shown only while the partner's line owns
// the bottom pair so the two speakers never stack in one column.
function showLeftSubtitlePair() {
    if (!subtitleLeftLead && !subtitleLeftBody) return;
    if (!subtitleLeftShown) {
        subtitleLeftShown = true;
    }
    const visibility = UE.ESlateVisibility.HitTestInvisible;
    for (const part of [subtitleLeftLead, subtitleLeftBody]) {
        if (part) attempt(() => part.SetVisibility(visibility));
    }
}

function hideLeftSubtitlePair() {
    if (!subtitleLeftShown) return;
    subtitleLeftShown = false;
    for (const part of [subtitleLeftLead, subtitleLeftBody]) {
        if (part) attempt(() => part.SetVisibility(UE.ESlateVisibility.Collapsed));
    }
}

// The enemy line temporarily replaces the chant text on the same two aligned
// blocks, so the native subtitle layout is kept instead of stacking a third strip.
function setSubtitleText(lead, body) {
    const nextLead = lead || SUBTITLE_LEAD;
    const nextBody = body || SUBTITLE_BODY;
    if (!subtitleLead && !ensureSubtitle()) return;
    if (nextLead !== subtitleLeadText) {
        subtitleLeadText = nextLead;
        attempt(() => subtitleLead.SetText(UE.KismetTextLibrary.Conv_StringToText(nextLead)));
    }
    if (nextBody !== subtitleBodyText) {
        subtitleBodyText = nextBody;
        attempt(() => subtitleBody.SetText(UE.KismetTextLibrary.Conv_StringToText(nextBody)));
    }
}

function restoreSubtitleText() {
    if (subtitleLeadText !== SUBTITLE_LEAD || subtitleBodyText !== SUBTITLE_BODY) {
        setSubtitleText(SUBTITLE_LEAD, SUBTITLE_BODY);
    }
}

// The bottom pair holds the partner's line only; between its lines the block is
// emptied (the widgets stay placed) instead of falling back to the chant, which
// now lives at the left edge for the rest of the dance.
function clearSubtitleText() {
    if (!subtitleLead && !ensureSubtitle()) return;
    if (subtitleLeadText !== '') {
        subtitleLeadText = '';
        attempt(() => subtitleLead.SetText(UE.KismetTextLibrary.Conv_StringToText('')));
    }
    if (subtitleBodyText !== '') {
        subtitleBodyText = '';
        attempt(() => subtitleBody.SetText(UE.KismetTextLibrary.Conv_StringToText('')));
    }
}

function showSubtitlePair() {
    const visibility = UE.ESlateVisibility.HitTestInvisible;
    for (const part of [subtitleLead, subtitleBody]) {
        if (part) attempt(() => part.SetVisibility(visibility));
    }
}

// One shot per show: if neither line has real geometry 300 ms after being shown,
// the chosen placement never drew. Rebuild once with the other strategy so a
// game patch or a missing binding cannot silently cost the subtitles.
function checkSubtitleRender(now) {
    if (!subtitleShown || subtitleChecked) return;
    if (!subtitleCheckAt || now - subtitleCheckAt < 300) return;
    subtitleChecked = true;
    const leadSize = widgetPixelSize(subtitleLead);
    const bodySize = widgetPixelSize(subtitleBody);
    const measured = { lead: leadSize, body: bodySize };
    subtitleLayout = { ...(subtitleLayout || {}), measured: measured, measuredAt: now };
    // No geometry getter in this build: no evidence either way, keep the layout
    // rather than swapping to a fallback on a guess.
    if (!leadSize || !bodySize) return;
    const drawn = leadSize[0] > 0 && bodySize[0] > 0;
    if (drawn) return;
    if (subtitleRetry >= 1) return;
    subtitleRetry += 1;
    const other = subtitleStrategy === 'canvas' ? 'slot' : 'canvas';
    if (subtitleForce === other) return;
    subtitleForce = other;
    note('subtitle.retry', { from: subtitleStrategy, to: other, measured });
    if (!rebuildSubtitle()) return;
    showSubtitlePair();
    subtitleLayout = { ...(subtitleLayout || {}), retried: other };
    subtitleCheckAt = Date.now();
    subtitleChecked = false;
}

function setSubtitle(shown) {
    if (shown === subtitleShown) return;
    if (shown) {
        // A fresh pair per show: nothing is reused from a pair that stopped
        // drawing, and the placement is re-checked once it is on screen.
        if (!rebuildSubtitle()) return;
        subtitleShown = true;
        subtitleCheckAt = Date.now();
        subtitleChecked = false;
        subtitleRetry = 0;
        showSubtitlePair();
        hideLeftSubtitlePair();
        subtitleLeftHold = false;
        return;
    }
    subtitleShown = false;
    hideLeftSubtitlePair();
    subtitleLeftHold = false;
    for (const part of [subtitleLead, subtitleBody]) {
        if (part) attempt(() => part.SetVisibility(UE.ESlateVisibility.Collapsed));
    }
}

// F2 test runs are random, so label the take on screen: without it there is no
// way to tell which clip a glitch came from when reporting back.
let testHintWidget = null;
let testHintText = '';
let testHintShown = false;

function ensureTestHint() {
    if (testHintWidget) return true;
    if (!viewport && !ensureOverlay()) return false;
    if (!viewport) return false;
    return !!attempt(() => {
        const gi = puerts.argv.getByName('GameInstance');
        if (!gi) throw new Error('no gi');
        const part = new UE.TextBlock(gi);
        part.SetVisibility(UE.ESlateVisibility.Collapsed);
        const tint = new UE.LinearColor();
        tint.R = 0.78; tint.G = 0.95; tint.B = 1; tint.A = 1;
        const slate = new UE.SlateColor();
        slate.SpecifiedColor = tint;
        part.SetColorAndOpacity(slate);
        const shadow = new UE.LinearColor();
        shadow.R = 0; shadow.G = 0; shadow.B = 0; shadow.A = 0.9;
        part.SetShadowColorAndOpacity(shadow);
        attempt(() => part.SetJustification(UE.ETextJustify.Left));
        applyNativeStyle(part, 'panel', 28);
        const slot = new UE.GameViewportWidgetSlot();
        const offsets = new UE.Margin();
        // Stretch anchors: Right/Bottom are margins, so Right must stay small or
        // the box shrinks and a long line starts left of the screen edge.
        offsets.Left = 24; offsets.Top = 230; offsets.Right = 24; offsets.Bottom = 286;
        slot.Offsets = offsets;
        slot.ZOrder = 1000002;
        slot.bAutoRemoveOnWorldRemoved = false;
        if (!viewport.AddWidget(part, slot)) throw new Error('AddWidget test hint failed');
        testHintWidget = part;
        return true;
    });
}

function setTestHint(text) {
    if (!text) {
        if (testHintShown && testHintWidget) {
            attempt(() => testHintWidget.SetVisibility(UE.ESlateVisibility.Collapsed));
            testHintShown = false;
        }
        return;
    }
    if (!ensureTestHint()) return;
    if (text !== testHintText) {
        testHintText = text;
        attempt(() => testHintWidget.SetText(UE.KismetTextLibrary.Conv_StringToText(text)));
    }
    if (!testHintShown) {
        attempt(() => testHintWidget.SetVisibility(UE.ESlateVisibility.HitTestInvisible));
        testHintShown = true;
    }
}

// The L action always names the segment it is playing so a body/cloth glitch
// can be reported with its clip; the partner's clip is appended by
// beginEnemyDance. Cleared by finishShow.
let showHint = '';
function setShowHint(text) {
    showHint = text || '';
    paintShowHint();
}

// The segment label is a debugging aid, so it is hidden unless the player turns
// 动作名称显示 on in 高级设置; the enemy clip is appended by beginEnemyDance.
function paintShowHint() {
    setTestHint(settings.actionHint ? showHint : '');
}

// ---------------------------------------------------------------- show state machine

function movementOf(actor) {
    if (!actor) return null;
    return attempt(() => actor.CharacterMovement) ||
        attempt(() => actor.GetCharacterMovement()) ||
        attempt(() => actor.GetMovementComponent()) || null;
}

function setCopiesVisible(visible) {
    for (const pair of copies) {
        attempt(() => pair.comp.SetVisibility(visible, true));
        attempt(() => pair.comp.SetHiddenInGame(!visible, false));
    }
}

function stopMontage(anim, blend) {
    if (!anim) return;
    if (attempt(() => { anim.Montage_Stop(blend, null); return true; })) return;
    attempt(() => anim.Montage_Stop(blend));
}

// Native execution invulnerability, granted for the whole dance and removed by class.
const INVULN_PATHS = [
    '/SGameExecution/GameplayEffects/GE_ExecutorInvunerable.GE_ExecutorInvunerable_C',
    '/SGameExecution/GameplayEffects/GE_ExecutionInvulnerable.GE_ExecutionInvulnerable_C',
    '/Game/PBZContent/Blueprint/FlowGraph/GamePlayEffect/GE_FlowInvulnerable.GE_FlowInvulnerable_C',
];
let invulnClass = null;
let invulnHandle = null;
// A removed-by-class call can report success and still leave the effect; keep the
// class and retry whenever the mod is idle instead of trusting one call.
let invulnStuck = null;
let invulnReport = null;

function grantInvulnerable() {
    revokeInvulnerable();
    const asc = findAsc();
    const tries = [];
    invulnReport = { tries };
    if (!asc) { tries.push({ err: 'no asc' }); return; }
    for (const path of INVULN_PATHS) {
        const load = loadClassSafe(path);
        if (!load.cls) { tries.push({ path, load: false }); continue; }
        const ctx = tryValue(() => asc.MakeEffectContext());
        if (!ctx.ok || !ctx.value) { tries.push({ path, err: ctx.error || 'no ctx' }); continue; }
        const applied = tryValue(() => asc.BP_ApplyGameplayEffectToSelf(load.cls, 1, ctx.value));
        tries.push({ path, ok: applied.ok, err: applied.error || '' });
        if (applied.ok) { invulnClass = load.cls; invulnHandle = applied.value || null; break; }
    }
    if (!invulnClass) {
        const flag = tryValue(() => pawn.SetCanBeDamaged(false));
        tries.push({ fallback: 'SetCanBeDamaged', ok: flag.ok, err: flag.error || '' });
    }
    note('invuln.on', tries);
}

function revokeInvulnerable() {
    const asc = findAsc();
    const cls = invulnClass;
    if (asc && cls) {
        // Handle first: RemoveActiveGameplayEffectBySourceEffect can report Ok and
        // still leave the effect when the source object differs from what the GE
        // recorded.
        if (invulnHandle) {
            const byHandle = tryValue(() => asc.RemoveActiveGameplayEffect(invulnHandle, -1));
            if (!byHandle.ok) note('invuln.err', byHandle.error || 'handle');
        }
        const removed = tryValue(() => asc.RemoveActiveGameplayEffectBySourceEffect(cls, asc, -1));
        if (!removed.ok) note('invuln.err', removed.error || '');
        const left = activeEffectsOf(asc);
        const still = left ? left.some(item => item.def === cls || /ExecutorInvunerable|ExecutionInvulnerable|FlowInvulnerable/i.test(item.name)) : false;
        invulnStuck = still ? { cls, name: shortClass(cls), active: left.map(item => item.name).filter(Boolean).slice(0, 12) } : null;
        if (still) note('invuln.stuck', { cls: invulnStuck.name, active: invulnStuck.active });
    }
    invulnClass = null;
    invulnHandle = null;
    attempt(() => pawn.SetCanBeDamaged(true));
}

// An invulnerability effect left on the player also stops the executor state from
// ending; retry its removal once the mod is idle and no show owns it.
function retryInvulnCleanup() {
    if (!invulnStuck) return;
    const asc = findAsc();
    if (!asc) return;
    const call = tryValue(() => asc.RemoveActiveGameplayEffectBySourceEffect(invulnStuck.cls, asc, -1));
    const left = activeEffectsOf(asc);
    const still = left ? left.some(item => /ExecutorInvunerable|ExecutionInvulnerable|FlowInvulnerable/i.test(item.name)) : false;
    if (!still || !call.ok) {
        note('invuln.clean', { ok: call.ok, err: call.error || '', still, cls: invulnStuck.name });
    }
    if (!still) invulnStuck = null;
}

function lockPlayer(locked, keepMontage) {
    const pc = attempt(() => UE.GameplayStatics.GetPlayerController(gameInstance, 0));
    if (locked) {
        if (!keepMontage) stopMontage(animInstance, 0.2);
        attempt(() => pawn.DisableInput(pc));
        attempt(() => pc && pc.SetIgnoreMoveInput(true));
        const cm = movementOf(pawn);
        attempt(() => cm && cm.StopMovementImmediately());
    } else {
        attempt(() => pawn.EnableInput(pc));
        attempt(() => pc && pc.SetIgnoreMoveInput(false));
        const cm = movementOf(pawn);
        attempt(() => cm && cm.SetMovementMode(1));
    }
}

function zeroEnemy(actor) {
    const cm = movementOf(actor);
    if (!cm) return;
    attempt(() => cm.StopMovementImmediately());
    const velocity = attempt(() => cm.Velocity);
    if (velocity) {
        velocity.X = 0;
        velocity.Y = 0;
        velocity.Z = 0;
        attempt(() => { cm.Velocity = velocity; });
    }
}

// The swing lands inside melee range; widen it to speaking distance before the
// copy is pinned, so the pair dances instead of overlapping. The push runs
// straight back along the player→enemy line and keeps the enemy's height and
// facing, so the copy, the voice pan and the restored body all agree.
const DANCE_PARTNER_MIN_CM = 350;
function spaceEnemyForDance(actor) {
    const self = attempt(() => pawn && pawn.K2_GetActorLocation());
    const there = attempt(() => actor && actor.K2_GetActorLocation());
    if (!self || !there) return { ok: false, dist: -1 };
    const dx = there.X - self.X;
    const dy = there.Y - self.Y;
    const len = Math.hypot(dx, dy);
    if (len >= DANCE_PARTNER_MIN_CM) return { ok: true, moved: 0, dist: Math.round(len) };
    // A zero-length line has no direction; fall back to the enemy's own facing.
    const rot = attempt(() => actor.K2_GetActorRotation());
    const yaw = (Number(rot && rot.Yaw) || 0) * Math.PI / 180;
    const ux = len > 1 ? dx / len : Math.sin(yaw);
    const uy = len > 1 ? dy / len : Math.cos(yaw);
    const dest = makeVector(
        self.X + ux * DANCE_PARTNER_MIN_CM,
        self.Y + uy * DANCE_PARTNER_MIN_CM,
        there.Z);
    const hit = attempt(() => new UE.HitResult()) || null;
    const shapes = [
        ['K2_SetActorLocation', () => actor.K2_SetActorLocation(dest, false, hit, true)],
        ['SetActorLocation', () => actor.SetActorLocation(dest, false, hit, false)],
        ['TeleportTo', () => actor.TeleportTo(dest, rot, false, false)],
    ];
    let via = '';
    for (const [name, fn] of shapes) {
        const moved = tryValue(fn);
        if (moved.ok && moved.value !== false) { via = name; break; }
    }
    return {
        ok: !!via, via,
        moved: via ? Math.round(DANCE_PARTNER_MIN_CM - len) : 0,
        from: Math.round(len),
    };
}

function freezeEnemy(actor) {
    if (!actor) return;
    const ctrl = attempt(() => actor.Controller);
    attempt(() => ctrl && ctrl.SetActorTickEnabled(false));
    const cm = movementOf(actor);
    attempt(() => cm && cm.StopMovementImmediately());
    attempt(() => cm && cm.DisableMovement());
    zeroEnemy(actor);
    // A swing already running keeps writing bones over the dance pose; stopping
    // the active montage is what actually ends the boss's own action.
    const mesh = attempt(() => actor.Mesh);
    const enAnim = mesh ? attempt(() => mesh.GetAnimInstance()) : null;
    const active = enAnim ? attempt(() => enAnim.GetCurrentActiveMontage()) : null;
    if (active) attempt(() => enAnim.StopAnimMontage(active));
    // A swing that stopped mid-way can leave its attack effect and hit window
    // running; cancelling the ability ends both before the dance starts.
    const asc = ascOf(actor);
    const cancelled = asc ? attempt(() => { asc.CancelAllAbilities(); return true; }) === true : false;
    // Cancelling an ability does not stop the Wwise one-shot its impact already
    // sent, and visibility never touches audio; stop the partner's voices too.
    const muted = stopActorAudio(actor);
    note('enemy.freeze', { abilityCancelled: cancelled, muted });
    rememberTouched(actor, { ctrlTick: true, movement: true });
}

// The L action is a face-off, not a hug. If the pair starts inside melee reach
// the player steps back to this gap before the copies are pinned. The step is a
// plain relocation: the screen is never darkened for it.
const ACTION_MIN_GAP_CM = 500;
function spacePlayerFromTarget(actor) {
    const self = attempt(() => pawn && pawn.K2_GetActorLocation());
    const there = attempt(() => actor && actor.K2_GetActorLocation());
    if (!self || !there) return { ok: false, dist: -1 };
    const dx = self.X - there.X;
    const dy = self.Y - there.Y;
    const len = Math.hypot(dx, dy);
    if (len >= ACTION_MIN_GAP_CM) return { ok: true, moved: 0, dist: Math.round(len) };
    // Back away from the enemy along the player→enemy line; a coincident pair
    // steps behind the enemy's own back instead.
    const rot = attempt(() => actor.K2_GetActorRotation());
    const yaw = (Number(rot && rot.Yaw) || 0) * Math.PI / 180;
    const ux = len > 1 ? dx / len : -Math.sin(yaw);
    const uy = len > 1 ? dy / len : -Math.cos(yaw);
    const dest = makeVector(
        there.X + ux * ACTION_MIN_GAP_CM,
        there.Y + uy * ACTION_MIN_GAP_CM,
        self.Z);
    const hit = attempt(() => new UE.HitResult()) || null;
    const shapes = [
        ['K2_SetActorLocation', () => pawn.K2_SetActorLocation(dest, false, hit, true)],
        ['SetActorLocation', () => pawn.SetActorLocation(dest, false, hit, false)],
        ['TeleportTo', () => pawn.TeleportTo(dest, attempt(() => pawn.K2_GetActorRotation()), false, false)],
    ];
    let via = '';
    for (const [name, fn] of shapes) {
        const moved = tryValue(fn);
        if (moved.ok && moved.value !== false) { via = name; break; }
    }
    return {
        ok: !!via, via,
        moved: via ? Math.round(ACTION_MIN_GAP_CM - len) : 0,
        from: Math.round(len),
    };
}

// Both bodies look at each other for the face-off, which is also the heading
// the copies are pinned to.

function unlockEnemy(actor) {
    if (!actor) return;
    const ctrl = attempt(() => actor.Controller);
    attempt(() => ctrl && ctrl.SetActorTickEnabled(true));
    const cm = movementOf(actor);
    attempt(() => cm && cm.SetMovementMode(1));
    forgetTouched(actor);
}

// ---------------------------------------------------------------- enemy co-dance
// The execution freezes the target; this puts the same clip on the enemy's own
// skeleton so both bodies dance. Only bones present on the enemy mesh are
// written, so a different rig degrades to a partial dance instead of breaking.
const ENEMY_BONE_MIN = 10;
// The enemy dances its own take: a different clip, a touch slower and starting
// from its own clock, so the pair reads as two people dancing rather than one
// animation mirrored onto two bodies. The world copy stays pinned to the
// enemy's spot; its travel is a skeleton-root shift, scaled by the boss's own
// 动作位移 setting (default half), so it walks with its half of the dance
// without sliding the actor off its collision.
const ENEMY_RATE = 0.85;
let enemyDance = null;
let enemyPoseTick = 0;
// Skinned sources whose tick is off for the duration of a co-dance (see
// pauseHiddenSourceTicks); the list is the restore contract for every teardown.
let pausedSourceTicks = [];
let enemyClip = null;
let enemyStartedAt = 0;
const enemyPose = new Map();
const enemyDeltas = new Map();
let enemyClipCursor = -1;
let enemyReport = null;

function pickEnemyClip(excludeId) {
    if (HARNESS || clips.length < 2) return clips[0];
    for (let i = 0; i < clips.length; i++) {
        enemyClipCursor = (enemyClipCursor + 1) % clips.length;
        const candidate = clips[enemyClipCursor];
        if (candidate.id !== excludeId) return candidate;
    }
    return clips[0];
}

// A boss body is rarely one component. Clothes, hats and small accessories are
// extra mesh components, often socket-attached and without the Hun skeleton, so
// they cannot take the dance pose. Hiding every component (which propagates to
// its attach children) without cloning the non-rigged ones is what made props
// vanish on the copy. Every visible mesh is now classified, and the non-rigged
// ones are cloned as rigid copies carried by the bone their socket names — the
// same contract ensureHair/followProps already use for the player.
function enemyMeshSources(actor) {
    const out = [];
    const seen = new Set();
    for (const className of ['SkeletalMeshComponent', 'StaticMeshComponent', 'ChaosClothComponent']) {
        const cls = attempt(() => UE[className] && UE[className].StaticClass());
        if (!cls) continue;
        const list = attempt(() => actor.K2_GetComponentsByClass(cls)) ||
            attempt(() => actor.GetComponentsByClass(cls));
        const count = list ? (attempt(() => list.Num()) || 0) : 0;
        for (let i = 0; i < count; i++) {
            const comp = attempt(() => list.Get(i));
            if (!comp) continue;
            const key = describe(comp);
            if (!key || seen.has(key)) continue;
            seen.add(key);
            out.push(comp);
        }
    }
    return out;
}

// Same enumeration for every scene component: attack effects (niagara bursts,
// trails, spawn-effect planes) are plain scene components, not meshes, and a
// boss mid-swing can leave one playing under the dance. If the class lookup is
// not exposed, any component that answers IsVisible is close enough — the
// hide sweep only touches components it can actually read.
function bossSceneComponents(actor) {
    const out = [];
    const seen = new Set();
    const push = comp => {
        if (!comp) return;
        const key = describe(comp);
        if (!key || seen.has(key)) return;
        seen.add(key);
        out.push(comp);
    };
    const cls = attempt(() => UE.SceneComponent && UE.SceneComponent.StaticClass());
    const list = cls ? attempt(() => actor.K2_GetComponentsByClass(cls)) : null;
    if (list) {
        const count = attempt(() => list.Num()) || 0;
        for (let i = 0; i < count; i++) push(attempt(() => list.Get(i)));
        return out;
    }
    for (const comp of componentsOf(actor)) {
        if (typeof attempt(() => comp.IsVisible()) !== 'boolean') continue;
        push(comp);
    }
    return out;
}

function enemyClassOf(comp) {
    return nameOf(attempt(() => comp && comp.GetClass && comp.GetClass().GetName()));
}

function isClothMesh(comp) {
    return /cloth/i.test(enemyClassOf(comp));
}

function isStaticMeshComp(comp) {
    return /StaticMeshComponent/i.test(enemyClassOf(comp));
}

function sourceEntry(source) {
    const bones = collectBones(source);
    return {
        name: describe(source),
        cls: enemyClassOf(source),
        asset: componentAssetName(source),
        bones: bones.size,
        rig: bodyBoneHits(source),
        socket: nameOf(attempt(() => source.GetAttachSocketName())),
        parent: describe(attempt(() => source.GetAttachParent())),
        bonesSet: bones,
    };
}

function reportEntry(entry) {
    return {
        name: entry.name, cls: entry.cls, asset: entry.asset, bones: entry.bones,
        rig: entry.rig, socket: entry.socket, parent: entry.parent,
    };
}

// A prop's follow bone decides whether it travels with the dance. Hair and head
// accessories are bound to the skull even when their attach parent is the body
// mesh, so a name/parent hint must win over the cloth's own bone list: the first
// shared bone in a cloth asset is usually the pelvis, and following it left hair
// and buns floating once the torso moved. Only after that do socket, then the
// shared-bone fallback (pelvis for skirts) apply.
function rigFind(name) {
    if (!name) return '';
    if (rig.byName.has(name)) return name;
    const lower = name.toLowerCase();
    for (const key of rig.byName.keys()) {
        if (key.toLowerCase() === lower) return key;
    }
    return '';
}

function enemyPropFollow(entry) {
    const text = (entry.name + ' ' + entry.asset + ' ' + entry.parent).toLowerCase();
    const head = rigFind('Head');
    if (head && /hair|head|bun|brow|lash|face|ear|hat|horn|mask|crown/.test(text)) return head;
    const socket = entry.socket || '';
    const bare = socket.replace(/[_\s-]*socket$/i, '');
    const socketBone = bare && !/^none$/i.test(bare) ? rigFind(bare) : '';
    if (socketBone) return socketBone;
    for (const name of entry.bonesSet) {
        if (/^root$/i.test(name)) continue;
        if (rig.byName.has(name)) return name;
    }
    return 'pelvis';
}

// A cloned cloth starts from its asset's reference pose, and its sim then
// resolves that empty copy into a bunched-up blob; cloning also loses the
// boss's own material overrides. Keep the live component instead: the body is
// hidden without propagating, the prop stays visible in its real shape, and
// followEnemyProps drives it from the bind world transform. Everything is
// restored when the dance ends.
function liveEnemyProp(source, entry) {
    // Some templates carry a static component whose mesh was never assigned
    // (MoTian_HeadOther). It renders nothing, so there is nothing to carry;
    // calling it a failure would flag a boss that is visually intact.
    if (isStaticMeshComp(source) && !entry.asset && !attempt(() => source.GetStaticMesh())) {
        return { action: 'empty', reason: 'no asset' };
    }
    const world = transformOf(attempt(() => source.K2_GetComponentToWorld()));
    if (!world) return { action: 'fail', reason: 'transform' };
    const pair = {
        comp: source, source, bones: entry.bonesSet, mode: 'attach', live: true,
        baseWorld: world, baseHead: null, follow: enemyPropFollow(entry),
    };
    return { action: 'attach', pair, via: 'live', follow: pair.follow };
}

function attachedActorList(actor) {
    const out = [];
    const arr = [];
    const filled = attempt(() => actor.GetAttachedActors(arr, true, true));
    const list = filled !== undefined ? arr : attempt(() => actor.Children);
    if (Array.isArray(list)) {
        for (const child of list) if (child) out.push(child);
        return out;
    }
    const count = list ? (attempt(() => list.Num()) || 0) : 0;
    for (let i = 0; i < count; i++) {
        const child = attempt(() => list.Get(i));
        if (child) out.push(child);
    }
    return out;
}

function enemyAttachedActors(actor) {
    const out = [];
    for (const child of attachedActorList(actor).slice(0, 16)) {
        out.push(describe(child) + ' [' + nameOf(attempt(() => child.GetClass().GetName())) + ']');
    }
    return out;
}

// The copy's bones must first mirror the boss's frozen stance, exactly like the
// player's captureLivePose: the prop's bind world and the head reference have to
// come from the same pose or the first prop frame jumps. bodyWorld lifts the
// component-space dance delta into world space.
function captureEnemyPropBases() {
    const body = enemyDance && enemyDance.copies[0];
    if (!body) return;
    attempt(() => body.comp.CopyPoseFromSkeletalComponent(body.source));
    enemyDance.bodyWorld = transformOf(attempt(() => body.comp.K2_GetComponentToWorld()));
    for (const pair of enemyDance.copies) {
        if (pair.mode !== 'attach') continue;
        pair.body = body;
        if (pair.leaderSwapped) continue;
        const name = pair.follow || 'Head';
        const at = readBoneLocation(body.comp, name);
        const q = readBoneQuat(body.comp, name, 'enemy');
        pair.baseHead = at && q ? { t: at, r: q } : null;
    }
}

// Same math as the player's followProps, lifted into world space: a prop is not
// in the dance skeleton, so it is moved as a whole by the delta of the bone its
// socket rides. Driving the world transform avoids depending on which component
// the prop was attached to (body vs head mesh have different origins).
function followEnemyProps() {
    if (!enemyDance) return;
    const base = enemyDance.bodyWorld;
    for (const pair of enemyDance.copies) {
        if (pair.mode !== 'attach' || !pair.live || pair.dropped || !pair.baseWorld) continue;
        // Leader-swapped props ride the dancing copy through the game's own bone
        // propagation; writing their world too would apply the move twice.
        if (pair.leaderSwapped) continue;
        const name = pair.follow || 'Head';
        const ref = rig.byName.get(name);
        const at = enemyPose.get(name);
        const delta = enemyDeltas.get(name);
        if (!ref || !at || !delta) continue;
        let move;
        if (pair.baseHead) {
            const now = { t: at.t, r: at.r };
            move = trMul(now, trInv(pair.baseHead));
        } else {
            const body = enemyDance.copies[0];
            const bind = body && body.binds && body.binds.get(name);
            const bindShift = qRotate(delta, bind ? bind.t : ref.t);
            move = {
                t: [at.t[0] - bindShift[0], at.t[1] - bindShift[1], at.t[2] - bindShift[2]],
                r: delta,
            };
        }
        const world = base ? trMul(trMul(trMul(base, move), trInv(base)), pair.baseWorld)
            : trMul(move, pair.baseWorld);
        setWorld(pair.comp, world);
    }
}

// ------------------------------------------------------- part follow probe
// The only reliable way to tell a part that follows from one that froze is
// where it actually is. Every prop kept for the show gets a probe bone (its
// follow bone, or pelvis/Head/root if it has them); the probe's world point is
// sampled through the dance, and a part that never moved while the body did is
// flagged `static` in show.enemy.report. Bone probe wins over component origin
// because leader-posed cloth moves bones, not the component world.
function dist3(a, b) {
    return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
}

function boneWorldPoint(comp, name) {
    if (!comp || !name) return null;
    const at = readBoneLocation(comp, name);
    const world = attempt(() => comp.K2_GetComponentToWorld());
    const tr = transformOf(world);
    if (!at || !tr) return null;
    const s = world && world.Scale3D && typeof world.Scale3D.X === 'number'
        ? [world.Scale3D.X, world.Scale3D.Y, world.Scale3D.Z] : [1, 1, 1];
    const moved = qRotate(tr.r, [at[0] * s[0], at[1] * s[1], at[2] * s[2]]);
    return [tr.t[0] + moved[0], tr.t[1] + moved[1], tr.t[2] + moved[2]];
}

function probeBoneOf(comp, bones) {
    const has = name => {
        if (bones && bones.has && bones.has(name)) return true;
        return (attempt(() => comp.GetBoneIndex(name)) || -1) >= 0;
    };
    for (const name of ['Head', 'head', 'pelvis', 'root', 'hand_r', 'hand_l']) {
        if (has(name)) return name === 'head' ? 'Head' : name;
    }
    return '';
}

function motionWatchPoint(w) {
    if (w.probe) return boneWorldPoint(w.comp, w.probe);
    const tr = transformOf(attempt(() => w.comp.K2_GetComponentToWorld()));
    return tr ? tr.t : null;
}

function sampleEnemyMotion() {
    const dance = enemyDance;
    if (!dance || !dance.watch || !dance.watch.length) return;
    if (Date.now() - enemyStartedAt < 700) return;
    dance.motionTick = (dance.motionTick || 0) + 1;
    if (dance.motionTick % 4) return;
    const primary = dance.copies.find(pair => pair.mode === 'world');
    if (!primary) return;
    if (!dance.bodyStart) dance.bodyStart = boneWorldPoint(primary.comp, 'pelvis');
    const nowPelvis = boneWorldPoint(primary.comp, 'pelvis');
    const bodyMoved = dance.bodyStart && nowPelvis ? dist3(nowPelvis, dance.bodyStart) : 0;
    dance.bodyMoved = Math.max(dance.bodyMoved || 0, bodyMoved);
    const moved = dance.bodyMoved;
    if (enemyReport) enemyReport.bodyMoved = Math.round(moved);
    for (const w of dance.watch) {
        if (attempt(() => w.comp.IsValid()) === false) continue;
        const at = motionWatchPoint(w);
        if (!at || !w.start) continue;
        const d = dist3(at, w.start);
        if (d > w.moved) w.moved = d;
        const row = dance.report.find(item => item.name === w.name);
        if (!row) continue;
        row.moved = Math.round(w.moved * 10) / 10;
        row.static = moved > 12 && w.moved < Math.max(2, moved * 0.08);
    }
}

function enemySnapshot() {
    if (!enemyReport) return null;
    return {
        target: enemyReport.target,
        ageMs: Date.now() - enemyReport.at,
        meshes: enemyReport.meshes,
        copies: enemyReport.copies,
        props: enemyReport.props,
        weapons: enemyReport.weapons,
        actorsHidden: enemyReport.actorsHidden,
        hidden: enemyReport.hidden,
        bones: enemyReport.bones,
        matches: enemyReport.matches,
        scale: enemyReport.scale || 0,
        bodyMoved: enemyReport.bodyMoved || 0,
        sweeps: enemyReport.sweeps || 0,
        reshow: enemyReport.reshow || 0,
        adopted: enemyReport.adopted || 0,
        leaders: enemyReport.leaders || 0,
        reattached: enemyReport.reattached || 0,
        clones: enemyReport.clones || 0,
        drift: Math.round(enemyDance ? enemyDrift(enemyDance) : (enemyReport.drift || 0)),
        tickPaused: enemyReport.tickPaused || 0,
        muted: enemyReport.muted === true,
        ticksLive: pausedSourceTicks.length,
        still: enemyReport.report.filter(item => item.static).map(item => item.name),
        missing: enemyReport.report.filter(item => item.action === 'fail')
            .map(item => item.name + ' (' + item.reason + ')'),
        report: enemyReport.report,
        actors: enemyReport.actors,
    };
}

function makeEnemyCopy(actor, source) {
    const skinned = attempt(() => source.GetSkinnedAsset()) || attempt(() => source.GetSkeletalMeshAsset());
    if (!skinned) return null;
    const created = attempt(() => actor.AddComponentByClass(
        UE.PoseableMeshComponent.StaticClass(), true, new UE.Transform(), false));
    if (!created) return null;
    const bound = tryValue(() => { created.SetSkinnedAssetAndUpdate(skinned, true); return true; });
    if (!bound.ok) { attempt(() => actor.K2_DestroyComponent(created)); return null; }
    keepCopyVisible(created);
    const count = attempt(() => source.GetNumMaterials()) || 0;
    for (let i = 0; i < count; i++) {
        const material = attempt(() => source.GetMaterial(i));
        if (material) attempt(() => created.SetMaterial(i, material));
    }
    attempt(() => created.SetVisibility(false, true));
    attempt(() => created.SetHiddenInGame(true, false));
    attempt(() => created.SetComponentTickEnabled(true));
    // The target is frozen for the whole show, so one world transform at creation
    // is enough and the component-space pose carries the dance.
    const world = attempt(() => source.K2_GetComponentToWorld());
    if (world) attempt(() => created.K2_SetWorldTransform(world));
    const bones = new Set();
    for (const name of collectBones(source)) {
        if (rig.byName.has(name)) bones.add(name);
    }
    // Read the bound copy's ref pose now: this is the boss's own skeleton. The
    // dance pose rebuilds translations from these bone offsets, so a boss built
    // on longer bones dances at its own size instead of folding to Hun scale.
    const binds = new Map();
    for (const name of bones) {
        const tr = attempt(() => created.GetBoneTransformByName(name, boneSpace('component')));
        if (!tr || !tr.Translation || typeof tr.Translation.X !== 'number') continue;
        const ref = rig.byName.get(name);
        binds.set(name, {
            p: ref.p || 'None',
            t: [tr.Translation.X, tr.Translation.Y, tr.Translation.Z],
            r: tr.Rotation && typeof tr.Rotation.W === 'number'
                ? qNorm([tr.Rotation.X, tr.Rotation.Y, tr.Rotation.Z, tr.Rotation.W]) : ref.r,
            s: tr.Scale3D && typeof tr.Scale3D.X === 'number'
                ? [tr.Scale3D.X, tr.Scale3D.Y, tr.Scale3D.Z] : (ref.s || [1, 1, 1]),
        });
    }
    return { comp: created, source, bones, binds, mode: 'world' };
}

function bindRatio(pair) {
    if (!pair || !pair.binds || pair.binds.size < 10) return 0;
    const pelvis = pair.binds.get('pelvis');
    const head = pair.binds.get('Head') || pair.binds.get('head');
    const refP = rig.byName.get('pelvis');
    const refH = rig.byName.get('Head');
    if (!pelvis || !head || !refP || !refH) return 0;
    const span = Math.hypot(head.t[0] - pelvis.t[0], head.t[1] - pelvis.t[1], head.t[2] - pelvis.t[2]);
    const ref = Math.hypot(refH.t[0] - refP.t[0], refH.t[1] - refP.t[1], refH.t[2] - refP.t[2]);
    if (!(span > 0.01 && ref > 0.01)) return 0;
    return Math.round(span / ref * 100) / 100;
}

// A hidden body keeps ticking its animation blueprint, and its notify events
// spawn Niagara and Wwise events at bone sockets that no SetVisibility call can
// suppress. Freeze the animation at the source while it is off stage and put it
// back on every path out of the show. Garments that were repointed at the copy
// are the ones on stage and must keep ticking; only hidden skinned sources are
// paused.
function pauseSourceTick(comp) {
    if (!comp) return false;
    const key = describe(comp);
    if (!key) return false;
    if (pausedSourceTicks.some(item => item.key === key)) return false;
    if (attempt(() => comp.IsComponentTickEnabled()) === false) return false;
    if (attempt(() => { comp.SetComponentTickEnabled(false); return true; }) !== true) return false;
    pausedSourceTicks.push({ key, comp });
    return true;
}

function pauseHiddenSourceTicks(comps, keepKeys) {
    let paused = 0;
    for (const comp of comps || []) {
        if (!comp || (keepKeys && keepKeys.has(describe(comp)))) continue;
        // Only a skinned component has an animation to stop; a Niagara or plain
        // scene component answers no anim instance and has to keep simulating.
        if (attempt(() => comp.GetAnimInstance()) === undefined) continue;
        if (pauseSourceTick(comp)) paused++;
    }
    return paused;
}

function restoreSourceTicks() {
    const list = pausedSourceTicks;
    pausedSourceTicks = [];
    let count = 0;
    for (const item of list) {
        if (attempt(() => item.comp.IsValid()) === false) continue;
        if (attempt(() => { item.comp.SetComponentTickEnabled(true); return true; }) === true) count++;
    }
    return count;
}

// A swapped garment is leader-posed to the dance copy but still parented to the
// boss's own mesh. The copy is world-pinned while the boss's mesh rides the
// pawn, so a displacement skill drags the garment frame away and hair/clothes
// render metres from the dancer. Parent it to the copy with one offset measured
// in the copy's own frame, exactly like the player's own cloth.
function attachClothToCopy(pair, target) {
    if (!pair || !pair.comp || !target || !target.comp) return false;
    pair.clothTarget = target.comp;
    const bodyWorld = transformOf(attempt(() => target.comp.K2_GetComponentToWorld()));
    const clothWorld = transformOf(attempt(() => pair.comp.K2_GetComponentToWorld()));
    pair.clothPinWorld = clothWorld || null;
    if (!bodyWorld || !clothWorld) return false;
    pair.clothRelToBody = trMul(trInv(bodyWorld), clothWorld);
    const attached = attempt(() => {
        pair.comp.K2_AttachToComponent(target.comp, 'None', 2, 2, 2, false);
        return setRelative(pair.comp, transformToUE(pair.clothRelToBody));
    }) === true;
    pair.clothAttached = attached;
    return attached;
}

function actorLocation(actor) {
    const at = attempt(() => actor && actor.K2_GetActorLocation());
    return at && typeof at.X === 'number' ? [at.X, at.Y, at.Z] : null;
}

function enemyDrift(dance) {
    if (!dance || !dance.home) return 0;
    const at = actorLocation(dance.actor);
    if (!at) return dance.drift || 0;
    const dist = Math.hypot(at[0] - dance.home[0], at[1] - dance.home[1], at[2] - dance.home[2]);
    if (!(dist > (dance.drift || 0))) return dance.drift || 0;
    dance.drift = dist;
    return dist;
}

// A displacement skill can leave a body double of the boss as its own actor (a
// shadow clone), or replace the frozen pawn; neither is a component of
// dance.actor, so the component sweep never sees them. Anything near the player
// that carries one of the boss's own mesh assets is that double.
function actorOwnsAssets(actor, assets, cache) {
    const key = describe(actor);
    if (!key) return false;
    const known = cache.get(key);
    if (known !== undefined) return known;
    let shared = false;
    for (const comp of enemyMeshSources(actor)) {
        const asset = componentAssetName(comp);
        if (asset && assets.has(asset)) { shared = true; break; }
    }
    cache.set(key, shared);
    return shared;
}

function sweepBossClones(dance) {
    const gs = attempt(() => UE.GameplayStatics);
    const context = pawn || gameInstance;
    const cls = attempt(() => UE.Character && UE.Character.StaticClass()) ||
        attempt(() => UE.Pawn && UE.Pawn.StaticClass());
    if (!gs || !context || !cls || typeof gs.GetAllActorsOfClass !== 'function') return 0;
    if (!dance.assets || !dance.assets.size) return 0;
    const arr = [];
    tryValue(() => gs.GetAllActorsOfClass(context, cls, arr));
    let items = null;
    if (arr.length === 1 && arr[0] && typeof arr[0].Num === 'function') {
        const n = attempt(() => arr[0].Num()) || 0;
        items = [];
        for (let i = 0; i < n; i++) items.push(attempt(() => arr[0].Get(i)));
    } else if (arr.length) {
        items = arr;
    }
    if (!items) return 0;
    const reach = DANCE_RANGE_CM * 3;
    let hidden = 0;
    for (const actor of items) {
        if (!actor || actor === dance.actor || actor === pawn) continue;
        const key = describe(actor);
        if (!key || dance.cloneSeen.has(key)) continue;
        const dist = actorDistance(actor);
        if (!(dist >= 0 && dist <= reach)) continue;
        dance.cloneSeen.add(key);
        if (attempt(() => actor.IsHidden()) === true) continue;
        if (!actorOwnsAssets(actor, dance.assets, dance.cloneAssets)) continue;
        // Hide the double's own parts instead of the actor: a shadow double the
        // game dissolves or hides mid-show must stay gone. Hiding the actor and
        // then unhiding it at the end is what left a duplicate body on stage.
        const comps = [];
        for (const comp of bossSceneComponents(actor)) {
            if (attempt(() => comp.IsVisible()) !== true) continue;
            if (attempt(() => { comp.SetVisibility(false, false); comp.SetHiddenInGame(true, false); return true; }) !== true) continue;
            comps.push(comp);
        }
        if (!comps.length) continue;
        dance.cloneHidden.push({ actor, comps });
        dance.clones.push(key);
        hidden++;
    }
    return hidden;
}

function beginEnemyDance(actor) {
    endEnemyDance();
    if (!actor || !settings.enemyDance) return false;
    const sources = enemyMeshSources(actor)
        .filter(item => attempt(() => item.IsVisible()) !== false);
    const entries = sources.map(source => ({ source, entry: sourceEntry(source) }));
    // Only meshes on the Hun skeleton can take the pose. Cloth is handled as a
    // carried prop even when it shares bones: a PoseableMesh copy cannot hold a
    // cloth asset, and a class copy simulates on its own.
    const bodies = entries.filter(item => !isClothMesh(item.source) &&
        !looksLikeWeapon(item.source) && isDanceRigged(item.source));
    if (!bodies.length) {
        note('enemy.dance', { skip: 'no danceable mesh', meshes: sources.length });
        return false;
    }
    const matches = Array.from(collectBones(bodies[0].source)).filter(name => rig.byName.has(name)).length;
    if (matches < ENEMY_BONE_MIN) {
        note('enemy.dance', { skip: 'bone match', matches, total: rig.order.length });
        return false;
    }
    const copies = [];
    const targets = new Map();
    for (const item of bodies) {
        const pair = makeEnemyCopy(actor, item.source);
        if (!pair) continue;
        copies.push(pair);
        targets.set(item.entry.name, pair);
    }
    if (!copies.length) {
        note('enemy.dance', { skip: 'copy failed', meshes: bodies.length });
        return false;
    }
    const report = [];
    let props = 0;
    let weapons = 0;
    for (const item of entries) {
        const entry = item.entry;
        if (bodies.indexOf(item) >= 0) {
            const made = targets.get(entry.name);
            report.push({ ...reportEntry(entry), action: made ? 'copy' : 'fail',
                reason: made ? '' : 'copy' });
            if (!made) weapons++;
            continue;
        }
        if (looksLikeWeapon(item.source)) {
            weapons++;
            report.push({ ...reportEntry(entry), action: 'weapon' });
            continue;
        }
        const made = liveEnemyProp(item.source, entry);
        if (made.action === 'empty') {
            report.push({ ...reportEntry(entry), action: 'empty', reason: made.reason });
            continue;
        }
        if (made.pair) {
            props++;
            copies.push(made.pair);
            report.push({ ...reportEntry(entry), action: 'attach',
                via: made.via, follow: made.follow });
        } else {
            weapons++;
            report.push({ ...reportEntry(entry), action: 'fail', reason: made.reason });
        }
    }
    // Clothes are separate skinned components leader-posed to a body mesh: their
    // own simulation reads the leader's bones, so sliding the component world
    // (the fallback followEnemyProps uses) still leaves sleeves and hanging
    // pieces frozen in the boss's stance. Repoint the leader at the dancing copy
    // instead and the game's own bone propagation carries the whole cloth; the
    // old leader goes back when the show ends.
    const copyOf = source => copies.find(pair => pair.mode === 'world' &&
        describe(pair.source) === describe(source)) || null;
    const primaryCopy = copies.find(pair => pair.mode === 'world') || null;
    for (const pair of copies) {
        if (!pair.live) continue;
        const leader = attempt(() => pair.comp.GetLeaderPoseComponent()) ||
            attempt(() => pair.comp.LeaderPoseComponent) ||
            attempt(() => pair.comp.MasterPoseComponent) || null;
        pair.leaderOld = leader || null;
        pair.leaderName = leader ? describe(leader) : '';
        const target = (leader && copyOf(leader)) || primaryCopy;
        if (!target) continue;
        pair.leaderTarget = target.comp;
        const swapped = attempt(() => { pair.comp.SetLeaderPoseComponent(target.comp, true, true); return true; }) === true;
        if (!swapped) continue;
        keepCopyVisible(pair.comp);
        pair.clothParentOld = attempt(() => pair.comp.GetAttachParent()) || null;
        pair.clothSocketOld = nameOf(attempt(() => pair.comp.GetAttachSocketName())) || 'None';
        pair.clothRelBefore = attempt(() => pair.comp.GetRelativeTransform()) || null;
        attachClothToCopy(pair, target);
        const now = attempt(() => pair.comp.GetLeaderPoseComponent());
        // A build without the getter cannot confirm the repoint, but the setter
        // itself never lies: it either ran or threw.
        pair.leaderSwapped = !now || describe(now) === describe(target.comp);
    }
    for (const pair of copies) {
        if (!pair.live) continue;
        const row = report.find(item => item.name === describe(pair.comp));
        if (!row) continue;
        row.leader = pair.leaderName || '';
        row.swapped = !!pair.leaderSwapped;
    }
    // A cloth whose leader could not be repointed still copies the hidden body's
    // own bones frame for frame, so it keeps dancing the boss's old action
    // around a frozen body. Nothing else can drive a skinned cloth correctly;
    // hand it to the hide sweep instead of leaving it on screen.
    for (const pair of copies) {
        if (!pair.live || !pair.leaderOld || pair.leaderSwapped) continue;
        pair.dropped = true;
        const row = report.find(item => item.name === describe(pair.comp));
        if (row) { row.action = 'fail'; row.reason = 'leader'; row.swapped = false; }
    }
    // Everything the boss was doing before the freeze keeps running underneath
    // the show: the hidden body still ticks its idle animation, and socket
    // children — weapons, trails, spawned effect planes — ride those bones even
    // though the mesh is invisible. Only what the dance actually drives stays
    // on screen; every other part is hidden and restored in endEnemyDance. A
    // body whose copy failed goes too: a frozen limb on a dancing body reads
    // worse than the report entry that says it was dropped.
    const keep = new Set();
    for (const pair of copies) {
        if (pair.dropped) continue;
        if (pair.mode === 'world' || pair.live) keep.add(describe(pair.comp));
    }
    const hidden = [];
    const hide = comp => {
        if (!comp || keep.has(describe(comp))) return;
        attempt(() => comp.SetVisibility(false, false));
        attempt(() => comp.SetHiddenInGame(true, false));
        hidden.push(comp);
    };
    for (const item of entries) hide(item.source);
    // Meshes are not the whole actor: a boss mid-swing can also carry a niagara
    // burst, a trail or a spawn-effect plane on a plain scene component.
    for (const comp of bossSceneComponents(actor)) {
        if (keep.has(describe(comp))) continue;
        if (attempt(() => comp.IsVisible()) !== true) continue;
        hide(comp);
    }
    for (const pair of copies) {
        if (pair.mode !== 'world') continue;
        attempt(() => pair.comp.SetVisibility(true, true));
        attempt(() => pair.comp.SetHiddenInGame(false, false));
    }
    // Weapon actors (BP_Weapon_*) and effect actors are separate actors attached
    // to the boss, so hiding the boss's own components leaves them riding the
    // still-animating hidden body. They are not part of the dance; hide them for
    // the show and restore after.
    const hiddenActors = [];
    for (const child of attachedActorList(actor)) {
        if (attempt(() => child.IsHidden()) === true) continue;
        if (attempt(() => { child.SetActorHiddenInGame(true); return true; }) === true) hiddenActors.push(child);
    }
    enemyDance = {
        actor, copies, hidden, hiddenActors, keep, bones: copies[0].bones.size, matches,
        report, watch: [], sweeps: 0, reshow: 0, adopted: 0, leaders: 0,
        reattached: 0, clones: [], cloneHidden: [], drift: 0,
        cloneSeen: new Set(), cloneAssets: new Map(),
        assets: new Set(entries.map(item => item.entry.asset).filter(Boolean)),
        home: actorLocation(actor),
        // Head can sit on a separate head mesh, so take the copy that has it.
        scale: bindRatio(copies.find(pair => pair.binds && pair.binds.get('Head')) || copies[0]),
    };
    enemyClip = pickEnemyClip(clip.id);
    if (showHint && settings.actionHint) setTestHint(showHint + ' · 敌 ' + enemyClip.id);
    enemyStartedAt = Date.now();
    captureEnemyPropBases();
    // The stance is captured; now freeze the hidden originals. Their animation
    // blueprints are what keep spawning attack effects and sounds at bone
    // sockets, and every garment that is on stage is leader-posed to a copy, so
    // only the hidden skinned sources get paused.
    const stageKeep = new Set();
    for (const pair of copies) {
        if (pair.live && !pair.dropped) stageKeep.add(describe(pair.comp));
    }
    const tickPaused = pauseHiddenSourceTicks(hidden, stageKeep);
    const muted = stopActorAudio(actor);
    // Watch every part that stays visible for the show: if one of them never
    // moves while the body dances, it is a part we failed to carry and the
    // report says so directly instead of needing a screenshot. Sampled after
    // the stance snapshot so the capture itself does not count as movement.
    for (const pair of copies) {
        if (pair.mode !== 'attach' || !pair.live || pair.dropped) continue;
        const probe = probeBoneOf(pair.comp, pair.bones);
        const start = probe ? boneWorldPoint(pair.comp, probe)
            : (transformOf(attempt(() => pair.comp.K2_GetComponentToWorld())) || null);
        if (!start) continue;
        enemyDance.watch.push({ comp: pair.comp, name: describe(pair.comp), probe,
            start: Array.isArray(start) ? start : start.t, moved: 0 });
    }
    const watch = enemyDance.watch;
    enemyReport = {
        at: Date.now(), target: describe(actor), meshes: sources.length,
        copies: bodies.length, props, weapons, hidden: hidden.length,
        actorsHidden: hiddenActors.length,
        bones: enemyDance.bones, matches, report,
        scale: enemyDance.scale, watched: watch.length,
        tickPaused, muted,
        actors: enemyAttachedActors(actor),
    };
    note('enemy.dance', { meshes: bodies.length, props, weapons, hiddenActors: hiddenActors.length,
        bones: enemyDance.bones, matches, clip: enemyClip.id, rate: ENEMY_RATE,
        scale: enemyDance.scale, watched: watch.length, tickPaused, muted });
    return true;
}

// The hidden original body keeps running its own animation, so its head is no
// longer where the dance started. Re-snapshot that stance into the copies and
// carry the world-driven props onto it before anything is shown again; this is
// the frame that used to reveal a boss with its hair left on the old position.
function syncEnemyPropsToSource(dance) {
    if (!dance) return;
    const body = dance.copies.find(pair => pair.mode === 'world');
    if (!body) return;
    for (const pair of dance.copies) {
        if (pair.mode !== 'world') continue;
        attempt(() => pair.comp.CopyPoseFromSkeletalComponent(pair.source));
    }
    const base = transformOf(attempt(() => body.comp.K2_GetComponentToWorld())) || dance.bodyWorld;
    for (const pair of dance.copies) {
        if (!pair.live || pair.leaderSwapped || !pair.baseWorld) continue;
        const name = pair.follow || 'Head';
        const at = readBoneLocation(body.comp, name);
        const q = readBoneQuat(body.comp, name, 'end');
        if (!at || !q || !pair.baseHead || !base) { setWorld(pair.comp, pair.baseWorld); continue; }
        const move = trMul({ t: at, r: q }, trInv(pair.baseHead));
        setWorld(pair.comp, trMul(trMul(trMul(base, move), trInv(base)), pair.baseWorld));
    }
}

function endEnemyDance() {
    // Ticks are restored even when no dance object survived: freezeEnemy runs a
    // frame earlier, and a show torn down before the copy was built must not
    // leave the partner's mesh frozen for the rest of the session.
    restoreSourceTicks();
    const dance = enemyDance;
    if (!dance) return;
    enemyDance = null;
    enemyPoseTick = 0;
    enemySweepAt = 0;
    enemyClip = null;
    enemyStartedAt = 0;
    enemyPose.clear();
    enemyDeltas.clear();
    syncEnemyPropsToSource(dance);
    // Hide the copies before they are destroyed: a component whose destroy is
    // deferred can still render one frame, and by then the props have moved back
    // to the boss — the detached-hair frame. Invisible copies leave nothing to
    // see while the swap completes.
    for (const pair of dance.copies) {
        if (pair.mode !== 'world') continue;
        attempt(() => pair.comp.SetVisibility(false, false));
        attempt(() => pair.comp.SetHiddenInGame(true, false));
    }
    for (const pair of dance.copies) {
        if (!pair.live || !pair.leaderSwapped) continue;
        attempt(() => pair.comp.SetLeaderPoseComponent(pair.leaderOld, true, true));
        // The copy is about to be destroyed: hand the garment back to the boss's
        // own mesh first, or the attach target vanishes with the dance.
        if (pair.clothParentOld) {
            attempt(() => pair.comp.K2_AttachToComponent(pair.clothParentOld,
                pair.clothSocketOld || 'None', 2, 2, 2, false));
            if (pair.clothRelBefore) setRelative(pair.comp, pair.clothRelBefore);
        }
        pair.clothAttached = false;
        pair.clothTarget = null;
    }
    for (const pair of dance.copies) {
        if (pair.mode !== 'world') continue;
        // The copy lives on the boss actor, so destroying it there is enough.
        attempt(() => dance.actor.K2_DestroyComponent(pair.comp));
    }
    // Live props are the game's own components; put them back where they were
    // rather than despawn them.
    for (const pair of dance.copies) {
        if (!pair.live || pair.leaderSwapped || !pair.baseWorld) continue;
        if (attempt(() => pair.comp.IsValid()) === false) continue;
        setWorld(pair.comp, pair.baseWorld);
    }
    for (const child of dance.hiddenActors || []) {
        if (attempt(() => child.IsValid()) === false) continue;
        attempt(() => child.SetActorHiddenInGame(false));
    }
    // Doubles we hid part by part. A double the game destroyed or hid during the
    // show stays gone: only parts whose actor is still in play come back.
    for (const entry of dance.cloneHidden || []) {
        if (!entry || attempt(() => entry.actor.IsValid()) === false) continue;
        if (attempt(() => entry.actor.IsHidden()) === true) continue;
        for (const comp of entry.comps) {
            if (attempt(() => comp.IsValid()) === false) continue;
            attempt(() => comp.SetVisibility(true, false));
            attempt(() => comp.SetHiddenInGame(false, false));
        }
    }
    for (const source of dance.hidden) {
        if (attempt(() => source.IsValid()) === false) continue;
        // Non-propagating: children that were already hidden when the show began
        // (a sheathed weapon under a body mesh) must stay hidden.
        attempt(() => source.SetVisibility(true, false));
        attempt(() => source.SetHiddenInGame(false, false));
    }
}

// Runs at the player's write rate. The old 30Hz half-rate gate was the source of
// the "juddering" partner: every other frame the boss's animation blueprint got
// to write its own idle pose over the dance.
function applyEnemyPose(tr) {
    if (!enemyDance) return;
    enemyPoseTick++;
    const source = enemyClip || clip;
    const frames = Math.max(1, source.frames);
    // Loop the enemy take when it is shorter than the show so it never freezes
    // mid-dance while the player is still going.
    const rawFrame = (Date.now() - enemyStartedAt) / 1000 * source.fps * ENEMY_RATE;
    const index = Math.floor(rawFrame) % frames;
    const next = (index + 1) % frames;
    const alpha = rawFrame - Math.floor(rawFrame);
    const stride = source.names.length;
    // The boss copy is world-pinned, so its travel is a skeleton-root shift on
    // top of the bind pose instead of a component move (which would leave live
    // props and cloth behind).
    const bossTravel = Number(settings.bossTravel) || 0;
    const base = index * 6;
    const nextBase = next * 6;
    const lerpPelvis = k => source.pelvis
        ? i16(source.pelvis, base + k) / 10 * (1 - alpha) + i16(source.pelvis, nextBase + k) / 10 * alpha
        : 0;
    let pelvisOffset = [lerpPelvis(0) * bossTravel, lerpPelvis(2) * bossTravel, lerpPelvis(4) * bossTravel];
    if (source.yawQ) pelvisOffset = qRotate(source.yawQ, pelvisOffset);
    const drivers = new Map();
    for (let i = 0; i < stride; i++) {
        const a = readQuat(source.data, index, i, stride);
        let q = alpha <= 0 ? a : qSlerp(a, readQuat(source.data, next, i, stride), alpha);
        if (source.yawQ) q = qMul(source.yawQ, q);
        drivers.set(source.names[i], q);
    }
    // Rotation-only retarget on the boss's own bind: the clip contributes
    // rotations, translations are rebuilt from the enemy's bone offsets. A Hun
    // boss binds like the rig so nothing changes; a giant keeps its proportions.
    // The widest bone set (the body, not a separate head mesh) becomes the
    // shared enemyPose that prop follow reads.
    let primary = null;
    for (const pair of enemyDance.copies) {
        if (pair.mode !== 'world' || !pair.binds || pair.binds.size < 10) continue;
        if (!primary || pair.binds.size > primary.binds.size) primary = pair;
    }
    const primaryBinds = primary ? primary.binds : null;
    if (primaryBinds) computeEnemyPoseInto(primaryBinds, enemyPose, enemyDeltas, drivers, pelvisOffset);
    else computePoseInto(enemyPose, enemyDeltas, drivers, pelvisOffset);
    for (const pair of enemyDance.copies) {
        if (pair.mode !== 'world') continue;
        let poseOut = enemyPose;
        if (pair.binds && pair.binds.size >= 10 && pair.binds !== primaryBinds) {
            if (!pair.poseCache) pair.poseCache = { pose: new Map(), deltas: new Map() };
            computeEnemyPoseInto(pair.binds, pair.poseCache.pose, pair.poseCache.deltas, drivers, pelvisOffset);
            poseOut = pair.poseCache.pose;
        }
        for (const name of rig.order) {
            if (!pair.bones.has(name)) continue;
            const state = poseOut.get(name);
            if (!state) continue;
            const ref = rig.byName.get(name);
            fillTransform(tr, state.t, state.r, state.s || ref.s || [1, 1, 1]);
            attempt(() => pair.comp.SetBoneTransformByName(name, tr, 1));
        }
    }
    followEnemyProps();
    sampleEnemyMotion();
}

// The frozen boss keeps ticking its own animation blueprint underneath the
// show, and a state change inside it can re-show a part the first sweep hid or
// spawn a fresh effect actor — the sub-second flash of body parts/clothes.
// (The clip data was checked frame by frame: rotations normalised and smooth,
// so the flash is the boss's own action, not the dance.) Re-assert the hide
// set, keep our own copy visible through the boss's vanish beats, and put a
// cloth leader back if the game repointed it. Same-asset doubles are swept every
// other pass: a displacement can show another body of the boss mid-dance.
let enemySweepAt = 0;
function enforceEnemyDance(now) {
    const dance = enemyDance;
    if (!dance || now - enemySweepAt < 200) return;
    enemySweepAt = now;
    dance.sweeps++;
    // Some bosses swap or destroy their own actor for a teleport. The dance copy
    // is a component of that actor, so there is nothing left to drive; drop the
    // co-dance instead of leaving hidden parts and a frozen body behind (the
    // player's action keeps playing). The arena sweep after the show still runs.
    if (attempt(() => dance.actor.IsValid()) === false) {
        note('enemy.lost', { sweeps: dance.sweeps, actor: describe(dance.actor) });
        endEnemyDance();
        return;
    }
    let reshow = 0;
    let adopted = 0;
    let paused = 0;
    for (const comp of dance.hidden) {
        if (attempt(() => comp.IsValid()) === false) continue;
        if (attempt(() => comp.IsVisible()) !== true) continue;
        attempt(() => comp.SetVisibility(false, false));
        attempt(() => comp.SetHiddenInGame(true, false));
        reshow++;
    }
    for (const comp of bossSceneComponents(dance.actor)) {
        if (dance.keep.has(describe(comp))) continue;
        if (attempt(() => comp.IsVisible()) !== true) continue;
        attempt(() => comp.SetVisibility(false, false));
        attempt(() => comp.SetHiddenInGame(true, false));
        dance.hidden.push(comp);
        adopted++;
        // A part the game spawned mid-show carries its own animation; it is off
        // stage now, so its notifies must not reach the ears or the screen.
        paused += pauseHiddenSourceTicks([comp], null);
    }
    for (const child of attachedActorList(dance.actor)) {
        if (dance.hiddenActors.indexOf(child) >= 0) continue;
        if (attempt(() => child.IsHidden()) === true) continue;
        if (attempt(() => { child.SetActorHiddenInGame(true); return true; }) === true) {
            dance.hiddenActors.push(child);
            adopted++;
        }
    }
    let leaders = 0;
    for (const pair of dance.copies) {
        if (!pair.live || !pair.leaderSwapped || pair.dropped) continue;
        if (attempt(() => pair.comp.IsValid()) === false) continue;
        const current = attempt(() => pair.comp.GetLeaderPoseComponent());
        if (current && describe(current) === describe(pair.leaderTarget)) continue;
        attempt(() => pair.comp.SetLeaderPoseComponent(pair.leaderTarget, true, true));
        leaders++;
    }
    // A displacement skill moves the boss's own mesh frame while the copy stays
    // pinned; that is what carried hair and clothes off stage. The garment is
    // parented to the copy, so put it back if the blueprint re-attached it, and
    // fall back to its bind world where the attach call is unavailable.
    let reattached = 0;
    for (const pair of dance.copies) {
        if (!pair.live || !pair.leaderSwapped || !pair.clothTarget) continue;
        const comp = pair.comp;
        if (attempt(() => comp.IsValid()) === false) continue;
        const parent = attempt(() => comp.GetAttachParent());
        if (parent && describe(parent) === describe(pair.clothTarget)) continue;
        const attached = attempt(() => {
            comp.K2_AttachToComponent(pair.clothTarget, 'None', 2, 2, 2, false);
            return pair.clothRelToBody ? setRelative(comp, transformToUE(pair.clothRelToBody)) : false;
        }) === true;
        pair.clothAttached = attached;
        if (attached) { reattached++; continue; }
        if (pair.clothPinWorld) {
            attempt(() => comp.K2_SetWorldTransform(transformToUE(pair.clothPinWorld), false, false));
            reattached++;
        }
    }
    enemyDrift(dance);
    // Same-asset doubles are swept during the show (every other 200 ms pass) and
    // their parts are re-hidden each pass, because the double's own blueprint
    // keeps lighting them up. At the end the parts still in play are handed back,
    // which is what can leave a second body on stage next to the boss.
    let clones = 0;
    if (dance.sweeps % 2 === 0) clones = sweepBossClones(dance);
    for (const entry of dance.cloneHidden) {
        if (!entry || attempt(() => entry.actor.IsValid()) === false) continue;
        for (const comp of bossSceneComponents(entry.actor)) {
            if (attempt(() => comp.IsVisible()) !== true) continue;
            attempt(() => comp.SetVisibility(false, false));
            attempt(() => comp.SetHiddenInGame(true, false));
            if (entry.comps.indexOf(comp) < 0) entry.comps.push(comp);
            clones++;
        }
    }
    // The partner's own skills can hide the actor for a vanish beat of a
    // displacement, and hiding the actor hides our copies with it. The copy is
    // what the player is dancing with, so put it back: the original parts stay
    // hidden component-by-component, so re-showing the actor reveals only it.
    let revived = 0;
    if (attempt(() => dance.actor.IsHidden()) === true) {
        attempt(() => { dance.actor.SetActorHiddenInGame(false); return true; });
        revived++;
    }
    for (const pair of dance.copies) {
        if (pair.mode !== 'world' || (pair.live && pair.dropped)) continue;
        if (attempt(() => pair.comp.IsValid()) === false) continue;
        if (attempt(() => pair.comp.IsVisible()) !== true) revived++;
        // Non-propagating: children of the copy are the stage props, not ours.
        attempt(() => pair.comp.SetVisibility(true, false));
        attempt(() => pair.comp.SetHiddenInGame(false, false));
    }
    // A live prop whose leader could not be repointed is the boss's own cloth
    // still following the hidden body; it stays off screen for the show.
    for (const pair of dance.copies) {
        if (!pair.live || !pair.dropped) continue;
        if (attempt(() => pair.comp.IsValid()) === false) continue;
        attempt(() => pair.comp.SetVisibility(false, false));
        attempt(() => pair.comp.SetHiddenInGame(true, false));
    }
    // A part that came back or a fresh effect actor means the boss's side is
    // still producing: the Wwise one-shot it just sent goes with it. One call
    // per change is enough; this runs at most five times a second.
    let muted = false;
    if (reshow || adopted) muted = stopActorAudio(dance.actor);
    if (reshow || adopted || leaders || reattached || revived || clones) {
        dance.reshow += reshow;
        dance.adopted += adopted;
        dance.leaders += leaders;
        dance.reattached += reattached;
        dance.revived = (dance.revived || 0) + revived;
        if (enemyReport) {
            for (const pair of dance.copies) {
                if (!pair.live) continue;
                const row = enemyReport.report.find(item => item.name === describe(pair.comp));
                if (!row) continue;
                const parent = attempt(() => pair.comp.GetAttachParent());
                row.attached = !!parent && !!pair.clothTarget &&
                    describe(parent) === describe(pair.clothTarget);
                if (pair.clothAttached !== undefined) row.cloth = !!pair.clothAttached;
            }
            enemyReport = { ...enemyReport, at: Date.now(), hidden: dance.hidden.length,
                actorsHidden: dance.hiddenActors.length + dance.cloneHidden.length, sweeps: dance.sweeps,
                reshow: dance.reshow, adopted: dance.adopted, leaders: dance.leaders,
                reattached: dance.reattached, clones: dance.clones.length,
                revived: dance.revived || 0,
                drift: Math.round(dance.drift || 0),
                tickPaused: (enemyReport.tickPaused || 0) + paused,
                muted: enemyReport.muted || muted };
        }
        note('enemy.sweep', { sweeps: dance.sweeps, reshow, adopted, leaders, reattached,
            revived, clones, paused, muted });
    }
}

function faceTarget(actor) {
    faceYaw(pawn, actor);
    faceYaw(actor, pawn);
}

function validateCandidate(candidate, maxDist) {
    if (!candidate || !candidate.actor) return null;
    const reach = Number(maxDist) > 0 ? Number(maxDist) : DANCE_RANGE_CM;
    const dist = actorDistance(candidate.actor);
    if (!(dist >= 0 && dist <= reach)) return null;
    const health = healthInfo(candidate.actor);
    if (!health.hasAttributeSetBase) return null;
    if (typeof health.current === 'number' && health.current <= 0) return null;
    return { actor: candidate.actor, dist, health };
}

function faceSelf(actor) {
    faceYaw(pawn, actor);
}

// The lock target lives on the targeting component, the execution component or
// the controller depending on the build; the pawn's own target keys cover the
// rest. Only an actor can become the ranged target.
function lockedTarget() {
    const sources = [];
    const comp = findTargetComp();
    if (comp) sources.push(comp);
    if (execComp) sources.push(execComp);
    const pc = playerControllerNow();
    if (pc) sources.push(pc);
    sources.push(pawn);
    for (const source of sources) {
        for (const key of TARGET_KEYS) {
            const raw = readRaw(source, key);
            if (raw === undefined || raw === null || typeof raw !== 'object') continue;
            if (raw === pawn || !isActorLike(raw)) continue;
            return raw;
        }
    }
    return null;
}

function isLiveRangedTarget(actor) {
    if (!actor || actor === pawn) return false;
    const dist = actorDistance(actor);
    if (!(dist >= 0 && dist <= RANGED_TARGET_CM)) return false;
    const health = healthInfo(actor);
    if (!health.hasAttributeSetBase) return false;
    if (typeof health.current === 'number' && health.current <= 0) return false;
    if (isDeadState(enemyState(actor))) return false;
    return true;
}

// Prefer whatever the game already locked, then the nearest live character in
// range. The wide pass is forced and its cache write is undone so the E offer
// and melee trigger keep their 500 cm view.
function findRangedTarget() {
    const locked = lockedTarget();
    if (isLiveRangedTarget(locked)) {
        return { actor: locked, dist: actorDistance(locked), via: 'lock' };
    }
    const savedCache = scanCache;
    const savedAt = scanCacheAt;
    let scan = null;
    try {
        scan = scanEnemyPawns(true, RANGED_TARGET_CM);
    } finally {
        scanCache = savedCache;
        scanCacheAt = savedAt;
    }
    const actor = scan && scan.actor;
    if (isLiveRangedTarget(actor)) {
        return { actor, dist: actorDistance(actor), via: 'nearest' };
    }
    return { actor: null, dist: -1, via: 'none' };
}

// Walking/running is the cancel the user asked for; the stick has no named key,
// so the pawn's velocity is the source of truth for it.
function attackMoving() {
    // Only the player's own movement keys cancel the swipe. Pawn velocity used
    // to count too, but the camera-follow nudge and any knockback push the pawn
    // past 50 cm/s and cut the attack 80 ms in, so damage never landed.
    const pc = playerControllerNow();
    if (!pc) return false;
    for (const name of RANGED_MOVE_KEYS) {
        if (pcKeyDown(pc, name) === true) return true;
    }
    return false;
}

function updatePrompt() {
    if (!armed || showState !== 'idle' || allowUntil > Date.now() ||
        settings.trigger !== 'prompt' || settings.mode === 'open') {
        setPrompt('');
        return;
    }
    if (!offerCandidate()) {
        setPrompt('');
        return;
    }
    if (!promptWidget && !ensurePrompt()) return;
    setPrompt(PROMPT_TEXT);
}

function executionSpecs(asc) {
    const now = Date.now();
    if (execSpecCache.length && now - execSpecsAt < 250) return execSpecCache;
    execSpecsAt = now;
    const list = [];
    for (const spec of abilitySpecs(asc)) {
        const ability = attempt(() => spec.Ability);
        if (!ability) continue;
        const cls = shortClass(ability);
        if (!/BDEx|BEx|SEx|GEx|BEd|BDEd|Execution|Backstab/i.test(cls)) continue;
        list.push({ spec, ability, cls });
    }
    execSpecCache = list;
    return list;
}

function activeExecAbilities() {
    const asc = findAsc();
    if (!asc) return [];
    const out = [];
    for (const item of executionSpecs(asc)) {
        const active = Number(attempt(() => item.spec.ActiveCount));
        if (Number.isFinite(active) && active > 0) out.push(item);
    }
    return out;
}

function specByHandle(asc, handle) {
    if (!asc || typeof handle !== 'number' || !Number.isFinite(handle)) return null;
    for (const spec of abilitySpecs(asc)) {
        const value = attempt(() => spec.Handle.Handle);
        if (value === handle) return spec;
    }
    return null;
}

function execInfo() {
    const comp = findExecComponent();
    if (!comp) return null;
    const info = attempt(() => comp.CurrentExecutionInfo);
    if (!info) return null;
    const handle = attempt(() => info.ExecutionHandle.Handle);
    const executed = attempt(() => info.ExecutedHandle.Handle);
    const target = attempt(() => info.Target) || null;
    let executedCls = '';
    if (typeof executed === 'number') {
        let spec = target ? specByHandle(ascOf(target), executed) : null;
        if (!spec) spec = specByHandle(findAsc(), executed);
        if (spec) executedCls = shortClass(attempt(() => spec.Ability)) || '';
    }
    let executorCls = '';
    if (typeof handle === 'number') {
        const spec = specByHandle(findAsc(), handle);
        if (spec) executorCls = shortClass(attempt(() => spec.Ability)) || '';
    }
    return {
        target: target && target !== pawn ? target : null,
        executor: attempt(() => info.Executor) || null,
        isTarget: attempt(() => info.IsTarget),
        handle: typeof handle === 'number' ? handle : null,
        executedHandle: typeof executed === 'number' ? executed : null,
        executedCls,
        executorCls,
    };
}

function actorOfComponent(comp) {
    if (!comp) return null;
    const owner = attempt(() => comp.GetOwner()) || attempt(() => comp.Owner);
    if (owner) return owner;
    return attempt(() => comp.GetOuter()) || null;
}

// SelectedTarget is keyed by channel; the game resolves the E execution through 'Execution'.
let selProbe = null;
function selectedTargetCandidate() {
    const comp = findExecComponent();
    if (!comp) { selProbe = { err: 'no comp' }; return null; }
    const map = attempt(() => comp.SelectedTarget);
    if (!map) { selProbe = { err: 'no map' }; return null; }
    const probe = { num: simple(attempt(() => map.Num())), get: typeof attempt(() => map.Get) };
    selProbe = probe;
    for (const channel of ['Execution', 'ExecutionA', 'Counter', 'Special', 'Execute']) {
        const point = attempt(() => map.Get(channel));
        if (!point) { probe[channel] = null; continue; }
        const sock = attempt(() => point.SocketComponent);
        const actor = actorOfComponent(sock);
        probe[channel] = { sock: !!sock, actor: actor ? describe(actor) : '' };
        if (!actor || actor === pawn) continue;
        const valid = validateCandidate({ actor });
        if (valid) return { ...valid, channel };
    }
    return null;
}

// The engine's execution threshold sits around 38% HP on regular enemies; a
// little headroom keeps the offer up without flagging healthy targets.
const DANCE_HP_RATIO = 0.4;
let hpScanAt = 0;
let hpScanHit = null;

// Fallback availability while the anim block keeps the native widget from
// spawning: the enemy under the player's blade at executable HP. The actor scan
// behind it is far too heavy for the 5 Hz offer tick, so it runs at 1 Hz and the
// result is re-validated on every use.
function lowHealthCandidate(now) {
    // The actor scan under this is the single most expensive idle call; skip it
    // entirely while another signal already holds an offer.
    if (offer && offerCandidate()) return null;
    if (now - hpScanAt > (settings.scan === 'normal' ? 1500 : 3000)) {
        hpScanAt = now;
        const found = findEnemyTarget();
        const actor = found && found.actor && found.actor !== pawn ? found.actor : null;
        const health = actor ? healthInfo(actor) : null;
        const alive = !!health && health.hasAttributeSetBase &&
            !(typeof health.current === 'number' && health.current <= 0);
        const low = alive && !(typeof health.ratio === 'number' && health.ratio > DANCE_HP_RATIO);
        hpScanHit = low ? { actor, dist: actorDistance(actor), health } : null;
    }
    return hpScanHit;
}

function execWindowCandidate(now) {
    const owner = execWidgetOwner(findExecComponent());
    if (owner) {
        const valid = validateCandidate({ actor: owner });
        if (valid) return { ...valid, via: 'widget' };
    }
    const selected = selectedTargetCandidate();
    if (selected) return { ...selected, via: 'selected' };
    const low = lowHealthCandidate(now);
    if (low) {
        const valid = validateCandidate({ actor: low.actor });
        if (valid) return { ...valid, via: 'lowhp' };
    }
    return null;
}

// Ground truth without CurrentExecutionInfo: the executed ability runs on the target's ASC.
function enemyExecutingTarget() {
    const scan = scanEnemyPawns();
    for (const item of (scan.candidates || []).slice(0, 6)) {
        const asc = ascOf(item.actor);
        if (!asc) continue;
        for (const spec of abilitySpecs(asc)) {
            const active = Number(attempt(() => spec.ActiveCount));
            if (!(active > 0)) continue;
            const cls = shortClass(attempt(() => spec.Ability)) || '';
            if (!/BEd|SEx|GEx|Exec|Backstab/i.test(cls)) continue;
            const valid = validateCandidate({ actor: item.actor });
            if (valid) return { ...valid, via: 'enemyAbility', cls };
        }
    }
    return null;
}

// Same scan on any ASC (the target's BEd ability runs its own timeline).
function activeExecAbilitiesOn(actor) {
    const asc = ascOf(actor);
    if (!asc) return [];
    const out = [];
    for (const spec of abilitySpecs(asc)) {
        const active = Number(attempt(() => spec.ActiveCount));
        if (!(active > 0)) continue;
        const ability = attempt(() => spec.Ability);
        const cls = ability ? shortClass(ability) : '';
        if (!/BEd|BDEd|SEd|GEd|BEx|BDEx|SEx|GEx|Execution|Executed|Backstab|Grab|Assassin/i.test(cls)) continue;
        out.push({ spec, ability, cls });
    }
    return out;
}

// Never end the target-side executed ability: ending it runs the native death path.
// Stopping the montage is enough to suppress the animation and its kill task.
function cancelExecutionPair(list, info, target) {
    // CurrentExecutionInfo is empty on most activation paths, so the committed-pair
    // test alone missed the player's execution montage. A real execution ability
    // (never a plain SimpleExecution guard-break probe) may own it too.
    const committed = !!(info && info.target) || (list || []).some(item => isStrongExec(item.cls));
    cancelExecAbilities(list || [], committed);
    if (!target) return;
    interruptEnemyExecution(target);
    note('exec.cleared', { target: describe(target), cls: info ? info.executedCls : '' });
}

function cancelExecAbilities(list, stopAnim) {
    for (const item of list) {
        attempt(() => item.ability.K2_CancelAbility());
        attempt(() => item.ability.K2_EndAbility());
    }
    // Stopping the montage unconditionally killed the player's attack when a
    // SimpleExecution probed during a guard break. Only a committed pair owns it.
    if (stopAnim) stopMontage(animInstance, 0.1);
}

// Wwise one-shots survive K2_CancelAbility; stopping the actors' sounds is the
// only way to keep a leaked execution's impact audio out of the dance. Hiding an
// actor never touches audio, so the co-dance needs the same call on the partner.
function stopActorAudio(actor) {
    if (!actor) return false;
    const gs = typeof UE !== 'undefined' ? attempt(() => UE.AkGameplayStatics) : null;
    if (!gs || typeof gs.StopActor !== 'function') return false;
    return attempt(() => { gs.StopActor(actor); return true; }) === true;
}

function silenceExecutionAudio(actor) {
    const stopped = stopActorAudio(pawn);
    if (actor) stopActorAudio(actor);
    return stopped;
}

// Wwise owns every in-game sound and its PostEvent bindings accept no external
// source, and this build ships no media player plugin, so a custom take can be
// neither a Wwise event nor a MediaPlayer source. The voice leaves the engine
// instead: this mod writes a request into the voice folder and the companion
// UE4SS Lua mod plays the WAV through a hidden PowerShell on the OS mixer.
const VOICE_TAKES = __VOICE_TAKES__;
const VOICE_MS = __VOICE_MS__;   // take lengths baked from the shipped WAVs, index 0 unused
let lastVoiceTake = 0;
let voiceSeq = 0;
let voiceReport = null;
let voiceNextAt = 0;

function pbzModDirectory(sub) {
    const K = UE.KismetSystemLibrary;
    const root = attempt(() => K.GetProjectContentDirectory()) || '';
    if (!root) return '';
    const normalized = /[\\/]$/.test(root) ? root : root + '/';
    const base = normalized + 'Paks/~mods/pbz-shoulai/';
    const absolute = attempt(() => K.ConvertToAbsolutePath(sub ? base + sub + '/' : base)) || '';
    if (!absolute) return '';
    return /[\\/]$/.test(absolute) ? absolute : absolute + '\\';
}

function voiceDirectory() {
    return pbzModDirectory('voice');
}

function lineDirectory() {
    const dir = voiceDirectory();
    return dir ? dir + 'lines\\' : '';
}

// ---------------------------------------------------------------- native bridge
// The UE4SS companion (PBZShoulaiNative) hooks the game's own execution entry
// and reads DeflectComponent.ReceiveFrames - the two native signals the PuerTS
// bindings do not expose. This side writes one intent line (armed / show / gen)
// and reads the answer (hook result, incoming frame). Files, not sockets: the
// voice companion already proved this route and it needs no new bindings.
// State changes are written on the next tick; an unchanged line is only
// refreshed every 5 s as a liveness beacon, so idle play stops rewriting it 2x/s.
const BRIDGE_WRITE_MS = 5000;
const BRIDGE_READ_MS = 150;
const NATIVE_GUARD_S = 0.2;
let showSeq = 0;
let bridgeSeq = 0;
let bridgeAt = 0;
let bridgeStateKey = '';
let bridgeWrite = null;
let nativeReadAt = 0;
let nativeBridge = null;
let nativeExecSeq = 0;
let nativeExecSeen = false;
let nativeInterruptAt = 0;

function bridgeDirectory() {
    return pbzModDirectory('');
}

function writeBridge(now, force) {
    const stateKey = showState + '|' + showKind + '|' + showSeq + '|' + (armed ? 1 : 0) + '|' + settings.mode + '|' + (modUnlocked ? 1 : 0);
    if (!force && stateKey === bridgeStateKey && now - bridgeAt < BRIDGE_WRITE_MS) return;
    bridgeStateKey = stateKey;
    bridgeAt = now;
    bridgeSeq += 1;
    const dir = bridgeDirectory();
    if (!dir) {
        bridgeWrite = { ok: false, error: 'no directory', seq: bridgeSeq };
        return;
    }
    const text = [
        'v=1',
        'seq=' + bridgeSeq,
        'gen=' + showSeq,
        'state=' + showState,
        'kind=' + (showKind || ''),
        'armed=' + (armed ? 1 : 0),
        'target=' + (danceTarget ? describe(danceTarget) : ''),
        'at=' + Math.round(now),
    ].join('\n') + '\n';
    bridgeWrite = {
        ok: tryValue(() => UE.EasyCsv.SaveStringToFileWithFullPath(text, dir + 'bridge.txt')).ok,
        seq: bridgeSeq,
        gen: showSeq,
        state: showState,
        kind: showKind,
        armed,
        at: now,
    };
}

function tickNativeBridge(now) {
    writeBridge(now, false);
    if (now - nativeReadAt < BRIDGE_READ_MS) return;
    nativeReadAt = now;
    const dir = bridgeDirectory();
    if (!dir) return;
    const text = readTextFile(dir + 'native.json');
    if (!text) {
        nativeBridge = { ok: false, error: 'missing' };
        return;
    }
    const data = attempt(() => JSON.parse(text));
    if (!data || typeof data !== 'object') {
        nativeBridge = { ok: false, error: 'bad json' };
        return;
    }
    nativeBridge = data;
    // Takeover: the Lua pre-hook skipped the native execution, so no widget, FX
    // or scheduled kill exists. Start the dance on the target the player was
    // already offered instead of waiting for evidence that will never appear.
    if (data.exec && typeof data.exec.seq === 'number') {
        if (!nativeExecSeen) {
            // A file with no exec event is the normal idle state; arm the
            // baseline so the very first real event is not swallowed.
            nativeExecSeen = true;
            nativeExecSeq = data.exec.seq > 0 ? data.exec.seq : 0;
        }
        if (data.exec.seq !== nativeExecSeq) {
            nativeExecSeq = data.exec.seq;
            if (data.exec.skipped && showState === 'idle' && armed && started &&
                settings.mode !== 'open' && settings.trigger === 'prompt') {
                const cand = offerCandidate() || selectedTargetCandidate();
                if (cand) {
                    pendingExec = null;
                    note('exec.hook', { via: 'native', target: describe(cand.actor), gen: data.exec.gen });
                    startShow(cand.actor);
                }
            }
        }
    } else {
        nativeExecSeen = true;
    }
    // ReceiveFrames is populated by the game while the player holds stance, so
    // this only fires when the user already has guard up; it is a safety net,
    // not a replacement for the hurt interrupt.
    const inc = data.incoming;
    if (!inc || typeof inc.eta !== 'number' || !Number.isFinite(inc.eta)) return;
    if (showState === 'dance' && showKind === 'attack' && settings.attackInterrupt &&
        data.gen === showSeq && inc.eta <= NATIVE_GUARD_S && inc.eta >= -0.15) {
        if (now - nativeInterruptAt > 400) {
            nativeInterruptAt = now;
            note('attack.native', { eta: inc.eta, dodge: inc.isDodge === true, strength: inc.strength || '' });
            interruptShow(now, inc.isDodge ? 'native-dodge' : 'native-hit');
        }
    }
}

const VOICE_FIT_SLACK_MS = 250;
// The player's chant must be over when the action is, not merely near its end:
// this safety margin covers the daemon's poll and WAV load jitter.
const VOICE_TAIL_SAFETY_MS = 200;

// A take that outlasts the remaining show time by more than the chaining slack
// would talk over the fade-out and after the player has control again, so the
// pool only holds takes that still fit. An empty pool means the tail is too
// short: leave the current take playing instead of starting a clipped one.
function pickVoiceTake(remaining, overflow, slack) {
    const extra = typeof slack === 'number' ? slack : VOICE_FIT_SLACK_MS;
    const limited = typeof remaining === 'number' && remaining > 0;
    const pool = [];
    for (let i = 1; i <= VOICE_TAKES; i++) {
        if (VOICE_TAKES > 1 && i === lastVoiceTake) continue;
        if (limited && (VOICE_MS[i] || 3000) > remaining + extra) continue;
        pool.push(i);
    }
    // The attack clips are shorter than every take. A line that runs a second
    // past the swipe is better than a silent attack, so fall back to the
    // shortest take instead of skipping the voice entirely.
    if (!pool.length && overflow) {
        let shortest = 0;
        for (let i = 1; i <= VOICE_TAKES; i++) {
            if (VOICE_TAKES > 1 && i === lastVoiceTake) continue;
            if (!shortest || (VOICE_MS[i] || 3000) < (VOICE_MS[shortest] || 3000)) shortest = i;
        }
        if (shortest) pool.push(shortest);
    }
    if (!pool.length) return 0;
    const take = pool[Math.floor(Math.random() * pool.length)] || 1;
    lastVoiceTake = take;
    return take;
}

function writeVoiceRequest(name, text) {
    const dir = voiceDirectory();
    if (!dir) return false;
    return tryValue(() => UE.EasyCsv.SaveStringToFileWithFullPath(text, dir + name)).ok;
}

// The daemon bakes pan/gain into the WAV it hands to the OS player, so the
// panel's volume row is just the gain field every player request already
// carries. 1 leaves the file untouched (the daemon skips the mix step).
function voiceGain() {
    const value = Number(settings.voiceVolume);
    return Number.isFinite(value) && value > 0 && value <= 1 ? value : 1;
}

function playerVoiceBody(token, path) {
    return token + '\n' + path + '\n0\n' + voiceGain() + '\n';
}

function startVoice(remaining, overflow) {
    if (!VOICE_ENABLED || !settings.actionVoice) return;
    const now = Date.now();
    const dir = voiceDirectory();
    if (!dir) {
        voiceReport = { route: 'ue4ss', error: 'no voice directory' };
        return;
    }
    const at = Date.now();
    // The daemon may still be sitting in its 1 s gap when this request lands, so
    // the take only fits if delay + WAV ends before the clip does. Selecting
    // against that budget (no chaining slack) is what keeps the last syllables
    // inside the animation; when no take fits, this line is simply not played.
    const delay = channelStartDelay(playerChannelEndsAt, at);
    const strict = typeof remaining === 'number' && remaining > 0;
    const budget = strict ? remaining - delay - VOICE_TAIL_SAFETY_MS : remaining;
    const take = budget > 0 ? pickVoiceTake(budget, overflow, strict ? 0 : VOICE_FIT_SLACK_MS) : 0;
    if (!take) {
        const ms = Math.round(remaining || 0);
        voiceReport = {
            route: 'ue4ss', skipped: 'short', remaining: ms,
            delay: Math.round(delay), budget: Math.round(budget || 0),
        };
        note('voice.skip', {
            remaining: ms, delay: Math.round(delay), budget: Math.round(budget || 0),
        });
        return;
    }
    const takeName = 'take' + (take < 10 ? '0' + take : String(take));
    const token = Date.now() + '-' + (++voiceSeq);
    const takeMs = VOICE_MS[take] || 3000;
    const requested = writeVoiceRequest('play.txt', playerVoiceBody(token, dir + takeName + '.wav'));
    if (requested) {
        playerChannelEndsAt = at + delay + takeMs + DAEMON_GAP_MS;
        // Only the L co-dance has a partner to answer; during an execution the
        // target is dying and must not chant back.
        if (showKind === 'action') startEnemyEcho(at);
    }
    // Chain the next take when this one runs out so the dance stays voiced; the
    // 150ms slack covers the daemon's poll plus load, which delays every start.
    // The daemon itself keeps a 1 s silence after the previous WAV ends, so
    // asking this early still leaves the full gap between the two lines.
    // The last take is left to finish on its own after the show ends.
    voiceNextAt = at + takeMs + 150;
    // The daemon stops whatever is playing before every Play(); this take now
    // owns the channel, and the contextual lines must wait it out.
    voiceEndAt = at + takeMs + 250;
    autoLineEndAt = 0;
    voiceReport = { route: 'ue4ss', take, takeName, token, requested, at, nextAt: voiceNextAt };
    note('voice.request', { take, requested });
}

function stopVoice() {
    voiceEndAt = 0;
    autoLineEndAt = 0;
    cancelPendingCaption('echo');
    if (!voiceReport) return;
    const token = Date.now() + '-' + (++voiceSeq);
    voiceReport.stopped = writeVoiceRequest('stop.txt', token + '\n');
    // An abort must silence the enemy channel too; a normal finish lets the
    // last lines run out on their own.
    writeVoiceRequest('stop2.txt', Date.now() + '-E' + (++voiceSeq) + '\n');
    note('voice.stop', { token, ok: voiceReport.stopped });
}

// The partner's channel runs on the player's clock: when the L take ends, a
// queued or playing echo is cut with it instead of overlapping the idle state.
function stopEnemyChannel(reason) {
    if (!enemyChannelEndsAt) return false;
    enemyChannelEndsAt = 0;
    const ok = writeVoiceRequest('stop2.txt', Date.now() + '-E' + (++voiceSeq) + '\n');
    note('voice.enemyStop', { reason: reason || '', ok });
    return ok;
}

// A class can map to several timbre packs; one individual keeps one of them for
// its whole life. The key comes from the spawned actor's own identity so two
// copies of the same blueprint draw different voices, while the same body keeps
// its voice across every dance.
const actorVoiceDirs = new Map();
function voiceHash(text) {
    let h = 2166136261;
    for (let i = 0; i < text.length; i++) {
        h ^= text.charCodeAt(i);
        h = Math.imul(h, 16777619);
    }
    return h >>> 0;
}
function voiceActorKey(actor) {
    const uid = attempt(() => actor.GetUniqueID());
    if (typeof uid === 'number' && uid > 0) return 'uid:' + uid;
    const raw = attempt(() => actor.GetName());
    if (raw !== undefined && raw !== null && raw !== '') return 'name:' + String(raw);
    return 'cls:' + (shortClass(actor) || '') + ':' + (describe(actor) || '');
}

// Beast blueprints sit on a quadruped/crow rig with no humanoid bones, so the
// co-dance copy cannot be pinned to them. Matching is exact on the class name:
// "BP_Monster_Dog" must not swallow the humanoid "BP_Monster_DogTamer".
function isNonHumanTarget(actor) {
    const list = ENEMY_VOICE && ENEMY_VOICE.nonHuman;
    if (!actor || !list || !list.length) return false;
    const raw = shortClass(actor) || '';
    const cls = (raw.split(/[.\\/]/).pop() || raw).toLowerCase().replace(/_c$/, '');
    return list.some(name => String(name).toLowerCase() === cls);
}

// Speaker names come from docs/敌人声线分类.xlsx (中文名), baked into names.json.
// Matching mirrors the voice routing: exact class substring, longest first.
function enemyClassName(actor) {
    return [shortClass(actor), describe(actor)].filter(Boolean).join(' ').toLowerCase();
}

function enemyNameFor(actor, dir) {
    // A dedicated boss pack already carries the proper name for its lines.
    const label = bossLabel(dir);
    if (label) return label;
    if (actor) {
        // Ordinary enemies use the codex name the game shows for their class.
        // The ActorConfig FText route is not usable: reading it through PuerTS
        // faults inside the engine, so names.json (generated from the game's
        // own enemy table) is the only source here.
        const table = ENEMY_VOICE && ENEMY_VOICE.names;
        if (table && table.length) {
            const hay = enemyClassName(actor);
            for (const rule of table) {
                const hit = (rule.match || []).some(word => hay.indexOf(String(word).toLowerCase()) >= 0);
                if (hit && rule.name) return rule.name;
            }
        }
    }
    return ENEMY_SPEAKER;
}

// Resolve the target's pack pool: class name (e.g. BP_Monster_FemaleThug_Molotov_C)
// is matched against map.json in order, so a specific family must precede any
// broader word in that table. No match falls back to the default pool.
function enemyVoiceEntry() {
    const actor = danceTarget;
    if (!actor || !ENEMY_VOICE || !ENEMY_VOICE.dirs) return null;
    const names = enemyClassName(actor);
    let dirs = null;
    for (const rule of ENEMY_VOICE.map || []) {
        const hit = (rule.match || []).some(word => names.indexOf(String(word).toLowerCase()) >= 0);
        if (hit) { dirs = rule.dirs || []; break; }
    }
    if (!dirs || !dirs.length) {
        dirs = ENEMY_VOICE.defaultDirs
            || (ENEMY_VOICE.default ? [ENEMY_VOICE.default] : []);
    }
    const pool = dirs.filter(dir => {
        const pack = ENEMY_VOICE.dirs[dir];
        return pack && pack.files && pack.files.length;
    });
    if (!pool.length) return null;
    // Named bosses map to a one-pack pool, so the hash only re-confirms their
    // dedicated voice; generic types spread their instances over the pool.
    const key = voiceActorKey(actor);
    let dir = actorVoiceDirs.get(key);
    if (!dir || pool.indexOf(dir) < 0) {
        dir = pool[voiceHash(key) % pool.length];
        actorVoiceDirs.set(key, dir);
    }
    const pack = ENEMY_VOICE.dirs[dir];
    // Round-robin would let one body change timbre between dances, so the take
    // is a function of the actor key: stable for its whole life, spread over
    // the folder for a crowd of the same type.
    const index = voiceHash(key + '|' + dir) % pack.files.length;
    return {
        dir,
        actor,
        name: enemyNameFor(actor, dir),
        file: pack.files[index],
        ms: pack.ms[index + 1] || 3000,
        text: pack.text[index + 1] || '',
        cls: shortClass(actor),
    };
}

function cameraView() {
    if (!pawn) return { loc: null, rot: null, src: 'none', manager: false };
    const pc = playerControllerNow();
    const manager = pc ? attempt(() => pc.PlayerCameraManager) : null;
    let loc = manager ? attempt(() => manager.GetCameraLocation()) : null;
    let rot = manager ? attempt(() => manager.GetCameraRotation()) : null;
    let src = loc && rot ? 'camera' : '';
    if (!loc || !rot) {
        // No camera manager binding: the control rotation still gives the view
        // yaw, and the pawn position is close enough to the camera origin.
        loc = attempt(() => pawn.K2_GetActorLocation());
        rot = attempt(() => pawn.GetControlRotation());
        src = 'control';
    }
    return { loc, rot, src: src || 'none', manager: !!manager };
}

// One static pan/attenuation value per utterance. The exec camera is stable
// while the line runs, and the OS player has no live mix controls, so the
// daemon bakes these two numbers into the WAV it plays.
function enemyVoiceMixFor(target) {
    if (!target || !pawn) return { pan: 0, gain: 1, src: 'none', dist: -1 };
    const view = cameraView();
    const loc = view.loc;
    const rot = view.rot;
    const src = view.src;
    const there = attempt(() => target.K2_GetActorLocation());
    if (!loc || !rot || !there) return { pan: 0, gain: 1, src: src || 'none', dist: -1 };
    const yaw = (Number(rot.Yaw) || 0) * Math.PI / 180;
    const dx = there.X - loc.X, dy = there.Y - loc.Y, dz = there.Z - loc.Z;
    const flat = Math.hypot(dx, dy);
    const dist = Math.round(Math.sqrt(dx * dx + dy * dy + dz * dz));
    // UE camera right is (-sin yaw, cos yaw); the projection is the pan.
    const pan = flat < 1 ? 0 : (dx * -Math.sin(yaw) + dy * Math.cos(yaw)) / flat;
    const gain = Math.max(0.35, Math.min(1, 1 - Math.max(0, dist - 200) / 1800 * 0.65))
        * voiceGain();
    return {
        pan: Math.round(Math.max(-0.8, Math.min(0.8, pan)) * 100) / 100,
        gain: Math.round(Math.max(0.03, gain) * 100) / 100,
        src,
        dist,
    };
}

function enemyVoiceMix() {
    return enemyVoiceMixFor(danceTarget);
}

// The enemy speaks on its own daemon channel (play2.txt → a second hidden
// PowerShell process), so it overlaps the protagonist's take instead of
// stealing a chant slot. Wwise never sees this channel, so the game's own boss
// voice is untouched. A priority request carries a fifth line `now`: the daemon
// skips the silence gap and stops whatever it is playing before this line.
function playEnemyFile(entry, now, priority) {
    const dir = voiceDirectory();
    if (!dir) return 0;
    const path = entry.file
        ? dir + 'enemy\\' + entry.dir + '\\' + entry.file
        : lineDirectory() + 'line' + (entry.line < 10 ? '0' : '') + entry.line + '.wav';
    const mix = enemyVoiceMixFor(entry.actor || danceTarget);
    const token = now + '-E' + (++voiceSeq);
    const delay = priority ? DAEMON_POLL_MS : channelStartDelay(enemyChannelEndsAt, now);
    const body = token + '\n' + path + '\n' + mix.pan + '\n' + mix.gain + '\n' + (priority ? 'now\n' : '');
    const requested = writeVoiceRequest('play2.txt', body);
    if (!requested) return 0;
    const ms = entry.ms || 3000;
    enemyChannelEndsAt = now + delay + ms + DAEMON_GAP_MS;
    note('voice.enemy', {
        dir: entry.dir || '', file: entry.file || '',
        cls: entry.cls || '', ms, priority: !!priority,
        pan: mix.pan, gain: mix.gain, src: mix.src, dist: mix.dist,
        requested, delay: Math.round(delay),
    });
    return delay;
}

// While the pair dances the partner answers on its own channel. A dedicated
// boss pack is a real monologue: lines 1-3 cycle, one per player take, and the
// answer interrupts whatever is playing so it lands with the take. An ordinary
// enemy has one fixed timbre for its whole life (`enemyVoiceEntry` hashes the
// actor, not the category), so every take repeats that same line; those answers
// queue instead of interrupting, which keeps each line intact and gives them
// the same 1 s gap the player's own takes use.
const ENEMY_ECHO_LINES = 3;
let enemyEchoIndex = 0;
function startEnemyEcho(now) {
    if (!VOICE_ENABLED || !settings.enemyVoice) return false;
    const entry = enemyVoice;
    if (!entry || entry.echo === false || !entry.dir) return false;
    const pack = ENEMY_VOICE && ENEMY_VOICE.dirs ? ENEMY_VOICE.dirs[entry.dir] : null;
    if (!pack || !pack.files || !pack.files.length) return false;
    const dedicated = !!bossLabel(entry.dir);
    let line = 0;
    let file = '';
    let ms = 3000;
    let text = '';
    if (dedicated) {
        const total = Math.min(ENEMY_ECHO_LINES, pack.files.length);
        // Advance the cycle only for a line that actually starts: a skipped
        // answer must not eat the partner's turn.
        line = (enemyEchoIndex % total) + 1;
        file = pack.files[line - 1];
        ms = pack.ms[line] || 3000;
        text = pack.text[line] || '';
    } else {
        // One body, one voice: the file was picked from the actor's own key when
        // the co-dance started, so a repeat returns the same timbre.
        file = entry.file;
        ms = entry.ms || 3000;
    }
    if (!file) return false;
    const actionNow = showState === 'dance' && showKind === 'action';
    const showEnd = danceStartedAt + clipMs;
    // A dedicated answer may be longer than the take that prompted it (bihai
    // lines 1-3 run 3.1-3.5 s, tiekuang line 2 is 4.1 s, while a player take is
    // 2.0-2.6 s), so interrupting the channel on every new take chopped the
    // previous answer and started the next one — heard as the same chant
    // restarting. Only use the daemon's `now` when the previous WAV has really
    // ended; while it still plays, queue behind it and let it finish.
    let priority = dedicated;
    if (actionNow) {
        const busy = now < enemyChannelEndsAt - DAEMON_GAP_MS - 40;
        const startAt = now + (busy || !dedicated ? channelStartDelay(enemyChannelEndsAt, now) : 0);
        if (busy) {
            priority = false;
            // A queued line that would still be talking at teardown is dropped;
            // the 300 ms tail covers the daemon poll and WAV load jitter.
            if (startAt + ms + 300 > showEnd) {
                note('voice.echoSkip', {
                    line, ms, left: Math.round(showEnd - now), queued: Math.round(startAt - now),
                });
                return false;
            }
        } else if (dedicated) {
            // Only a take about to end is skipped, since the show teardown would
            // cut the line mid-syllable.
            if (showEnd - now < 1200) {
                note('voice.echoSkip', { line, ms, left: Math.round(showEnd - now) });
                return false;
            }
        } else if (startAt + ms + 300 > showEnd) {
            // Ordinary enemies always queue, even when the channel is idle.
            note('voice.echoSkip', {
                line, ms, left: Math.round(showEnd - now), queued: Math.round(startAt - now),
            });
            return false;
        }
    }
    // Only an interrupting request invalidates a caption that has not shown yet;
    // queued lines keep theirs so a long answer is still quoted on screen.
    if (dedicated && priority) cancelPendingCaption('echo');
    const delay = playEnemyFile({ dir: entry.dir, file, ms, actor: entry.actor }, now, priority);
    if (!delay) return false;
    if (dedicated) enemyEchoIndex = line;
    const speaker = entry.name || bossLabel(entry.dir) || ENEMY_SPEAKER;
    // Only a dedicated boss pack has its own texts on lines 1-3; a category pack
    // labels every take "交出你的寿数", so an ordinary enemy's chant would be
    // misquoted on screen. Those enemies always show the 寿回 answer, never the
    // protagonist's 寿来 call.
    const body = dedicated ? (text || ENEMY_ECHO_BODY) : ENEMY_ECHO_BODY;
    // The partner's line takes the subtitle block over while it plays; the
    // protagonist's chant text comes back afterwards. The caption is held until
    // the daemon actually starts the WAV, not when the request is written.
    if (actionNow) {
        queueCaption('echo', now + delay, speaker, body, ms);
    } else {
        setSubtitleText(speaker, body);
    }
    note('voice.echo', {
        dir: entry.dir, file, line, ms, name: speaker,
        delay: Math.round(delay), queued: !priority, priority,
    });
    return true;
}

// The beast bark never had a co-dance partner to sync with, so it stays a
// single delayed line on the enemy channel.
function playEnemyVoice(now) {
    if (!enemyVoice || enemyVoice.played) return false;
    enemyVoice.played = true;
    return playEnemyFile(enemyVoice, now);
}

// ---------------------------------------------------------------- post-dance monologue
// Once the player's L dance ends, the enemy keeps talking on its own channel:
// one random line 2 s later, then one roll every 20 s
// (settings.enemyTalkChance, default 50%). The speaker is the enemy's own name
// from names.json / map.json labels. A new show, a lost body, death, pause or a
// cutscene ends the session.
const ENEMY_TALK_DELAY_MS = 2000;
const ENEMY_TALK_INTERVAL_MS = 20000;
const ENEMY_TALK_RETRY_MS = 1000;
let enemyTalk = null;

function bossLabel(dir) {
    const labels = ENEMY_VOICE && ENEMY_VOICE.labels;
    return (labels && dir && labels[dir]) || '';
}

function enemyTalkPick(talk) {
    const first = ENEMY_ECHO_LINES + 1;
    const count = talk.lines - ENEMY_ECHO_LINES;
    if (count <= 0) return 0;
    let line = first + Math.floor(Math.random() * count);
    // Two identical sentences in a row read as a stutter; shift once if the
    // random pick lands on the previous line and another one exists.
    if (count > 1 && line === talk.last) {
        line = first + ((line - first + 1 + Math.floor(Math.random() * (count - 1))) % count);
    }
    return line;
}

function startEnemyTalk(now, entry) {
    if (!VOICE_ENABLED || !settings.enemyVoice || !entry || !entry.dir) return null;
    // The post-dance monologue belongs to the dedicated boss packs. An ordinary
    // enemy says its single 寿回 chant and then stays silent; its category pack
    // has no lines written for a conversation.
    if (!bossLabel(entry.dir)) return null;
    const pack = ENEMY_VOICE.dirs[entry.dir];
    if (!pack || !pack.files || pack.files.length <= ENEMY_ECHO_LINES) return null;
    const name = entry.name || bossLabel(entry.dir) || ENEMY_SPEAKER;
    enemyTalk = {
        name, dir: entry.dir, actor: entry.actor || null,
        pack, lines: pack.files.length, first: ENEMY_ECHO_LINES + 1,
        startAt: now + ENEMY_TALK_DELAY_MS,
        nextAt: 0, played: 0, last: 0, hideAt: 0, showing: false, started: false,
    };
    note('voice.talkPlan', {
        name, dir: entry.dir, lines: pack.files.length,
        from: ENEMY_ECHO_LINES + 1, startAt: enemyTalk.startAt,
        intervalMs: ENEMY_TALK_INTERVAL_MS, chance: settings.enemyTalkChance,
    });
    return {
        name, dir: entry.dir, lines: pack.files.length,
        from: ENEMY_ECHO_LINES + 1, startAt: enemyTalk.startAt,
        intervalMs: ENEMY_TALK_INTERVAL_MS, chance: settings.enemyTalkChance,
    };
}

function enemyTalkLine(talk, now) {
    const actor = talk.actor;
    if (!actor || attempt(() => UE.KismetSystemLibrary.IsValid(actor)) === false) return false;
    const hp = healthInfo(actor);
    if (hp.hasAttributeSetBase && typeof hp.current === 'number' && hp.current <= 0) return false;
    const line = enemyTalkPick(talk);
    const file = talk.pack.files[line - 1];
    if (!file) return false;
    const ms = talk.pack.ms[line] || 3000;
    const text = talk.pack.text[line] || '';
    const delay = playEnemyFile({ dir: talk.dir, file, ms, actor }, now);
    if (!delay) return false;
    talk.played++;
    talk.last = line;
    talk.started = true;
    // The caption waits for the real start of the WAV, exactly like the dance
    // echo; showing it at request time read a beat ahead of the voice.
    queueCaption('talk', now + delay, talk.name, text, ms, talk);
    talk.hideAt = now + delay + ms;
    // The next roll starts 20 s after this line finishes, not after it starts.
    talk.nextAt = now + delay + ms + ENEMY_TALK_INTERVAL_MS;
    note('voice.talk', { name: talk.name, line, file, ms, nextAt: talk.nextAt, delay: Math.round(delay) });
    return true;
}

function cancelEnemyTalk(reason) {
    if (!enemyTalk) return;
    cancelPendingCaption('talk');
    const showing = enemyTalk.showing;
    note('voice.talkStop', {
        reason: reason || '', name: enemyTalk.name,
        dir: enemyTalk.dir, played: enemyTalk.played,
    });
    enemyTalk = null;
    if (showing && showState === 'idle') setSubtitle(false);
}

// The monologue is outside Wwise, so nothing else would pause it. Cut it when
// the player dies, the game pauses or a cutscene starts: the game's own dialogue
// must never end up under a mod voice line.
function enemyTalkInterrupted() {
    if (!pawn) return 'no-pawn';
    const hp = healthInfo(pawn);
    if (typeof hp.current === 'number' && hp.current <= 0) return 'dead';
    if (attempt(() => UE.GameplayStatics.IsGamePaused(gameInstance)) === true) return 'paused';
    for (const key of ['bIsInCinematicMode', 'bIsInCinematic', 'bIsPlayingCutscene',
        'bIsInCutscene', 'bInCinematicMode', 'bCinematicMode']) {
        if (readProp(gameInstance, key) === true) return 'cinematic';
    }
    return '';
}

function tickEnemyTalk(now) {
    const talk = enemyTalk;
    if (!talk) return;
    if (showState !== 'idle') { cancelEnemyTalk('show'); return; }
    const why = enemyTalkInterrupted();
    if (why) {
        writeVoiceRequest('stop2.txt', Date.now() + '-E' + (++voiceSeq) + '\n');
        cancelEnemyTalk(why);
        return;
    }
    if (talk.showing && now >= talk.hideAt) {
        talk.showing = false;
        // A contextual line may already own the pair; only hide when it does not.
        if (now >= lineCaptionUntil) setSubtitle(false);
    }
    if (now < talk.startAt) return;
    if (talk.showing) return;
    // The first line always plays (only its subject is random); defer it while
    // the player's own contextual line still owns the channel.
    if (!talk.started) {
        if (voiceBusy(now) || now < lineCaptionUntil) {
            talk.startAt = now + ENEMY_TALK_RETRY_MS;
            return;
        }
        if (!enemyTalkLine(talk, now)) cancelEnemyTalk('failed');
        return;
    }
    if (now < talk.nextAt) return;
    // The player's own contextual line currently owns the subtitle and the
    // channel; retry shortly so the two never overlap.
    if (voiceBusy(now) || now < lineCaptionUntil) {
        talk.nextAt = now + ENEMY_TALK_RETRY_MS;
        return;
    }
    const chance = Number(settings.enemyTalkChance) || 0;
    if (chance <= 0 || Math.random() >= chance) {
        talk.nextAt = now + ENEMY_TALK_INTERVAL_MS;
        note('voice.talkSkip', { at: now, chance: chance });
        return;
    }
    if (!enemyTalkLine(talk, now)) cancelEnemyTalk('failed');
}

// ---------------------------------------------------------------- contextual voice
// Twenty recorded lines ship in <voice>/lines and play through the same daemon
// as the dance takes. The daemon stops the current sound before every Play(),
// so there is exactly one channel: a new line must never start while the dance
// take or a queued line is still talking, and every trigger shares one cooldown.
const AUTO_LINES = 20;
const LINE_MS = __LINE_MS__;   // line lengths baked from the shipped WAVs, index 0 unused
const LINE_TEXT = __LINE_TEXT__;   // line captions in the same order as the WAVs
// Enemy packs are folders under voice/enemy, picked by the target's class name
// through the data-only map.json. Empty when the install ships only one pack.
const ENEMY_VOICE = __ENEMY_VOICE__;
// Intro narration (voice/intro): one WAV plus timed captions. Until it has been
// played the mod's gameplay features stay off; a long press of L starts it.
const INTRO = __INTRO__;
const AUTO_WINDOW_MS = 5000;
// Anything that swings or casts; an edge on one of these cancels the idle window.
// Held keys only count once: the edge is what marks a new action.
const ATTACK_KEYS = [
    'LeftMouseButton', 'RightMouseButton', 'E', 'Q', 'R', 'F', 'SpaceBar',
    'LeftShift', 'One', 'Two', 'Three', 'Four',
];

let voiceEndAt = 0;          // end of the action voice (dance take) on the channel
let autoLineEndAt = 0;       // end of the last contextual line on the channel
// The PowerShell daemon polls its request files every 100 ms and, when a sound
// is still playing, waits out that sound plus a 1000 ms gap before Stop-Sound
// and Play. A caption drawn at request time therefore leads the audio by up to
// a second; both channels are predicted here so captions land with the voice.
const DAEMON_POLL_MS = 120;
const DAEMON_GAP_MS = 1000;
let playerChannelEndsAt = 0;  // predicted end of the player WAV (start + length + gap)
let enemyChannelEndsAt = 0;   // the same for the play2.txt channel
let pendingCaptions = [];     // [{ kind, due, lead, body, ms, talk }]

function channelStartDelay(endsAt, now) {
    return Math.max(0, endsAt - now) + DAEMON_POLL_MS;
}

function queueCaption(kind, due, lead, body, ms, talk) {
    pendingCaptions.push({ kind, due, lead, body, ms, talk: talk || null });
}

function cancelPendingCaption(kind) {
    pendingCaptions = kind ? pendingCaptions.filter(item => item.kind !== kind) : [];
}

// One entry per requested WAV, displayed when its audio is predicted to start.
// Two echoes can be in flight at once (the partner's channel serialises them),
// so the queue is a list rather than a single slot.
function tickPendingCaption(now) {
    if (!pendingCaptions.length) return;
    const remain = [];
    for (const p of pendingCaptions) {
        if (now < p.due) { remain.push(p); continue; }
        if (p.kind === 'echo') {
            // A caption for a line that no longer has a dance to sit in is dropped.
            if (showState !== 'dance' || showKind !== 'action') continue;
            setSubtitle(true);
            setSubtitleText(p.lead, p.body);
            // Both sides are talking now: the partner keeps the bottom column and
            // the protagonist's line moves to the left edge instead of vanishing.
            // From here on it stays left for this dance, even between the
            // partner's lines.
            showLeftSubtitlePair();
            if (!subtitleLeftHold) {
                subtitleLeftHold = true;
                note('subtitle.leftHold', { at: Math.round(now - danceStartedAt) });
            }
            enemyCaptionUntil = now + p.ms + 400;
        } else if (p.kind === 'talk') {
            const talk = enemyTalk;
            if (!talk || p.talk !== talk || showState !== 'idle') continue;
            talk.showing = true;
            talk.hideAt = now + p.ms;
            setSubtitle(true);
            setSubtitleText(p.lead, p.body);
        } else if (p.kind === 'line') {
            if (showState !== 'idle') continue;
            setLineCaption(p.body);
            lineCaptionUntil = now + p.ms;
        }
    }
    pendingCaptions = remain;
}

let enemyVoice = null;       // partner voice resolved for the current show
let enemyVoiceDueAt = 0;     // beast-only single bark on the enemy channel
// A beast's bark trails the protagonist's opening line; a dancing partner
// answers each take directly (startEnemyEcho), so this delay only covers beasts.
const ENEMY_VOICE_DELAY_MS = 800;
let autoCooldownUntil = 0;   // global cooldown, starts when a line finishes
let lastAutoLine = 0;
let autoLineReport = null;
let autoWindow = null;
let autoWindowLast = null;
let autoBlockAt = 0;
let autoBlockValue = null;
let cursorHiddenSeen = false;
let lineCaption = null;
let lineCaptionText = '';
let lineCaptionUntil = 0;

// ---------------------------------------------------------------- intro unlock
// The session starts with every gameplay feature off: the execution block, the
// L dance, the attack trigger and both voice channels stay silent until the
// intro narration has played through. A long press of L is the only input that
// starts it, and the same L press after that keeps its normal action meaning.
const INTRO_HOLD_MS = 1200;
let modUnlocked = HARNESS;   // the headless rig drives features directly
let introState = null;
let gateLAt = 0;

function introDurationMs() {
    const end = Number(INTRO && INTRO.endMs) || 0;
    const lines = (INTRO && INTRO.lines) || [];
    const last = lines.length ? Number(lines[lines.length - 1].e) || 0 : 0;
    return Math.max(end, last);
}

function startIntro() {
    if (modUnlocked || introState) return false;
    const now = Date.now();
    const dir = voiceDirectory();
    const requested = dir && INTRO && INTRO.file
        ? writeVoiceRequest('play.txt',
            playerVoiceBody(now + '-I' + (++voiceSeq), dir + INTRO.file))
        : false;
    introState = {
        startedAt: now,
        next: 0,
        requested,
        durationMs: introDurationMs(),
        lines: (INTRO && INTRO.lines) || [],
    };
    // Anything left over from before the lock must not resurface the moment the
    // intro ends: drop the pending boss monologue and the contextual window.
    cancelEnemyTalk('intro');
    closeAutoVoiceWindow('intro', now);
    enemyVoice = null;
    enemyVoiceDueAt = 0;
    setPrompt('');
    lineCaption = null;
    lineCaptionUntil = 0;
    note('intro.start', { requested, file: INTRO && INTRO.file, lines: introState.lines.length });
    return true;
}

function tickIntro(now) {
    const st = introState;
    if (!st) return;
    const t = now - st.startedAt;
    while (st.next < st.lines.length && t >= (Number(st.lines[st.next].s) || 0)) {
        const line = st.lines[st.next];
        st.next += 1;
        if (line.text) {
            // Show first: setSubtitle(true) restores the chant pair, so the
            // caption has to be written after it.
            setSubtitle(true);
            setSubtitleText(line.who || '', line.text);
        }
        note('intro.cue', { index: st.next, at: Math.round(t) });
    }
    const current = st.next ? st.lines[st.next - 1] : null;
    if (subtitleShown && (!current || t >= (Number(current.e) || 0))) setSubtitle(false);
    if (t >= st.durationMs + 200) finishIntro(now);
}

function finishIntro(now) {
    const st = introState;
    if (!st) return;
    introState = null;
    modUnlocked = true;
    // 仅首次解锁 (the default) remembers this in the settings file.
    if (settings.unlockMode === 'once' && !settings.unlockedOnce) {
        settings.unlockedOnce = true;
        saveSettings();
    }
    setSubtitle(false);
    setPrompt('');
    const total = Math.round(now - st.startedAt);
    note('intro.done', { ms: total, requested: st.requested });
    if (typeof setOverlay === 'function') setOverlay('寿来 · 借寿术已觉醒');
}

// A contextual line reuses the same dialogue pair: name above, line below. It
// never runs during a show, so the dance subtitle and the spoken caption cannot
// collide on screen.
function ensureLineCaption() {
    return ensureSubtitle();
}

function setLineCaption(text) {
    if (!text) {
        lineCaptionText = '';
        if (subtitleShown) {
            setSubtitleText(SUBTITLE_LEAD, SUBTITLE_BODY);
            setSubtitle(false);
        }
        return;
    }
    if (!ensureSubtitle()) return;
    lineCaptionText = text;
    // setSubtitle(true) restores the chant pair, so it has to run before the
    // line is written: the other order showed the chant over the line's audio.
    setSubtitle(true);
    setSubtitleText(SUBTITLE_LEAD, text);
}

function voiceBusy(now) {
    return now < voiceEndAt || now < autoLineEndAt;
}

function autoCooldownLeft(now) {
    return Math.max(0, autoCooldownUntil - now);
}

function playerControllerNow() {
    if (!gameInstance) return null;
    return attempt(() => UE.GameplayStatics.GetPlayerController(gameInstance, 0)) || null;
}

// Dialogue, cutscenes, menus and death all mute the contextual lines. The
// cursor flags some menus but some builds keep it on for the whole session, so
// it only counts as a menu after it has been seen hidden at least once.
function blockedContext(now) {
    if (!pawn) return { blocked: true, why: 'no-pawn' };
    if (showState !== 'idle') return { blocked: true, why: 'show' };
    // The boss's post-dance line owns the subtitle pair while it is audible; a
    // contextual line would overwrite it mid-sentence. Between lines the pair is
    // free again.
    if (enemyTalk && enemyTalk.showing) return { blocked: true, why: 'enemy-talk' };
    const hp = healthInfo(pawn);
    if (typeof hp.current === 'number' && hp.current <= 0) return { blocked: true, why: 'dead' };
    for (const key of ['bIsDead', 'bIsDying', 'bIsDowned', 'bIsUnconscious']) {
        if (readProp(pawn, key) === true) return { blocked: true, why: 'pawn.' + key };
    }
    const pc = playerControllerNow();
    if (!pc) return { blocked: true, why: 'no-pc' };
    if (attempt(() => UE.GameplayStatics.IsGamePaused(gameInstance)) === true) {
        return { blocked: true, why: 'paused' };
    }
    if (readProp(pc, 'bIsPaused') === true) return { blocked: true, why: 'paused.pc' };
    const cursor = readProp(pc, 'bShowMouseCursor');
    if (cursor === false) cursorHiddenSeen = true;
    if (cursor === true && cursorHiddenSeen) return { blocked: true, why: 'menu' };
    for (const key of ['bIsInCinematicMode', 'bIsInCinematic', 'bIsPlayingCutscene',
        'bIsInCutscene', 'bInCinematicMode', 'bCinematicMode']) {
        if (readProp(gameInstance, key) === true) return { blocked: true, why: 'cinematic.' + key };
    }
    // Logged only: several builds keep movement input ignored outside menus, so
    // it cannot be a blocker without muting the whole feature.
    if (attempt(() => pc.IsMoveInputIgnored()) === true) note('autoVoice.inputIgnored', true);
    return { blocked: false, why: '' };
}

// Cached for 150ms: the window tick runs at 60Hz but none of these state reads
// change five times a frame.
function blockedContextCached(now) {
    if (!autoBlockValue || now - autoBlockAt > 150) {
        autoBlockAt = now;
        autoBlockValue = blockedContext(now);
    }
    return autoBlockValue;
}

function pickAutoLine() {
    const pool = [];
    for (let i = 1; i <= AUTO_LINES; i++) {
        if (AUTO_LINES > 1 && i === lastAutoLine) continue;
        pool.push(i);
    }
    if (!pool.length) return 0;
    const line = pool[Math.floor(Math.random() * pool.length)] || 1;
    lastAutoLine = line;
    return line;
}

function startAutoLine(kind, now) {
    if (!VOICE_ENABLED) return false;
    const dir = lineDirectory();
    if (!dir) {
        autoLineReport = { kind, error: 'no line directory' };
        note('autoVoice.error', 'no directory');
        return false;
    }
    const line = pickAutoLine();
    if (!line) return false;
    const lineName = 'line' + (line < 10 ? '0' + line : String(line));
    const token = now + '-L' + (++voiceSeq);
    const path = dir + lineName + '.wav';
    const delay = channelStartDelay(playerChannelEndsAt, now);
    const requested = writeVoiceRequest('play.txt', playerVoiceBody(token, path));
    const ms = LINE_MS[line] || 4000;
    if (requested) playerChannelEndsAt = now + delay + ms + DAEMON_GAP_MS;
    autoLineEndAt = now + delay + ms + 150;
    // The line cuts whatever the channel was playing; the cooldown only starts
    // once this line is done, exactly like the design's "播放完毕才重新计时".
    voiceEndAt = 0;
    autoCooldownUntil = autoLineEndAt + Math.round(settings.autoCooldownSec * 1000);
    if (requested) {
        queueCaption('line', now + delay, SUBTITLE_LEAD, LINE_TEXT[line] || '', ms + 150);
        lineCaptionUntil = now + delay + ms + 150;
    }
    autoLineReport = {
        kind, line, lineName, token, requested, at: now, ms,
        text: LINE_TEXT[line] || '',
        endAt: autoLineEndAt, cooldownUntil: autoCooldownUntil,
    };
    note('autoVoice.play', { kind, line, requested });
    return requested;
}

function snapshotAttackKeys(pc) {
    const out = new Map();
    for (const name of ATTACK_KEYS) out.set(name, pcKeyDown(pc, name) === true);
    return out;
}

function closeAutoVoiceWindow(reason, now) {
    if (!autoWindow) return;
    autoWindowLast = {
        reason: autoWindow.reason,
        openedAt: autoWindow.openedAt,
        closed: reason,
        afterMs: now - autoWindow.openedAt,
    };
    autoWindow = null;
    note('autoVoice.windowEnd', autoWindowLast);
}

// Branch 1: the player gets five seconds to swing after the dance; any attack
// cancels the line, and staying idle to the end earns one roll at the configured chance.
function openAutoVoiceWindow(now, reason) {
    if (settings.autoExecChance <= 0) {
        autoWindowLast = { reason: reason || 'exec', closed: 'off', at: now };
        return;
    }
    if (!armed) {
        autoWindowLast = { reason: reason || 'exec', closed: 'disarmed', at: now };
        return;
    }
    const pc = playerControllerNow();
    autoWindow = {
        reason: reason || 'exec',
        openedAt: now,
        until: now + AUTO_WINDOW_MS,
        lastAt: now,
        attacks: pc ? snapshotAttackKeys(pc) : new Map(),
        montage: montageName(),
        readyAt: 0,
    };
    note('autoVoice.window', { reason: autoWindow.reason, ms: AUTO_WINDOW_MS });
}

function tickAutoWindow(now) {
    const win = autoWindow;
    if (!win) return;
    const pc = playerControllerNow();
    const blocked = blockedContextCached(now);
    if (blocked.blocked) {
        // A menu or cutscene freezes the window instead of eating it; the player
        // is not idling in combat while the game is on hold.
        win.until += now - win.lastAt;
        win.lastAt = now;
        if (blocked.why === 'show' || blocked.why === 'dead' ||
            /^pawn\./.test(blocked.why)) {
            closeAutoVoiceWindow(blocked.why, now);
        }
        return;
    }
    win.lastAt = now;
    if (pc) {
        for (const name of ATTACK_KEYS) {
            const down = pcKeyDown(pc, name) === true;
            const was = win.attacks.get(name) === true;
            win.attacks.set(name, down);
            if (down && !was) {
                note('autoVoice.attack', name);
                closeAutoVoiceWindow('attack:' + name, now);
                return;
            }
        }
        const montage = montageName();
        if (montage !== win.montage) {
            win.montage = montage;
            note('autoVoice.windowMontage', montage || '');
        }
    }
    // The dance's last take can still be talking for a moment after the show;
    // cutting it would clip the action voice, so wait it out and say the line
    // as soon as the channel is free. The window itself only matters as the
    // period in which a swing cancels the line.
    if (voiceBusy(now)) {
        if (!win.readyAt) win.readyAt = now;
        if (now - win.readyAt > 8000) closeAutoVoiceWindow('busy', now);
        return;
    }
    if (autoCooldownLeft(now) > 0) { closeAutoVoiceWindow('cooldown', now); return; }
    const chance = settings.autoExecChance;
    const hit = Math.random() < chance;
    note('autoVoice.roll', { kind: 'exec', chance, hit, afterMs: Math.round(now - win.openedAt) });
    if (hit) startAutoLine('exec', now);
    closeAutoVoiceWindow(hit ? 'played' : 'miss', now);
}

function tickAutoVoice(now) {
    if (lineCaptionText && now >= lineCaptionUntil) setLineCaption('');
    if (showState !== 'idle' || !armed) return;
    tickAutoWindow(now);
}

function autoVoiceSnapshot(now) {
    return {
        actionVoice: settings.actionVoice,
        execChance: settings.autoExecChance,
        cooldownSec: settings.autoCooldownSec,
        channel: {
            takeLeftMs: Math.max(0, Math.round(voiceEndAt - now)),
            lineLeftMs: Math.max(0, Math.round(autoLineEndAt - now)),
        },
        cooldownLeftMs: Math.round(autoCooldownLeft(now)),
        window: autoWindow ? {
            reason: autoWindow.reason,
            leftMs: Math.max(0, Math.round(autoWindow.until - now)),
        } : null,
        lastWindow: autoWindowLast,
        lastLine: autoLineReport,
        lastAutoLine,
        caption: lineCaptionText,
        cursorHiddenSeen,
    };
}

function resetAutoVoice() {
    voiceEndAt = 0;
    autoLineEndAt = 0;
    autoCooldownUntil = 0;
    lastAutoLine = 0;
    autoLineReport = null;
    autoWindow = null;
    autoWindowLast = null;
    autoBlockAt = 0;
    autoBlockValue = null;
    cursorHiddenSeen = false;
    lineCaptionUntil = 0;
}

function targetMontageName(actor) {
    const mesh = attempt(() => actor && actor.Mesh);
    const anim = mesh ? attempt(() => mesh.GetAnimInstance()) : null;
    const montage = anim ? attempt(() => anim.GetCurrentActiveMontage()) : null;
    return montage ? describe(montage) : '';
}

function interruptEnemyExecution(actor) {
    if (!actor) return;
    const mesh = attempt(() => actor.Mesh);
    const anim = mesh ? attempt(() => mesh.GetAnimInstance()) : null;
    if (anim) stopMontage(anim, 0.1);
    const ctrl = attempt(() => actor.Controller);
    attempt(() => ctrl && ctrl.StopMovement && ctrl.StopMovement());
}

// ---------------------------------------------------------------- dance death guard
// The native pair schedules its kill ~2s after it starts. Canceling abilities is not
// enough: the kill can arrive as a timed effect or a pending death on the target.
// During the dance we strip execution/death effects, cancel the target-side timeline
// and hold HP above zero. Every native death still re-runs killEnemy at the end.

function findDeathComponent(actor) {
    if (!actor) return { comp: null, via: 'no actor' };
    const comps = componentsOf(actor);
    for (const comp of comps) {
        const named = describe(comp);
        if (/Death\s*Component|DeathComponent/i.test(named)) return { comp, via: 'scan', count: comps.length };
    }
    const load = loadClassSafe('/MagDeath/BP_DeathComponent.BP_DeathComponent_C');
    const cls = load.cls || null;
    if (cls) {
        const list = attempt(() => actor.K2_GetComponentsByClass(cls));
        const count = list ? (attempt(() => list.Num()) || 0) : 0;
        if (count > 0) return { comp: attempt(() => list.Get(0)), via: 'class', count };
    }
    return {
        comp: null,
        via: 'none',
        count: comps.length,
        names: comps.map(comp => describe(comp)).filter(name => /death|attribute/i.test(name)).slice(0, 8),
    };
}

function activeEffectsOf(asc) {
    const container = attempt(() => asc && asc.ActiveGameplayEffects);
    const list = container ? attempt(() => container.GameplayEffects_Internal) : null;
    if (!list || typeof list.Num !== 'function') return null;
    const count = Math.min(attempt(() => list.Num()) || 0, 80);
    const out = [];
    for (let i = 0; i < count; i++) {
        const entry = attempt(() => list.Get(i));
        if (!entry) continue;
        const def = attempt(() => entry.Spec.Def);
        out.push({
            entry,
            def,
            name: def ? shortClass(def) : '',
            handle: attempt(() => entry.Handle),
        });
    }
    return out;
}

function dropKillEffects(actor) {
    const asc = ascOf(actor);
    if (!asc) return { removed: [], total: 0 };
    const list = activeEffectsOf(asc);
    if (!list) return { removed: [], total: 0, err: 'no list' };
    const removed = [];
    for (const item of list) {
        if (!item.name || !KILL_EFFECT.test(item.name) || KILL_EFFECT_SAFE.test(item.name)) continue;
        const call = tryValue(() => asc.RemoveActiveGameplayEffect(item.handle, 1));
        removed.push({ name: item.name, ok: call.ok, err: call.error || '' });
    }
    return { removed, total: list.length, names: list.map(item => item.name).filter(Boolean).slice(0, 20) };
}

function probeDelegate(obj, name) {
    const del = obj ? attempt(() => obj[name]) : null;
    if (!del) return { name, present: false };
    return {
        name,
        present: true,
        type: typeof del,
        broadcast: typeof (del.Broadcast),
        execute: typeof (del.Execute),
        clear: typeof (del.Clear),
        methods: methodNames(del, 20),
    };
}

function holdEnemyHp(guard, floor) {
    const target = guard.actor;
    const attr = attempt(() => target.AttributeSetBase);
    const hp = attr ? attempt(() => attr.Health) : null;
    if (!hp) return false;
    const cur = tryValue(() => { hp.CurrentValue = floor; });
    const base = tryValue(() => { hp.BaseValue = floor; });
    return cur.ok || base.ok;
}

let deathGuard = null;

// Every actor the show puts into a non-default state is remembered. If a dance is
// cut by a pawn swap, a reload or an exception, the actor is left with
// CanBeDamaged(false) / a stopped controller tick, and PBZ's own damage path then
// refuses every hit on that enemy. The repair runs only while the mod is idle so
// it can never fight an active death guard.
const touchedActors = new Map();
let touchedRepairAt = 0;
let touchedRepairReport = null;
let invulnRetryAt = 0;

function rememberTouched(actor, patch) {
    if (!actor) return;
    // Keyed by the actor object: several enemies share the same class name, and a
    // name key would make one overwrite (and then "forget") another.
    const item = touchedActors.get(actor) || { canBeDamaged: false, ctrlTick: false, movement: false, deathTick: false };
    for (const name of ['canBeDamaged', 'ctrlTick', 'movement', 'deathTick']) {
        if (patch && patch[name]) item[name] = true;
    }
    touchedActors.set(actor, item);
}

function forgetTouched(actor) {
    if (!actor) return;
    touchedActors.delete(actor);
}

function repairTouchedActors(now, force) {
    if (!force && showState !== 'idle') return;
    if (!force && now - touchedRepairAt < 400) return;
    touchedRepairAt = now;
    if (!touchedActors.size) return;
    const done = [];
    for (const [actor, item] of touchedActors) {
        if (!actor || !actorValid(actor)) { touchedActors.delete(actor); continue; }
        const rec = { target: describe(actor), steps: [] };
        if (item.canBeDamaged) {
            const r = tryValue(() => actor.SetCanBeDamaged(true));
            rec.steps.push({ step: 'canBeDamaged', ok: r.ok, err: r.error || '' });
        }
        if (item.ctrlTick) {
            const ctrl = attempt(() => actor.Controller);
            if (ctrl) attempt(() => ctrl.SetActorTickEnabled(true));
            rec.steps.push({ step: 'ctrlTick', has: !!ctrl });
        }
        if (item.movement) {
            const cm = movementOf(actor);
            const r = cm ? tryValue(() => cm.SetMovementMode(1)) : { ok: false, error: 'no cm' };
            rec.steps.push({ step: 'movement', ok: r.ok, err: r.error || '' });
        }
        if (item.deathTick) {
            const dc = findDeathComponent(actor).comp;
            if (dc) attempt(() => dc.SetComponentTickEnabled(true));
            rec.steps.push({ step: 'deathTick', has: !!dc });
        }
        done.push(rec);
        touchedActors.delete(actor);
    }
    if (!done.length) return;
    touchedRepairReport = { at: now, count: done.length, done };
    note('repair.actors', touchedRepairReport);
}

function beginDeathGuard(actor) {
    const found = findDeathComponent(actor);
    const hp = healthInfo(actor);
    const floored = typeof hp.current === 'number' && hp.current > 0
        ? Math.max(1, Math.round(hp.current)) : 1;
    const effects = activeEffectsOf(ascOf(actor));
    deathGuard = {
        actor,
        comp: found.comp,
        floor: floored,
        via: found.via,
        total: found.count || 0,
        holds: 0,
        cancels: 0,
        drops: 0,
        lastDeath: false,
        hpZeroAt: 0,
        lastCancelAt: 0,
        lastDropAt: 0,
        lastDropLogAt: 0,
        canBeDamaged: simple(attempt(() => actor.CanBeDamaged())),
    };
    attempt(() => actor.SetCanBeDamaged(false));
    rememberTouched(actor, { canBeDamaged: true, deathTick: !!found.comp });
    const dropped = dropKillEffects(actor);
    let deleg = null;
    if (found.comp) {
        deleg = {
            pending: probeDelegate(found.comp, 'Pending Death Event'),
            cancel: probeDelegate(found.comp, 'Cancel Pending Death Event'),
            death: probeDelegate(found.comp, 'Death Event'),
        };
        attempt(() => found.comp.SetComponentTickEnabled(false));
    }
    note('guard.start', {
        via: found.via,
        comps: found.count,
        names: found.names,
        hp,
        floor: floored,
        effects: effects ? effects.map(item => item.name).filter(Boolean).slice(0, 20) : null,
        dropped: dropped.removed,
        deleg,
        isDead: found.comp ? simple(attempt(() => found.comp['Is Dead'] && found.comp['Is Dead']())) : null,
        ready: found.comp ? simple(attempt(() => found.comp['Is Ready To Dead'] && found.comp['Is Ready To Dead']())) : null,
    });
}

function tickDeathGuard(now) {
    const guard = deathGuard;
    if (!guard || !guard.actor) return;
    const target = guard.actor;
    if (!actorValid(target)) return;
    attempt(() => target.SetCanBeDamaged(false));
    const hp = healthInfo(target);
    if (hp.hasAttributeSetBase && typeof hp.current === 'number' && hp.current <= 0) {
        const ok = holdEnemyHp(guard, guard.floor);
        guard.holds++;
        if (guard.holds <= 4) note('guard.hold', { n: guard.holds, hp, floor: guard.floor, ok });
        if (!guard.hpZeroAt) {
            guard.hpZeroAt = now - danceStartedAt;
            const effects = activeEffectsOf(ascOf(target));
            note('guard.hpZero', {
                ms: guard.hpZeroAt,
                hp,
                montage: targetMontageName(target),
                effects: effects ? effects.map(item => item.name).filter(Boolean).slice(0, 12) : null,
            });
        }
    }
    // Effect and ability container walks cost frames; 4 Hz is enough to strip a
    // timed kill effect before the next damage tick lands.
    if (now - guard.lastDropAt > 250) {
        guard.lastDropAt = now;
        const dropped = dropKillEffects(target);
        if (dropped.removed.length) {
            guard.drops += dropped.removed.length;
            if (now - guard.lastDropLogAt > 1000) {
                guard.lastDropLogAt = now;
                note('guard.drop', { n: guard.drops, removed: dropped.removed, active: dropped.names });
            }
        }
        const enemyLate = activeExecAbilitiesOn(target);
        if (enemyLate.length) {
            for (const item of enemyLate) attempt(() => item.ability.K2_CancelAbility());
            note('guard.enemyAbil', enemyLate.map(item => item.cls).join(','));
        }
    }
    if (guard.comp) {
        const del = attempt(() => guard.comp['Cancel Pending Death Event']);
        if (del && typeof del.Broadcast === 'function' && now - guard.lastCancelAt > 250) {
            guard.lastCancelAt = now;
            const call = tryValue(() => del.Broadcast());
            guard.cancels++;
            if (guard.cancels <= 3) note('guard.cancel', { n: guard.cancels, ok: call.ok, err: call.error || '' });
        }
        // Blocking the pending-death timer only helps if the ready flag is down too.
        attempt(() => { guard.comp['Is Ready To Dead'] = false; });
        const dead = simple(attempt(() => guard.comp['Is Dead'] && guard.comp['Is Dead']()));
        if (dead !== guard.lastDeath) {
            guard.lastDeath = dead;
            note('guard.dead', {
                dead,
                ms: now - danceStartedAt,
                hp: healthInfo(target),
                montage: targetMontageName(target),
            });
        }
    }
}

function endDeathGuard() {
    const guard = deathGuard;
    deathGuard = null;
    if (!guard) return;
    if (guard.comp) attempt(() => guard.comp.SetComponentTickEnabled(true));
    attempt(() => guard.actor && guard.actor.SetCanBeDamaged(true));
    if (guard.actor) forgetTouched(guard.actor);
    note('guard.end', {
        holds: guard.holds,
        cancels: guard.cancels,
        drops: guard.drops,
        hp: healthInfo(guard.actor),
    });
}

function handleNativeExecution(list, viaE, preFound, preInfo) {
    nativeLeaks++;
    const names = list.map(item => item.cls).join(',');
    const info = preInfo || execInfo();
    const exact = preFound || (info && info.target ? validateCandidate({ actor: info.target }) : null);
    const found = exact || selectedTargetCandidate() || enemyExecutingTarget() || widgetOwnerCandidate();
    cancelExecutionPair(list, info, found ? found.actor : (info ? info.target : null));
    note('native.cancel', {
        cls: names,
        viaE: !!viaE,
        exact: !!exact,
        target: found ? describe(found.actor) : '',
        executed: info ? info.executedCls : '',
    });
    if (!found) {
        offer = null;
        note('native.noTarget', names);
        writeStatus('native-cancel', { native: names });
        return;
    }
    if (viaE && settings.trigger === 'prompt') {
        writeStatus('native-cancel', { native: names, dance: describe(found.actor) });
        startShow(found.actor);
        return;
    }
    if (settings.trigger !== 'prompt') {
        offer = null;
        updatePrompt();
        writeStatus('native-cancel', { native: names, manual: true });
        return;
    }
    if (!armed || showState !== 'idle') { offer = null; return; }
    offer = { actor: found.actor, until: Date.now() + OFFER_MS };
    updatePrompt();
    writeStatus('native-cancel', { native: names, offer: describe(found.actor) });
}

const EXEC_SETTLE_MS = 220;
// SimpleExecution/Perform activate on guard break without starting an execution yet.
// Only treat those as executions once a real execution montage or pair appears.
const EXEC_SOFT_WAIT_MS = 700;
const STRONG_EXEC = /BEx|BDEx|GEx|BEd|BDEd|GEd|SEx|SEd|Backstab|Assassin|Grab|Finisher/i;
// Only real kill/damage effects. The old filter also matched GE_SimpleExecuted_C,
// which the execution state reapplies every frame: stripping it 100+ times per
// second cost a lot of frames and accomplished nothing.
const KILL_EFFECT = /Kill|Death|Damage/i;
const KILL_EFFECT_SAFE = /Invul|Immune|Resist|CanWeak|CanLow|Threshold|Disable|Increase|Reduce|Buff|Debuff|Cooldown/i;
function isStrongExec(cls) {
    return !!cls && STRONG_EXEC.test(cls) && !/SimpleExecution/i.test(cls);
}
let pendingExec = null;
let lastPollAt = 0;
let lastPollKey = '';
let execSpecsForceAt = 0;

function learnExecInputIds(list) {
    const ids = [];
    for (const item of list || []) {
        const id = Number(attempt(() => item.spec.InputID));
        if (!Number.isFinite(id) || id < 0 || id > 200) continue;
        ids.push(id);
        learnedExecIds.add(id);
    }
    return ids;
}

function beginExecPending(list, viaE, montage) {
    lastPollAt = 0;
    lastPollKey = '';
    pendingExec = {
        at: Date.now(),
        viaE: !!viaE,
        montage: montage || '',
        cls: list.map(item => item.cls).join(','),
        ids: learnExecInputIds(list),
    };
    note('exec.pending', pendingExec);
}

// The montage appears a tick or two before the driver ability is active and before
// CurrentExecutionInfo is filled. Cancel only after that, otherwise the native kill
// keeps running underneath the dance.
function processExecPending(now, ePressed) {
    if (!pendingExec) return false;
    if (!armed || allowUntil > now) { pendingExec = null; return true; }
    if (ePressed) pendingExec.viaE = true;
    const elapsed = now - pendingExec.at;
    // Backstab/BDEx abilities are granted dynamically; bypass the spec cache so they show up.
    // A guard-break state can keep re-activating SimpleExecution, so bypass at 10 Hz
    // instead of every 16 ms tick.
    if (now - execSpecsForceAt > 100) {
        execSpecsForceAt = now;
        execSpecsAt = 0;
    }
    const active = activeExecAbilities();
    const learnedBefore = learnedExecIds.size;
    learnExecInputIds(active);
    if (learnedExecIds.size !== learnedBefore) syncInputBlock(Date.now(), true);
    const info = execInfo();
    const montage = montageName();
    const execMontage = !!montage && EXEC_PATTERN.test(montage);
    const strong = active.some(item => isStrongExec(item.cls));
    const pollKey = active.map(item => item.cls).join(',') + '|' + montage + '|' + strong;
    if ((active.length || execMontage || elapsed >= EXEC_SETTLE_MS) &&
        (pollKey !== lastPollKey || elapsed - lastPollAt > 250)) {
        lastPollAt = elapsed;
        lastPollKey = pollKey;
        note('exec.poll', {
            ms: elapsed,
            active: active.map(item => item.cls).join(','),
            exec: info ? info.executorCls : '',
            montage,
            strong,
        });
    }
    const pairTarget = info && info.target ? validateCandidate({ actor: info.target }) : null;
    let found = pairTarget;
    if (!found) found = selectedTargetCandidate();
    if (!found && elapsed >= 60 && !pendingExec.scanned) {
        pendingExec.scanned = true;
        found = enemyExecutingTarget();
    }
    // SimpleExecution/Perform activate on guard break while the attack keeps
    // playing. That is the game's 破防 window, not an execution: it used to open
    // the 【E】寿来 offer here and let E start the dance on a boss that was only
    // stunned. The signal now just expires; a committed pair or an execution
    // montage still reaches the native path below.
    if (!strong && !execMontage && !pairTarget) {
        if (elapsed < EXEC_SOFT_WAIT_MS) return true;
        pendingExec = null;
        note('exec.softDrop', { ms: elapsed, active: active.map(item => item.cls).join(',') });
        return true;
    }
    const driverReady = strong || execMontage;
    if (elapsed < EXEC_SETTLE_MS && !(driverReady && found)) return true;
    const job = pendingExec;
    pendingExec = null;
    handleNativeExecution(active, job.viaE || now - lastEPress < EXEC_ACCEPT_MS, found, info);
    return true;
}

function offerCandidate() {
    if (!offer) return null;
    if (Date.now() > offer.until) { offer = null; return null; }
    const valid = validateCandidate({ actor: offer.actor });
    if (!valid) { offer = null; return null; }
    return valid;
}

// Block only the input IDs the execution abilities are granted with, so E cannot
// activate them while everything else (selection, prompt, attacks) stays native.
const OFFER_MS = 3000;
const EXEC_ACCEPT_MS = 500;
let offer = null;
let refTools = null;
function getRefTools() {
    if (refTools) return refTools;
    let ref = null, unref = null;
    try { if (typeof $ref === 'function') ref = $ref; } catch (_) { /* noop */ }
    if (!ref) { try { if (typeof puerts !== 'undefined' && puerts && typeof puerts.$ref === 'function') ref = puerts.$ref; } catch (_) { /* noop */ } }
    try { if (typeof $unref === 'function') unref = $unref; } catch (_) { /* noop */ }
    if (!unref) { try { if (typeof puerts !== 'undefined' && puerts && typeof puerts.$unref === 'function') unref = puerts.$unref; } catch (_) { /* noop */ } }
    refTools = { ref, unref };
    return refTools;
}

// Channel priorities live on the execution global config (an interface), not on
// the component; try every object that could implement the holder.
function executionGlobalConfig() {
    const comp = findExecComponent();
    const pc = gameInstance ? attempt(() => UE.GameplayStatics.GetPlayerController(gameInstance, 0)) : null;
    const candidates = [pawn, pc, comp, gameInstance, comp ? attempt(() => comp.ActorConfig) : null];
    for (const obj of candidates) {
        if (!obj) continue;
        if (typeof attempt(() => obj.GetExecutionChannelPriorities) === 'function') return { cfg: obj, src: describe(obj) };
        const getter = attempt(() => obj.GetExecutionGlobalConfig);
        if (typeof getter !== 'function') continue;
        const cfg = attempt(() => obj.GetExecutionGlobalConfig());
        if (cfg && typeof attempt(() => cfg.GetExecutionChannelPriorities) === 'function') {
            return { cfg, src: describe(obj) };
        }
    }
    return { cfg: null, src: '' };
}

function executionChannelIds() {
    const found = executionGlobalConfig();
    if (!found.cfg) return { err: 'no cfg', ids: [], src: '' };
    const tools = getRefTools();
    if (!tools.ref || !tools.unref) return { err: 'no ref', ids: [], src: found.src };
    const holder = [];
    let list = [];
    let call = { ok: false, error: '' };
    try {
        const ref = tools.ref(holder);
        call = tryValue(() => found.cfg.GetExecutionChannelPriorities(ref));
        const out = attempt(() => tools.unref(ref));
        list = Array.isArray(out) ? out : [];
    } catch (error) {
        call = { ok: false, error: String(error) };
    }
    const ids = [];
    for (const item of list) {
        const id = Number(attempt(() => item.InputID));
        if (!Number.isFinite(id) || id < 0 || id > 200) continue;
        ids.push({ cls: 'channel:' + String(attempt(() => item.Channel) || ''), id });
    }
    return { ok: call.ok, err: call.error || '', ids, n: list.length, src: found.src };
}

function blockExecutionInputs() {
    const asc = findAsc();
    blockInputAt = Date.now();
    if (!asc) { abilityBlock = { err: 'no asc', ids: [] }; return; }
    const chans = executionChannelIds();
    const seen = new Set();
    const ids = [];
    const push = (cls, id) => {
        if (seen.has(id)) return;
        seen.add(id);
        ids.push({ cls, id });
    };
    let specItems = [];
    for (const item of executionSpecs(asc)) {
        const id = Number(attempt(() => item.spec.InputID));
        if (!Number.isFinite(id) || id < 0 || id > 200) continue;
        specItems.push({ cls: item.cls, id });
        push(item.cls, id);
    }
    for (const item of chans.ids) push(item.cls, item.id);
    for (const id of learnedExecIds) push('learned', id);
    const bindings = attempt(() => asc.BlockedAbilityBindings);
    if (!bindings) { abilityBlock = { ids, err: 'no bindings', channels: chans.n, chanErr: chans.err || '' }; return; }
    let cap = Number(attempt(() => bindings.Num())) || 0;
    const canAdd = typeof bindings.Add === 'function';
    const results = [];
    for (const item of ids) {
        // The engine array starts empty; grow it so the channel IDs get a slot.
        while (canAdd && item.id >= cap && cap <= 201) {
            const added = tryValue(() => bindings.Add(0));
            if (!added.ok) break;
            cap++;
        }
        if (item.id >= cap) { results.push({ ...item, skip: 'out of range ' + cap }); continue; }
        const already = simple(attempt(() => bindings.Get(item.id)));
        if (already === 1) { results.push({ ...item, already: true }); continue; }
        const set = tryValue(() => bindings.Set(item.id, 1));
        results.push({ ...item, ok: set.ok, err: set.error || '' });
    }
    abilityBlock = {
        ids, total: cap, results,
        channels: chans.n, chanErr: chans.err || '', chanSrc: chans.src || '',
        specCount: specItems.length, learned: Array.from(learnedExecIds),
    };
}

function clearExecutionInputBlock() {
    const asc = findAsc();
    if (!asc) return;
    const bindings = attempt(() => asc.BlockedAbilityBindings);
    if (!bindings || !abilityBlock || !abilityBlock.ids) return;
    for (const item of abilityBlock.ids) {
        attempt(() => bindings.Set(item.id, 0));
    }
    abilityBlock = null;
}

// While our dance offer is up, the game must not also fire its own execution on E.
function syncInputBlock(now, force) {
    // Only "block" mode holds the execution binding down ahead of time; "window"
    // keeps the native E path and relies on cancel, "open" never interferes.
    if (settings.mode !== 'block' || !armed || allowUntil > now) {
        if (abilityBlock) clearExecutionInputBlock();
        return;
    }
    // Keep the execution binding blocked the whole time the mod owns executions.
    // Reacting only after the native ability activates lets its FX, sound and
    // scheduled kill fire before the cancel lands.
    if (force || !abilityBlock || now - blockInputAt > 1000) blockExecutionInputs();
}

// kind: 'exec' is the E execution dance (frozen enemy, kill at the end);
// 'attack' is the hit-triggered swipe (damage/heal over time, interruptible);
// 'action' is the L independent action (own take, invulnerability + tail, only
// the player heals, the enemy joins late and never takes damage).
function startShow(actor, force, kind) {
    if (!modUnlocked) return;
    if (showState !== 'idle') return;
    // The execution dance is retired. In production only the L action and the
    // attack test may start; any caller that omits the kind lands on the action
    // instead. The harness keeps the legacy kind for its existing scenarios.
    if (!HARNESS && kind !== 'action' && kind !== 'attack') kind = 'action';
    // The target can die between the offer and the key press; never start on a
    // corpse and never substitute a neighbour. The harness mock has no
    // AttributeSet, so it forces the start to keep pose validation running.
    // force with a null actor is the F2 solo test: no target, same playback.
    if (!actor && !force) return;
    if (actor && !force) {
        // The L action reaches targets up to 10 m; the old 4 m execution reach
        // here silently cancelled a solo L press whenever an enemy stood nearby.
        if (!validateCandidate({ actor }, kind === 'action' ? actionRangeCm() : null)) {
            if (kind === 'action') {
                note('action.solo', { target: describe(actor) });
                actor = null;
            } else {
                offer = null;
                pendingExec = null;
                updatePrompt();
                note('show.dead', describe(actor));
                return;
            }
        }
    }
    const attack = kind === 'attack';
    const action = kind === 'action';
    offer = null;
    pendingExec = null;
    showSeq += 1;
    showState = 'dance';
    showKind = action ? 'action' : (attack ? 'attack' : 'exec');
    attackInfo = null;
    actionInfo = null;
    danceHealth0 = null;
    danceTarget = actor;
    danceStartedAt = Date.now();
    execActive = true;
    closeAutoVoiceWindow('show', danceStartedAt);
    cancelPendingCaption();
    // A contextual line's caption belongs to that audio; the dance subtitle
    // replaces it, and the line itself is cut by the dance take.
    setLineCaption('');
    // Turn toward the target before the origin is captured: the copies are
    // pinned to that origin and the restored body must end up facing the same
    // way. An attack only turns the player; the enemy keeps control.
    if (action) actionHome = captureActionHome();
    else actionHome = null;
    if (actor) {
        if (attack) faceSelf(actor);
        else if (action) {
            // Face-off setup: step out of melee reach first, then turn both
            // bodies toward each other so the pair dances face to face.
            const space = spacePlayerFromTarget(actor);
            const facing = faceTarget(actor);
            note('action.setup', { ...space, ...facing, home: !!actionHome });
        } else faceTarget(actor);
    }
    clip = action ? pickActionClip() : (attack ? pickAttackClip() : pickClip());
    lastClipId = clip.id;
    clipMs = Math.max(1500, Math.round((clip.frames / clip.fps) * 1000));
    frame = 0;
    lastTick = 0;
    // Capture the live pose before the copies take over so the first frames can
    // cross-fade out of it instead of snapping to the clip's frame 0.
    const captured = captureLivePose('in');
    blendIn = captured ? { from: captured, start: Date.now(), ms: BLEND_IN_MS, pelvis: captureLivePelvis() } : null;
    if (captured) capturePropBases();
    outBlend = null;
    lastDrivers = null;
    fadeReport = { in: captured ? captured.size : 0, out: 0 };
    if (!captured) note('show.fade', { in: 0, diag: fadeDiag.in });
    stats.writeN = 0; stats.writeSum = 0; stats.writeMax = 0;
    stats.frameN = 0; stats.frameSum = 0; stats.frameMsMax = 0;
    // Pin the copies here; the pawn (camera) will walk away with the pose.
    const anchorWorld = copies[0] ? attempt(() => copies[0].source.K2_GetComponentToWorld()) : null;
    showAnchor = anchorWorld ? {
        t: [anchorWorld.Translation.X, anchorWorld.Translation.Y, anchorWorld.Translation.Z],
        // The copies inherit this rotation for the whole dance, so drop any pitch
        // or roll the pawn may carry; a tilted anchor reads as a body lying up.
        q: quatYawOnly([anchorWorld.Rotation.X, anchorWorld.Rotation.Y,
            anchorWorld.Rotation.Z, anchorWorld.Rotation.W]),
    } : null;
    const actorLoc = attempt(() => pawn.K2_GetActorLocation());
    pawnTrack = showAnchor && actorLoc ? {
        anchor: { X: actorLoc.X, Y: actorLoc.Y, Z: actorLoc.Z },
        applied: [0, 0], fails: 0, ok: true, via: '',
        // Follow the take's own travel: a fixed 4 m cap froze the camera in the
        // middle of the new takes (c11 4.6 m, c13 8.3 m) while the dancer kept
        // walking out of frame. The cap is the clip's own furthest hip offset
        // plus a little slack, scaled by the travel setting.
        limit: Math.max(400, Math.round((clip.maxTravel || 0) * (Number(settings.travel) || 0) + 150)),
    } : null;
    computeOffset();
    for (const pair of copies) {
        if (pair.mode === 'world') place(pair);
    }
    hideSources();
    setCopiesVisible(true);
    bindClothLeaders();
    // Show the captured pose on this very frame: waiting for the first play tick
    // leaves one rendered frame at the rest pose.
    if (blendIn) {
        computePose(blendIn.from, blendIn.pelvis || [0, 0, 0]);
        computeOffset();
        applyPose();
        for (const pair of copies) {
            if (pair.mode === 'world') place(pair);
        }
        pinClothWorld();
    }
    if (attack) {
        // The attack does not own executions: no death guard, no anim block, no
        // native cancellation. It must stay damageable so a real hit can cut it.
        const fromRanged = pendingRangedStart;
        attackInfo = {
            target: actor,
            startedAt: danceStartedAt,
            nextDotAt: danceStartedAt + 300,
            damage: settings.attackDamage,
            healPct: settings.attackHealPct,
            healed: 0, healMax: 0, healFrom: 0, healTo: 0, healedOnce: false,
            dealt: 0, ticks: 0,
            interrupted: false, reason: '', killed: false,
            hp0: (healthInfo(pawn) || {}).current,
            keys: snapshotAttackKeys(playerControllerNow()),
            clip: clip.id,
            ranged: fromRanged,
            rangedVia: fromRanged ? pendingRangedVia : '',
        };
        // Potion rule: the heal lands once, when the attack starts, not per tick.
        applyAttackHeal(attackInfo);
        attackInfo.hp0 = (healthInfo(pawn) || {}).current;
        attempt(() => pawn.SetCanBeDamaged(true));
    } else if (action) {
        // The L action owns nothing but its own take: a timer for the co-dance.
        // No death guard, no native cancellation, no damage, no kill handoff,
        // and no health change (the heal row never showed a difference in game
        // and was removed).
        actionInfo = {
            target: actor,
            startedAt: danceStartedAt,
            clip: clip.id,
            enemyAt: 0, coDanced: false, enemySkipped: '',
        };
        // The enemy keeps its own control until the delay is up; a beast has no
        // humanoid rig and never joins.
        if (actor && settings.enemyDance && !isNonHumanTarget(actor)) {
            actionInfo.enemyAt = danceStartedAt + Math.max(0, Number(settings.actionDelayMs) || 0);
        } else if (actor) {
            actionInfo.enemySkipped = isNonHumanTarget(actor) ? 'beast' : 'dance-off';
        }
    } else {
        if (actor) {
            beginDeathGuard(actor);
            hideExecWidgets(findExecComponent());
            blockEnemyExec(actor, Date.now(), true);
        }
        if (settings.mode === 'block') applyBlock();
        const nativeList = activeExecAbilities();
        const nativeMontage = montageName();
        const leakedNative = nativeList.length > 0 || (!!nativeMontage && EXEC_PATTERN.test(nativeMontage));
        cancelExecutionPair(nativeList, execInfo(), actor);
        if (leakedNative) note('show.audio', { stopped: silenceExecutionAudio(actor) });
        syncInputBlock(Date.now(), true);
        danceHealth0 = actor ? healthInfo(actor) : null;
    }
    // The attack must yield to walking/running at any time, so it leaves input
    // and movement enabled and only cuts the native swing started by the same
    // LMB press; attackTick watches movement and fades out on its own.
    if (attack) {
        stopMontage(animInstance, 0.12);
        // The same LMB press also started the native swing's short voice
        // one-shot. Wwise has no cancel for it, so mute the pawn for the first
        // moment of the dance; the custom take plays outside Wwise and is not
        // affected by this. Only the pawn is muted, never the enemy.
        danceAudioAt = danceStartedAt;
        silenceExecutionAudio(null);
    } else {
        lockPlayer(true);
    }
    if (!attack) grantInvulnerable();
    invulnUntil = 0;
    const beastTarget = !!(actor && !attack && !action && isNonHumanTarget(actor));
    if (action) {
        // The partner is frozen from the first frame, not after the co-dance
        // delay: waiting let a boss finish its swing through the dance opening.
        // A beast keeps its own locomotion, exactly like the execution path.
        if (actor && !isNonHumanTarget(actor)) freezeEnemy(actor);
    } else if (actor && !attack && !beastTarget) {
        // Widen the melee gap before the copy is pinned at the frozen spot.
        note('show.space', spaceEnemyForDance(actor));
        freezeEnemy(actor);
        beginEnemyDance(actor);
    } else if (beastTarget) {
        // No humanoid rig: the beast keeps its own locomotion and attack, and
        // only the player's side of the show runs.
        note('show.beast', { cls: shortClass(actor) });
    }
    if (actor && !attack && !action && settings.enemyVoice && VOICE_ENABLED) {
        const typed = enemyVoiceEntry();
        if (beastTarget) {
            // A beast may bark only through its own recorded pack; the human
            // fallback line would put a person's voice on a dog.
            enemyVoice = typed && typed.dir === 'beast'
                ? { ...typed, echo: false, played: false } : null;
        } else {
            enemyVoice = typed
                ? { ...typed, echo: true, played: false }
                : { line: ENEMY_LINE, echo: true, played: false };
        }
    } else {
        enemyVoice = null;
    }
    enemyEchoIndex = 0;
    cancelEnemyTalk('show');
    // A beast's single bark trails the opening line; a dancing partner answers
    // each take directly from startVoice instead.
    enemyVoiceDueAt = enemyVoice && enemyVoice.echo === false && VOICE_ENABLED
        ? Date.now() + ENEMY_VOICE_DELAY_MS : 0;
    setPrompt('');
    // The partner's line temporarily takes both blocks over (startEnemyEcho);
    // otherwise the protagonist's chant caption stays on screen.
    enemyCaptionUntil = 0;
    setSubtitle(!attack);
    if (action) {
        const pool = actionClipPool();
        const index = pool.indexOf(clip) + 1;
        // The take's source alias is a file name ("11月18日(1)-1_person2") and made
        // this line long enough to run past the left edge; the segment id, frame
        // count and partner are what the segment report needs.
        setShowHint('L 动作 · 第 ' + index + '/' + pool.length + ' 段 · ' + clip.id + ' · ' +
            clip.frames + ' 帧' + (actor ? '' : ' · 单人'));
    } else if (force && !(attack && attackInfo && attackInfo.ranged)) {
        const index = clips.indexOf(clip) + 1;
        setShowHint((attack ? '攻击测试' : 'F2 测试') + ' · 第 ' + index + '/' + clips.length + ' 段 · ' +
            clip.id + ' · ' + clip.frames + ' 帧');
    } else {
        setShowHint('');
    }
    voiceNextAt = 0;
    lastPelvisOffset = [0, 0, 0];
    // Both the execution and the L action open with the protagonist's chant;
    // the partner answers every take on the enemy channel (startVoice).
    if (!attack) attempt(() => startVoice(clipMs + BLEND_OUT_MS));
    setOverlay(attack ? '寿来 · 出击' : '寿来 · 起舞');
    note(action ? 'action.start' : (attack ? 'attack.start' : 'show.start'), {
        target: describe(actor), solo: !actor, dist: actor ? actorDistance(actor) : -1,
    });
    writeStatus(action ? 'action-start' : (attack ? 'attack-start' : 'show-start'));
}

const GE_KILL_PATH = '/Game/PBZContent/Blueprint/Ability/GameplayEffects/GE_Kill.GE_Kill_C';

function loadClassSafe(path) {
    const out = { tries: [] };
    const tryOne = (name, fn) => {
        const result = tryValue(fn);
        out.tries.push({ name, ok: result.ok, err: result.error || '' });
        return result.ok && result.value ? result.value : null;
    };
    if (typeof UE !== 'undefined' && UE.Class && typeof UE.Class.Load === 'function') {
        out.cls = tryOne('UE.Class.Load', () => UE.Class.Load(path));
    }
    if (!out.cls && typeof UE !== 'undefined' && UE.Object && typeof UE.Object.Load === 'function') {
        out.cls = tryOne('UE.Object.Load', () => UE.Object.Load(path));
    }
    return out;
}

function ascOf(actor) {
    if (!actor) return null;
    const direct = readProp(actor, 'AbilitySystemComponent') || attempt(() => actor.AbilitySystemComponent);
    if (direct) return direct;
    if (typeof actor.GetAbilitySystemComponent === 'function') {
        const viaFn = attempt(() => actor.GetAbilitySystemComponent());
        if (viaFn) return viaFn;
    }
    for (const comp of componentsOf(actor)) {
        if (/AbilitySystem/i.test(describe(comp))) return comp;
    }
    return null;
}

function deadStateTagOf(actor) {
    for (const comp of componentsOf(actor)) {
        const name = valueOfProp(attempt(() => comp.DeadStateTag));
        if (name) return { tag: attempt(() => comp.DeadStateTag), name, from: describe(comp) };
    }
    return null;
}

function actorValid(actor) {
    return attempt(() => UE.KismetSystemLibrary.IsValid(actor)) !== false;
}

// The Death Component's own entry is what the game calls when the pawn dies. It
// runs the native death animation, loot and cleanup even when the damage itself
// was refused by the low-health execution rule.
function runDeathEvent(actor) {
    const deadTag = deadStateTagOf(actor);
    const comp = componentsOf(actor).find(item => /Death Component/i.test(describe(item)));
    const out = { has: !!comp, tag: deadTag ? deadTag.name : '' };
    if (!comp) return out;
    for (const fn of ['On Death', 'OnDeath']) {
        if (attempt(() => typeof comp[fn]) !== 'function') continue;
        out.fn = fn;
        if (deadTag && deadTag.tag) {
            const tagged = tryValue(() => comp[fn](deadTag.tag));
            out.ok = tagged.ok;
            out.err = tagged.error || '';
        }
        if (!out.ok) {
            const plain = tryValue(() => comp[fn]());
            out.plain = { ok: plain.ok, err: plain.error || '' };
        }
        break;
    }
    return out;
}

function deathCompOf(actor) {
    return componentsOf(actor).find(item => /Death Component/i.test(describe(item))) || null;
}

// Applying GE_Kill outside a native execution can park the pawn in a death state
// without ever finishing it: the actor stays valid, PBZ refuses every further hit
// on it, and the bar never moves again. This path kills through the game's damage
// entry, falls back to the Death Component, and finally removes the pawn, so no
// half-dead target can be left behind.
function finishEnemy(actor, why) {
    const out = { why: why || '', target: describe(actor) };
    if (!actor) { out.error = 'no actor'; return out; }
    if (!actorValid(actor)) { out.gone = true; return out; }
    out.before = healthInfo(actor);
    attempt(() => actor.SetCanBeDamaged(true));
    const pc = attempt(() => UE.GameplayStatics.GetPlayerController(gameInstance, 0));
    const hit = tryValue(() => UE.GameplayStatics.ApplyDamage(actor, 999999, pc, pawn, null));
    out.damage = { ok: hit.ok, ret: simple(hit.value), err: hit.error || '' };
    out.afterDamage = healthInfo(actor);
    const settle = () => {
        if (!actorValid(actor)) { out.gone = true; return true; }
        const comp = deathCompOf(actor);
        const dead = comp && typeof comp['Is Dead'] === 'function' ? simple(attempt(() => comp['Is Dead']())) : null;
        out.isDead = dead;
        if (dead !== true) out.death = runDeathEvent(actor);
        return false;
    };
    const destroy = () => {
        if (!actorValid(actor)) { out.gone = true; }
        else {
            const kill = tryValue(() => actor.K2_DestroyActor());
            out.destroy = { ok: kill.ok, err: kill.error || '' };
        }
        note('finish.enemy', out);
        writeStatus('finish');
    };
    setTimeout(() => {
        if (settle()) { destroy(); return; }
        // One more beat for a native death animation, then guarantee removal.
        setTimeout(destroy, 900);
    }, 350);
    return out;
}

// Native executable state. Ordinary damage is clamped at the low-health gate, and
// a target that got there through a direct write is not flagged executable, which
// is what makes the game refuse every later hit. Granting the game's own tag puts
// it back into a legal state before the finisher lands.
const EXECUTE_TAG_PATHS = [
    '/PBZCombatAsset/Prototypes/GameplayEffects/GE_CanWeakExecute.GE_CanWeakExecute_C',
    '/PBZCombatAsset/Prototypes/GameplayEffects/GE_CanLowHealthExecute.GE_CanLowHealthExecute_C',
];
let lastExecutable = null;

function applyExecuteTag(actor, why) {
    const out = { why: why || '', target: describe(actor), tries: [] };
    const asc = ascOf(actor);
    out.hasAsc = !!asc;
    if (!asc) { lastExecutable = out; note('executable.mark', out); return out; }
    for (const path of EXECUTE_TAG_PATHS) {
        const load = loadClassSafe(path);
        if (!load.cls) { out.tries.push({ path: path.split('/').pop(), load: false }); continue; }
        const ctx = tryValue(() => asc.MakeEffectContext());
        if (!ctx.ok || !ctx.value) { out.tries.push({ path: path.split('/').pop(), err: ctx.error || 'no ctx' }); continue; }
        const hit = tryValue(() => asc.BP_ApplyGameplayEffectToSelf(load.cls, 1, ctx.value));
        out.tries.push({ path: path.split('/').pop(), ok: hit.ok, err: hit.error || '' });
        if (hit.ok) { out.applied = path.split('/').pop(); break; }
    }
    lastExecutable = out;
    note('executable.mark', out);
    return out;
}

function killEnemy(actor) {
    const out = { name: describe(actor) };
    if (!actor) { out.error = 'no actor'; return out; }
    const isDead = health => typeof health.current === 'number' && health.current <= 0;
    out.before = healthInfo(actor);
    // A leaked CanBeDamaged(false) silently turns every later hit into nothing,
    // including the damage this kill path needs. Clear it before killing.
    attempt(() => actor.SetCanBeDamaged(true));

    const geLoad = loadClassSafe(GE_KILL_PATH);
    out.geLoad = geLoad.tries;
    const targetAsc = ascOf(actor);
    const casterAsc = findAsc();
    out.hasAsc = !!targetAsc;
    if (geLoad.cls && targetAsc) {
        if (casterAsc && casterAsc !== targetAsc) {
            const ctx = tryValue(() => casterAsc.MakeEffectContext());
            if (ctx.ok && ctx.value) {
                const hit = tryValue(() => casterAsc.BP_ApplyGameplayEffectToTarget(geLoad.cls, targetAsc, 1, ctx.value));
                out.geTarget = { ok: hit.ok, err: hit.error || '' };
            }
        }
        if (!out.geTarget || !out.geTarget.ok) {
            const ctx = tryValue(() => targetAsc.MakeEffectContext());
            out.context = { ok: ctx.ok, err: ctx.error || '' };
            if (ctx.ok && ctx.value) {
                const self = tryValue(() => targetAsc.BP_ApplyGameplayEffectToSelf(geLoad.cls, 1, ctx.value));
                out.geSelf = { ok: self.ok, err: self.error || '' };
            }
        }
    }
    out.afterGE = healthInfo(actor);
    lastKill = out;
    note('kill.start', out);
    const geApplied = !!((out.geTarget && out.geTarget.ok) || (out.geSelf && out.geSelf.ok));

    const fallbackKill = () => {
        const pc = attempt(() => UE.GameplayStatics.GetPlayerController(gameInstance, 0));
        const damage = tryValue(() => UE.GameplayStatics.ApplyDamage(actor, 999999, pc, pawn, null));
        out.applyDamage = { ok: damage.ok, err: damage.error || '' };
        const attr = attempt(() => actor.AttributeSetBase);
        const hp = attr ? attempt(() => attr.Health) : null;
        if (hp) {
            const set = tryValue(() => { hp.CurrentValue = 0; });
            out.setZero = { ok: set.ok, err: set.error || '' };
        }
        out.deathEvent = runDeathEvent(actor);
    };

    const finalize = () => {
        if (!actorValid(actor)) { out.vanish = true; note('kill.final', out); writeStatus('kill'); return; }
        const final = healthInfo(actor);
        out.final = final;
        if (!isDead(final)) {
            // The kill did not land. Never leave CanBeDamaged(false) behind on a
            // living pawn: that is exactly the "nothing damages this enemy" bug.
            attempt(() => actor.SetCanBeDamaged(true));
            out.failed = true;
            note('kill.final', out);
            writeStatus('kill');
            return;
        }
        const comp = deathCompOf(actor);
        const dead = comp && typeof comp['Is Dead'] === 'function' ? simple(attempt(() => comp['Is Dead']())) : null;
        out.finalIsDead = dead;
        const sweep = () => {
            if (!actorValid(actor)) { out.vanish = true; note('kill.final', out); writeStatus('kill'); return; }
            const kill = tryValue(() => actor.K2_DestroyActor());
            out.destroy = { ok: kill.ok, err: kill.error || '' };
            note('kill.final', out);
            writeStatus('kill');
        };
        if (dead === true) {
            // The native death flow owns the pawn; give it a longer beat, then
            // remove a corpse that never dissolved (the half-dead zombie).
            setTimeout(() => {
                if (actorValid(actor) && isDead(healthInfo(actor))) sweep();
                else { note('kill.final', out); writeStatus('kill'); }
            }, 1500);
            return;
        }
        out.finalDeath = runDeathEvent(actor);
        setTimeout(sweep, 900);
    };

    setTimeout(() => {
        if (!actorValid(actor)) { out.vanish = true; note('kill.final', out); writeStatus('kill'); return; }
        const late = healthInfo(actor);
        out.late = late;
        if (isDead(late)) { finalize(); return; }
        if (geApplied) {
            // Give the native death flow time to run before touching it.
            setTimeout(() => {
                if (actorValid(actor) && !isDead(healthInfo(actor))) fallbackKill();
                setTimeout(finalize, 500);
            }, 1200);
            return;
        }
        fallbackKill();
        setTimeout(finalize, 500);
    }, 500);
    return out;
}

// The clip stops at its last frame, which is a wide open pose; cutting straight
// back to the live mesh reads as a pop. Hold the final pose and cross-fade it to
// the player's current pose during this short state before handing control back.
function beginEnding(now, ms) {
    if (showState !== 'dance') return;
    showState = 'ending';
    blendIn = null;
    outBlend = null;
    if (lastDrivers) {
        const captured = captureLivePose('out');
        if (captured) {
            outBlend = {
                from: lastDrivers,
                to: captured,
                start: now,
                ms: ms || BLEND_OUT_MS,
            };
            fadeReport.out = captured.size;
        } else {
            note('show.fade', { out: 0, diag: fadeDiag.out });
        }
    }
    voiceNextAt = 0;
    note('show.ending', { blendBones: fadeReport.out });
    tickEnding(now);
}

// A hit, a dodge or an attack press cuts the swipe short. The shorter fade keeps
// the cancel responsive without popping straight back to the idle pose.
function interruptShow(now, reason) {
    if (showState !== 'dance' || !attackInfo) return;
    attackInfo.interrupted = true;
    attackInfo.reason = reason || '';
    note('attack.interrupt', { reason: attackInfo.reason, ms: now - attackInfo.startedAt });
    beginEnding(now, 140);
}

function tickEnding(now) {
    if (!outBlend) { finishShow(now); return; }
    const raw = (now - outBlend.start) / outBlend.ms;
    const t = smoothBlend(raw);
    const drivers = blendDrivers(outBlend.to, outBlend.from, t);
    // Keep the pelvis where the dance ended: finishShow shifts the pawn by the
    // same travel, so blending the offset to zero here would make the restored
    // body jump forward when the copies are hidden.
    computePose(drivers, lastPelvisOffset);
    computeOffset();
    applyPose();
    for (const pair of copies) {
        if (pair.mode === 'world') place(pair);
    }
    pinClothWorld();
    if (raw >= 1) finishShow(now);
}

function finishShow(now) {
    if (showState !== 'dance' && showState !== 'ending') return;
    showState = 'ending';
    const target = danceTarget;
    const kind = showKind;
    const attack = kind === 'attack';
    const action = kind === 'action';
    const swipe = attackInfo;
    const act = actionInfo;
    const info = { kind, ms: now - danceStartedAt, target: describe(target), health: healthInfo(target) };
    info.fade = { in: fadeReport.in, out: fadeReport.out };
    if (act) {
        info.action = {
            clip: act.clip,
            coDanced: act.coDanced, enemySkipped: act.enemySkipped,
            delayMs: settings.actionDelayMs, invulnTailMs: settings.actionInvulnTailMs,
        };
    }
    if (swipe) {
        info.attack = {
            clip: swipe.clip, dealt: Math.round(swipe.dealt), healed: Math.round(swipe.healed * 10) / 10,
            healPct: swipe.healPct, healMax: Math.round(swipe.healMax), healFrom: swipe.healFrom,
            healTo: swipe.healTo, ticks: swipe.ticks, interrupted: swipe.interrupted,
            reason: swipe.reason, killed: swipe.killed, floorKilled: swipe.floorKilled === true,
            executable: swipe.executable === true, nativeHits: swipe.nativeHits || 0,
            stalls: swipe.stalls || 0,
            ranged: swipe.ranged === true, rangedVia: swipe.rangedVia || '',
            lastWrite: swipe.lastWrite || null,
        };
    }
    frame = 0;
    lastTick = 0;
    stats.frames = 0;
    execActive = false;
    blendIn = null;
    outBlend = null;
    lastDrivers = null;
    if (!attack && !action) endDeathGuard();
    // With camera follow the pawn already stands at the last foot position, so
    // there is nothing left to teleport; the old one-shot move remains the
    // fallback for builds where K2_SetActorLocation was refused. The L action
    // always goes back to its start point instead, and so does any show whose
    // follow walked more than FAR_FOLLOW_CM: metres of travel are what parked
    // the player inside walls.
    const followedCm = pawnTrack && pawnTrack.applied
        ? Math.hypot(pawnTrack.applied[0], pawnTrack.applied[1]) : 0;
    info.move = action ? returnActionHome()
        : (pawnTrack && pawnTrack.ok
            ? (followedCm > FAR_FOLLOW_CM
                ? settlePawnHome(pawnTrack.anchor, 'far-follow')
                : { mode: 'camera-follow', moved: Math.round(followedCm), via: pawnTrack.via })
            : repositionPlayer());
    actionHome = null;
    restoreClothLeaders();
    setCopiesVisible(false);
    restoreSources();
    endEnemyDance();
    const voiceEntry = enemyVoice;
    enemyVoice = null;
    enemyVoiceDueAt = 0;
    // The partner's echoes follow the player's duration: the dance is over, so
    // its channel and any queued echo caption end with it. The post-dance
    // monologue below starts on a clean channel.
    if (action) {
        cancelPendingCaption('echo');
        enemyCaptionUntil = 0;
        stopEnemyChannel('show-end');
    }
    // A dedicated boss keeps talking once the player's own dance is over: the
    // queue starts 2 s later and is owned by the idle loop from here on.
    if (action && act && act.coDanced && voiceEntry) {
        const talkPlan = startEnemyTalk(now, voiceEntry);
        if (talkPlan) info.action.talk = talkPlan;
    }
    if (action && act && act.coDanced) {
        daysOnDance(target);
        info.action.days = daysSnapshot();
    }
    if (!attack && (!action || (act && act.coDanced))) unlockEnemy(target);
    // An attack never locked input, so unlocking here would also force the
    // movement mode back to Walking and clip a dash or jump.
    if (!attack) lockPlayer(false);
    // The action owns only a timeout for the execution invulnerability: it keeps
    // the effect for the configured tail, then the idle poll removes it.
    if (action && settings.actionInvulnTailMs > 0) {
        invulnUntil = now + settings.actionInvulnTailMs;
        note('invuln.tail', { ms: settings.actionInvulnTailMs });
    } else {
        revokeInvulnerable();
    }
    setPrompt('');
    setSubtitle(false);
    setShowHint('');
    voiceNextAt = 0;
    enemyCaptionUntil = 0;
    cancelPendingCaption();
    clearExecutionInputBlock();
    if (attack) {
        attackCooldownUntil = now + ATTACK_RETRIGGER_MS;
        // Direct attribute writes do not run the native death flow; if the DoT
        // emptied the bar, hand the corpse to the native finisher.
        const final = target ? healthInfo(target) : null;
        if (final && typeof final.current === 'number' && final.current <= 0 &&
            !(swipe && swipe.floorKilled)) info.kill = finishEnemy(target, 'attack-lethal');
    } else if (!action) {
        info.kill = killEnemy(target);
    }
    showAnchor = null;
    pawnTrack = null;
    attackInfo = null;
    actionInfo = null;
    danceTarget = null;
    showState = 'idle';
    lastCandidate = null;
    showKind = 'exec';
    setOverlay(attack ? '寿来 · 收招' : '寿来 · 舞毕');
    note(action ? 'action.end' : (attack ? 'attack.end' : 'show.end'), info);
    if (!attack && !action) {
        // The execution counts as the branch-1 trigger: five seconds of calm now
        // earn the chance to say a line.
        openAutoVoiceWindow(now, 'exec');
    }
    writeStatus(action ? 'action-end' : (attack ? 'attack-end' : 'show-end'), { showEnd: info });
    if (pendingManual) {
        pendingManual = false;
        manualDance();
    }
}

// ---------------------------------------------------------------- attack
function sampleSwingKeys(now) {
    const pc = playerControllerNow();
    if (!pc) return;
    for (const name of ATTACK_KEYS) {
        const down = pcKeyDown(pc, name) === true;
        const was = swingPrev.get(name) === true;
        swingPrev.set(name, down);
        if (down && !was) {
            lastSwingAt = now;
            // LMB is the ranged trigger while 寿来攻击 owns the weapon; the
            // melee hit detector above still runs as the fallback.
            if (name === 'LeftMouseButton') rangedOnLmb(now);
        }
    }
}

function attackSnapshot(now) {
    const a = attackInfo;
    return {
        enabled: settings.attackMode,
        state: showState,
        kind: showKind,
        cooldownLeftMs: Math.max(0, attackCooldownUntil - now),
        lastSwing: lastSwingAt,
        camera: pawnTrack ? {
            ok: pawnTrack.ok, via: pawnTrack.via,
            applied: pawnTrack.applied.map(v => Math.round(v)),
            fails: pawnTrack.fails || 0,
        } : null,
        active: a ? {
            target: describe(a.target), clip: a.clip,
            ms: now - a.startedAt,
            dealt: Math.round(a.dealt), healed: Math.round(a.healed * 10) / 10,
            healPct: a.healPct, healMax: Math.round(a.healMax),
            healFrom: a.healFrom, healTo: a.healTo,
            ticks: a.ticks, interrupted: a.interrupted, reason: a.reason, killed: a.killed,
            floorKilled: a.floorKilled === true,
            executable: a.executable === true,
            nativeHits: a.nativeHits || 0,
            stalls: a.stalls || 0,
            lastWrite: a.lastWrite || null,
            ranged: a.ranged === true,
            rangedVia: a.rangedVia || '',
        } : null,
    };
}

// ---------------------------------------------------------------- ranged (寿来 · 远程)
// LMB in 寿来攻击 never touches the game's Shachi ability: the press picks the
// locked target (or the nearest live enemy within 30 m), the dance plays on the
// hidden pawn, and the mod's own damage-over-time settles the hit. So the
// attack spends no 暗源, plays none of the vanilla ranged sounds, and keeps the
// player's weapon slots exactly as they were. The weapon/ability data below is
// read only, for the status block.
const RANGED_ABILITY_PATHS = {
    bow: [
        '/PBZCombatAsset/ActorData/Players/Hun/Abilities/ShachiAbility/UnnamedBow/GA_UnnamedBow.GA_UnnamedBow_C',
        '/PBZCombatAsset/ActorData/Players/Hun/Abilities/ShachiAbility/DuYanBow/GA_DuYan_Bow_Normal.GA_DuYan_Bow_Normal_C',
    ],
    knife: [
        '/PBZCombatAsset/ActorData/Players/Hun/Abilities/ShachiAbility/MiaoShouFeiDao/GA_MiaoShouFeiDao_Normal_01.GA_MiaoShouFeiDao_Normal_01_C',
        '/PBZCombatAsset/ActorData/Players/Hun/Abilities/ShachiAbility/MiaoShouFeiDao/GA_MiaoShouFeiDao_Normal_02.GA_MiaoShouFeiDao_Normal_02_C',
    ],
    gun: [
        '/PBZCombatAsset/ActorData/Players/Hun/Abilities/ShachiAbility/HuangJinHuoChong/GA_HuangJinHuoChong_Normal_02.GA_HuangJinHuoChong_Normal_02_C',
        '/PBZCombatAsset/ActorData/Players/Hun/Abilities/ShachiAbility/TigerCannon/GA_TigerCannon.GA_TigerCannon_C',
    ],
};
const RANGED_GENERIC_ABILITIES = [
    '/PBZCombatAsset/ActorData/Players/Hun/Abilities/ShachiAbility/YouLongCha/GA_YouLongCha_Normal.GA_YouLongCha_Normal_C',
    '/PBZCombatAsset/ActorData/Players/Hun/Abilities/ShachiAbility/MoJian/GA_Hun_Mojian_A.GA_Hun_Mojian_A_C',
];
// Slot tag names are not in the paks, but every Observed slot carries its tag;
// only fall back to text when the map itself cannot be read.
const RANGED_SLOT_PATTERN = /Shachi|Shaqi|Ranged|YingWu|Secondary/i;
const RANGED_MAIN_PATTERN = /Main/i;
// Read-only view of the player's Shachi loadout. The mod never equips or
// activates the native ability any more; this state only feeds the status block
// so an in-game run can still show what the game itself has.
// Read-only view of the player's Shachi loadout. The mod never equips or
// activates the native ability any more; this state only feeds the status block
// so an in-game run can still show what the game itself has.
const ranged = {
    comp: null, asc: null, catalog: [], slotCatalog: [], catalogDiag: null,
    chosen: null, slots: [], slot: null, slotHint: '', hints: null,
    abilityCls: null, abilityPath: '', handle: null, handleNum: 0, native: false,
    active: false, ready: false, probed: false, initAt: 0, lastError: '', tries: [],
    log: [],
};

function rangedNote(kind, extra) {
    ranged.log.push({ t: Date.now(), kind, ...(extra || {}) });
    if (ranged.log.length > 40) ranged.log.shift();
}

function toList(list, cap) {
    const out = [];
    if (!list) return out;
    if (Array.isArray(list)) return list.slice(0, cap || 64);
    if (typeof list.Num === 'function') {
        const n = Math.min(attempt(() => list.Num()) || 0, cap || 64);
        for (let i = 0; i < n; i++) {
            const value = attempt(() => list.Get(i));
            if (value !== undefined && value !== null) out.push(value);
        }
        return out;
    }
    try {
        if (typeof list[Symbol.iterator] === 'function') return Array.from(list).slice(0, cap || 64);
    } catch (_) { /* not iterable */ }
    return out;
}

// PuerTS has handed TMap back as a JS Map, as a Keys()/Values() wrapper and as a
// ForEach-only object depending on the binding version; accept all three.
function mapPairs(map) {
    const out = [];
    if (!map) return out;
    if (typeof Map !== 'undefined' && map instanceof Map) {
        map.forEach((value, key) => out.push({ key, value }));
        return out;
    }
    const keysFn = attempt(() => map.Keys);
    const valuesFn = attempt(() => map.Values);
    const keys = toList(typeof keysFn === 'function' ? attempt(() => map.Keys()) : keysFn, 64);
    const values = toList(typeof valuesFn === 'function' ? attempt(() => map.Values()) : valuesFn, 64);
    if (keys.length) {
        for (let i = 0; i < keys.length; i++) out.push({ key: keys[i], value: values[i] });
        return out;
    }
    if (typeof attempt(() => map.ForEach) === 'function') {
        attempt(() => map.ForEach((key, value) => out.push({ key, value })));
        return out;
    }
    if (typeof attempt(() => map.entries) === 'function') {
        attempt(() => map.entries().forEach(pair => out.push({ key: pair[0], value: pair[1] })));
    }
    return out;
}

function refOut(fn, seed) {
    const tools = getRefTools();
    if (!tools.ref || !tools.unref) return { ok: false, error: 'no ref', value: seed };
    const holder = seed === undefined ? {} : seed;
    const ref = tools.ref(holder);
    const call = tryValue(() => fn(ref));
    const out = attempt(() => tools.unref(ref));
    return { ok: call.ok, error: call.error || '', value: out === undefined ? holder : out };
}

function structSeed(name) {
    const ctor = attempt(() => UE[name]);
    if (typeof ctor !== 'function') return null;
    return attempt(() => new ctor()) || null;
}

function findWeaponsComponent() {
    if (!pawn) return null;
    if (ranged.comp && attempt(() => ranged.comp.GetClass()) !== undefined) return ranged.comp;
    for (const comp of componentsOf(pawn)) {
        const name = describe(comp);
        if (/Character Weapons Component|CharacterWeaponsComponent/i.test(name)) return comp;
        const cls = shortClass(comp);
        if (/CharacterWeaponsComponent/i.test(cls)) return comp;
    }
    const exec = findExecComponent();
    const linked = exec ? attempt(() => exec.WeaponsComponent) : null;
    return linked || null;
}

function findMapProp(obj, pattern) {
    if (!obj) return null;
    for (const name of propsOf(obj, 260)) {
        if (!pattern.test(name)) continue;
        const map = attempt(() => obj[name]);
        if (map && (typeof map.Num === 'function' || typeof map.Keys === 'function' ||
            map.Keys !== undefined || map.Values !== undefined)) {
            return { name, map };
        }
    }
    return null;
}

function configOwnedAbilities(config) {
    const out = [];
    if (!config) return out;
    for (const fn of ['GetOwningAbilities', 'GetEquipAbilities']) {
        if (typeof attempt(() => config[fn]) !== 'function') continue;
        const got = refOut(ref => config[fn](ref), []);
        for (const cls of toList(got.value, 24)) {
            if (!cls) continue;
            const path = pathOf(cls) || nameOf(attempt(() => cls.GetName()));
            if (path && out.indexOf(path) < 0) out.push(path);
        }
    }
    return out;
}

function classifyWeapon(text) {
    if (/UnnamedBow|DuYanBow|\bBow\b|\bGong\b/i.test(text)) return 'bow';
    if (/MiaoShouFeiDao|FeiDao|ThrowingKnife|Knife\b|\bDao\b/i.test(text)) return 'knife';
    if (/HuangJinHuoChong|HuoChong|TigerCannon|LionHead|\bGun\b|Cannon/i.test(text)) return 'gun';
    if (/HuoLiuXing|MoJian|Mojian|ZiMingJian|YouLongCha/i.test(text)) return 'other';
    return 'other';
}

function weaponEntry(config, tagText) {
    const abilities = configOwnedAbilities(config);
    const path = pathOf(config) || abilities[0] || '';
    return {
        tag: tagText || '',
        kind: classifyWeapon((tagText || '') + ' ' + path + ' ' + abilities.join(' ')),
        path, config, abilities,
    };
}

function pushUnique(out, entry) {
    if (!entry) return;
    if (entry.path && out.some(item => item.path === entry.path && item.tag === entry.tag)) return;
    out.push(entry);
}

// The interface pointer on the component answers methods but not the data
// getters (that is why the first in-game build saw an empty catalog). Reload the
// same asset by path and read the "Shaqi Weapons" map from the asset itself.
function loadAssetByPath(obj) {
    if (!obj) return null;
    const path = pathOf(obj);
    if (!path || path === 'None') return null;
    return attempt(() => UE.Object.Load(path)) || null;
}

function weaponMapOf(asset) {
    if (!asset) return null;
    for (const name of ['Shaqi Weapons', 'Shachi Weapons', 'ShaqiWeapons', 'ShachiWeapons']) {
        const map = readProp(asset, name);
        if (map) return { name, map };
    }
    const found = findMapProp(asset, /shaqi|shachi/i);
    return found ? { name: found.name, map: found.map } : null;
}

function catalogEntriesFromMap(map) {
    const out = [];
    for (const pair of mapPairs(map)) {
        const tagText = tagName(pair.key) || nameOf(pair.key);
        const value = pair.value;
        if (!value) continue;
        const configs = toList(attempt(() => value.Configs), 32);
        if (configs.length) {
            for (const config of configs) {
                if (config) pushUnique(out, weaponEntry(config, tagText));
            }
            continue;
        }
        if (typeof attempt(() => value.GetOwningAbilities) === 'function' ||
            typeof attempt(() => value.GetPathName) === 'function') {
            pushUnique(out, weaponEntry(value, tagText));
        }
    }
    return out;
}

function readRangedCatalog(comp) {
    const diag = { raw: '', loaded: false, map: '', keys: [], props: [], error: '' };
    const entries = [];
    if (!comp) { diag.error = 'no comp'; return { entries, diag }; }
    const raw = attempt(() => comp.ActorConfig);
    diag.raw = raw ? pathOf(raw) : '';
    const asset = loadAssetByPath(raw) || raw;
    diag.loaded = !!asset && asset !== raw;
    if (!asset) { diag.error = 'no ActorConfig'; return { entries, diag }; }
    const found = weaponMapOf(asset);
    if (found) {
        diag.map = found.name;
        for (const pair of mapPairs(found.map)) {
            const name = tagName(pair.key) || nameOf(pair.key);
            if (name) diag.keys.push(name);
        }
        for (const entry of catalogEntriesFromMap(found.map)) pushUnique(entries, entry);
    }
    if (!entries.length) {
        // Interface call as the last resort; the out TMap comes back through $ref.
        for (const obj of [asset, raw]) {
            if (!obj || typeof attempt(() => obj.GetWeaponConfigs) !== 'function') continue;
            const got = refOut(ref => obj.GetWeaponConfigs(ref), {});
            for (const entry of catalogEntriesFromMap(got.value)) pushUnique(entries, entry);
            if (entries.length) { diag.map = diag.map || 'GetWeaponConfigs'; break; }
        }
    }
    if (!entries.length) {
        diag.props = propsOf(asset, 260)
            .filter(name => /shaqi|shachi|weapon/i.test(name)).slice(0, 24);
        diag.error = found ? 'catalog empty' : 'no shaqi map';
    }
    if (diag.keys.length > 12) diag.keys = diag.keys.slice(0, 12);
    return { entries, diag };
}

// Slot tags are discovered from the runtime map first, then from the abilities
// that carry them (GA_ChangeShachiWeapon exposes ShachiWeaponSlotTag). The main
// slot is only ever used to tell the ranged slot apart.
function discoverSlots(comp) {
    const out = [];
    if (!comp) return out;
    const data = attempt(() => comp.RuntimeWeaponData);
    for (const pair of mapPairs(data)) {
        const name = tagName(pair.key);
        if (!name) continue;
        const weapons = toList(attempt(() => pair.value && pair.value.Weapons), 16);
        const queried = Number(attempt(() => comp.GetSlotWeapons(pair.key)));
        const count = Number.isFinite(queried) && queried > 0 ? queried : weapons.length;
        const index = Number(attempt(() => comp.GetCurrentWeaponIndex(pair.key, false)));
        out.push({
            tag: pair.key, name, count, weapons,
            current: Number.isFinite(index) ? index : -1,
            armed: attempt(() => comp.IsArmed(pair.key)) === true,
        });
    }
    return out;
}

let slotHintCache = null;
function readSlotHints(asc) {
    if (slotHintCache && slotHintCache.asc === asc) return slotHintCache.value;
    const out = { shachi: null, main: null };
    for (const spec of abilitySpecs(asc)) {
        const ability = attempt(() => spec.Ability);
        if (!ability) continue;
        const cls = shortClass(ability);
        if (!/Shachi|Shaqi|Weapon|Utilities|Player/i.test(cls)) continue;
        for (const name of propsOf(ability, 160)) {
            if (!/slot/i.test(name)) continue;
            const tag = readProp(ability, name);
            if (!tagName(tag)) continue;
            if (/shachi|shaqi/i.test(name)) out.shachi = out.shachi || tag;
            else if (RANGED_MAIN_PATTERN.test(name)) out.main = out.main || tag;
        }
    }
    slotHintCache = { asc, value: out };
    return out;
}

function chooseRangedSlot(slots, hints) {
    if (!slots.length) return null;
    const named = slots.filter(item => RANGED_SLOT_PATTERN.test(item.name));
    if (named.length) {
        return named.slice().sort((a, b) => (b.armed - a.armed) || (b.count - a.count) || (b.current - a.current))[0];
    }
    const hint = hints && tagName(hints.shachi);
    const viaHint = hint ? slots.find(item => item.name === hint) : null;
    if (viaHint) return viaHint;
    const mainName = hints && tagName(hints.main);
    const mains = slots.filter(item => (mainName && item.name === mainName) || RANGED_MAIN_PATTERN.test(item.name));
    const rest = slots.filter(item => mains.indexOf(item) < 0);
    return rest.length === 1 ? rest[0] : null;
}

function slotWeaponData(comp, slot, index) {
    if (!slot || index < 0) return null;
    if (slot.weapons && slot.weapons[index]) return slot.weapons[index];
    if (!comp) return null;
    const seeds = [];
    const seed = structSeed('RuntimeWeaponSingleData');
    if (seed) seeds.push(seed);
    seeds.push({}, null);
    for (const value of seeds) {
        const got = refOut(ref => comp.GetSlotWeapon(slot.tag, index, ref), value);
        const out = got.value;
        if (out && out !== value && (out.WeaponConfig ||
            (out.WeaponActors && out.WeaponActors.length))) return out;
    }
    return null;
}

function slotEntriesOf(slot) {
    const out = [];
    if (!slot) return out;
    for (let i = 0; i < (slot.weapons || []).length; i++) {
        const data = slot.weapons[i];
        const config = data ? attempt(() => data.WeaponConfig) : null;
        if (!config) continue;
        const entry = weaponEntry(config, slot.name);
        entry.slotIndex = i;
        entry.equipped = slot.current === i;
        pushUnique(out, entry);
    }
    if (!out.length && slot.count > 0) {
        for (let i = 0; i < slot.count && i < 8; i++) {
            const data = slotWeaponData(ranged.comp, slot, i);
            const config = data ? attempt(() => data.WeaponConfig) : null;
            if (!config) continue;
            const entry = weaponEntry(config, slot.name);
            entry.slotIndex = i;
            entry.equipped = slot.current === i;
            pushUnique(out, entry);
        }
    }
    return out;
}

function chooseRangedEntry(catalog) {
    if (!catalog.length) return null;
    const want = settings.attackWeapon === 'auto' ? '' : settings.attackWeapon;
    const order = want ? [want] : ['bow', 'knife', 'gun', 'other'];
    for (const kind of order) {
        const hit = catalog.find(item => item.kind === kind);
        if (hit) return hit;
    }
    return catalog[0];
}

function isRangedAbilityClass(cls) {
    return /Shachi|Shaqi|Bow|Gong|FeiDao|HuoChong|TigerCannon|YouLongCha|MoJian|Mojian|ZiMingJian|HuoLiuXing/i.test(cls || '');
}

function isRangedAttackPath(path) {
    return /Normal|Attack|FeiDao|Bow|Gong|HuoChong|TigerCannon|MoJian|Mojian|YouLongCha|ZiMingJian/i.test(path || '') &&
        !/Execution|Executed|Dash|Deflect|Escape|Passive|Change|QuickCharge|Ultimate|Counter|Aim|Dodge|Equip|UnEquip|Break/i.test(path || '');
}

function pathsForKind(kind) {
    return (kind && RANGED_ABILITY_PATHS[kind]) || [];
}

// Look for an ability the weapon system already granted. The equipped weapon
// brings its own attack ability, so the mod only has to find it.
function findRangedAbility(asc) {
    if (!asc) return null;
    const want = [];
    const addWant = path => { if (path && want.indexOf(path) < 0) want.push(path); };
    if (ranged.abilityPath) addWant(ranged.abilityPath);
    for (const path of pathsForKind(ranged.chosen ? ranged.chosen.kind : '')) addWant(path);
    for (const path of RANGED_GENERIC_ABILITIES) addWant(path);
    for (const path of (ranged.chosen && ranged.chosen.abilities) || []) addWant(path);
    for (const spec of abilitySpecs(asc)) {
        const ability = attempt(() => spec.Ability);
        const cls = ability ? attempt(() => ability.GetClass()) : null;
        if (!cls) continue;
        const path = pathOf(cls);
        const name = nameOf(attempt(() => cls.GetName())) || path;
        const handle = attempt(() => spec.Handle) || null;
        if (path && want.indexOf(path) >= 0) return { cls, path, handle };
        if (!isRangedAbilityClass(name) && !isRangedAbilityClass(path)) continue;
        if (!isRangedAttackPath(name) && !isRangedAttackPath(path)) continue;
        return { cls, path, handle };
    }
    return null;
}

function adoptRangedAbility(found) {
    if (!found || !found.cls) return false;
    ranged.abilityCls = found.cls;
    ranged.abilityPath = found.path || '';
    ranged.handle = found.handle || null;
    ranged.handleNum = simple(attempt(() => found.handle && found.handle.Handle));
    ranged.native = true;
    ranged.ready = true;
    ranged.tries.push({ step: 'adopt', path: ranged.abilityPath });
    if (ranged.tries.length > 40) ranged.tries = ranged.tries.slice(-40);
    return true;
}

// Read-only probe. The game's own weapon system owns the Shachi ability and its
// slots, and the mod never equips, grants or activates anything; this only
// records what the build exposes so an in-game run can show it in the status.
function initRanged(now) {
    const comp = findWeaponsComponent();
    ranged.comp = comp;
    ranged.asc = findAsc();
    ranged.initAt = now;
    ranged.probed = true;
    if (!comp) {
        ranged.lastError = 'no weapons component';
        rangedNote('init-fail', { why: ranged.lastError });
        return false;
    }
    const catalog = readRangedCatalog(comp);
    ranged.catalog = catalog.entries;
    ranged.catalogDiag = catalog.diag;
    ranged.slots = discoverSlots(comp);
    ranged.hints = readSlotHints(ranged.asc);
    ranged.slotHint = tagName(ranged.hints.shachi);
    ranged.slot = chooseRangedSlot(ranged.slots, ranged.hints);
    ranged.slotCatalog = slotEntriesOf(ranged.slot);
    const combined = [];
    for (const entry of ranged.slotCatalog) pushUnique(combined, entry);
    for (const entry of ranged.catalog) pushUnique(combined, entry);
    ranged.chosen = chooseRangedEntry(combined);
    adoptRangedAbility(findRangedAbility(ranged.asc));
    ranged.active = true;
    ranged.ready = !!ranged.abilityCls;
    ranged.lastError = '';
    rangedNote('init', {
        weapon: ranged.chosen ? ranged.chosen.kind : '',
        path: ranged.chosen ? ranged.chosen.path : '',
        slot: ranged.slot ? ranged.slot.name : '',
        native: ranged.native,
        catalog: ranged.catalog.length, slotCatalog: ranged.slotCatalog.length,
    });
    if (settings.diag) writeStatus('ranged-ready');
    return true;
}

// LMB settles its own damage: the target is the game's lock (or the nearest
// live enemy within 30 m) and the dance's DoT does the work. The native Shachi
// ability is never activated, so nothing is spent from 暗源 and no vanilla
// ranged sound plays. A press with no target, or on an unlocked enemy inside
// melee reach, is left to the native swing: the mod must never replace a melee
// hit with a silent dance.
function rangedOnLmb(now) {
    if (!settings.attackMode || !armed || showState !== 'idle') return;
    if (settings.attackWeapon === 'off') return;
    const blocked = blockedContextCached(now);
    if (blocked.blocked) return;
    const found = findRangedTarget();
    if (found.via === 'none') return;
    if (found.via === 'nearest' && found.dist <= RANGED_MELEE_YIELD_CM) return;
    pendingRangedStart = true;
    pendingRangedVia = found.via;
    try {
        startShow(found.actor, true, 'attack');
    } finally {
        pendingRangedStart = false;
        pendingRangedVia = '';
    }
    note('attack.ranged', {
        target: describe(found.actor), dist: Math.round(found.dist), via: found.via,
    });
}

function tickRanged(now) {
    if (!settings.attackMode || settings.attackWeapon === 'off' || !armed) {
        if (ranged.comp) disarmRanged('settings');
        return;
    }
    if (ranged.probed) return;
    if (now - ranged.initAt < 1500) return;
    initRanged(now);
}

function disarmRanged(reason) {
    const wasActive = ranged.active;
    ranged.comp = null;
    ranged.asc = null;
    ranged.catalog = [];
    ranged.slotCatalog = [];
    ranged.catalogDiag = null;
    ranged.chosen = null;
    ranged.slots = [];
    ranged.slot = null;
    ranged.slotHint = '';
    ranged.hints = null;
    ranged.abilityCls = null;
    ranged.abilityPath = '';
    ranged.handle = null;
    ranged.handleNum = 0;
    ranged.native = false;
    ranged.active = false;
    ranged.ready = false;
    ranged.probed = false;
    ranged.initAt = 0;
    ranged.lastError = '';
    if (wasActive) rangedNote('disarm', { reason: reason || '' });
    if (settings.diag && wasActive) writeStatus('ranged-off');
}

function rangedSnapshot(now) {
    const slotInfo = item => item ? {
        name: item.name, count: item.count, current: item.current, armed: item.armed,
    } : null;
    return {
        enabled: settings.attackMode && settings.attackWeapon !== 'off',
        mode: 'mod',
        range: RANGED_TARGET_CM,
        probed: ranged.probed,
        active: ranged.active,
        ready: ranged.ready,
        native: ranged.native,
        comp: describe(ranged.comp),
        asc: !!ranged.asc,
        slot: slotInfo(ranged.slot),
        slotHint: ranged.slotHint,
        slots: ranged.slots.map(slotInfo),
        catalog: ranged.catalog.map(item => ({ kind: item.kind, tag: item.tag, path: item.path })),
        slotCatalog: ranged.slotCatalog.map(item => ({ kind: item.kind, path: item.path, index: item.slotIndex })),
        chosen: ranged.chosen ? { kind: ranged.chosen.kind, tag: ranged.chosen.tag, path: ranged.chosen.path } : null,
        ability: ranged.abilityPath,
        handle: ranged.handleNum,
        diag: ranged.catalogDiag,
        error: ranged.lastError,
        tries: ranged.tries.slice(-12),
        log: ranged.log.slice(-10),
        at: now,
    };
}

// Hit-confirm comes from the target's health dropping while the player swings;
// the script bindings expose no damage event. Multi-hits debounce on the 1.5 s
// sample window, and the post-attack cooldown keeps our own DoT from retriggering.
// This is the melee form of 寿来攻击 and only runs when the ranged form is off:
// with 远程攻击=寿来 a landed melee hit must stay a normal melee hit.
function tickAttackTrigger(now) {
    if (!settings.attackMode || settings.attackWeapon !== 'off') return;
    if (!armed || showState !== 'idle') return;
    if (now < attackCooldownUntil) return;
    if (!lastSwingAt || now - lastSwingAt > 1000) return;
    // The 400 ms scan cache can predate the swing and miss a target that just
    // walked in; the sample taken on the press itself has to be fresh or the
    // damage that follows has no baseline to compare against. A press therefore
    // bypasses the 200 ms scan throttle for its first tick.
    const fresh = now - lastSwingAt <= 45;
    if (!fresh && now - attackScanAt < 200) return;
    attackScanAt = now;
    const blocked = blockedContextCached(now);
    if (blocked.blocked) return;
    const scan = scanEnemyPawns(fresh);
    const seen = new Set();
    for (const item of (scan.candidates || []).slice(0, 6)) {
        const actor = item.actor;
        if (!actor || actor === pawn) continue;
        const key = describe(actor);
        if (!key) continue;
        seen.add(key);
        const hp = healthInfo(actor);
        if (!hp.hasAttributeSetBase || typeof hp.current !== 'number') continue;
        const prev = hitPrev.get(key);
        hitPrev.set(key, { hp: hp.current, at: now });
        if (!prev || hp.current <= 0) continue;
        // The melee fallback only confirms a hit that lands around the swing.
        if (now - prev.at > 1500) continue;
        if (hp.current >= prev.hp - 0.5) continue;
        const valid = validateCandidate({ actor });
        if (!valid) continue;
        note('attack.trigger', { target: key, dist: valid.dist, drop: Math.round(prev.hp - hp.current) });
        startShow(actor, false, 'attack');
        return true;
    }
    for (const key of Array.from(hitPrev.keys())) if (!seen.has(key)) hitPrev.delete(key);
    return false;
}

// Potion rule: one fixed share of max HP when the attack starts. Direct writes
// are the same path the enemy DoT uses, and the status block records the numbers
// so an in-game run can prove the attribute set was found.
function applyAttackHeal(a) {
    if (!a || a.healedOnce) return;
    a.healedOnce = true;
    const pct = Number(a.healPct);
    if (!(pct > 0)) return;
    const mine = attempt(() => pawn.AttributeSetBase);
    const own = mine ? attempt(() => mine.Health) : null;
    if (!own) {
        note('attack.heal', { err: 'no health' });
        return;
    }
    const cur = Number(attempt(() => own.CurrentValue));
    let max = Number(attempt(() => own.MaxValue));
    if (!Number.isFinite(max) || max <= 0) max = Number(attempt(() => own.BaseValue));
    if (!Number.isFinite(cur) || !Number.isFinite(max) || max <= 0) {
        note('attack.heal', { err: 'no values', cur, max });
        return;
    }
    const next = Math.max(cur, Math.min(max, cur + max * pct));
    const set = tryValue(() => { own.CurrentValue = next; });
    a.healMax = max;
    a.healFrom = cur;
    a.healTo = set.ok ? Number(attempt(() => own.CurrentValue)) : cur;
    if (set.ok && Number.isFinite(a.healTo)) a.healed += a.healTo - cur;
    a.hp0 = Number.isFinite(a.healTo) ? a.healTo : cur;
    note('attack.heal', { pct, from: Math.round(cur * 10) / 10, max: Math.round(max * 10) / 10,
        to: Math.round((Number.isFinite(a.healTo) ? a.healTo : cur) * 10) / 10,
        ok: set.ok, err: set.error || '' });
}

function attackTick(now) {
    const a = attackInfo;
    if (!a) return;
    // A hit ends the swipe: the attack deliberately stays damageable.
    const selfHp = healthInfo(pawn);
    if (typeof selfHp.current === 'number') {
        if (typeof a.hp0 === 'number' && selfHp.current + 0.5 < a.hp0 && settings.attackInterrupt) {
            interruptShow(now, 'hurt');
            return;
        }
        a.hp0 = selfHp.current;
    }
    // Walking/running cancels at any time, independent of the hit setting: the
    // dance must never trap the player. A short grace lets the press land.
    if (now - a.startedAt > 80 && attackMoving()) {
        interruptShow(now, 'move');
        return;
    }
    // Any dodge/attack/jump press after the swing started cancels the rest.
    if (settings.attackInterrupt && now - a.startedAt > 250) {
        const pc = playerControllerNow();
        if (pc) {
            for (const name of ATTACK_KEYS) {
                const down = pcKeyDown(pc, name) === true;
                const was = a.keys.get(name) === true;
                a.keys.set(name, down);
                if (down && !was) { interruptShow(now, 'key:' + name); return; }
            }
        }
    }
    if (now < a.nextDotAt) return;
    a.nextDotAt = now + ATTACK_TICK_MS;
    a.ticks++;
    const target = a.target;
    if (!target) {
        // Air swing: the dance still plays, there is just nobody to damage.
        if (!a.ranged) interruptShow(now, 'gone');
        return;
    }
    if (attempt(() => UE.KismetSystemLibrary.IsValid(target)) === false) {
        if (a.ranged) { a.target = null; return; }
        interruptShow(now, 'gone');
        return;
    }
    const attr = attempt(() => target.AttributeSetBase);
    const bar = attr ? attempt(() => attr.Health) : null;
    if (bar) {
        const before = Number(attempt(() => bar.CurrentValue));
        const base = Number(attempt(() => bar.BaseValue));
        if (Number.isFinite(before) && before > 0) {
            let nowHp = before;
            let via = '';
            // Native damage first. PBZ's Attribute Component owns the threshold,
            // executable flag and death flow; a raw attribute write skips all of
            // it and can strand the enemy below the gate without the flag, which
            // then makes the game refuse every later hit on it.
            const pc = attempt(() => UE.GameplayStatics.GetPlayerController(gameInstance, 0));
            const native = tryValue(() => UE.GameplayStatics.ApplyDamage(target, a.damage, pc, pawn, null));
            if (native.ok) {
                const readNative = Number(attempt(() => bar.CurrentValue));
                if (Number.isFinite(readNative) && before - readNative >= 0.5) {
                    nowHp = readNative;
                    via = 'damage';
                    a.nativeHits = (a.nativeHits || 0) + 1;
                }
            }
            if (via !== 'damage') {
                const after = Math.max(0, before - a.damage);
                const set = tryValue(() => { bar.CurrentValue = after; });
                if (set.ok) {
                    // Read the bar back: PBZ refuses ordinary damage below the
                    // execution threshold, and the attribute set clamps the write
                    // to that floor. Reading the requested value would hide it.
                    const read = Number(attempt(() => bar.CurrentValue));
                    nowHp = Number.isFinite(read) ? read : after;
                    via = 'write';
                }
            }
            if (via) {
                const dropped = Math.max(0, before - nowHp);
                // A floor can clamp the value on read, or a minimum-HP effect can
                // restore it before the next tick. The second case only shows in
                // the tick's starting value, which climbs above the previous
                // tick's end.
                const reverted = Number.isFinite(a.prevHp) && before > a.prevHp + 0.5;
                a.dealt += dropped;
                a.lastWrite = { before: Math.round(before), read: Math.round(nowHp), via };
                a.prevHp = nowHp;
                if (nowHp <= 0 && !a.killed) {
                    a.killed = true;
                    note('attack.lethal', { ms: now - a.startedAt, via });
                    beginEnding(now);
                    return;
                }
                const ratio = Number.isFinite(base) && base > 0 ? nowHp / base : 1;
                if ((dropped < 0.5 || reverted) && ratio <= ATTACK_FLOOR_RATIO && !a.killed) {
                    a.stalls = (a.stalls || 0) + 1;
                    if (a.stalls >= 2) {
                        // The bar is pinned at the low-health gate. Flag the target
                        // executable first (the game's own state, not a raw HP
                        // write) and then finish through the native damage/death
                        // path. GE_Kill is deliberately not used here: outside a
                        // native execution it can leave a standing, unhittable
                        // pawn behind.
                        a.killed = true;
                        a.floorKilled = true;
                        const tag = applyExecuteTag(target, 'attack-floor');
                        a.executable = !!(tag && tag.applied);
                        note('attack.floor', {
                            ms: now - a.startedAt, hp: Math.round(nowHp),
                            base: Math.round(base), ratio: Math.round(ratio * 100) / 100,
                            executable: a.executable, via,
                        });
                        beginEnding(now);
                        finishEnemy(target, 'attack-floor');
                        return;
                    }
                } else if (dropped >= 0.5) {
                    a.stalls = 0;
                }
            }
        }
    }
}

function tickProduct(now) {
    tickNativeBridge(now);
    // Runs in every phase (intro, idle captions, shows) and exits immediately
    // unless a pair was just shown and has not been measured yet.
    checkSubtitleRender(now);
    // Until the intro has been played the whole mod is inert: no execution
    // block, no L dance, no attack trigger, no voice, and no on-screen hint —
    // the long press is documented outside the game.
    if (introState) {
        tickIntro(now);
        return;
    }
    if (!modUnlocked) return;
    if (showState === 'dance' || showState === 'ending') {
        tickPendingCaption(now);
        if (showState === 'dance' && showKind === 'attack') attackTick(now);
        const danceStart = Date.now();
        // The independent action and the attack leave the enemy in control; only
        // the execution owns the enemy from its first frame, and the action only
        // takes over once its delayed co-dance has begun.
        const execShow = showKind === 'exec';
        const actionShow = showKind === 'action';
        if (execShow || (actionShow && actionInfo && actionInfo.target)) zeroEnemy(danceTarget);
        if (execShow && now - widgetAt > 200) {
            widgetAt = now;
            hideExecWidgets(findExecComponent());
        }
        // A weapon swap or the canceled execution can re-show a mesh mid-dance;
        // re-applying the hide is a handful of calls at 5 Hz.
        if (hiddenSources.length && now - weaponHideAt > 200) {
            weaponHideAt = now;
            for (const item of hiddenSources) {
                if (attempt(() => item.src.IsValid()) === false) continue;
                attempt(() => item.src.SetVisibility(false, false));
            }
        }
        // Same idea for the dancing partner: the hidden boss keeps running its
        // own blueprint and can re-show parts mid-show.
        if (enemyDance) enforceEnemyDance(now);
        // One early StopActor only kills sounds already playing; the impact one-shots
        // start on montage notifies a few frames in, so keep the actors muted until
        // the leaked execution is fully silenced. An attack only mutes the pawn
        // (the native swing grunt); the enemy's audio stays intact.
        if (!actionShow && now - danceStartedAt < 900 && now - danceAudioAt > 150) {
            danceAudioAt = now;
            silenceExecutionAudio(execShow ? danceTarget : null);
        }
        if (execShow) blockEnemyExec(danceTarget, now);
        if (execShow && now - danceScanAt > 250) {
            danceScanAt = now;
            execSpecsAt = 0;
            const late = activeExecAbilities();
            if (late.length) {
                cancelExecAbilities(late);
                note('native.late', late.map(item => item.cls).join(','));
            }
        }
        const montage = montageName();
        if (!actionShow && montage && EXEC_PATTERN.test(montage)) {
            stopMontage(animInstance, 0.1);
            note('native.playerExec', montage);
        }
        const targetMesh = attempt(() => danceTarget && danceTarget.Mesh);
        const targetAnim = targetMesh ? attempt(() => targetMesh.GetAnimInstance()) : null;
        const targetMontage = targetAnim ? attempt(() => targetAnim.GetCurrentActiveMontage()) : null;
        const targetMontageName = targetMontage ? describe(targetMontage) : '';
        if (execShow && targetMontageName && EXEC_PATTERN.test(targetMontageName)) {
            interruptEnemyExecution(danceTarget);
            note('native.enemyExec', targetMontageName);
        }
        if (!actionShow) tickDeathGuard(now);
        // The action's enemy is already frozen from the start; this only builds
        // the dancing copy after the delay and gives the partner its voice.
        if (showState === 'dance' && actionShow && actionInfo && !actionInfo.coDanced &&
            actionInfo.enemyAt && now >= actionInfo.enemyAt) {
            actionInfo.coDanced = true;
            const partner = actionInfo.target;
            // The action reaches 10 m and the partner dances where it stands: the
            // player's own clip travel already closes part of the gap, and moving
            // the boss would break the "play in place" rule.
            const valid = partner ? validateCandidate({ actor: partner }, actionRangeCm()) : null;
            if (valid && !isNonHumanTarget(partner) &&
                attempt(() => UE.KismetSystemLibrary.IsValid(partner)) !== false) {
                danceTarget = partner;
                freezeEnemy(partner);
                beginEnemyDance(partner);
                if (settings.enemyVoice && VOICE_ENABLED) {
                    const typed = enemyVoiceEntry();
                    enemyVoice = typed
                        ? { ...typed, echo: true, played: false }
                        : { line: ENEMY_LINE, echo: true, played: false };
                    enemyEchoIndex = 0;
                    enemyVoiceDueAt = 0;
                }
                // The partner answers the take that is already running; later
                // takes answer themselves through startVoice.
                if (enemyVoice) startEnemyEcho(now);
                note('action.join', { target: describe(partner), delay: now - actionInfo.startedAt });
            } else {
                actionInfo.enemySkipped = 'gone';
                note('action.skip', { target: describe(partner) });
            }
        }
        // Keep the show voiced up to the end: only start the next take while
        // enough of the clip (plus the fade-out) is left to finish it.
        if (showState === 'dance' && voiceNextAt && now >= voiceNextAt) {
            voiceNextAt = 0;
            const remaining = danceStartedAt + clipMs + BLEND_OUT_MS - now;
            startVoice(remaining);
        }
        // The partner owns the bottom pair while its line plays (it was set last
        // by startEnemyEcho) and the protagonist sits at the left edge; once the
        // line is over the bottom pair empties and the chant stays left until the
        // dance ends. Only a dance where the two never overlapped falls back to
        // the single bottom pair.
        if (showState === 'dance' && actionShow && subtitleShown &&
            enemyCaptionUntil && now >= enemyCaptionUntil) {
            enemyCaptionUntil = 0;
            if (subtitleLeftHold) {
                clearSubtitleText();
            } else {
                restoreSubtitleText();
                hideLeftSubtitlePair();
            }
        }
        // The taunt runs on its own channel and never waits for a chant slot.
        if (showState === 'dance' && enemyVoiceDueAt && now >= enemyVoiceDueAt) {
            enemyVoiceDueAt = 0;
            if (enemyVoice && !enemyVoice.played) playEnemyVoice(now);
        }
        if (!abilityBlock || now - blockInputAt > 500) syncInputBlock(now);
        if (!actionShow && danceHealth0 && now - danceWatchAt > 400) {
            danceWatchAt = now;
            const targetHealth = healthInfo(danceTarget);
            if (!targetHealth.hasAttributeSetBase ||
                (typeof targetHealth.current === 'number' && targetHealth.current <= 0)) {
                note('native.enemyDied', { ms: now - danceStartedAt, health: targetHealth });
            }
        }
        if (montage !== lastMontage) {
            lastMontage = montage;
            note('anim.montage', montage || '');
        }
        const ms = Date.now() - danceStart;
        perf.danceN++;
        perf.danceSum += ms;
        if (ms > perf.danceMax) perf.danceMax = ms;
        if (showState === 'dance' && now - danceStartedAt > DANCE_MAX_MS) finishShow(now);
        return;
    }
    // A remembered L press fires the moment the player has control again.
    if (pendingActionUntil) {
        if (now >= pendingActionUntil) {
            pendingActionUntil = 0;
        } else {
            customAction(true);
            if (showState !== 'idle') pendingActionUntil = 0;
        }
    }
    // Contextual voice runs at full rate even though the rest of the idle
    // bookkeeping below is halved: key edges are what cancel the idle window.
    tickPendingCaption(now);
    tickAutoVoice(now);
    tickEnemyTalk(now);
    // The legacy LMB/hit attack trigger is retired: a stray swing (or a saved
    // attackMode) must never start a dance. Only the probe state is cleaned up.
    if (ranged.active) disarmRanged('legacy-off');
    // Idle bookkeeping (input edge, montage query, ability walk) does not need
    // every rendered frame; 30 Hz halves that cost. Pending executions keep 60 Hz.
    if (!pendingExec && now - idleTickAt < 33) return;
    idleTickAt = now;
    const montage = montageName();
    // Unregistering the execution anim data is the only place that beats the
    // native activation: once the game starts the execution, its widget, impact
    // FX, sound and scheduled kill have already fired, and canceling N ms later
    // cannot take them back. Re-applied because weapon swaps re-register sets.
    // Skips while a player attack is mid-swing: the unregister can abort the
    // current ability, and nothing about the block needs to land mid-combo.
    if (settings.mode === 'block' && armed && allowUntil <= now && now - lastBlockAt > 4000 &&
        (!montage || EXEC_PATTERN.test(montage))) timed('block', applyBlock);
    const eDown = keyHeldE() === true;
    let ePressed = eDown && !eDownPrev;
    eDownPrev = eDown;
    if (bindCount !== bindSeen) {
        bindSeen = bindCount;
        ePressed = true;
    }
    if (ePressed) {
        sawE = true;
        lastEPress = now;
        note('input.E', now);
    }
    const montageChanged = montage !== lastMontage;
    let active = [];
    // The ability walk is the one per-frame idle cost; a 50 ms cadence still
    // catches a newly granted execution ability well inside the settle window.
    const watchNative = settings.mode !== 'open';
    if (watchNative && armed && allowUntil <= now &&
        (ePressed || now - activeScanAt >= (settings.scan === 'normal' ? 50 : 200))) {
        activeScanAt = now;
        active = timed('ability', activeExecAbilities);
    }
    lastExecActive = active.length;
    const leaked = watchNative && armed && allowUntil <= now && !active.length &&
        montageChanged && !!montage && EXEC_PATTERN.test(montage);
    if (montageChanged) {
        lastMontage = montage;
        note('anim.montage', montage || '');
        if (leaked) {
            // "SEx" montages are the guard-break execution-ready stance the game
            // plays on the player the moment a target becomes executable; stopping
            // those cut the player's current action exactly when the window opened.
            // Only a leaked *strong* execution (BEx/GEx/BEd...) is the native flow
            // we must kill; it carries the sound, blood and scheduled death.
            if (/BEx|BDEx|GEx|BEd|BDEd|GEd|Backstab|Assassin|Grab|Finisher/i.test(montage)) {
                note('native.leak', montage);
                stopMontage(animInstance, 0.1);
                silenceExecutionAudio(null);
            } else {
                note('native.stance', montage);
            }
        }
    }
    if (!watchNative) {
        // "open" means the native execution runs untouched: no offers, no prompt.
        if (offer || promptShown) { offer = null; updatePrompt(); }
        if (pendingExec) pendingExec = null;
        return;
    }
    if (pendingExec) { processExecPending(now, ePressed); return; }
    if (active.length || leaked) {
        beginExecPending(active, ePressed || now - lastEPress < EXEC_ACCEPT_MS, montage);
        processExecPending(now, ePressed);
        return;
    }
    candidateTick++;
    if (settings.mode === 'block' && armed && allowUntil <= now) {
        if (now - nearbyScanAt > (settings.scan === 'normal' ? 2000 : 4000)) {
            nearbyScanAt = now;
            timed('scan', refreshNearbyExecTargets);
        }
        guardNearbyExecTargets(now);
    }
    const promptOn = settings.trigger === 'prompt';
    if (!promptOn && offer) { offer = null; updatePrompt(); }
    // Availability comes from the game's own signals: its prompt widget, then its
    // resolved execution selection. While the anim block is up the widget usually
    // never spawns, hence the low-HP fallback on the enemy actually in reach.
    if (promptOn && armed && allowUntil <= now && now - widgetAt > (settings.scan === 'normal' ? 200 : 500)) {
        widgetAt = now;
        const fresh = timed('window', () => execWindowCandidate(now));
        if (fresh) {
            offer = { actor: fresh.actor, until: now + 900, via: fresh.via };
            hideExecWidgets(findExecComponent());
            lastCanExec = true;
            updatePrompt();
            // The E binding is held down by the mod, so a press that lands a few
            // frames before this offer tick would otherwise be swallowed. Buffer it
            // like the native execution does instead of asking for a second press.
            if (showState === 'idle' && (ePressed || now - lastEPress <= EXEC_ACCEPT_MS)) {
                note('show.bufferE', { via: fresh.via, wait: now - lastEPress });
                startShow(fresh.actor);
                return;
            }
        } else {
            lastCanExec = null;
        }
        // Re-unregister on every offer tick, unthrottled: the elite path registers
        // its own anim set the moment it turns executable, which can land after our
        // last unregister and inside the 1 s throttle window.
        if (offer && offerCandidate()) blockEnemyExec(offer.actor, now, true);
        // Expired offers must take the prompt with them; otherwise the 【E】text
        // lingers after the window closed or the target moved away.
        if (offer && !offerCandidate()) { offer = null; updatePrompt(); }
        else if (!offer) updatePrompt();
    }
    if (now - idleScanAt > 1000) {
        idleScanAt = now;
        timed('input', () => syncInputBlock(now));
        lastCandidate = offerCandidate();
    }
    if (!ePressed) return;
    if (settings.trigger !== 'prompt') return;
    if (!armed || showState !== 'idle' || allowUntil > now) return;
    // Never substitute another enemy for the one the window is about: that is how
    // the dance used to kill a neighbour after the intended target died.
    let cand = offerCandidate();
    if (!cand) cand = selectedTargetCandidate();
    if (!cand) cand = widgetOwnerCandidate();
    if (!cand) {
        note('show.reject', { reason: 'no offer', sel: gateSelectedCount(), can: lastCanExec });
        return;
    }
    // Native execution cuts the current attack; do not make E wait for the swing
    // to finish. lockPlayer() stops the player montage right after the copies take over.
    startShow(cand.actor);
}

// ---------------------------------------------------------------- product switches

function toggleArm() {
    armed = !armed;
    if (armed) {
        execSpecCache = [];
        if (settings.mode === 'block') applyBlock();
        setOverlay('mod: 寿来接管已开启');
    } else {
        clearExecutionInputBlock();
        if (blockActive) registerAll();
        blockActive = false;
        allowUntil = 0;
        closeAutoVoiceWindow('disarmed', Date.now());
        disarmRanged('disarm');
        setOverlay('mod: 已恢复原版处决');
    }
    updatePrompt();
    note('arm', armed);
    writeStatus('arm');
}

function allowNative(seconds) {
    const span = seconds || 15;
    allowUntil = Date.now() + span * 1000;
    clearExecutionInputBlock();
    if (blockActive) registerAll();
    blockActive = false;
    updatePrompt();
    setOverlay('mod: 原版处决开放 ' + span + 's');
    note('allowNative', span);
    writeStatus('allow');
}

// F2 pressed while a show is still running: the test key advances to the next
// segment, so the press is remembered and the next dance starts as soon as the
// current one lands its ending.
let pendingManual = false;

// An L press that lands while a show or a native execution still holds the
// player is remembered for a moment instead of being swallowed; the action
// starts as soon as control comes back. This is what made pressed-and-held L
// feel unresponsive mid-fight.
const ACTION_QUEUE_MS = 2500;
let pendingActionUntil = 0;
function queueAction() {
    if (!pendingActionUntil) pendingActionUntil = Date.now() + ACTION_QUEUE_MS;
}

function manualDance() {
    // F2 is a test shortcut for the L action: same clip pool, same playback, no
    // execution role for the target. A press in the final blend only finished the
    // old dance, so land that ending and start the next take in the same gesture
    // instead of swallowing the press until the state returns to idle.
    if (showState === 'ending') finishShow(Date.now());
    if (showState === 'dance') {
        pendingManual = true;
        return 'queued';
    }
    if (showState !== 'idle') return 'busy:' + showState;
    // F2 dances even with no enemy in reach. A valid target is still used when
    // there is one so the partner path can be inspected.
    let actor = null;
    const found = findEnemyTarget();
    const valid = found && found.actor && found.actor !== pawn
        ? validateCandidate({ actor: found.actor }) : null;
    if (valid) actor = valid.actor;
    startShow(actor, true, 'action');
    return showState === 'dance' ? 'start' : 'skip:' + showState;
}

// The L action answers an enemy anywhere inside 10 m; the execution offer keeps
// its own 4 m melee reach. A locked target is used first, then the nearest
// character the widened sweep can see.
function findActionTarget() {
    const found = findEnemyTarget();
    const first = found && found.actor && found.actor !== pawn ? found.actor : null;
    const locked = first ? validateCandidate({ actor: first }, actionRangeCm()) : null;
    if (locked) return locked;
    const scan = scanEnemyPawns(true, actionRangeCm());
    const actor = scan.actor && scan.actor !== pawn ? scan.actor : null;
    return actor ? validateCandidate({ actor: actor }, actionRangeCm()) : null;
}

// L plays the selected custom action on its own. Nothing native is replaced: the
// player only gains the execution invulnerability (kept for the configured tail
// after the clip), a nearby enemy joins as a partner after the delay, and only
// the player's health changes.
function customAction(retry) {
    if (!modUnlocked) return 'locked';
    if (!settings.actionMode) return 'off';
    if (showState === 'ending') finishShow(Date.now());
    if (showState !== 'idle') {
        if (!retry) queueAction();
        return 'busy:' + showState;
    }
    const self = healthInfo(pawn);
    if (typeof self.current === 'number' && self.current <= 0) return 'dead';
    // Starting on top of a native execution would lock the player mid-kill.
    const montage = montageName();
    if (montage && EXEC_PATTERN.test(montage)) {
        if (!retry) queueAction();
        return 'native-exec';
    }
    const valid = findActionTarget();
    const actor = valid ? valid.actor : null;
    // Solo still plays: the action is the player's own performance.
    startShow(actor, !actor, 'action');
    note('action.manual', {
        target: describe(actor), dist: valid ? valid.dist : -1,
        delay: settings.actionDelayMs, tail: settings.actionInvulnTailMs,
    });
    return showState === 'dance' ? 'start' : 'skip:' + showState;
}

// F7 is the attack-mode smoke test: swing the nearest valid enemy without
// waiting for the health-drop detector (which needs a real weapon hit).
function manualAttack() {
    if (showState !== 'idle' || !armed) return;
    const found = findEnemyTarget();
    const valid = found && found.actor && found.actor !== pawn
        ? validateCandidate({ actor: found.actor }) : null;
    if (!valid) { setOverlay('寿来 · 出击：附近没有目标'); return; }
    startShow(valid.actor, false, 'attack');
    note('attack.manual', describe(valid.actor));
}

// The headless test rig posts keys but cannot turn the mouse camera, so walking
// to the mobs is unreliable. F11 hops the test pawn beside the nearest live
// character and aims the camera at it; diag-only convenience for testing.
function jumpToNearestTarget() {
    if (showState !== 'idle' || !settings.diag) return;
    const scan = scanEnemyPawns(true, 12000);
    const actor = scan.actor;
    if (!actor) { setOverlay('F11 · 120m 内没有敌人'); note('jump.none', {}); return; }
    const health = healthInfo(actor);
    const dead = !health.hasAttributeSetBase
        || (typeof health.current === 'number' && health.current <= 0)
        || isDeadState(enemyState(actor));
    if (dead) { setOverlay('F11 · 最近目标已死亡'); note('jump.dead', describe(actor)); return; }
    const self = attempt(() => pawn.K2_GetActorLocation());
    const there = attempt(() => actor.K2_GetActorLocation());
    if (!self || !there) { setOverlay('F11 · 坐标读取失败'); return; }
    const dx = self.X - there.X;
    const dy = self.Y - there.Y;
    const len = Math.hypot(dx, dy) || 1;
    const dest = makeVector(there.X + (dx / len) * 260, there.Y + (dy / len) * 260, there.Z);
    const hit = attempt(() => new UE.HitResult()) || null;
    const moved = tryValue(() => pawn.K2_SetActorLocation(dest, false, hit, true));
    const pc = playerControllerNow();
    if (pc) {
        const rot = attempt(() => UE.KismetMathLibrary.FindLookAtRotation(dest, there));
        if (rot) attempt(() => pc.SetControlRotation(rot));
    }
    faceSelf(actor);
    setOverlay('F11 · 跳向 ' + ascii(describe(actor)));
    note('jump.to', { target: describe(actor), dist: Math.round(len), ok: moved.ok, err: moved.error || '' });
}

// EasyCsv exposes no reader in the reflected typings, so F3 probes the runtime
// class for any Load*/Read* member and records what each shape returns.
function dumpSettingsApi() {
    const csv = attempt(() => UE.EasyCsv);
    if (!csv) { note('settings.dump', { error: 'no EasyCsv' }); return; }
    const names = [];
    for (const src of [csv, attempt(() => csv.StaticClass())]) {
        if (!src) continue;
        for (const n of attempt(() => Object.getOwnPropertyNames(src)) || []) {
            if (names.indexOf(n) < 0) names.push(n);
        }
    }
    const abs = settingsAbsolutePath();
    const tools = getRefTools();
    const probes = [];
    for (const n of names) {
        if (!/^(Load|Read|Get).*(File|Path|Csv|String)/i.test(n)) continue;
        const fn = attempt(() => csv[n]);
        if (typeof fn !== 'function') continue;
        const rec = { fn: n };
        const direct = tryValue(() => csv[n](abs));
        rec.direct = direct.ok ? (typeof direct.value === 'object' ? 'obj' : String(direct.value).slice(0, 48)) : 'err';
        if (tools.ref && tools.unref) {
            const ref = tools.ref('');
            const call = tryValue(() => csv[n](abs, ref));
            const out = attempt(() => tools.unref(ref));
            rec.out = call.ok ? String(out).slice(0, 48) : 'err';
        }
        probes.push(rec);
    }
    note('settings.dump', { names: names.slice(0, 80), probes });
}

function dumpShow() {
    const sample = {
        armed,
        state: showState,
        target: describe(danceTarget),
        candidate: lastCandidate ? {
            name: describe(lastCandidate.actor),
            dist: lastCandidate.dist,
            health: lastCandidate.health,
        } : null,
        block: blockSnapshot(),
        gate: gateSnapshot(),
        nativeLeaks,
        kill: lastKill,
    };
    note('show.dump', sample);
    setOverlay('dump can=' + String(sample.gate.can && sample.gate.can.can) + ' sel=' + sample.gate.selected);
    writeStatus('dump', { dump: sample });
}

// ---------------------------------------------------------------- snapshots & keys

function blockSnapshot() {
    return {
        at: lastBlockAt,
        count: lastBlockCount,
        weapons: blockSets ? blockSets.weapons.length : 0,
        actor: !!(blockSets && blockSets.actor),
        enemy: enemyBlockInfo,
        nearby: nearbyTargets.map(item => describe(item.actor)),
        active: blockActive,
        allowLeft: Math.max(0, Math.round((allowUntil - Date.now()) / 1000)),
    };
}

function gateSnapshot() {
    const comp = findExecComponent();
    const asc = findAsc();
    return {
        selected: gateSelectedCount(),
        can: lastCanExec,
        ref: gateRefMode,
        inhibited: asc ? simple(attempt(() => asc.UserAbilityActivationInhibited)) : null,
        config: comp ? pathOf(attempt(() => comp.ActorConfig)) : '',
        f2: { ...f2Diag, ageMs: f2Diag.at ? Date.now() - f2Diag.at : -1 },
    };
}

function productSnapshot() {
    const selected = selectedTargetCandidate();
    const info = execInfo();
    return {
        armed,
        unlocked: modUnlocked,
        unlock: { mode: settings.unlockMode, done: settings.unlockedOnce },
        intro: introState ? {
            ms: Date.now() - introState.startedAt,
            cue: introState.next,
            lines: introState.lines.length,
            requested: introState.requested,
        } : null,
        // Screen text: where the pair was anchored, whether the kai face was
        // found and whether SetFont was accepted. A wrong position or a default
        // typeface shows here before it needs a screenshot.
        text: {
            styles: nativeStyleReport,
            fonts: nativeFontReport,
            kaiSource: subtitleKai.source,
            kaiFont: subtitleFontName,
            subtitle: subtitleLayout,
            shown: subtitleShown,
            caption: subtitleBodyText,
            left: { shown: subtitleLeftShown, hold: subtitleLeftHold },
        },
        state: showState,
        kind: showKind,
        clipMs: clipMs,
        frames: clip.frames,
        camera: pawnTrack ? {
            ok: pawnTrack.ok, via: pawnTrack.via,
            applied: pawnTrack.applied.map(v => Math.round(v)),
        } : null,
        attack: attackInfo ? {
            target: describe(attackInfo.target), clip: attackInfo.clip,
            dealt: Math.round(attackInfo.dealt), healed: Math.round(attackInfo.healed),
            ticks: attackInfo.ticks, interrupted: attackInfo.interrupted, reason: attackInfo.reason,
        } : null,
        panel: {
            shown: panelShown,
            advanced: panelAdvancedOpen,
            focus: panelFocus,
            scroll: Math.round(panelScrollPos * 1000) / 1000,
            scrollMax: Math.round(panelScrollMax * 1000) / 1000,
            built: panelBuilt,
            bg: { state: panelBgReport.state, why: panelBgReport.why, file: panelBgReport.file },
            input: panelInputInfo.mode,
            paused: panelDilationSaved !== null,
            focusables: panelFocusables().length,
            hint: panelShown ? panelHintText() : '',
        },
        action: {
            enabled: settings.actionMode,
            key: settings.keyboardKey,
            pad: settings.padKey,
            lastKey: actionKeyResult,
            active: actionInfo ? {
                target: describe(actionInfo.target), clip: actionInfo.clip,
                ms: Date.now() - actionInfo.startedAt,
                enemyAt: actionInfo.enemyAt ? Math.max(0, actionInfo.enemyAt - Date.now()) : 0,
                coDanced: actionInfo.coDanced, enemySkipped: actionInfo.enemySkipped,
            } : null,
            invulnLeftMs: Math.max(0, invulnUntil - Date.now()),
        },
        blend: {
            in: fadeReport.in,
            out: fadeReport.out,
            active: blendIn ? 'in' : (outBlend ? 'out' : ''),
            diag: fadeDiag,
        },
        weapons: weaponSources.map(describe),
        hiddenWeapons: hiddenSources.filter(item => item.weapon).map(item => describe(item.src)),
        enemy: enemySnapshot(),
        target: danceTarget ? describe(danceTarget) : '',
        candidate: lastCandidate ? {
            name: describe(lastCandidate.actor),
            dist: lastCandidate.dist,
            health: lastCandidate.health,
        } : null,
        selected: selected ? { name: describe(selected.actor), dist: selected.dist, channel: selected.channel } : null,
        selectedProbe: selProbe,
        exec: info ? { target: info.target ? describe(info.target) : '', executed: info.executedCls, executor: info.executorCls } : null,
        pending: pendingExec ? { ms: Date.now() - pendingExec.at, montage: pendingExec.montage, cls: pendingExec.cls, viaE: pendingExec.viaE } : null,
        nativeLeaks,
        canExec: lastCanExec,
        execActive: lastExecActive,
        offer: offer ? { name: describe(offer.actor), leftMs: Math.max(0, offer.until - Date.now()) } : null,
        inputBlock: abilityBlock,
        invuln: invulnReport,
        lastKill,
        // Damage gating lives on these two states: the player must be damageable
        // (the executor effect is removed by handle) and any enemy the mod put
        // into the guard must have been repaired.
        self: {
            canBeDamaged: attempt(() => pawn && typeof pawn.CanBeDamaged === 'function' ? pawn.CanBeDamaged() : undefined),
            invulnHandle: !!invulnHandle,
            invulnStuck: invulnStuck ? { cls: invulnStuck.name, active: invulnStuck.active } : null,
            effects: (() => {
                const list = activeEffectsOf(findAsc());
                return list ? list.map(item => item.name).filter(Boolean).slice(0, 12) : null;
            })(),
        },
        executable: lastExecutable,
        repair: touchedRepairReport,
        touched: touchedActors.size,
        // Native bridge (UE4SS): the hook state, the game's own incoming frame
        // and the last intent line this side wrote. null means the companion
        // has not produced native.json yet.
        native: nativeBridge,
        bridge: bridgeWrite,
    };
}

function gateKey(name, cacheKey) {
    const cache = { f9: gateKeyF9, f10: gateKeyF10, f6: gateKeyF6, f2: gateKeyF2, f7: gateKeyF7, f11: gateKeyF11, f3: gateKeyF3, l: gateKeyL }[cacheKey];
    if (cache) return cache;
    let key = attempt(() => new UE.Key(name));
    if (!key) {
        key = attempt(() => new UE.Key());
        if (key) attempt(() => { key.KeyName = name; });
    }
    if (cacheKey === 'f9') gateKeyF9 = key || null;
    else if (cacheKey === 'f10') gateKeyF10 = key || null;
    else if (cacheKey === 'f2') gateKeyF2 = key || null;
    else if (cacheKey === 'f7') gateKeyF7 = key || null;
    else if (cacheKey === 'f11') gateKeyF11 = key || null;
    else if (cacheKey === 'f3') gateKeyF3 = key || null;
    else if (cacheKey === 'l') gateKeyL = key || null;
    else gateKeyF6 = key || null;
    return key || null;
}

function gateKeyEdge() {
    if (!gameInstance) return;
    const pc = attempt(() => UE.GameplayStatics.GetPlayerController(gameInstance, 0));
    if (!pc) return;
    const read = cacheKey => {
        const key = gateKey({ f9: 'F9', f10: 'F10', f6: 'F6', f2: 'F2', f7: 'F7', f11: 'F11', f3: 'F3', l: 'L' }[cacheKey], cacheKey);
        if (!key) return false;
        if (attempt(() => pc.IsInputKeyDown(key)) === true) return true;
        // Some game states stop feeding the controller-level poll but still route
        // the key through PlayerInput; the same fallback the E prompt uses.
        const input = attempt(() => pc.PlayerInput);
        return input ? attempt(() => input.IsPressed(key)) === true : false;
    };
    const f6 = read('f6');
    if (f6 && !gateF6Prev && modUnlocked && !panelShown) toggleArm();
    gateF6Prev = f6;
    const f2 = read('f2');
    f2Diag.down = f2;
    if (f2 && !gateF2Prev && !panelShown) {
        const alt = pcKeyDown(pc, 'LeftAlt') || pcKeyDown(pc, 'RightAlt');
        f2Diag.at = Date.now();
        f2Diag.alt = alt;
        f2Diag.state = showState;
        if (!modUnlocked) {
            f2Diag.result = 'locked';
        } else if (alt && settings.diag) {
            f2Diag.result = 'jump';
            jumpToNearestTarget();
        } else {
            f2Diag.result = manualDance();
        }
    }
    gateF2Prev = f2;
    const f10 = read('f10');
    if (f10 && !gateF10Prev && !panelShown) allowNative(15);
    gateF10Prev = f10;
    const f9 = read('f9');
    if (f9 && !gateF9Prev && !panelShown) dumpShow();
    gateF9Prev = f9;
    const f11 = read('f11');
    if (f11 && !gateF11Prev && !panelShown) jumpToNearestTarget();
    gateF11Prev = f11;
    const f3 = read('f3');
    if (f3 && !gateF3Prev && !panelShown) dumpSettingsApi();
    gateF3Prev = f3;
    // The dance trigger is whatever the panel has bound: one keyboard key plus
    // one gamepad button. While the settings sheet is up its presses belong to
    // the sheet, so the held-key intro cannot start underneath the menu.
    const l = panelShown ? false
        : (pollKey(pc, settings.keyboardKey) || pollKey(pc, settings.padKey));
    if (l && !gateLPrev) {
        gateLAt = Date.now();
        if (modUnlocked) {
            actionKeyResult = customAction();
        } else {
            actionKeyResult = introState ? 'intro' : 'locked';
        }
        if (settings.diag) writeStatus('action-key');
    }
    if (!modUnlocked && !introState && l && gateLAt &&
        Date.now() - gateLAt >= INTRO_HOLD_MS) {
        actionKeyResult = startIntro() ? 'intro-start' : 'intro-fail';
        if (settings.diag) writeStatus('intro-key');
    }
    gateLPrev = l;
}

let watchTick = 0;
let watchAt = 0;
const watchLast = new Map();

function tickWatch() {
    if (probeRunning) return;
    watchTick++;
    const now = Date.now();
    if (now - watchAt < 2000) return;
    watchAt = now;
    const asc = findAsc();
    if (!asc) return;
    const seen = new Map();
    for (const spec of abilitySpecs(asc)) {
        const ability = attempt(() => spec.Ability);
        if (!ability) continue;
        const cls = shortClass(ability);
        if (!/Execution|SpecialAttack|Shachi|Perform/i.test(cls)) continue;
        const active = Number(attempt(() => spec.ActiveCount));
        if (!Number.isFinite(active)) continue;
        seen.set(cls, active);
        if (watchLast.get(cls) !== active) {
            watchLast.set(cls, active);
            note('watch.' + cls, active);
        }
    }
    for (const [cls, value] of watchLast) {
        if (!seen.has(cls) && value !== 0) {
            watchLast.set(cls, 0);
            note('watch.' + cls, 0);
        }
    }
}

// ---------------------------------------------------------------- native font probe (F9)
// Reads the shipped CommonUI text styles and the widget trees that draw the
// interaction prompt and subtitles. Only known asset paths are touched: a global
// object scan is what crashed the first Lua probe, and the widget CDOs carry all
// the font, colour and outline data the overlay needs.
const FONT_PROBE_NAME = 'pbz-ui-fonts.json';
const FONT_PROBE_STYLES = [
    'TextStyle_Regular',
    'TextStyle_Regular_NoShadow',
    'TextStyle_SystemRegular',
    'TextStyle_SystemRegular_24',
    'TextStyle_input',
    'TextStyle_StartMenu',
    'TextStyle_Weapon',
    'Textstyle_dialogue',
    'Textstyle_narrative',
    'Textstyle_systemnarrative',
    'Textstyle_title',
    'Textstyle_reply',
    'Textstyle_24',
    'Textstyle_SystemMain_28',
    'Textstyle_System_White_24',
    'Textstyle_System_White_18_Red',
];
const FONT_PROBE_WIDGETS = [
    '/Game/PBZContent/UI/Foundation/Subtitles/W_SubtitleDisplayHost',
    '/AdvancedSpecialMove/BP/Widget/WG_DefaultInteract',
    '/Game/PBZContent/UI/Hud/WB_GameMenuV1',
    '/Game/PBZContent/UI/Hud/WB_EnemyHPBar',
    '/Game/PBZContent/UI/Hud/W_WeaponUI',
];

function fontsAbsolutePath() {
    const K = UE.KismetSystemLibrary;
    const root = attempt(() => K.GetProjectContentDirectory()) || '';
    if (!root) return '';
    const normalized = /[\\/]$/.test(root) ? root : root + '/';
    return attempt(() => K.ConvertToAbsolutePath(normalized + 'Paks/~mods/' + FONT_PROBE_NAME)) || '';
}

function clampColor(value) {
    if (value === null || value === undefined || typeof value !== 'number' || value !== value) return 0;
    return Math.round(value * 1000) / 1000;
}

function fontProbeColor(color) {
    if (!color) return null;
    return [clampColor(attempt(() => color.R)), clampColor(attempt(() => color.G)),
        clampColor(attempt(() => color.B)), clampColor(attempt(() => color.A))];
}

function fontProbeFont(font) {
    if (!font) return null;
    const outline = attempt(() => font.OutlineSettings);
    return {
        size: simple(attempt(() => font.Size)),
        object: describe(attempt(() => font.FontObject)),
        material: describe(attempt(() => font.FontMaterial)),
        typeface: nameOf(attempt(() => font.TypefaceFontName)),
        letterSpacing: simple(attempt(() => font.LetterSpacing)),
        outline: outline ? {
            size: simple(attempt(() => outline.OutlineSize)),
            color: fontProbeColor(attempt(() => outline.OutlineColor)),
        } : null,
    };
}

function fontProbeStyle(path) {
    const cdo = attempt(() => UE.Object.Load(path + '.Default__' + path.split('/').pop() + '_C'));
    const out = { path, loaded: !!cdo };
    if (!cdo) return out;
    out.cls = shortClass(cdo);
    out.font = fontProbeFont(attempt(() => cdo.Font));
    out.color = fontProbeColor(attempt(() => cdo.Color));
    out.dropShadow = attempt(() => cdo.bUsesDropShadow) === true;
    out.shadowOffset = (() => {
        const v = attempt(() => cdo.ShadowOffset);
        return v ? [simple(attempt(() => v.X)), simple(attempt(() => v.Y))] : null;
    })();
    out.shadowColor = fontProbeColor(attempt(() => cdo.ShadowColor));
    out.lineHeight = simple(attempt(() => cdo.LineHeightPercentage));
    return out;
}

function fontProbeWidget(path) {
    const cdo = attempt(() => UE.Object.Load(path + '.Default__' + path.split('/').pop() + '_C'));
    const out = { path, loaded: !!cdo, blocks: [] };
    if (!cdo) return out;
    out.cls = shortClass(cdo);
    const tree = attempt(() => cdo.WidgetTree);
    if (!tree) { out.error = 'no widget tree'; return out; }
    const seen = new Set();
    const walk = (widget, depth) => {
        if (!widget || depth > 14 || seen.size > 220) return;
        const key = describe(widget);
        if (!key || seen.has(key)) return;
        seen.add(key);
        const cls = shortClass(widget);
        if (/TextBlock|RichText|CommonText/i.test(cls)) {
            const font = attempt(() => widget.Font);
            const style = attempt(() => widget.Style);
            out.blocks.push({
                cls,
                name: attempt(() => widget.GetName()) || key.split('.').pop(),
                text: nameOf(attempt(() => widget.GetText && widget.GetText())),
                font: fontProbeFont(font),
                fontSize: simple(attempt(() => widget.GetFont && widget.GetFont().Size)),
                style: describe(style),
                styleFont: style ? fontProbeFont(attempt(() => style.Font)) : null,
                color: fontProbeColor(attempt(() => widget.ColorAndOpacity && widget.ColorAndOpacity.SpecifiedColor)),
            });
        }
        const count = attempt(() => widget.GetChildrenCount && widget.GetChildrenCount());
        if (typeof count !== 'number') return;
        const limit = Math.min(count, 24);
        for (let i = 0; i < limit; i++) walk(attempt(() => widget.GetChildAt(i)), depth + 1);
    };
    walk(attempt(() => tree.RootWidget), 0);
    return out;
}

function dumpNativeFonts() {
    const beganAt = Date.now();
    const report = {
        at: new Date().toISOString(),
        trigger: 'F9',
        pawn: describe(pawn),
        styles: [],
        widgets: [],
        applied: nativeStyleReport,
        errors: [],
    };
    try {
        for (const name of FONT_PROBE_STYLES) {
            report.styles.push(fontProbeStyle('/Game/PBZContent/UI/Foundation/Text/' + name));
        }
        // Styles that live in the Textstyle subfolder keep their file name as the
        // object name, so the same Default__ convention still works.
        for (const path of FONT_PROBE_WIDGETS) report.widgets.push(fontProbeWidget(path));
    } catch (error) {
        report.errors.push(String(error && error.message || error).slice(0, 300));
    }
    const abs = fontsAbsolutePath();
    report.saved = abs ? attempt(() => {
        UE.EasyCsv.SaveStringToFileWithFullPath(JSON.stringify(report, null, 1), abs);
        return true;
    }) === true : false;
    report.ms = Date.now() - beganAt;
    const styleHits = report.styles.filter(item => item.loaded).length;
    const blocks = report.widgets.reduce((sum, item) => sum + (item.blocks ? item.blocks.length : 0), 0);
    note('fonts.probe', { styleHits, blocks, saved: report.saved, ms: report.ms });
    setTestHint('字体探针 · 样式 ' + styleHits + '/' + report.styles.length + ' · 文本块 ' + blocks +
        (report.saved ? ' · 已保存' : ' · 保存失败'));
    return report;
}

let keyF9 = null;
let f9Prev = false;
function fontProbeKeyEdge() {
    if (!gameInstance) return false;
    const pc = attempt(() => UE.GameplayStatics.GetPlayerController(gameInstance, 0));
    if (!pc) return false;
    if (!keyF9) {
        let key = attempt(() => new UE.Key('F9'));
        if (!key) key = attempt(() => new UE.Key());
        if (key) attempt(() => { key.KeyName = 'F9'; });
        keyF9 = key || null;
    }
    if (!keyF9) return false;
    const down = attempt(() => pc.IsInputKeyDown(keyF9)) === true;
    const edge = down && !f9Prev;
    f9Prev = down;
    return edge;
}

function runProbe(trigger) {
    if (probeRunning || !pawn) return;
    probeRunning = true;
    const beganAt = Date.now();
    const report = {
        trigger,
        at: new Date().toISOString(),
        pawn: describe(pawn),
        player: null,
        asc: { name: '', props: [], total: 0, lego: 0, abilities: [], execution: [], passives: [] },
        execComponent: null,
        channels: null,
        target: null,
        weapons: [],
        errors: [],
    };
    const checkpoint = step => {
        saveProbe(report);
        writeStatus('probe-step', { step });
    };
    try {
        report.player = {
            name: describe(pawn),
            cls: shortClass(pawn),
            props: propsOf(pawn, 80),
            components: componentsOf(pawn).map(comp => describe(comp)),
            health: healthInfo(pawn),
        };
        checkpoint('player');

        // B1 depends on the camera pose being readable from JS; the probe
        // records which source answered so a missing binding is visible.
        const view = cameraView();
        report.camera = {
            src: view.src,
            manager: view.manager,
            loc: view.loc ? [Math.round(view.loc.X), Math.round(view.loc.Y), Math.round(view.loc.Z)] : null,
            yaw: view.rot ? Math.round(Number(view.rot.Yaw) || 0) : null,
        };

        const asc = findAsc();
        if (asc) {
            report.asc.name = describe(asc);
            report.asc.props = propsOf(asc, 60);
            report.asc.container = describe(attempt(() => asc.ActivatableAbilities));
            const specs = abilitySpecs(asc);
            if (!specs.length) report.errors.push('ActivatableAbilities.Items empty or unreadable');
            const budget = { used: 0 };
            for (const spec of specs) {
                const ability = attempt(() => spec.Ability);
                if (!ability) continue;
                const entry = {
                    cls: shortClass(ability),
                    path: pathOf(attempt(() => ability.GetClass())),
                    level: simple(readProp(spec, 'Level')),
                    active: simple(readProp(spec, 'ActiveCount')),
                    inputID: simple(readProp(spec, 'InputID')),
                    source: pathOf(attempt(() => spec.SourceObject)),
                    tags: tagsOf(attempt(() => spec.DynamicAbilityTags)),
                };
                const passive = passiveInfo(ability);
                if (passive) report.asc.passives.push(passive);
                const lego = legoInfo(ability, budget);
                if (lego) {
                    report.asc.lego++;
                    entry.timelines = lego.timelines;
                    entry.actions = lego.actions;
                    if (lego.truncated) entry.truncated = true;
                    if (lego.executionActions.length) {
                        entry.executionActions = lego.executionActions;
                        report.asc.execution.push(entry);
                    }
                }
                report.asc.abilities.push(entry);
            }
            report.asc.total = report.asc.abilities.length;
        } else {
            report.errors.push('ability system not found');
        }

        checkpoint('abilities');
        if (asc) report.perform = performInfo(asc);
        checkpoint('perform');
        report.execComponent = execComponentInfo();
        checkpoint('execComponent');
        report.channels = channelsInfo();
        checkpoint('channels');
        const execForConfig = findExecComponent();
        report.playerConfig = configInfo(execForConfig ? pathOf(attempt(() => execForConfig.ActorConfig)) : '');
        report.globalConfig = configInfo('/PBZCombatAsset/Config/GlobalConfig_Combined_Normal.GlobalConfig_Combined_Normal');
        checkpoint('configs');
        report.target = targetInfo();
        checkpoint('target');
        report.weapons = PROBE_WEAPONS.map(weaponInfo);
        checkpoint('weapons');
    } catch (error) {
        report.errors.push(String(error && error.message || error).slice(0, 300));
    } finally {
        const saved = saveProbe(report);
        const entries = report.weapons.reduce((sum, item) => sum + (typeof item.count === 'number' ? item.count : 0), 0);
        probeSummary = {
            trigger,
            file: PROBE_NAME,
            saved,
            ms: Date.now() - beganAt,
            abilities: report.asc.total,
            lego: report.asc.lego,
            executionAbilities: report.asc.execution.length,
            performAbilities: (report.perform || []).length,
            passives: report.asc.passives.length,
            weapons: report.weapons.length,
            weaponEntries: entries,
            target: report.target && report.target.found ? report.target.name : '',
            errors: report.errors.length,
        };
        note('probe', probeSummary);
        probeDone = true;
        probeRunning = false;
        setOverlay('shoulai probe ' + (saved ? 'saved' : 'failed') + ' ' + probeSummary.ms + 'ms');
    }
}

function probeKeyEdge() {
    if (!gameInstance) return false;
    const pc = attempt(() => UE.GameplayStatics.GetPlayerController(gameInstance, 0));
    if (!pc) return false;
    if (!keyF8) {
        let key = attempt(() => new UE.Key('F8'));
        if (!key) key = attempt(() => new UE.Key());
        if (key) attempt(() => { key.KeyName = 'F8'; });
        keyF8 = key || null;
    }
    if (!keyF8) return false;
    const down = attempt(() => pc.IsInputKeyDown(keyF8)) === true;
    const edge = down && !f8Prev;
    f8Prev = down;
    // Alt+F8 belongs to the settings panel; the heavy probe stays on plain F8.
    if (edge && (pcKeyDown(pc, 'LeftAlt') || pcKeyDown(pc, 'RightAlt'))) return false;
    return edge;
}

let polls = 0;

function poll() {
    polls++;
    const gi = attempt(() => puerts.argv.getByName('GameInstance'));
    if (gi) gameInstance = gi;
    const current = gi ? (attempt(() => UE.GameplayStatics.GetPlayerCharacter(gi, 0)) ||
        attempt(() => UE.GameplayStatics.GetPlayerPawn(gi, 0)) || null) : null;
    if ((settings.diag && polls % 16 === 1) || (current && current !== pawn)) {
        writeStatus(current ? 'poll' : 'poll-idle', {
            polls,
            hasGi: !!gi,
            hasPawn: !!current,
            pawn: describe(current),
            started,
            hasComp: copies.length > 0,
        });
    }
    if (!current) return;
    if (current !== pawn) {
        if (showState === 'dance' || showState === 'ending') {
            revokeInvulnerable();
            // The pawn swap tears the player's copies down; the boss's world
            // copies and hidden parts are a separate set and must go too, or
            // they survive the interruption as a duplicate body.
            endEnemyDance();
            restoreSources();
            // An interrupted show must not leave the old enemy inside the death
            // guard: CanBeDamaged(false) survives the pawn swap and then makes
            // PBZ refuse every later hit on that enemy.
            if (deathGuard) endDeathGuard();
            if (danceTarget) { unlockEnemy(danceTarget); forgetTouched(danceTarget); }
            showState = 'idle';
            danceTarget = null;
            blendIn = null;
            outBlend = null;
            lastDrivers = null;
            pendingManual = false;
        }
        repairTouchedActors(Date.now(), true);
        if (invulnStuck) retryInvulnCleanup();
        showKind = 'exec';
        attackInfo = null;
        actionInfo = null;
        invulnUntil = 0;
        showAnchor = null;
        pawnTrack = null;
        attackCooldownUntil = 0;
        lastSwingAt = 0;
        hitPrev.clear();
        swingPrev.clear();
        stopVoice();
        cancelEnemyTalk('pawn');
        setLineCaption('');
        resetAutoVoice();
        destroyCopies();
        disarmRanged('pawn');
        pawn = current;
        pawnSince = Date.now();
        started = false;
        execComp = null;
        animInstance = null;
        execPrev.clear();
        execLog.length = 0;
        targetComp = null;
        enemyScan = null;
        lastCandidate = null;
        offer = null;
        pendingExec = null;
        selProbe = null;
        blockSets = null;
        blockActive = false;
        lastBlockAt = 0;
        lastBlockCount = 0;
        enemyBlockInfo = null;
        enemyBlockActor = null;
        enemyBlockAt = 0;
        enemyBlockAtMap.clear();
        enemyCfgCache.clear();
        nearbyTargets = [];
        nearbyScanAt = 0;
        nearbyBlockAt = 0;
        setSubtitle(false);
        setShowHint('');
        lastKill = null;
        nativeLeaks = 0;
        allowUntil = 0;
        lastCanExec = null;
        lastExecActive = 0;
        execSpecCache = [];
        execSpecsAt = 0;
        abilityBlock = null;
        blockInputAt = 0;
        bindTried = false;
        bindResult = null;
        ascComp = null;
        probeQueued = false;
        probeDone = false;
        probeSummary = null;
        for (const key of Object.keys(execNow)) delete execNow[key];
        sourcesReport = scanSkeletons();
        componentsReport = scanAllComponents();
        writeStatus('pawn', { pawn: describe(pawn) });
        return;
    }
    if (!started && Date.now() - pawnSince >= STABLE_MS) {
        if (!ensureCopies()) return;
        setCopiesVisible(false);
        ensurePrompt();
        ensureSubtitle();
        // Prime the text without touching visibility: showing it for the warm-up
        // made the prompt flash in the corner on every load.
        if (promptWidget) {
            attempt(() => promptWidget.SetText(UE.KismetTextLibrary.Conv_StringToText(PROMPT_TEXT)));
        }
        started = true;
        startedAt = Date.now();
        lastTick = 0;
        playTimer = setInterval(tickPlay, TICK_MS);
        bindExecuteKey();
        writeStatus('started', { polls, pawn: describe(pawn), bind: bindResult, prompt: !!promptWidget });
    } else if (started && !copies.length && !ensureCopies()) {
        started = false;
    }
    if (AUTO_PROBE && started && !probeDone && !probeQueued && !probeRunning && Date.now() - startedAt >= 6000) {
        const ready = abilitySpecs(findAsc() || {}) || [];
        if (ready.length >= 20) {
            probeQueued = true;
            setTimeout(() => { probeQueued = false; runProbe('auto'); }, 800);
        } else {
            startedAt = Date.now() - 4000;
        }
    }
    // 寿数 survey: read-only, throttled inside, and it stops itself once the
    // RemainingDays section is known. Failures only fill the status block.
    if (started && settings.diag && daysProbe.state !== 'found' &&
        daysProbe.state !== 'ambiguous' && daysProbe.state !== 'written' &&
        daysProbe.state !== 'ready' && daysProbe.state !== 'no owner' &&
        daysProbe.state !== 'scanned' && daysProbe.state !== 'live') {
        daysProbeOnce(Date.now());
    }
    // Idle self-repair: whatever state the show set and did not get to undo is
    // restored here, so a cut dance can never leave an enemy that ignores hits.
    if (showState === 'idle') {
        // The L action hands the invulnerability back on a timer.
        if (invulnUntil && Date.now() >= invulnUntil) {
            invulnUntil = 0;
            revokeInvulnerable();
            note('invuln.tailEnd', {});
        }
        repairTouchedActors(Date.now());
        if (invulnStuck && Date.now() - invulnRetryAt > 1000) {
            invulnRetryAt = Date.now();
            retryInvulnCleanup();
        }
    }
}

loadSettings();
// 解锁方式 = 仅首次: the long press done on an earlier launch stays valid.
if (settings.unlockMode === 'once' && settings.unlockedOnce) modUnlocked = true;
ensureOverlay();
setOverlay('寿来 mod 已加载 · Alt+F8 设置');
writeStatus('loaded', {
    bones: rig.order.length,
    clips: BUNDLE.clips.length,
    clipBones: clip.names.length,
    bytes: clip.data.length,
    overlay: !!widget,
});
pollTimer = setInterval(poll, POLL_MS);
// The sheet has its own clock: it must open, navigate and click even before the
// dance copies exist (the old hook lived inside tickPlay and died with them),
// and 30 Hz is enough for hover hit-testing.
panelTimer = setInterval(function panelTick() {
    try { panelKeyEdge(); } catch (error) { note('panel.tickError', String(error)); }
}, 33);

if (typeof process !== 'undefined' && process.env && process.env.PBZ_MOD_HARNESS === '1') {
    exports.testStartShow = function testStartShow() {
        if (copies.length) startShow(pawn, true);
    };
    exports.testStartShowOn = function testStartShowOn(target) {
        if (copies.length) startShow(target || null, true);
    };
    exports.testSoloShow = function testSoloShow() {
        if (copies.length) startShow(null, true);
    };
    exports.testFinish = function testFinish() {
        if (showState === 'dance' || showState === 'ending') finishShow(Date.now());
    };
    exports.testVoicePick = function testVoicePick(remaining) {
        return pickVoiceTake(remaining);
    };
    exports.testState = function testState() {
        return showState;
    };
    // Panel hooks: the harness stubs the UMG widgets and can mark one as hovered,
    // then drive the same 33 ms edge pass the game uses. Keeping the click logic
    // in one place means the harness exercises the shipped path, not a copy.
    exports.testPanelOpen = function testPanelOpen() {
        openPanel();
        return {
            shown: panelShown, advanced: panelAdvancedOpen, focus: panelFocus,
            focusables: panelFocusables().length, built: panelBuilt,
            bg: panelBgReport.state, input: panelInputInfo.mode,
            paused: panelDilationSaved !== null,
            scrollMax: panelScrollMax,
        };
    };
    // Keyboard path only: the harness holds a key for a tick and calls this to
    // run the same edge pass the 33 ms loop uses.
    exports.testPanelEdge = function testPanelEdge() {
        panelKeyEdge();
        const entry = panelShown ? panelFocusables()[panelFocus] : null;
        return {
            shown: panelShown, advanced: panelAdvancedOpen, focus: panelFocus,
            focusables: panelFocusables().length,
            kind: entry ? entry.kind : '',
            label: entry ? (entry.kind === 'fold' ? '高级设置'
                : entry.row ? entry.row.label : entry.action.label) : '',
            value: entry && entry.kind === 'row' ? settings[entry.row.key] : null,
            scroll: panelScrollPos,
            scrollMax: panelScrollMax,
            hint: panelShown ? panelHintText() : '',
            confirm: panelShown && panelConfirm
                ? { title: panelConfirm.title, choice: panelConfirm.choice }
                : null,
        };
    };
    // Fixed-66 probe: the sheet's rollback has no ledger, so the only thing to
    // check is the arithmetic the write uses (null when the live read fails).
    exports.testDaysReset = function testDaysReset(now) {
        return {
            target: DAYS_RESET_TARGET,
            delta: daysResetDelta(now),
            now: typeof now === 'number' ? now : currentRemainingDays(),
        };
    };
    exports.testPanelClose = function testPanelClose() {
        closePanel();
        return { shown: panelShown, input: panelInputInfo.mode, paused: panelDilationSaved !== null };
    };
    // Intro gating: the rig unlocks by default, so these flip the lock only for
    // the intro scenario and restore it afterwards.
    exports.testUnlock = function testUnlock(on) {
        modUnlocked = on !== false;
        if (!modUnlocked) {
            introState = null;
            gateLAt = 0;
        }
        return modUnlocked;
    };
    exports.testIntroStart = function testIntroStart() {
        return { started: startIntro(), state: exports.testIntroSnapshot() };
    };
    exports.testIntroSnapshot = function testIntroSnapshot() {
        return {
            unlocked: modUnlocked,
            state: introState ? {
                ms: Date.now() - introState.startedAt,
                cue: introState.next,
                lines: introState.lines.length,
                durationMs: introState.durationMs,
                requested: introState.requested,
            } : null,
            caption: subtitleBodyText,
            speaker: subtitleLeadText,
            shown: subtitleShown,
            // The player-only left column (speaker + body while the partner owns
            // the bottom pair); its text is the constant chant. `hold` means it
            // stays there until this dance ends.
            left: {
                shown: subtitleLeftShown,
                hold: subtitleLeftHold,
                speaker: SUBTITLE_LEAD,
                caption: SUBTITLE_BODY,
            },
            layout: subtitleLayout,
        };
    };
    exports.testClipYaws = function testClipYaws() {
        return clips.map(item => item.id + ':' + (item.yaw || 0));
    };
    exports.testOpenAutoWindow = function testOpenAutoWindow() {
        openAutoVoiceWindow(Date.now(), 'exec');
        return autoVoiceSnapshot(Date.now());
    };
    exports.testAutoSnapshot = function testAutoSnapshot() {
        return autoVoiceSnapshot(Date.now());
    };
    exports.testAutoPatch = function testAutoPatch(patch) {
        if (patch && typeof patch === 'object') {
            for (const key of ['autoExecChance', 'autoCooldownSec']) {
                if (typeof patch[key] === 'number') settings[key] = patch[key];
            }
        }
        if (patch && patch.clearCooldown) autoCooldownUntil = 0;
        return autoVoiceSnapshot(Date.now());
    };
    exports.testAutoBank = function testAutoBank() {
        autoCooldownUntil = 0;
        autoLineEndAt = 0;
        voiceEndAt = 0;
        return autoVoiceSnapshot(Date.now());
    };
    exports.testAttackStart = function testAttackStart(target) {
        if (!copies.length) return false;
        startShow(target || null, true, 'attack');
        return showState;
    };
    exports.testActionStart = function testActionStart(target) {
        if (!copies.length) return false;
        startShow(target || null, true, 'action');
        return showState;
    };
    exports.testActionPatch = function testActionPatch(patch) {
        if (patch && typeof patch === 'object') {
            for (const key of ['actionMode', 'actionClip', 'actionDelayMs', 'actionInvulnTailMs']) {
                if (typeof patch[key] === typeof settings[key]) settings[key] = patch[key];
            }
        }
        return productSnapshot().action;
    };
    exports.testActionTarget = function testActionTarget() {
        const valid = findActionTarget();
        return valid ? { target: describe(valid.actor), dist: valid.dist } : null;
    };
    exports.testEnemyEcho = function testEnemyEcho() {
        const played = startEnemyEcho(Date.now());
        return {
            played, line: enemyEchoIndex,
            speaker: enemyVoice ? (enemyVoice.name || bossLabel(enemyVoice.dir) || ENEMY_SPEAKER) : '',
        };
    };
    exports.testEnemyTalk = function testEnemyTalk() {
        if (!enemyTalk) return null;
        return {
            name: enemyTalk.name, dir: enemyTalk.dir, line: enemyTalk.last,
            lines: enemyTalk.lines, played: enemyTalk.played,
            startAt: enemyTalk.startAt, nextAt: enemyTalk.nextAt,
            hideAt: enemyTalk.hideAt, showing: enemyTalk.showing,
            started: enemyTalk.started,
            chance: settings.enemyTalkChance, intervalMs: ENEMY_TALK_INTERVAL_MS,
        };
    };
    // Harness-only: force the next 20 s roll to happen now and optionally pin the
    // chance, so the scheduler can be proven without waiting 20 real seconds.
    exports.testEnemyTalkForce = function testEnemyTalkForce(chance) {
        if (typeof chance === 'number') settings.enemyTalkChance = chance;
        if (enemyTalk) enemyTalk.nextAt = Date.now();
        return exports.testEnemyTalk();
    };
    exports.testActionJoin = function testActionJoin() {
        if (actionInfo && actionInfo.enemyAt) actionInfo.enemyAt = Date.now();
        return actionInfo ? { enemyAt: actionInfo.enemyAt, coDanced: actionInfo.coDanced } : null;
    };
    exports.testAttackSnapshot = function testAttackSnapshot() {
        return attackSnapshot(Date.now());
    };
    exports.testAttackBank = function testAttackBank() {
        attackCooldownUntil = 0;
        lastSwingAt = Date.now();
        hitPrev.clear();
        swingPrev.clear();
        return attackSnapshot(Date.now());
    };
    exports.testAttackPatch = function testAttackPatch(patch) {
        if (patch && typeof patch === 'object') {
            for (const key of ['attackMode', 'attackDamage', 'attackHealPct', 'attackInterrupt', 'attackClip', 'attackWeapon']) {
                if (typeof patch[key] === typeof settings[key]) settings[key] = patch[key];
            }
        }
        return attackSnapshot(Date.now());
    };
    exports.testRangedSnapshot = function testRangedSnapshot() {
        return rangedSnapshot(Date.now());
    };
    exports.testRangedArm = function testRangedArm(on) {
        armed = on !== false;
        return armed;
    };
    exports.testRangedSync = function testRangedSync() {
        ranged.initAt = 0;
        tickRanged(Date.now());
        return rangedSnapshot(Date.now());
    };
    exports.testRangedLmb = function testRangedLmb() {
        rangedOnLmb(Date.now());
        return { state: showState, snapshot: rangedSnapshot(Date.now()) };
    };
    exports.testRangedOff = function testRangedOff(reason) {
        disarmRanged(reason || 'test');
        return rangedSnapshot(Date.now());
    };
    // Simulates the state a cut show leaves behind: the enemy is frozen and
    // CanBeDamaged(false), exactly what makes every later hit vanish.
    exports.testLeak = function testLeak(target) {
        if (!target) return null;
        freezeEnemy(target);
        attempt(() => target.SetCanBeDamaged(false));
        rememberTouched(target, { canBeDamaged: true });
        return {
            damageable: attempt(() => target.CanBeDamaged()),
            touched: touchedActors.size,
        };
    };
    exports.testRepair = function testRepair() {
        repairTouchedActors(Date.now(), true);
        return { touched: touchedActors.size, report: touchedRepairReport };
    };
    // Harness-only: the hidden-source tick freeze is bookkeeping, so prove it
    // records, leaves a component without an anim instance alone, and empties
    // on restore.
    exports.testPauseTicks = function testPauseTicks(comp) {
        const paused = pauseHiddenSourceTicks([comp], null);
        return { paused, live: pausedSourceTicks.length };
    };
    exports.testRestoreTicks = function testRestoreTicks() {
        return { restored: restoreSourceTicks(), live: pausedSourceTicks.length };
    };
    exports.testBridgeGen = function testBridgeGen() {
        return showSeq;
    };
}

exports.stop = function stop() {
    if (panelShown) closePanel();
    if (pollTimer !== null) { clearInterval(pollTimer); pollTimer = null; }
    if (panelTimer !== null) { clearInterval(panelTimer); panelTimer = null; }
    if (playTimer !== null) { clearInterval(playTimer); playTimer = null; }
    disarmRanged('stop');
    attempt(() => { writeStatus('stopped'); });
    showState = 'idle';
    showKind = 'exec';
    attackInfo = null;
    actionInfo = null;
    invulnUntil = 0;
    showAnchor = null;
    pawnTrack = null;
    blendIn = null;
    outBlend = null;
    lastDrivers = null;
    pendingManual = false;
    stopVoice();
    cancelEnemyTalk('stop');
    resetAutoVoice();
    disarmRanged('stop');
    if (deathGuard) endDeathGuard();
    if (danceTarget) { unlockEnemy(danceTarget); forgetTouched(danceTarget); }
    repairTouchedActors(Date.now(), true);
    revokeInvulnerable();
    // A hard stop skips the normal teardown, so the partner's paused ticks, the
    // world copies pinned to the boss and its hidden parts all have to be put
    // back here; otherwise a cancelled show leaves a frozen duplicate on stage.
    endEnemyDance();
    restoreSources();
    destroyCopies();
    attempt(() => { if (promptWidget && viewport) viewport.RemoveWidget(promptWidget); });
    promptWidget = null;
    attempt(() => { if (subtitleLead && viewport) viewport.RemoveWidget(subtitleLead); });
    attempt(() => { if (subtitleBody && viewport) viewport.RemoveWidget(subtitleBody); });
    subtitleLead = null;
    subtitleBody = null;
    subtitleShown = false;
    setLineCaption('');
    attempt(() => { if (lineCaption && viewport) viewport.RemoveWidget(lineCaption); });
    lineCaption = null;
    lineCaptionText = '';
    lineCaptionUntil = 0;
    attempt(() => { if (testHintWidget && viewport) viewport.RemoveWidget(testHintWidget); });
    testHintWidget = null;
    testHintText = '';
    testHintShown = false;
    attempt(() => { if (widget && viewport) viewport.RemoveWidget(widget); });
    widget = null;
    viewport = null;
};

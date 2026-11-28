'use strict';
// Executes the packed main.js against a minimal UE stub to catch runtime errors
// before an in-game run.
const fs = require('fs');
const path = require('path');

const source = fs.readFileSync(path.join(__dirname, 'out', 'main.js'), 'utf8');

let clock = 1000000;
const realNow = Date.now;
Date.now = () => clock;

const characterList = [];
// The weapons component and ASC only exist for the final ranged block; before
// that the pawn must look exactly like the build the earlier checks cover.
const extraComponents = [];
const state = {
    boneWrites: 0,
    boneNames: new Set(),
    transformWrites: 0,
    status: null,
    error: null,
    addedWidgets: 0,
    copyPose: 0,
};

const bundle = JSON.parse(fs.readFileSync(path.join(__dirname, 'out', 'bundle.json'), 'utf8'));
const attempt = fn => { try { return fn(); } catch (_) { return undefined; } };
const REST = new Map(bundle.rig.map(bone => [bone.n, bone]));
const BONE_UNIVERSE = bundle.rig.map(bone => bone.n);
// Distinct live pose so the in/out fades are measurable: 45 degrees of head yaw
// and a raised pelvis are nothing like the clip's first frame.
const LIVE_HEAD_Q = [0, 0, Math.sin(Math.PI / 8), Math.cos(Math.PI / 8)];
const LIVE_PELVIS_LIFT = 12;

function restTransform(name) {
    const bone = REST.get(name);
    const tr = new Transform();
    if (bone) {
        tr.Translation.X = bone.t[0]; tr.Translation.Y = bone.t[1]; tr.Translation.Z = bone.t[2];
        tr.Rotation.X = bone.r[0]; tr.Rotation.Y = bone.r[1]; tr.Rotation.Z = bone.r[2]; tr.Rotation.W = bone.r[3];
    }
    return tr;
}

function restLocation(name) {
    const bone = REST.get(name);
    return { X: bone ? bone.t[0] : 0, Y: bone ? bone.t[1] : 0, Z: bone ? bone.t[2] : 0 };
}

class Vec { constructor() { this.X = 0; this.Y = 0; this.Z = 0; } }
class Quat { constructor() { this.X = 0; this.Y = 0; this.Z = 0; this.W = 1; } }
class Rot { constructor() { this.Pitch = 0; this.Yaw = 0; this.Roll = 0; } }
class Transform {
    constructor() { this.Translation = new Vec(); this.Rotation = new Quat(); this.Scale3D = new Vec(); this.Scale3D.X = 1; this.Scale3D.Y = 1; this.Scale3D.Z = 1; }
}
class TextBlock {
    constructor() { this.text = ''; this.vis = null; (state.textBlocks = state.textBlocks || []).push(this); }
    SetText(t) { this.text = t; }
    SetVisibility(v) { this.vis = v === undefined ? null : v; }
    SetColorAndOpacity() {}
    SetShadowColorAndOpacity() {}
    SetFont() {}
    SetJustification() {}
}

// Panel widgets: only the surface the sheet touches. The sheet is keyboard-only
// now, but Button stays on the fake UE namespace in case a widget probe builds one.
class Image {
    constructor() { this.vis = null; state.panelImages = (state.panelImages || 0) + 1; }
    SetBrushFromTexture() { state.panelTexture = true; return true; }
    SetBrush() {}
    SetVisibility(v) { this.vis = v === undefined ? null : v; }
}
class Border {
    constructor() { this.color = null; this.vis = null; state.panelBorders = (state.panelBorders || 0) + 1; }
    SetBrushColor(c) { this.color = c; }
    SetVisibility(v) { this.vis = v === undefined ? null : v; }
}
class Button {
    constructor() { this.hovered = false; this.vis = null; state.panelButtons = (state.panelButtons || 0) + 1; }
    SetBackgroundColor(c) { this.bg = c; }
    SetVisibility(v) { this.vis = v === undefined ? null : v; }
    IsHovered() { return this.hovered === true && this.vis !== 1; }
    IsPressed() { return this.hovered === true && heldKeys.has('LeftMouseButton'); }
}
class Component {
    constructor() { this.valid = true; this.mats = 0; this.visible = true; this.attachedTo = ''; this.captured = null; }
    SetSkinnedAssetAndUpdate() {}
    SetMaterial(i) { this.mats++; }
    SetVisibility(v) { this.visible = v !== false; }
    SetHiddenInGame() {}
    SetComponentTickEnabled() {}
    K2_SetWorldTransform(tr) {
        state.transformWrites++;
        // The copies are pinned to the origin captured at show start; the pawn
        // walks with the pose, so their world transform must never drift.
        const pos = [tr.Translation.X, tr.Translation.Y, tr.Translation.Z];
        if (!this.world0) this.world0 = pos;
        const drift = Math.hypot(pos[0] - this.world0[0], pos[1] - this.world0[1], pos[2] - this.world0[2]);
        state.copyWorldDrift = Math.max(state.copyWorldDrift || 0, drift);
    }
    K2_AttachToComponent(parent, socket) { this.attachedTo = socket || 'None'; return true; }
    K2_SetRelativeTransform(tr) {
        state.relativeWrites = (state.relativeWrites || 0) + 1;
        if (this.hatLike) {
            state.hatRel = [tr.Translation.X, tr.Translation.Y, tr.Translation.Z];
            if (!state.hatRelFirst) state.hatRelFirst = state.hatRel.slice();
            state.hatRelCount = (state.hatRelCount || 0) + 1;
        }
        return true;
    }
    // Same evaluator pose the game's poseable copies can pull in wholesale.
    CopyPoseFromSkeletalComponent(source) {
        state.copyPose++;
        if (!source || typeof source.GetBoneTransformByName !== 'function') return;
        this.captured = new Map();
        for (const name of BONE_UNIVERSE) {
            const tr = source.GetBoneTransformByName(name);
            if (tr) this.captured.set(name, tr);
        }
    }
    GetBoneTransformByName(name) {
        return (this.captured && this.captured.get(name)) || restTransform(name);
    }
    GetBoneLocationByName(name) {
        if (this.captured && this.captured.get(name)) return this.captured.get(name).Translation;
        return restLocation(name);
    }
    SetBoneTransformByName(name, tr) {
        if (!(tr instanceof Transform)) throw new Error('bad transform for ' + name);
        if (typeof tr.Rotation.W !== 'number') throw new Error('bad rotation for ' + name);
        state.boneWrites++;
        state.boneNames.add(name);
        state.last = state.last || new Map();
        state.last.set(name, [
            tr.Translation.X, tr.Translation.Y, tr.Translation.Z,
            tr.Rotation.X, tr.Rotation.Y, tr.Rotation.Z, tr.Rotation.W,
        ]);
    }
    IsValid() { return this.valid; }
    K2_DestroyComponent() { this.valid = false; }
}

const UE = {
    Transform, TextBlock, Vector: Vec,
    Key: class Key { constructor(name) { this.KeyName = name; } },
    Character: { StaticClass: () => 'character' },
    PoseableMeshComponent: { StaticClass: () => function ComponentClass() {} },
    ActorComponent: { StaticClass: () => 'actorcomponent' },
    SkeletalMeshComponent: { StaticClass: () => 'skel' },
    StaticMeshComponent: { StaticClass: () => 'static' },
    ESlateVisibility: { Visible: 0, Collapsed: 1, HitTestInvisible: 2, SelfHitTestInvisible: 3 },
    Image, Border, Button,
    EMouseLockMode: { LockOnCapture: 0, DoNotLock: 1 },
    WidgetBlueprintLibrary: {
        SetInputMode_GameAndUIEx: () => { state.inputMode = 'gameandui'; },
        SetInputMode_UIOnlyEx: () => { state.inputMode = 'uionly'; },
        SetInputMode_GameOnly: () => { state.inputMode = 'game'; },
    },
    KismetRenderingLibrary: {
        ImportFileAsTexture2D: () => ({ __tex: true }),
    },
    SlateBrush: class { constructor() { this.TintColor = null; } },
    FontOutlineSettings: class { constructor() { this.OutlineSize = 0; this.OutlineColor = null; } },
    SlateFontInfo: class { constructor() { this.Size = 0; } },
    SlateColor: class { constructor() { this.SpecifiedColor = null; } },
    LinearColor: class { constructor() { this.R = 0; this.G = 0; this.B = 0; this.A = 0; } },
    Margin: class { constructor() { this.Left = 0; this.Top = 0; this.Right = 0; this.Bottom = 0; } },
    GameViewportWidgetSlot: class { constructor() { this.Offsets = null; this.ZOrder = 0; this.bAutoRemoveOnWorldRemoved = false; } },
    Vector2D: Vec,
    // Cursor mapping for the panel: both sides report physical pixels, which is
    // what the mod divides to get a window fraction.
    WidgetLayoutLibrary: {
        GetViewportSize: () => ({
            X: (state.viewport && state.viewport.x) || 2560,
            Y: (state.viewport && state.viewport.y) || 1440,
        }),
        GetMousePositionOnViewport: () => ({
            X: state.mouse ? state.mouse.x : 0,
            Y: state.mouse ? state.mouse.y : 0,
        }),
    },
    ETextJustify: { Left: 0, Center: 1, Right: 2 },
    Anchors: class { constructor() { this.Minimum = new Vec(); this.Maximum = new Vec(); } },
    // The subtitle pair is drawn in a canvas anchored at (0.5, topPct); the mock
    // only has to hand back a slot and accept the layout setters.
    CanvasPanel: class {
        constructor() { this.children = []; }
        AddChildToCanvas(part) {
            this.children.push(part);
            if (part) part.__host = this;
            return {
                SetAnchors(anchors) { if (part) part.__anchors = anchors; },
                SetAlignment() {}, SetAutoSize() {}, SetPosition() {},
                SetOffsets() {},
            };
        }
        RemoveChild() {}
        SetVisibility() {}
        GetChildrenCount() { return this.children.length; }
    },
    KismetTextLibrary: { Conv_StringToText: s => s },
    SubsystemBlueprintLibrary: { GetEngineSubsystem: () => ({ AddWidget: () => { state.addedWidgets++; return true; }, RemoveWidget() {} }) },
    GameViewportSubsystem: { StaticClass: () => 'viewport' },
    KismetSystemLibrary: {
        GetProjectContentDirectory: () => 'C:/Game/Content/',
        ConvertToAbsolutePath: p => p,
        // A destroyed dummy must stop being valid, the same as a live pawn that
        // K2_DestroyActor already removed.
        IsValid: obj => !(obj && obj.destroyed === true),
        // PuerTS exposes this for asset paths; the mocks carry __path.
        GetPathName: obj => {
            if (!obj) return 'None';
            if (obj.__path) return obj.__path;
            if (typeof obj.GetFullName === 'function') return obj.GetFullName();
            if (typeof obj.GetName === 'function') return obj.GetName();
            return String(obj);
        },
    },
    EasyCsv: {
        // The native bridge reads native.json written by the UE4SS companion;
        // tests inject its contents through state.readFiles.
        LoadStringFromFile: file => (state.readFiles && state.readFiles[file]) || '',
        LoadStringFromFullPath: file => (state.readFiles && state.readFiles[file]) || '',
        LoadStringFromFileWithFullPath: file => (state.readFiles && state.readFiles[file]) || '',
        SaveStringToFileWithFullPath: (text, file) => {
            // Keep the mod's settings file readable, the way a game restart
            // would read it back.
            if (/pbz-shoulai-settings\.json$/.test(file)) {
                state.readFiles = state.readFiles || {};
                state.readFiles[file] = text;
                return true;
            }
            if (/\.json$/.test(file)) {
                state.status = JSON.parse(text);
                state.statusFile = file;
                // Diag mode rewrites a default "playing" payload every 2.5 s, so
                // the last object is not always the milestone. Keep a short log.
                state.statusHistory = state.statusHistory || [];
                state.statusHistory.push(state.status);
                if (state.statusHistory.length > 160) state.statusHistory.shift();
            }
            else { state.files = state.files || []; state.files.push({ file, text, at: clock }); }
            return true;
        },
    },
    GameplayStatics: {
        GetPlayerCharacter: () => pawn,
        GetPlayerPawn: () => null,
        GetPlayerController: () => pc,
        IsGamePaused: () => false,
        GetGlobalTimeDilation: () => (typeof state.dilation === 'number' ? state.dilation : 1),
        SetGlobalTimeDilation: (context, value) => { state.dilation = value; },
        GetAllActorsOfClass: (context, cls, arr) => {
            arr.push({ Num: () => characterList.length, Get: i => characterList[i] });
            return true;
        },
        // Mirrors the game: damage is refused outright when the pawn is not
        // damageable, and the attribute setter still owns any clamp.
        ApplyDamage: (actor, amount, controller, causer, cls) => {
            state.damageCalls = (state.damageCalls || 0) + 1;
            if (!actor) return 0;
            if (typeof actor.CanBeDamaged === 'function' && actor.CanBeDamaged() === false) {
                state.damageBlocked = (state.damageBlocked || 0) + 1;
                return 0;
            }
            const attr = attempt(() => actor.AttributeSetBase);
            const hp = attr ? attempt(() => attr.Health) : null;
            if (!hp) return 0;
            const before = Number(hp.CurrentValue);
            if (!Number.isFinite(before)) return 0;
            attempt(() => { hp.CurrentValue = Math.max(0, before - Number(amount || 0)); });
            const after = Number(hp.CurrentValue);
            state.lastDamage = { before, after, amount };
            return Number.isFinite(after) ? before - after : 0;
        },
    },
};

// Filled by the ranged block; UE.Class.Load reaches in here so the ability
// paths in the mod resolve to the same class objects the ASC holds.
const rangedClassRegistry = new Map();
// The execution-tag GEs the attack applies to a target pinned at the low-health
// gate. The mod loads them by path, so the mock registry has to hold them.
for (const gePath of [
    '/PBZCombatAsset/Prototypes/GameplayEffects/GE_CanWeakExecute.GE_CanWeakExecute_C',
    '/PBZCombatAsset/Prototypes/GameplayEffects/GE_CanLowHealthExecute.GE_CanLowHealthExecute_C',
]) {
    rangedClassRegistry.set(gePath, {
        __path: gePath,
        GetName: () => gePath.split('/').pop(),
        GetFullName: () => gePath,
        GetPathName: () => gePath,
    });
}
UE.Name = class Name {
    constructor(value) { this.value = value; }
    ToString() { return String(this.value); }
    GetName() { return String(this.value); }
};
UE.BlueprintGameplayTagLibrary = {
    RequestGameplayTag: (name, errorIfNotFound) => ({
        TagName: String(name && name.ToString ? name.ToString() : name),
        ToString() { return this.TagName; },
    }),
    MakeLiteralGameplayTag: (name, matchType) => ({
        TagName: String(name && name.ToString ? name.ToString() : name),
        ToString() { return this.TagName; },
    }),
};
UE.RuntimeWeaponSingleData = class RuntimeWeaponSingleData {
    constructor() { this.WeaponConfig = null; this.WeaponActors = []; this.Scabbards = []; }
};
UE.Class = {
    Load: path => rangedClassRegistry.get(String(path)) || null,
};
// Data assets: the live ActorConfig is reached through UE.Object.Load(path); the
// component's ActorConfig pointer only answers interface calls.
const rangedAssetRegistry = new Map();
UE.Object = {
    Load: path => rangedAssetRegistry.get(String(path)) || null,
};

const BODY_BONES = String(bundle.clips && bundle.clips[0] && bundle.clips[0].bones || '').split(',').filter(Boolean);

const mesh = {
    visible: true,
    GetName: () => 'CharacterMesh0',
    GetSkinnedAsset: () => ({ GetName: () => 'Hun_Body_Simple' }),
    GetAttachSocketName: () => ({ ToString: () => 'None' }),
    IsVisible: () => mesh.visible,
    SetVisibility: v => { mesh.visible = v !== false; },
    GetBoneTransformByName: name => {
        const tr = restTransform(name);
        if (name === 'Head') {
            tr.Rotation.X = LIVE_HEAD_Q[0]; tr.Rotation.Y = LIVE_HEAD_Q[1];
            tr.Rotation.Z = LIVE_HEAD_Q[2]; tr.Rotation.W = LIVE_HEAD_Q[3];
        }
        if (name === 'pelvis') tr.Translation.Z += LIVE_PELVIS_LIFT;
        return tr;
    },
    GetBoneLocationByName: name => {
        const v = restLocation(name);
        if (name === 'pelvis') v.Z += LIVE_PELVIS_LIFT;
        return v;
    },
    GetNumBones: () => BODY_BONES.length,
    GetBoneName: i => BODY_BONES[i],
    GetNumMaterials: () => 10,
    GetMaterial: i => ({ index: i }),
    K2_GetComponentToWorld: () => {
        const t = new Transform();
        t.Translation.X = 100; t.Translation.Y = 200; t.Translation.Z = 0;
        // 90 degree yaw: the reposition must rotate the pelvis travel into world space
        t.Rotation.Z = Math.SQRT1_2;
        t.Rotation.W = Math.SQRT1_2;
        return t;
    },
};

// A held sword can be a separate actor socketed to the body; it never shows up
// in the pawn's component list, so only the attachment tree can reach it.
const swordActorMesh = {
    visible: true,
    GetName: () => 'Hun_Sword_Actor',
    IsVisible: () => swordActorMesh.visible,
    SetVisibility: v => { swordActorMesh.visible = v !== false; },
};
mesh.GetAttachChildren = () => ({ Num: () => 1, Get: () => swordActorMesh });

// A live pawn carries the knife as its own skeletal mesh; the mod must leave it
// out of the copies and hide it for the duration of the dance.
const weaponMesh = {
    visible: true,
    GetName: () => 'Knife',
    GetSkinnedAsset: () => ({ GetName: () => 'Hun_Knife' }),
    GetAttachSocketName: () => ({ ToString: () => 'Pt_Knife_Back_Socket' }),
    IsVisible: () => weaponMesh.visible,
    SetVisibility: v => { weaponMesh.visible = v !== false; },
    GetNumBones: () => 1,
    GetBoneName: () => 'KnifeRoot',
    GetNumMaterials: () => 1,
};

// A hat rides its own one-bone skeleton: it can never be posed by the dance, so
// it must follow the body through the relative transform it has on the pawn.
const hatMesh = {
    visible: true,
    attached: '',
    relative: 0,
    GetName: () => 'Hun_Hat',
    GetSkinnedAsset: () => ({ GetName: () => 'Hun_Hat_Mesh' }),
    GetAttachSocketName: () => ({ ToString: () => 'Head_Socket' }),
    IsVisible: () => hatMesh.visible,
    SetVisibility: v => { hatMesh.visible = v !== false; },
    GetNumBones: () => 1,
    GetBoneName: () => 'Head',
    GetNumMaterials: () => 1,
    GetRelativeTransform: () => new Transform(),
    K2_GetComponentToWorld: () => {
        const t = new Transform();
        t.Translation.X = 100; t.Translation.Y = 200; t.Translation.Z = 170;
        return t;
    },
};

// Player health is what the attack heals and what an incoming hit drains.
const pawnHealth = { CurrentValue: 100, BaseValue: 100 };

const pawn = {
    GetMesh: () => mesh,
    K2_GetComponentsByClass: () => ({
        Num: () => 3 + extraComponents.length,
        Get: i => (i === 0 ? mesh : i === 1 ? weaponMesh : i === 2 ? hatMesh : extraComponents[i - 3]),
    }),
    AddComponentByClass: () => {
        const c = new Component();
        state.components = state.components || [];
        // The second copy is the hat: it is the only one whose placement the input
        // does not drive, so its relative transform is what the checks read.
        c.hatLike = state.components.length === 1;
        state.components.push(c);
        return c;
    },
    K2_GetActorLocation: () => { const v = new Vec(); v.X = 500; v.Y = 600; v.Z = 10; return v; },
    K2_GetActorRotation: () => new Rot(),
    K2_SetActorLocation: (dest, sweep, hit, teleport) => {
        if (!(dest instanceof Vec)) throw new Error('bad location vector');
        state.movedTo = [dest.X, dest.Y, dest.Z];
        state.sweep = sweep;
        state.teleport = teleport;
        state.movedCount = (state.movedCount || 0) + 1;
        return true;
    },
    AttributeSetBase: { Health: pawnHealth },
};

// The mod keys off edges, so the harness holds real named keys behind the same
// IsInputKeyDown calls the game controller exposes.
const heldKeys = new Set();
const pc = {
    IsInputKeyDown: key => heldKeys.has(key && key.KeyName),
    WasInputKeyJustPressed: key => heldKeys.has(key && key.KeyName),
    IsMoveInputIgnored: () => false,
    bShowMouseCursor: false,
    // The sheet blocks the game's bindings while it is up; the flag lets the
    // harness prove the balance is restored on close.
    DisableInput: () => { state.inputBlocked = true; },
    EnableInput: () => { state.inputBlocked = false; },
    GetInputAnalogKeyState: key => (
        key && key.KeyName === 'MouseWheelAxis' && typeof state.wheel === 'number' ? state.wheel : 0),
};

const intervals = [];
// A dummy stands in for whatever the show targets. Health is read on the actor
// itself (AttributeSetBase), so killEnemy can drain it without a GE.
function makeDummy(name, current, base, atX) {
    const actor = {
        GetName: () => name,
        K2_GetActorLocation: () => { const v = new Vec(); v.X = atX; v.Y = 600; v.Z = 10; return v; },
        K2_GetComponentsByClass: () => ({ Num: () => 0, Get: () => null }),
        AttributeSetBase: { Health: { CurrentValue: current, BaseValue: base || current } },
        damageable: true,
        destroyed: false,
        // The live pawns expose both, and the damage path reads CanBeDamaged
        // before it applies anything.
        CanBeDamaged() { return actor.damageable; },
        SetCanBeDamaged(on) { actor.damageable = on !== false; return true; },
        K2_DestroyActor() { actor.destroyed = true; return true; },
    };
    return actor;
}

// A scannable character carries the component names the enemy classifier looks
// for; the harness only ever reaches it through GetAllActorsOfClass.
function makeScannable(name, hp, atX) {
    const actor = makeDummy(name, hp, hp, atX);
    const comps = [
        { GetName: () => 'CharacterMesh0' },
        { GetName: () => 'SkeletalMeshComponent' },
        { GetName: () => 'Death Component' },
        { GetName: () => 'Attribute Component' },
    ];
    actor.K2_GetComponentsByClass = () => ({ Num: () => comps.length, Get: i => comps[i] });
    return actor;
}
// ------------------------------------------------------------------ Shachi mocks
// Mirrors the live layout the probe found: a RuntimeWeaponData TMap of slot tags,
// an ActorConfig whose "Shaqi Weapons" map is only readable after Object.Load,
// and an ASC that gains the bow attack when the ranged slot is armed (the game
// grants it from the weapon, the mod must not have to give it itself).
function buildRangedMocks() {
    const tag = name => ({ TagName: name, ToString: () => name });
    const tmap = entries => ({
        Num: () => entries.length,
        Keys: () => entries.map(pair => pair[0]),
        Values: () => entries.map(pair => pair[1]),
    });
    const fired = [];
    let handleSeq = 100;
    const classOf = (name, path) => {
        const cls = {
            __name: name, __path: path,
            GetName: () => name,
            GetFullName: () => path,
            GetPathName: () => path,
        };
        rangedClassRegistry.set(path, cls);
        return cls;
    };
    const swordCls = classOf('GA_Hun_SwordAttack_01_C',
        '/PBZCombatAsset/ActorData/Players/Hun/Abilities/GA_Hun_SwordAttack_01.GA_Hun_SwordAttack_01_C');
    const bowCls = classOf('GA_UnnamedBow_C',
        '/PBZCombatAsset/ActorData/Players/Hun/Abilities/ShachiAbility/UnnamedBow/GA_UnnamedBow.GA_UnnamedBow_C');
    const shiftCls = classOf('GA_ChangeShachiWeapon_C',
        '/PBZCombatAsset/ActorData/Players/Hun/Abilities/GA_ChangeShachiWeapon.GA_ChangeShachiWeapon_C');
    const utilCls = classOf('GA_PlayerUtilitiesPassive_C',
        '/PBZCombatAsset/ActorData/Players/Hun/Abilities/GA_PlayerUtilitiesPassive.GA_PlayerUtilitiesPassive_C');

    const swordActor = {
        hidden: false,
        GetName: () => 'BP_Hun_Sword',
        GetFullName: () => 'BP_Hun_Sword',
        IsHidden: () => swordActor.hidden,
        SetActorHiddenInGame: hidden => { swordActor.hidden = hidden === true; },
        RootComponent: { SetVisibility: visible => { swordActor.hidden = visible === false; } },
    };
    const config = (path, abilities) => ({
        __path: path,
        GetName: () => path.split('/').pop(),
        GetFullName: () => path,
        GetPathName: () => path,
        GetOwningAbilities: ref => { ref.value = abilities; return true; },
        GetEquipAbilities: ref => { ref.value = abilities; return true; },
    });
    const mainConfig = config('/PBZCombatAsset/Weapons/Hun/Sword/Weapon_Hun_Tang', [swordCls]);
    const shachiConfig = config('/PBZCombatAsset/Weapons/Hun/Shachi/Weapon_UnnamedBow', [bowCls]);
    const slotData = (cfg, actors) => ({ WeaponConfig: cfg, WeaponActors: actors || [], Scabbards: [] });

    const store = new Map();
    store.set('Weapon.Slot.Main', {
        tag: tag('Weapon.Slot.Main'), weapons: [slotData(mainConfig, [swordActor])], current: 0, armed: true,
    });
    store.set('Weapon.Slot.Shachi', {
        tag: tag('Weapon.Slot.Shachi'), weapons: [slotData(shachiConfig, [])], current: 0, armed: false,
    });
    const slotOf = key => store.get(key && key.TagName) || null;
    const calls = { set: [], current: [], armed: [], register: [], unregister: [], refresh: 0 };

    // Ability table first: arming the ranged slot is what grants the bow attack,
    // disarming takes it away again.
    let ascRef = null;
    const makeAbility = (cls, props) => Object.assign({
        GetClass: () => cls,
        GetName: () => cls.__name,
        GetPathName: () => cls.__path,
        cancelled: 0,
        ended: 0,
        K2_CancelAbility() {
            this.cancelled++;
            if (this.__spec) this.__spec.ActiveCount = 0;
        },
        K2_EndAbility() { this.ended++; },
    }, props || {});
    const specs = [];
    const addSpec = (cls, props, active) => {
        const spec = { Ability: makeAbility(cls, props), Handle: { Handle: ++handleSeq }, ActiveCount: active || 0 };
        spec.Ability.__spec = spec;
        specs.push(spec);
        return spec;
    };
    addSpec(shiftCls, { ShachiWeaponSlotTag: tag('Weapon.Slot.Shachi') });
    addSpec(utilCls, { MainWeaponSlotTag: tag('Weapon.Slot.Main') });
    const swordSpec = addSpec(swordCls);

    const armSlot = on => {
        if (!ascRef) return;
        if (on && !ascRef.nativeBow) {
            ascRef.nativeBow = addSpec(bowCls);
            return;
        }
        if (!on && ascRef.nativeBow) {
            const at = specs.indexOf(ascRef.nativeBow);
            if (at >= 0) specs.splice(at, 1);
            ascRef.nativeBow = null;
        }
    };

    const wc = {
        hidden: false,
        GetName: () => 'Character Weapons Component',
        GetFullName: () => 'Character Weapons Component',
        GetClass: () => ({ GetName: () => 'CharacterWeaponsComponent' }),
        get RuntimeWeaponData() {
            return tmap(Array.from(store.values()).map(slot => [slot.tag, { Weapons: slot.weapons }]));
        },
        GetSlotWeapons: key => {
            const slot = slotOf(key);
            return slot ? slot.weapons.length : 0;
        },
        GetCurrentWeaponIndex: key => {
            const slot = slotOf(key);
            return slot ? slot.current : -1;
        },
        SetSlotWeapon: (key, index, cfg) => {
            const slot = slotOf(key);
            if (!slot) return false;
            calls.set.push({ name: key.TagName, index, path: cfg && cfg.GetPathName() });
            if (!cfg) {
                slot.weapons.splice(index, 1);
                return true;
            }
            slot.weapons[index] = slotData(cfg, (slot.weapons[index] || {}).WeaponActors);
            return true;
        },
        SetCurrentWeapon: (key, index) => {
            const slot = slotOf(key);
            if (!slot) return false;
            slot.current = index;
            calls.current.push({ name: key.TagName, index });
            return true;
        },
        SetArmed: (key, on) => {
            const slot = slotOf(key);
            if (!slot) return false;
            slot.armed = on === true;
            calls.armed.push({ name: key.TagName, on: on === true });
            if (key.TagName === 'Weapon.Slot.Shachi') armSlot(on === true);
            return true;
        },
        IsArmed: key => {
            const slot = slotOf(key);
            return slot ? slot.armed : false;
        },
        GetSlotWeapon: (key, index, ref) => {
            const slot = slotOf(key);
            if (!slot || !slot.weapons[index]) return false;
            ref.value = slot.weapons[index];
            return true;
        },
        RefreshWeaponVisibility: () => { calls.refresh++; },
        RegisterExternalWeaponAbility: (handle, cfg) => { calls.register.push(handle); return true; },
        UnregisterExternalWeaponAbility: handle => { calls.unregister.push(handle); return true; },
        SetVisibility: visible => { wc.hidden = visible === false; },
    };

    // The live component hands back an interface pointer for ActorConfig; the
    // data properties only exist on the loaded asset.
    const actorPath = '/PBZCombatAsset/ActorData/Players/Hun/ActorConfig_Hun';
    const actorConfigAsset = {
        GetName() { return 'ActorConfig_Hun'; },
        GetFullName() { return actorPath; },
        GetPathName() { return actorPath; },
        GetWeaponConfigs() { throw new Error('map getter is the supported path'); },
    };
    Object.defineProperty(actorConfigAsset, 'Shaqi Weapons', {
        get: () => tmap([[tag('Shachi.Bow'), { Configs: [shachiConfig] }]]),
    });
    rangedAssetRegistry.set(actorPath, actorConfigAsset);
    wc.ActorConfig = {
        __path: actorPath,
        GetPathName: () => actorPath,
        GetFullName: () => actorPath,
    };

    const asc = {
        GetName: () => 'AbilitySystemComponent',
        GetFullName: () => 'AbilitySystemComponent',
        ActivatableAbilities: { Items: { Num: () => specs.length, Get: i => specs[i] } },
        nativeBow: null,
        K2_GiveAbility: cls => {
            const spec = { Ability: makeAbility(cls), Handle: { Handle: ++handleSeq }, ActiveCount: 0 };
            specs.push(spec);
            return spec.Handle;
        },
        K2_GiveAbilityAndActivateOnce: cls => {
            const spec = { Ability: makeAbility(cls), Handle: { Handle: ++handleSeq }, ActiveCount: 0 };
            specs.push(spec);
            spec.ActiveCount = 1;
            fired.push(cls.__path);
            return spec.Handle;
        },
        TryActivateAbilityByClass: cls => {
            const spec = specs.find(item => item.Ability.GetClass() === cls);
            if (!spec) return false;
            spec.ActiveCount++;
            fired.push(cls.__path);
            return true;
        },
        TryActivateAbility: handle => {
            const spec = specs.find(item => item.Handle === handle);
            if (!spec) return false;
            spec.ActiveCount++;
            fired.push(spec.Ability.GetClass().__path);
            return true;
        },
        ClearAbility: handle => {
            const index = specs.findIndex(item => item.Handle === handle);
            if (index >= 0) specs.splice(index, 1);
        },
    };
    ascRef = asc;
    return { wc, asc, store, calls, fired, swordSpec, bowCls, swordActor, mainConfig, shachiConfig };
}

// One-shot timers run on the same fake clock as the intervals, otherwise the
// kill/finish handoffs (all setTimeout) could never be observed.
const timeouts = [];
const timers = {
    setInterval: (fn, ms) => { intervals.push({ fn, ms, id: intervals.length }); return intervals.length; },
    clearInterval: id => { const item = intervals[id - 1]; if (item) item.cleared = true; },
    setTimeout: (fn, ms) => {
        timeouts.push({ fn, at: clock + (Number(ms) || 0), id: timeouts.length + 1, done: false, cleared: false });
        return timeouts.length;
    },
    clearTimeout: id => { const item = timeouts[id - 1]; if (item) item.cleared = true; },
};

function flushTimeouts() {
    for (let guard = 0; guard < 2000; guard++) {
        let due = null;
        for (const item of timeouts) {
            if (item.cleared || item.done || item.at > clock) continue;
            if (!due || item.at < due.at || (item.at === due.at && item.id < due.id)) due = item;
        }
        if (!due) return;
        due.done = true;
        try { due.fn(); } catch (error) { state.timerError = String(error && error.stack || error); }
    }
}

const sandboxRequire = name => {
    if (name === 'ue') return UE;
    if (name === 'puerts') {
        return {
            argv: { getByName: () => ({ name: 'GameInstance' }) },
            // Same contract as PuerTS: the native call fills the ref, unref reads
            // the filled value back.
            $ref: value => ({ __ref: true, value }),
            $unref: ref => (ref && typeof ref === 'object' ? ref.value : undefined),
        };
    }
    throw new Error('unexpected require ' + name);
};

const mod = { exports: {} };
process.env.PBZ_MOD_HARNESS = '1';
process.env.PBZ_MOD_HARNESS_VOICE = '1';
const fn = new Function('require', 'exports', 'module', 'setInterval', 'clearInterval',
    'setTimeout', 'clearTimeout', source);
try {
    fn(sandboxRequire, mod.exports, module, timers.setInterval, timers.clearInterval,
        timers.setTimeout, timers.clearTimeout);
} catch (error) {
    state.error = String(error && error.stack || error);
}

function runInterval(index, times, stepMs) {
    const item = intervals[index];
    if (!item) throw new Error('no interval ' + index);
    for (let i = 0; i < times; i++) {
        clock += stepMs;
        item.fn();
        flushTimeouts();
    }
}

let verdict;
try {
    runInterval(0, 2, 250);                 // first poll: records pawn and start time
    runInterval(0, 10, 250);                // waits past STABLE_MS, creates copy + play timer
    if (typeof mod.exports.testStartShowOn !== 'function') throw new Error('test hook missing');
    // Run the execution show on a dummy: the pawn now carries health, and the
    // execution ends by killing its target, so the pawn must be left alive for
    // the contextual-voice branches below.
    const execTarget = makeDummy('PbzExecDummy', 500, 500, 700);
    mod.exports.testStartShowOn(execTarget);
    const startStatus = state.status;
    const showStartClock = clock;
    const hiddenDuringShow = weaponMesh.visible === false && mesh.visible === false && swordActorMesh.visible === false;
    const playIndex = intervals.findIndex(item => item.ms === 16);
    if (playIndex < 0) throw new Error('play timer never started');
    runInterval(playIndex, 1, 33);           // first tick: dt = 0, so frame 0
    const pose0 = new Map(state.last);
    // The fade is real only if the first dance frame sits near the captured live
    // pose instead of on the clip's first frame.
    const qMul = (a, b) => [
        a[3] * b[0] + a[0] * b[3] + a[1] * b[2] - a[2] * b[1],
        a[3] * b[1] - a[0] * b[2] + a[1] * b[3] + a[2] * b[0],
        a[3] * b[2] + a[0] * b[1] - a[1] * b[0] + a[2] * b[3],
        a[3] * b[3] - a[0] * b[0] - a[1] * b[1] - a[2] * b[2],
    ];
    const qConj = a => [-a[0], -a[1], -a[2], a[3]];
    const qDist = (a, b) => {
        let dot = 0;
        for (let i = 0; i < 4; i++) dot += a[i] * b[i];
        const sign = dot < 0 ? -1 : 1;
        return Math.hypot(a[0] - b[0] * sign, a[1] - b[1] * sign, a[2] - b[2] * sign, a[3] - b[3] * sign);
    };
    const headRef = REST.get('Head').r;
    const liveHead = LIVE_HEAD_Q;
    function clipFrame0Head() {
        const json = (bundle.clips || []).find(item => item.id === (startStatus && startStatus.clip));
        if (!json) return null;
        const idx = json.bones.indexOf('Head');
        if (idx < 0) return null;
        const bytes = Buffer.from(json.data, 'base64');
        const at = idx * 8;
        const q = [0, 1, 2, 3].map(k => {
            const v = bytes[at + k * 2] | (bytes[at + k * 2 + 1] << 8);
            return (v >= 0x8000 ? v - 0x10000 : v) / 32767;
        });
        const n = Math.hypot(q[0], q[1], q[2], q[3]) || 1;
        return qMul(q.map(v => v / n), headRef);
    }
    const clipHead = clipFrame0Head();
    const gotHead = pose0.get('Head');
    const gotHeadQ = gotHead ? gotHead.slice(3) : null;
    const fade = {
        copyPoseCalls: state.copyPose,
        headToLive: gotHeadQ ? +qDist(gotHeadQ, liveHead).toFixed(3) : null,
        headToClip: gotHeadQ && clipHead ? +qDist(gotHeadQ, clipHead).toFixed(3) : null,
    };
    runInterval(playIndex, 10, 33);
    const poseA = new Map(state.last);
    const poseOnly = state.boneWrites;
    runInterval(playIndex, 20, 33);
    let moved = 0, maxMove = 0, lengthDrift = 0;
    for (const [name, a] of pose0) {
        const b = poseA.get(name);
        if (!b) continue;
        const d = Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]);
        if (d > 0.05) moved++;
        maxMove = Math.max(maxMove, d);
    }
    const pairs = [['pelvis', 'spine_01'], ['spine_05', 'neck_01'], ['neck_01', 'Head'], ['lowerarm_l', 'hand_l'], ['thigh_r', 'calf_r']];
    for (const [a, b] of pairs) {
        const pa = pose0.get(a), pb = pose0.get(b), qa = poseA.get(a), qb = poseA.get(b);
        if (!pa || !pb || !qa || !qb) continue;
        const d0 = Math.hypot(pa[0] - pb[0], pa[1] - pb[1], pa[2] - pb[2]);
        const d1 = Math.hypot(qa[0] - qb[0], qa[1] - qb[1], qa[2] - qb[2]);
        lengthDrift = Math.max(lengthDrift, Math.abs(d1 - d0));
    }
    const ref = REST;
    let refPoseErr = 0;
    for (const name of ['pelvis', 'spine_01', 'spine_05', 'Head', 'hand_l', 'foot_l']) {
        const p = pose0.get(name), r = ref.get(name);
        if (!p || !r) continue;
        refPoseErr = Math.max(refPoseErr,
            Math.abs(p[0] - r.t[0]), Math.abs(p[1] - r.t[1]), Math.abs(p[2] - r.t[2]));
    }
    // Play until the show resolves itself: the natural end goes through the
    // fade-out state, so a pop back to idle never reaches the clips' last frame.
    let ticks = 0;
    let sawEnding = false;
    while (ticks < 420) {
        if (mod.exports.testState() === 'ending') sawEnding = true;
        if (state.status && state.status.phase === 'show-end') break;
        runInterval(playIndex, 1, 33);
        ticks++;
    }
    const naturalEnd = state.status ? state.status.phase === 'show-end' : false;
    const skipNotes = ((state.status && state.status.exec && state.status.exec.log) || [])
        .filter(entry => entry.k === 'voice.skip').length;
    const files = state.files || [];
    const plays = files.filter(item => /play\.txt$/.test(item.file));
    const gaps = plays.slice(1).map((item, i) => item.at - plays[i].at);
    const stopCount = files.filter(item => /stop\.txt$/.test(item.file)).length;
    const takeMs = (source.match(/const VOICE_MS = \[([^\]]+)\]/) || [])[1];
    const TAKES = takeMs ? takeMs.split(',').map(Number) : [];
    let overshoot = 0;
    for (const item of plays) {
        const match = /take(\d+)\.wav/.exec(item.text || '');
        if (!match || !TAKES[Number(match[1])]) continue;
        overshoot = Math.max(overshoot, item.at + TAKES[Number(match[1])]);
    }
    const clipEndClock = showStartClock + (startStatus && startStatus.clipMs || 0) + 240;
    const end = state.status && state.status.showEnd;
    const snapshot = startStatus && startStatus.show;
    const voice = {
        plays: plays.length,
        gaps,
        stopAtEnd: stopCount,
        pickShort: mod.exports.testVoicePick(1000) === 0,
        pickLong: mod.exports.testVoicePick(20000) !== 0,
        overrunMs: Math.max(0, Math.round(overshoot - clipEndClock)),
        skipNotes,
        endAt: state.status && state.status.phase,
    };
    const move = (end && end.move) || null;
    const auto = { windowAtEnd: null, exec: null, cooldown: null };
    const isLinePlay = item => /play\.txt$/.test(item.file) && /lines[\\/]line\d\d\.wav/.test(item.text || '');
    const showEndStatus = state.status;
    auto.windowAtEnd = showEndStatus && showEndStatus.autoVoice ? showEndStatus.autoVoice.window : null;

    // Branch 1: the dance opens a 5 s idle window; with every roll forced to hit,
    // letting it expire must start one contextual line and arm the cooldown.
    const realRandom = Math.random;
    const lineTextSrc = (source.match(/const LINE_TEXT = (\[[^\]]*\])/) || [])[1];
    const LINE_TEXT = lineTextSrc ? JSON.parse(lineTextSrc) : [];
    // The mod draws the speaker ("魂") and the spoken line on two separate
    // blocks, so match the body against the shipped line table instead of
    // looking for one combined "魂：..." string. Read what is actually rendered:
    // module state can hold the right line while the blocks show something else.
    const captionNow = () => {
        const body = ((state.textBlocks || []))
            .filter(block => block.vis === 2)
            .map(block => block.text)
            .filter(text => LINE_TEXT.includes(text))
            .pop();
        return body ? '魂：' + body : '';
    };
    Math.random = () => 0;
    mod.exports.testAutoBank();
    const linesBefore = (state.files || []).filter(isLinePlay).length;
    let execCaption = '';
    for (let i = 0; i < 180; i++) {
        runInterval(playIndex, 1, 33);
        if (!execCaption) execCaption = captionNow();
    }
    const snap1 = mod.exports.testAutoSnapshot();
    const linesAfterExec = (state.files || []).filter(isLinePlay).length;
    auto.exec = {
        added: linesAfterExec - linesBefore,
        closed: snap1.lastWindow && snap1.lastWindow.closed,
        kind: snap1.lastLine && snap1.lastLine.kind,
        cooldownLeftMs: snap1.cooldownLeftMs,
        caption: execCaption || captionNow(),
        expected: snap1.lastLine ? '魂：' + (LINE_TEXT[snap1.lastLine.line] || '') : '',
    };

    // The global cooldown blocks a second window until the line plus 8 s elapsed.
    mod.exports.testOpenAutoWindow();
    for (let i = 0; i < 180; i++) runInterval(playIndex, 1, 33);
    const snap2 = mod.exports.testAutoSnapshot();
    const linesAfterCooldown = (state.files || []).filter(isLinePlay).length;
    auto.cooldown = {
        added: linesAfterCooldown - linesAfterExec,
        closed: snap2.lastWindow && snap2.lastWindow.closed,
    };

    // Past the take length the caption must be gone even though nothing else fired.
    for (let i = 0; i < 240; i++) runInterval(playIndex, 1, 33);
    auto.captionAfter = captionNow();
    Math.random = realRandom;

    // Attack mode: no freeze, no execution kill; a 500 ms DoT drains the target,
    // the same cadence heals the player, and any attack key edge or incoming hit
    // cuts the swipe short through the regular ending fade.
    if (mod.exports.testState() !== 'idle') throw new Error('attack test needs idle state');
    const attackCameraBefore = state.movedCount || 0;
    pawnHealth.CurrentValue = 40;
    const dummyA = makeDummy('PbzAttackDummy_A', 400, 400, 700);
    const attackStarted = mod.exports.testAttackStart(dummyA);
    const attackStartStatus = state.status;
    const attackStartSnap = mod.exports.testAttackSnapshot();
    for (let i = 0; i < 45; i++) runInterval(playIndex, 1, 33);
    const attackMidSnap = mod.exports.testAttackSnapshot();
    const attackMid = {
        state: mod.exports.testState(),
        status: state.status && state.status.phase,
        ticks: attackMidSnap.active && attackMidSnap.active.ticks,
        targetHp: dummyA.AttributeSetBase.Health.CurrentValue,
        playerHp: pawnHealth.CurrentValue,
        lastWrite: attackMidSnap.active && attackMidSnap.active.lastWrite,
        nativeHits: attackMidSnap.active && attackMidSnap.active.nativeHits,
        camera: attackMidSnap.camera,
        movedCalls: (state.movedCount || 0) - attackCameraBefore,
        pawnAt: state.movedTo || null,
        copyDrift: +(state.copyWorldDrift || 0).toFixed(3),
        hidden: mesh.visible === false && weaponMesh.visible === false,
    };
    // A swing press after the start cancels: 140 ms fade, then idle and cooldown.
    heldKeys.add('LeftMouseButton');
    runInterval(playIndex, 1, 33);
    heldKeys.delete('LeftMouseButton');
    for (let i = 0; i < 12; i++) runInterval(playIndex, 1, 33);
    const attackCancelSnap = mod.exports.testAttackSnapshot();
    const attackCancelStatus = state.status;
    const attackCancelEnd = attackCancelStatus && attackCancelStatus.showEnd;
    const attackCancel = {
        state: mod.exports.testState(),
        status: attackCancelStatus && attackCancelStatus.phase,
        kind: attackCancelEnd && attackCancelEnd.kind,
        interrupted: attackCancelEnd && attackCancelEnd.attack && attackCancelEnd.attack.interrupted,
        reason: attackCancelEnd && attackCancelEnd.attack && attackCancelEnd.attack.reason,
        dealt: attackCancelEnd && attackCancelEnd.attack && attackCancelEnd.attack.dealt,
        healed: attackCancelEnd && attackCancelEnd.attack && attackCancelEnd.attack.healed,
        cooldownLeftMs: attackCancelSnap.cooldownLeftMs,
        targetHp: dummyA.AttributeSetBase.Health.CurrentValue,
        kill: !!(attackCancelEnd && attackCancelEnd.kill),
        weapons: weaponMesh.visible === true && mesh.visible === true && swordActorMesh.visible === true,
        cameraAtEnd: attackCancelSnap.camera,
        move: attackCancelEnd && attackCancelEnd.move,
    };
    // Lethal: the DoT emptying the bar hands the corpse to the kill path even
    // though nothing here goes through the execution.
    pawnHealth.CurrentValue = 100;
    const dummyB = makeDummy('PbzAttackDummy_B', 100, 100, 700);
    mod.exports.testAttackStart(dummyB);
    for (let i = 0; i < 24; i++) runInterval(playIndex, 1, 33);
    const attackLethalStatus = state.status;
    const attackLethalEnd = attackLethalStatus && attackLethalStatus.showEnd;
    const attackLethal = {
        state: mod.exports.testState(),
        status: attackLethalStatus && attackLethalStatus.phase,
        killed: attackLethalEnd && attackLethalEnd.attack && attackLethalEnd.attack.killed,
        kill: !!(attackLethalEnd && attackLethalEnd.kill),
        targetHp: dummyB.AttributeSetBase.Health.CurrentValue,
    };
    // Incoming damage is the other interrupt: the player stays damageable.
    pawnHealth.CurrentValue = 80;
    const dummyC = makeDummy('PbzAttackDummy_C', 500, 500, 700);
    mod.exports.testAttackStart(dummyC);
    for (let i = 0; i < 5; i++) runInterval(playIndex, 1, 33);
    pawnHealth.CurrentValue = 55;
    for (let i = 0; i < 12; i++) runInterval(playIndex, 1, 33);
    const attackHurtStatus = state.status;
    const attackHurtEnd = attackHurtStatus && attackHurtStatus.showEnd;
    const attackHurt = {
        state: mod.exports.testState(),
        status: attackHurtStatus && attackHurtStatus.phase,
        reason: attackHurtEnd && attackHurtEnd.attack && attackHurtEnd.attack.reason,
        targetHp: dummyC.AttributeSetBase.Health.CurrentValue,
    };
    // Native bridge: the UE4SS companion reads the game's DeflectComponent
    // ReceiveFrames and answers through native.json. An armed incoming frame
    // must cut the attack dance even though no HP was lost yet.
    pawnHealth.CurrentValue = 100;
    const dummyN = makeDummy('PbzAttackDummy_N', 500, 500, 700);
    mod.exports.testAttackStart(dummyN);
    runInterval(playIndex, 1, 33);
    runInterval(playIndex, 1, 33);
    const bridgeGen = mod.exports.testBridgeGen();
    const bridgeEntry = (state.files || []).filter(item => /bridge\.txt$/.test(item.file)).pop();
    state.readFiles = state.readFiles || {};
    state.readFiles['C:/Game/Content/Paks/~mods/pbz-shoulai/native.json'] = JSON.stringify({
        ok: true, seq: 5, at: Math.floor(clock), gen: bridgeGen,
        state: 'dance', kind: 'attack', dance: true, ticks: 4, pollMs: 0.5,
        frames: 1,
        incoming: { eta: 0.05, isDodge: false, strength: 'Normal', handle: '42' },
        exec: null,
        hook: { ok: true, hits: 0, skips: 0, err: '' },
        cvar: false, cvarErr: '', err: '',
    });
    for (let i = 0; i < 20; i++) runInterval(playIndex, 1, 33);
    const nativeAttackStatus = (state.statusHistory || [])
        .filter(item => item && item.phase === 'attack-end').pop();
    const nativeAttackEnd = nativeAttackStatus && nativeAttackStatus.showEnd;
    const nativeAttack = {
        state: mod.exports.testState(),
        status: nativeAttackStatus && nativeAttackStatus.phase,
        interrupted: !!(nativeAttackEnd && nativeAttackEnd.attack && nativeAttackEnd.attack.interrupted),
        reason: nativeAttackEnd && nativeAttackEnd.attack && nativeAttackEnd.attack.reason,
        bridgeWrote: !!bridgeEntry,
        bridgeGen: bridgeEntry ? (bridgeEntry.text.match(/gen=(\d+)/) || [])[1] : '',
        bridgeArmed: bridgeEntry ? /armed=1/.test(bridgeEntry.text) : false,
    };
    // Floor clamp: PBZ stops accepting ordinary damage at the low-health
    // execution threshold. Two zero-drop ticks must hand the kill to the GE_Kill
    // path instead of leaving a target that ignores every later swing.
    pawnHealth.CurrentValue = 100;
    const dummyD = makeDummy('PbzAttackDummy_D', 400, 1000, 700);
    {
        const health = dummyD.AttributeSetBase.Health;
        let held = 400;
        Object.defineProperty(health, 'CurrentValue', {
            configurable: true,
            get: () => held,
            set: next => { held = Math.max(400, Number(next) || 0); },
        });
    }
    // The target carries an ASC so the floor handoff can apply the game's own
    // executable GEs before finishing it.
    const floorEffects = [];
    dummyD.AbilitySystemComponent = {
        MakeEffectContext: () => ({ __ctx: true }),
        BP_ApplyGameplayEffectToSelf: cls => { floorEffects.push(cls.__path); return true; },
    };
    mod.exports.testAttackStart(dummyD);
    for (let i = 0; i < 90; i++) runInterval(playIndex, 1, 33);
    const attackFloorStatus = state.status;
    const floorEndEntry = (state.statusHistory || [])
        .filter(item => item && item.phase === 'attack-end' && item.showEnd &&
            item.showEnd.attack && item.showEnd.attack.floorKilled)
        .pop();
    const floorFinish = (state.statusHistory || []).filter(item => item && item.phase === 'finish').pop();
    const attackFloorEnd = floorEndEntry ? floorEndEntry.showEnd : attackFloorStatus && attackFloorStatus.showEnd;
    const attackFloor = {
        state: mod.exports.testState(),
        status: attackFloorStatus && attackFloorStatus.phase,
        killed: attackFloorEnd && attackFloorEnd.attack && attackFloorEnd.attack.killed,
        floorKilled: attackFloorEnd && attackFloorEnd.attack && attackFloorEnd.attack.floorKilled,
        executable: attackFloorEnd && attackFloorEnd.attack && attackFloorEnd.attack.executable,
        nativeHits: attackFloorEnd && attackFloorEnd.attack && attackFloorEnd.attack.nativeHits,
        lastWrite: attackFloorEnd && attackFloorEnd.attack && attackFloorEnd.attack.lastWrite,
        effects: floorEffects,
        destroyed: dummyD.destroyed === true,
        finish: floorFinish ? floorFinish.finish : null,
        targetHp: dummyD.AttributeSetBase.Health.CurrentValue,
    };
    // A cut show can leave an enemy frozen with CanBeDamaged(false). While the
    // mod is idle the watchdog must put it back, or PBZ refuses every later hit
    // on that pawn (the "nothing damages this enemy" bug). Two enemies share the
    // same class name here on purpose: the registry must not collide.
    const dummyE = makeDummy('PbzAttackDummy_E', 300, 300, 700);
    const ctrlE = { tick: true, SetActorTickEnabled: on => { ctrlE.tick = on === true; } };
    const moverE = {
        disabled: true,
        mode: 0,
        StopMovementImmediately() {},
        DisableMovement() { moverE.disabled = true; },
        SetMovementMode: mode => { moverE.mode = mode; moverE.disabled = false; },
    };
    dummyE.Controller = ctrlE;
    dummyE.CharacterMovement = moverE;
    const dummyE2 = makeDummy('PbzAttackDummy_E', 260, 260, 720);
    const ctrlE2 = { tick: true, SetActorTickEnabled: on => { ctrlE2.tick = on === true; } };
    dummyE2.Controller = ctrlE2;
    dummyE2.CharacterMovement = {
        disabled: true,
        StopMovementImmediately() {},
        DisableMovement() { dummyE2.CharacterMovement.disabled = true; },
        SetMovementMode: mode => { dummyE2.CharacterMovement.mode = mode; dummyE2.CharacterMovement.disabled = false; },
    };
    const leakStart = mod.exports.testLeak(dummyE);
    const leakStart2 = mod.exports.testLeak(dummyE2);
    const blockedHit = UE.GameplayStatics.ApplyDamage(dummyE, 50, pc, pawn, null);
    const leakState = {
        damageable: leakStart && leakStart.damageable,
        touched: leakStart && leakStart.touched,
        secondDamageable: leakStart2 && leakStart2.damageable,
        secondTouched: leakStart2 && leakStart2.touched,
        blockedHit,
        hpAfterBlocked: dummyE.AttributeSetBase.Health.CurrentValue,
        controllerTick: ctrlE.tick,
        secondControllerTick: ctrlE2.tick,
        movementDisabled: moverE.disabled,
    };
    const repairCall = mod.exports.testRepair();
    const repairedHit = UE.GameplayStatics.ApplyDamage(dummyE, 50, pc, pawn, null);
    const repairedHit2 = UE.GameplayStatics.ApplyDamage(dummyE2, 50, pc, pawn, null);
    const attackRepair = {
        leak: leakState,
        repair: {
            touched: repairCall && repairCall.touched,
            reportCount: repairCall && repairCall.report && repairCall.report.count,
        },
        repaired: {
            hit: repairedHit,
            hp: dummyE.AttributeSetBase.Health.CurrentValue,
            damageable: dummyE.damageable,
            controllerTick: ctrlE.tick,
            movementMode: moverE.mode,
            movementDisabled: moverE.disabled,
        },
        second: {
            hit: repairedHit2,
            hp: dummyE2.AttributeSetBase.Health.CurrentValue,
            damageable: dummyE2.damageable,
            controllerTick: ctrlE2.tick,
            movementDisabled: dummyE2.CharacterMovement.disabled,
        },
    };
    // Entry path as the game uses it: an attack swing plus a real health drop on
    // a nearby character. Nothing here calls startShow directly.
    pawnHealth.CurrentValue = 100;
    const triggerEnemy = makeScannable('PbzAttackTrigger', 500, 650);
    characterList.push(triggerEnemy);
    mod.exports.testAttackBank();
    // The melee fallback is what this block exercises, so the LMB ranged trigger
    // must stay out of the way of the health-drop detection.
    mod.exports.testAttackPatch({ attackMode: true, attackWeapon: 'off' });
    heldKeys.add('LeftMouseButton');
    runInterval(playIndex, 1, 33);       // swing edge; first scan samples 500
    heldKeys.delete('LeftMouseButton');
    triggerEnemy.AttributeSetBase.Health.CurrentValue = 380;
    let triggerTicks = 0;
    while (triggerTicks < 40 && mod.exports.testState() === 'idle') {
        runInterval(playIndex, 1, 33);
        triggerTicks++;
    }
    const triggerSnap = mod.exports.testAttackSnapshot();
    const triggerStart = {
        state: mod.exports.testState(),
        kind: triggerSnap.kind,
        target: triggerSnap.active && triggerSnap.active.target,
        ticksToTrigger: triggerTicks,
        targetHp: triggerEnemy.AttributeSetBase.Health.CurrentValue,
    };
    for (let i = 0; i < 10; i++) runInterval(playIndex, 1, 33);
    heldKeys.add('Q');
    runInterval(playIndex, 1, 33);
    heldKeys.delete('Q');
    for (let i = 0; i < 12; i++) runInterval(playIndex, 1, 33);
    const triggerEndStatus = state.status;
    const triggerEnd = {
        state: mod.exports.testState(),
        status: triggerEndStatus && triggerEndStatus.phase,
        reason: triggerEndStatus && triggerEndStatus.showEnd && triggerEndStatus.showEnd.attack &&
            triggerEndStatus.showEnd.attack.reason,
        weapons: weaponMesh.visible === true && mesh.visible === true,
    };
    characterList.length = 0;
    mod.exports.testAttackPatch({ attackMode: false });
    const attack = {
        start: {
            state: attackStarted,
            phase: attackStartStatus && attackStartStatus.phase,
            kind: attackStartStatus && attackStartStatus.show && attackStartStatus.show.kind,
            clip: attackStartSnap.active && attackStartSnap.active.clip,
            banner: (state.textBlocks || []).some(block => block.vis === 2 && /寿来/.test(block.text)),
        },
        mid: attackMid,
        cancel: attackCancel,
        lethal: attackLethal,
        hurt: attackHurt,
        floor: attackFloor,
        repair: attackRepair,
        trigger: triggerStart,
        triggerEnd,
        native: nativeAttack,
    };

    // Ranged: 寿来攻击 with 远程攻击 on never touches the game's Shachi ability. The
    // press picks the lock (or the nearest live enemy within 30 m), the dance's own
    // DoT settles the damage, and no weapon slot, armed state or ability is written.
    // Walking away cancels the dance at any time.
    const rangedTest = (() => {
        const out = { error: null };
        try {
            const m = buildRangedMocks();
            extraComponents.push(m.wc);
            pawn.AbilitySystemComponent = m.asc;
            // The player already holds the Shachi bow, so the game itself granted
            // its attack ability. The mod may read it but must never press it.
            m.wc.SetArmed({ TagName: 'Weapon.Slot.Shachi' }, true);
            m.calls.armed.length = 0;
            const bowSpec = m.asc.nativeBow;
            mod.exports.testRangedArm(true);
            mod.exports.testAttackPatch({ attackMode: true, attackWeapon: 'auto' });
            mod.exports.testAttackBank();
            const sync = mod.exports.testRangedSync();
            out.init = {
                probed: sync.probed,
                active: sync.active,
                ready: sync.ready,
                native: sync.native,
                chosen: sync.chosen && sync.chosen.kind,
                slot: sync.slot && sync.slot.name,
                slotCount: sync.slot && sync.slot.count,
                catalog: sync.catalog.length,
                ability: sync.ability,
                bowSpec: !!bowSpec,
                wroteSlot: m.calls.set.length,
                setsCurrent: m.calls.current.length,
                setsArmed: m.calls.armed.map(item => item.on),
                registered: m.calls.register.length,
                error: sync.error,
            };
            if (!out.init.probed || !out.init.active) {
                throw new Error('ranged probe failed: ' + sync.error);
            }
            // LMB on a target 11 m out: the dance starts on the press, the mod
            // never fires the bow, and the potion heal lands immediately.
            characterList.length = 0;
            const target = makeScannable('PbzRangedTarget', 600, 1600);
            characterList.push(target);
            pawnHealth.CurrentValue = 40;
            const firedMark = m.fired.length;
            const bowMark = bowSpec.ActiveCount;
            const slotMark = m.calls.set.length;
            const currentMark = m.calls.current.length;
            const armedMark = m.calls.armed.length;
            heldKeys.add('LeftMouseButton');
            runInterval(playIndex, 1, 33);
            heldKeys.delete('LeftMouseButton');
            const pressSnap = mod.exports.testAttackSnapshot();
            const pressStatus = state.status;
            out.press = {
                state: mod.exports.testState(),
                kind: pressSnap.kind,
                voiceTake: pressStatus && pressStatus.voice && pressStatus.voice.take,
                voiceSkipped: pressStatus && pressStatus.voice && pressStatus.voice.skipped,
                ranged: !!(pressSnap.active && pressSnap.active.ranged),
                rangedVia: pressSnap.active && pressSnap.active.rangedVia,
                target: pressSnap.active && pressSnap.active.target,
                playerHidden: mesh.visible === false && weaponMesh.visible === false,
                playerHp: pawnHealth.CurrentValue,
                healed: pressSnap.active && pressSnap.active.healed,
                hp: target.AttributeSetBase.Health.CurrentValue,
                fired: m.fired.slice(firedMark),
                bowActive: bowSpec.ActiveCount - bowMark,
            };
            // 660 ms of dance: the first 500 ms DoT tick lands, and still no native shot.
            runInterval(playIndex, 20, 33);
            const dotSnap = mod.exports.testAttackSnapshot();
            out.dot = {
                ticks: dotSnap.active && dotSnap.active.ticks,
                dealt: dotSnap.active && dotSnap.active.dealt,
                hp: target.AttributeSetBase.Health.CurrentValue,
                fired: m.fired.length - firedMark,
                bowActive: bowSpec.ActiveCount - bowMark,
                wroteSlot: m.calls.set.length - slotMark,
                setsCurrent: m.calls.current.length - currentMark,
                setsArmed: m.calls.armed.length - armedMark,
            };
            // Walking cancels the dance at any time, independent of the hit setting.
            heldKeys.add('W');
            runInterval(playIndex, 6, 33);
            heldKeys.delete('W');
            runInterval(playIndex, 12, 33);
            const moveEnd = state.status;
            const moveAttack = moveEnd && moveEnd.showEnd && moveEnd.showEnd.attack;
            out.moveCancel = {
                state: mod.exports.testState(),
                status: moveEnd && moveEnd.phase,
                reason: moveAttack && moveAttack.reason,
                dealt: moveAttack && moveAttack.dealt,
                weapons: weaponMesh.visible === true && mesh.visible === true,
                fired: m.fired.length - firedMark,
                bowActive: bowSpec.ActiveCount - bowMark,
                wroteSlot: m.calls.set.length - slotMark,
            };

            // Yield to the native swing: with no live target the press must do
            // nothing, and an unlocked enemy inside melee reach belongs to the
            // game's own melee -- the dance would cut that swing with no damage
            // to replace it.
            characterList.length = 0;
            pawnHealth.CurrentValue = 100;
            const yieldFired = m.fired.length;
            heldKeys.add('LeftMouseButton');
            runInterval(playIndex, 1, 33);
            heldKeys.delete('LeftMouseButton');
            runInterval(playIndex, 3, 33);
            const emptyState = mod.exports.testState();
            const near = makeScannable('PbzRangedNear', 600, 700);
            characterList.push(near);
            heldKeys.add('LeftMouseButton');
            runInterval(playIndex, 1, 33);
            heldKeys.delete('LeftMouseButton');
            runInterval(playIndex, 3, 33);
            const nearState = mod.exports.testState();
            // A landed melee hit at close range stays a normal hit while the
            // ranged form owns the attack: only 远程攻击=关 keeps the melee
            // "health drop" trigger.
            near.AttributeSetBase.Health.CurrentValue = 480;
            runInterval(playIndex, 12, 33);
            out.yield = {
                emptyState,
                nearState,
                nearHp: near.AttributeSetBase.Health.CurrentValue,
                nearAfterHitState: mod.exports.testState(),
                fired: m.fired.length - yieldFired,
                weapons: weaponMesh.visible === true && mesh.visible === true,
            };

            // Off keeps the legacy melee detection only: LMB must not start the
            // mod ranged dance, and still nothing fires the bow.
            characterList.length = 0;
            pawnHealth.CurrentValue = 100;
            mod.exports.testAttackPatch({ attackWeapon: 'off' });
            const offSync = mod.exports.testRangedSync();
            mod.exports.testAttackBank();
            heldKeys.add('LeftMouseButton');
            runInterval(playIndex, 1, 33);
            heldKeys.delete('LeftMouseButton');
            runInterval(playIndex, 3, 33);
            out.off = {
                probed: offSync.probed,
                active: offSync.active,
                state: mod.exports.testState(),
                fired: m.fired.length - firedMark,
                bowActive: bowSpec.ActiveCount - bowMark,
            };

            extraComponents.length = 0;
            delete pawn.AbilitySystemComponent;
            mod.exports.testAttackPatch({ attackMode: false, attackWeapon: 'auto' });
            mod.exports.testRangedArm(false);
            characterList.length = 0;
            // Every LMB press in these blocks can start a dance; let the last one
            // end so the legacy restore checks read a settled mesh/weapon state.
            let settle = 0;
            while (settle < 600 && mod.exports.testState() !== 'idle') {
                runInterval(playIndex, 1, 33);
                settle++;
            }
            out.settle = { state: mod.exports.testState(), ticks: settle };
        } catch (error) {
            out.error = String(error && error.stack || error);
        }
        return out;
    })();

    // Independent L action: own take, one heal, execution invulnerability plus a
    // tail, a partner join at 9 m (beyond the 4 m melee reach), no damage on the
    // partner, the first-three-lines echo during the dance, and the boss's own
    // lines starting 2 s after the dance. The dummy has no rigged mesh here, so
    // the dance copy itself only proves the timer fired.
    const actionTest = (() => {
        const out = {};
        try {
            let guard = 0;
            while (guard < 900 && mod.exports.testState() !== 'idle') {
                runInterval(playIndex, 1, 33);
                guard++;
            }
            pawnHealth.CurrentValue = 50;
            const playerWritesBefore = (state.files || []).filter(item => /play\.txt$/.test(item.file)).length;
            // 900 cm from the pawn: outside DANCE_RANGE_CM and inside the action's
            // 10 m reach. The class routes to the dedicated 左殇 voice pack.
            const mate = makeDummy('BP_Monster_ZuoShang', 900, 900, 1400);
            const started = mod.exports.testActionStart(mate);
            const startSnap = mod.exports.testAttackSnapshot();
            const first = mod.exports.testActionPatch();
            out.start = {
                state: started,
                kind: startSnap.kind,
                phase: state.status && state.status.phase,
                active: first && first.active && {
                    clip: first.active.clip, healed: first.active.healed,
                    healFrom: first.active.healFrom, healTo: first.active.healTo,
                    enemyAt: first.active.enemyAt,
                },
                playerHp: pawnHealth.CurrentValue,
                invulnLeftMs: first && first.invulnLeftMs,
                // Before any partner line the single bottom pair must carry the
                // protagonist's own chant (寿来), not the enemy answer.
                subtitle: (() => {
                    const snap = mod.exports.testIntroSnapshot();
                    return { speaker: snap.speaker, caption: snap.caption, shown: snap.shown };
                })(),
            };
            // Past the delay the partner is taken over; with no rigged mesh the
            // co-dance skips, but the timer must still fire.
            for (let i = 0; i < 25; i++) runInterval(playIndex, 1, 33);
            const mid = mod.exports.testActionPatch();
            out.join = {
                state: mod.exports.testState(),
                coDanced: mid && mid.active && mid.active.coDanced,
                skipped: mid && mid.active && mid.active.enemySkipped,
                enemyHp: mate.AttributeSetBase.Health.CurrentValue,
                // The hidden-partner freeze: how many skinned sources had their
                // tick stopped and whether the Wwise stop call ran.
                enemy: mid && mid.enemy && {
                    hidden: mid.enemy.hidden, tickPaused: mid.enemy.tickPaused,
                    ticksLive: mid.enemy.ticksLive, muted: mid.enemy.muted,
                },
            };
            // The echo cycles lines 1→2→3→1 and writes them to the enemy channel.
            const echoes = [];
            for (let i = 0; i < 4; i++) echoes.push(mod.exports.testEnemyEcho());
            const enemyWrites = (state.files || []).filter(item => /play2\.txt$/.test(item.file));
            const playerWrites = (state.files || []).filter(item => /play\.txt$/.test(item.file));
            out.echo = {
                lines: echoes.map(item => item && item.line),
                played: echoes.filter(item => item && item.played).length,
                speaker: echoes.length ? echoes[0] && echoes[0].speaker : '',
                files: enemyWrites.slice(-4).map(item => (item.text.split('\n')[1] || '').split('\\').pop()),
                playerTakes: playerWrites.length - playerWritesBefore,
            };
            // Both sides talk: the protagonist's chained takes and the partner's
            // per-take answers. The partner owns the subtitle while its line plays.
            out.subtitle = {
                speaker: mod.exports.testIntroSnapshot().speaker,
                caption: mod.exports.testIntroSnapshot().caption,
                shown: mod.exports.testIntroSnapshot().shown,
                left: mod.exports.testIntroSnapshot().left,
            };
            // The left column must be latched for the rest of the dance: after the
            // first shared screen, let the partner's line run out and check that
            // the chant is still at the left edge and the bottom block emptied.
            for (let i = 0; i < 140; i++) runInterval(playIndex, 1, 33);
            out.subtitleHold = (() => {
                const snap = mod.exports.testIntroSnapshot();
                return {
                    state: mod.exports.testState(),
                    caption: snap.caption,
                    left: snap.left,
                };
            })();
            let ticks = 0;
            while (ticks < 900 && mod.exports.testState() !== 'idle') {
                runInterval(playIndex, 1, 33);
                ticks++;
            }
            const endEntry = (state.statusHistory || [])
                .filter(item => item && item.phase === 'action-end').pop();
            const end = endEntry && endEntry.showEnd;
            const tail = mod.exports.testActionPatch();
            const allPlayerWrites = (state.files || []).filter(item => /play\.txt$/.test(item.file)).length;
            out.end = {
                state: mod.exports.testState(),
                kind: end && end.kind,
                healPct: end && end.action && end.action.healPct,
                healed: end && end.action && end.action.healed,
                coDanced: end && end.action && end.action.coDanced,
                kill: !!(end && end.kill),
                enemyHp: mate.AttributeSetBase.Health.CurrentValue,
                destroyed: mate.destroyed === true,
                invulnLeftMs: tail && tail.invulnLeftMs,
                playerDamageable: pawn.damageable !== false,
                talk: end && end.action && end.action.talk,
                playerTakes: allPlayerWrites - playerWritesBefore,
                // Every paused tick must be back by the time the show is idle.
                enemyTicks: tail && tail.enemy && tail.enemy.ticksLive,
            };
            // One second of idle must hand the invulnerability back.
            for (let i = 0; i < 35; i++) runInterval(playIndex, 1, 33);
            const after = mod.exports.testActionPatch();
            out.tail = {
                invulnLeftMs: after && after.invulnLeftMs,
                playerDamageable: pawn.damageable !== false,
                enemyHp: mate.AttributeSetBase.Health.CurrentValue,
            };
            // The boss's own line follows 2 s after the dance on the enemy
            // channel; the later ones are rolled every 20 s.
            for (let i = 0; i < 110; i++) runInterval(playIndex, 1, 33);
            const talkMid = mod.exports.testEnemyTalk();
            const talkWrites = (state.files || []).filter(item => /play2\.txt$/.test(item.file));
            out.talk = {
                first: talkMid,
                firstFile: talkWrites.slice(-1).map(item => (item.text.split('\n')[1] || '').split('\\').pop())[0],
                intervalLeftMs: talkMid && talkMid.nextAt ? talkMid.nextAt - clock : null,
            };
            // Force the 20 s roll with a 100% chance: a second random line must
            // start, and the next roll must be another 20 s out.
            const forced = mod.exports.testEnemyTalkForce(1);
            for (let i = 0; i < 120; i++) runInterval(playIndex, 1, 33);
            const talkNext = mod.exports.testEnemyTalk();
            const talkWrites2 = (state.files || []).filter(item => /play2\.txt$/.test(item.file));
            out.talk.second = {
                forced: !!forced,
                snapshot: talkNext,
                file: talkWrites2.slice(-1).map(item => (item.text.split('\n')[1] || '').split('\\').pop())[0],
                intervalLeftMs: talkNext && talkNext.nextAt ? talkNext.nextAt - clock : null,
            };
            // Point-blank L press: the player steps back to the 5 m gap before the
            // copies are pinned. No screen effect is drawn for that step.
            const settled = (() => {
                let guard = 0;
                while (guard < 900 && mod.exports.testState() !== 'idle') {
                    runInterval(playIndex, 1, 33);
                    guard++;
                }
                return mod.exports.testState();
            })();
            const closeMate = makeDummy('BP_Monster_Close', 100, 100, 600);
            const bordersBefore = (state.borders || []).length;
            const movedBefore = state.movedCount || 0;
            const closeStarted = mod.exports.testActionStart(closeMate);
            const at = state.movedTo || null;
            out.close = {
                settled,
                started: closeStarted,
                gap: at ? Math.round(Math.hypot(at[0] - 600, at[1] - 600)) : -1,
                movedCalls: (state.movedCount || 0) - movedBefore,
                widgetsAdded: (state.borders || []).length - bordersBefore,
            };
            // Hidden-source tick freeze: a skinned mock is paused and restored,
            // a component without an anim instance (Niagara) is left ticking.
            const skinned = {
                tick: true,
                GetName: () => 'TestSkinnedSource',
                IsValid: () => true,
                GetAnimInstance: () => null,
                IsComponentTickEnabled() { return skinned.tick; },
                SetComponentTickEnabled(on) { skinned.tick = on !== false; return true; },
            };
            const plain = {
                GetName: () => 'TestNiagaraSource',
                IsValid: () => true,
                IsComponentTickEnabled: () => true,
                SetComponentTickEnabled() { return true; },
            };
            const pausedSkinned = mod.exports.testPauseTicks(skinned);
            const pausedPlain = mod.exports.testPauseTicks(plain);
            const tickOff = skinned.tick === false;
            const restored = mod.exports.testRestoreTicks();
            out.ticks = {
                paused: pausedSkinned.paused,
                live: pausedSkinned.live,
                tickOff,
                plainPaused: pausedPlain.paused,
                restored: restored.restored,
                liveAfter: restored.live,
                tickBack: skinned.tick === true,
            };
            runInterval(playIndex, 1, 33);
            mod.exports.testFinish();
            runInterval(playIndex, 40, 33);
        } catch (error) {
            out.error = String(error && error.stack || error);
        }
        return out;
    })();

    // Intro gate: locked refuses a show, the long-press narration schedules its
    // captions on time and the unlock only lands after the last cue.
    const introTest = (() => {
        const out = {};
        try {
            mod.exports.testUnlock(false);
            out.lockedStart = mod.exports.testActionStart(null);
            const started = mod.exports.testIntroStart();
            out.start = started;
            const introWrites = (state.files || []).filter(item => /play\.txt$/.test(item.file));
            out.file = introWrites.slice(-1).map(item => (item.text.split('\n')[1] || '').split('\\').pop())[0];
            // 1.5 s: first caption, speaker 虚空.
            runInterval(playIndex, 15, 100);
            out.cue1 = mod.exports.testIntroSnapshot();
            // 18.0 s: third cue (魂) is on screen.
            runInterval(playIndex, 165, 100);
            out.cue3 = mod.exports.testIntroSnapshot();
            // Past the last cue: unlocked, caption hidden, intro gone.
            runInterval(playIndex, 360, 100);
            out.end = mod.exports.testIntroSnapshot();
            out.afterUnlock = mod.exports.testActionStart(null);
            runInterval(playIndex, 1, 33);
            mod.exports.testFinish();
            runInterval(playIndex, 40, 33);
        } catch (error) {
            out.error = String(error && error.stack || error);
        }
        return out;
    })();

    // Settings sheet: keyboard only. Each press runs the shipped 33 ms edge
    // pass (down edge, then release) so this exercises the same focus/scroll
    // path the game uses: change rows, open the fold, reach an advanced row,
    // scroll, close.
    const panelTest = (() => {
        const out = {};
        const press = (...names) => {
            for (const name of names) heldKeys.add(name);
            const edge = mod.exports.testPanelEdge();
            for (const name of names) heldKeys.delete(name);
            mod.exports.testPanelEdge();
            return edge;
        };
        const down = count => {
            let last = mod.exports.testPanelEdge();
            for (let i = 0; i < count; i++) last = press('Down');
            return last;
        };
        try {
            out.open = mod.exports.testPanelOpen();
            out.openKind = mod.exports.testPanelEdge();
            out.dilation = state.dilation;
            out.blocked = state.inputBlocked === true;
            out.firstBefore = mod.exports.testPanelEdge().value;
            out.firstRight = press('Right');
            out.firstAfter = out.firstRight.value;
            out.second = down(1);
            out.secondRight = press('Right');
            // Eight more steps: pad row -> 6 rows -> reset action -> fold.
            out.atFold = down(8);
            out.fold = press('Enter');
            out.focusablesAfterFold = out.fold.focusables;
            out.focusablesBeforeFold = out.open.focusables;
            out.advFirst = down(1);
            out.advRight = press('Right');
            // 触发距离 / 敌方延迟 / 动作位移 / Boss 动作位移: the partner keeps
            // half its travel unless the sheet says otherwise.
            out.bossRow = down(4);
            // Six more: 暂停 / 解锁 / 冷却 / 独白 / 闲时台词 -> 回退至 66 天.
            out.daysRow = down(6);
            // Enter must only open the confirm; Esc cancels it without closing
            // the sheet; reopening, picking 确认 and Enter runs the guard path
            // (the harness has no save subsystem, so it must not write).
            out.confirmOpen = press('Enter');
            out.confirmCancel = press('Escape');
            out.confirmReopen = press('Enter');
            out.confirmChoice = press('Right');
            out.confirmRun = press('Enter');
            out.scrollBefore = out.confirmRun.scroll;
            out.page = press('PageDown');
            out.end = press('End');
            out.scrollAfter = mod.exports.testPanelEdge().scroll;
            out.scrollMax = mod.exports.testPanelEdge().scrollMax;
            out.esc = press('Escape');
            out.closed = mod.exports.testPanelEdge();
            out.dilationAfter = state.dilation;
            out.unblocked = state.inputBlocked === false;
        } catch (error) {
            out.error = String(error && error.stack || error);
        }
        return out;
    })();

    // Fixed-66 rollback: the sheet writes an absolute target, so the arithmetic
    // is the whole contract (a failed live read must yield no delta at all).
    const daysResetTest = (() => {
        const out = {};
        try {
            out.below = mod.exports.testDaysReset(60);
            out.exact = mod.exports.testDaysReset(66);
            out.above = mod.exports.testDaysReset(70.4);
            out.missing = mod.exports.testDaysReset(null);
            out.live = mod.exports.testDaysReset();
        } catch (error) {
            out.error = String(error && error.stack || error);
        }
        return out;
    })();

    verdict = {
        error: state.error,
        timerError: state.timerError || null,
        damageCalls: state.damageCalls || 0,
        damageBlocked: state.damageBlocked || 0,
        intervals: intervals.map(item => item.ms),
        copies: state.transformWrites > 0,
        copyCount: (state.components || []).length,
        hatAttach: state.components && state.components[1] ? state.components[1].attachedTo : '',
        hatRel: state.hatRel || null,
        hatRelFirst: state.hatRelFirst || null,
        hatRelCount: state.hatRelCount || 0,
        fade,
        relativeWrites: state.relativeWrites || 0,
        clipYaw: startStatus && startStatus.clipYaw,
        clipYaws: typeof mod.exports.testClipYaws === 'function' ? mod.exports.testClipYaws() : null,
        boneNames: state.boneNames.size,
        boneWritesPerTick: state.boneWrites / Math.max(1, 31 + ticks),
        wroteMore: state.boneWrites > poseOnly,
        movedBones: moved,
        maxMoveCm: +maxMove.toFixed(2),
        lengthDriftCm: +lengthDrift.toFixed(3),
        refPoseErrCm: +refPoseErr.toFixed(3),
        showStart: snapshot ? {
            phase: startStatus.phase,
            state: snapshot.state,
            created: startStatus.created,
            visibleCopies: startStatus.visibleCopies,
            weapons: snapshot.weapons,
            hiddenWeapons: snapshot.hiddenWeapons,
            fadeIn: snapshot.blend && snapshot.blend.in,
        } : null,
        hiddenDuringShow,
        weaponRestored: weaponMesh.visible === true && mesh.visible === true,
        swordRestored: swordActorMesh.visible === true,
        hideDiag: startStatus && startStatus.hide,
        naturalEnd,
        sawEnding,
        endTicks: ticks,
        fadeOut: end && end.fade ? end.fade.out : 0,
        move,
        camera: {
            mode: move && move.mode,
            moved: move && move.moved,
            via: move && move.via,
            copyDriftCm: +(state.copyWorldDrift || 0).toFixed(3),
            movedCalls: state.movedCount || 0,
            pawnAt: state.movedTo || null,
        },
        movedTo: state.movedTo || null,
        attack,
        action: actionTest,
        intro: introTest,
        ranged: rangedTest,
        voice,
        auto,
        status: state.status,
        statusFile: state.statusFile,
        panel: panelTest,
        daysReset: daysResetTest,
        addedWidgets: state.addedWidgets,
    };
    if (mod.exports.stop) mod.exports.stop();
    verdict.cleared = intervals.map(item => !!item.cleared);
} catch (error) {
    verdict = { harnessError: String(error && error.stack || error), state };
}

Date.now = realNow;
console.log(JSON.stringify(verdict, null, 2));

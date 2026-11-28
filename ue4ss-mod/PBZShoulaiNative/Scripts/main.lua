--[[
    PBZShoulaiNative
    Phantom Blade Zero / 影之刃零 - UE4SS native bridge for the 寿来 mod.

    This is the half of the 卡拉彼丘 reference mod that does not need cooked
    Blueprints: a Lua runtime that reads the game's own reflected state.

    It provides:
      * a read-only view of the player DeflectComponent ReceiveFrames map,
        which is the game's own "incoming attack" signal;
      * the native CDO bridge used by the reference mod
        (PBZCharacter_Player:SetForcePerfectDeflectCVar);
      * map-change cleanup so none of it leaks across level transitions.

    The execution takeover is retired: the L key is the only trigger and the
    game's own PerformExecution must run untouched (its death/unlock flow is
    what unlocks teleport points). No UFunction hook is registered here.

    The PuerTS side stays responsible for the dance itself. The two sides
    exchange two small files in Content/Paks/~mods/pbz-shoulai:
      bridge.txt  written by JS: state/gen/armed/kind/target
      native.json written here: incoming frame, deflect cvar, errors
]]

local MOD_NAME = 'PBZShoulaiNative'
local POLL_FRAMES = 6            -- ~100 ms at 60 fps
local LOG_LIMIT_BYTES = 512 * 1024

local NATIVE_PLAYER_CDO_PATH =
    '/Script/ProjectPBZ.Default__PBZCharacter_Player'
local GAMEPLAY_STATICS_PATH = '/Script/Engine.Default__GameplayStatics'

local CONFIG = {
    autoDeflect = false, -- apply GE_PerfectDeflect while a dance is running
    log = true,
}

local State = {
    bridge = { state = '', kind = '', gen = 0, armed = false, target = '', at = 0 },
    incoming = nil,
    frames = 0,
    drops = 0,
    cvar = false,
    cvarErr = '',
    err = '',
    seq = 0,
    ticks = 0,
    pollMs = 0,
    lastPollAt = 0,
    deflect = nil,
    pawn = nil,
    world = nil,
}

local base_dir = nil
local script_dir = nil
do
    local info = debug and debug.getinfo and debug.getinfo(1, 'S') or nil
    local src = info and info.source or ''
    local dir = src:match('^@(.+)[/\\][^/\\]+$')
    if dir then script_dir = dir end
end

local function file_exists(path)
    local handle = io.open(path, 'rb')
    if handle then handle:close(); return true end
    return false
end

local function read_file(path)
    local handle = io.open(path, 'rb')
    if not handle then return nil end
    local data = handle:read('a')
    handle:close()
    return data
end

local function write_file(path, data)
    local handle = io.open(path, 'wb')
    if not handle then return false end
    handle:write(data)
    handle:close()
    return true
end

-- The mod's content folder is <game>/ProjectPBZ/Content/Paks/~mods/pbz-shoulai.
-- UE4SS can sit beside PBZ.exe (platform/steam/ue4ss) or at the game root.
if script_dir then
    local ups = {
        '\\..\\..\\..\\..\\..\\..\\',
        '\\..\\..\\..\\..\\..\\',
        '\\..\\..\\..\\..\\',
    }
    for _, up in ipairs(ups) do
        local root = script_dir .. up
        if file_exists(root .. 'ProjectPBZ\\Binaries\\Win64\\8za_v2.exe') then
            base_dir = root .. 'ProjectPBZ\\Content\\Paks\\~mods\\pbz-shoulai\\'
            break
        end
    end
end

local function log(message)
    if not CONFIG.log then return end
    print(string.format('[%s] %s\n', MOD_NAME, tostring(message)))
    if not base_dir then return end
    local path = base_dir .. 'native_bridge.log'
    local handle = io.open(path, 'ab')
    if not handle then return end
    handle:write(os.date('%Y-%m-%d %H:%M:%S ') .. tostring(message) .. '\n')
    handle:close()
end

local function load_config()
    if not base_dir then return end
    local text = read_file(base_dir .. 'native-config.txt')
    if not text then return end
    for line in text:gmatch('[^\r\n]+') do
        local key, value = line:match('^%s*([%w_]+)%s*=%s*(%S+)')
        if key == 'autoDeflect' then CONFIG.autoDeflect = value == '1' end
        if key == 'log' then CONFIG.log = value ~= '0' end
    end
end

local function json_escape(text)
    return tostring(text or ''):gsub('\\', '\\\\'):gsub('"', '\\"'):gsub('[\r\n\t]', ' ')
end

local function parse_bridge(text)
    local out = {
        state = '', kind = '', gen = 0, armed = false,
        target = '', at = 0, ok = false, fresh = false,
    }
    if not text then return out end
    for line in text:gmatch('[^\r\n]+') do
        local key, value = line:match('^([%w_]+)=(.*)$')
        if key == 'state' then out.state = value
        elseif key == 'kind' then out.kind = value
        elseif key == 'gen' then out.gen = tonumber(value) or 0
        elseif key == 'armed' then out.armed = (value == '1' or value == 'true')
        elseif key == 'target' then out.target = value
        elseif key == 'at' then out.at = tonumber(value) or 0
        elseif key == 'v' then out.ok = (value == '1')
        end
    end
    out.ok = out.ok or out.gen > 0
    if out.at > 0 then
        local age = math.abs(os.time() * 1000 - out.at)
        out.fresh = age <= 10000
    end
    return out
end

local function refresh_bridge()
    if not base_dir then return end
    State.bridge = parse_bridge(read_file(base_dir .. 'bridge.txt'))
end

-- ------------------------------------------------------------------ engine access

local function attempt(fn)
    local ok, value = pcall(fn)
    if ok then return value end
    return nil
end

local function find_player()
    local pc = attempt(function() return FindFirstOf('PlayerController') end)
    if not pc or not pc:IsValid() then return nil, nil, nil end
    local pawn = attempt(function() return pc.Pawn end)
    local world = attempt(function() return pc:GetWorld() end)
    return pc, pawn, world
end

local function same_object(a, b)
    if a == nil or b == nil then return false end
    local aa = attempt(function() return a:GetAddress() end)
    local bb = attempt(function() return b:GetAddress() end)
    return aa ~= nil and aa == bb
end

local function find_deflect(pawn)
    if not pawn or not pawn:IsValid() then return nil end
    local list = attempt(function() return FindAllOf('DeflectComponent') end)
    if not list then return nil end
    for _, component in ipairs(list) do
        if component:IsValid() then
            local owner = attempt(function() return component:GetOwner() end)
            if same_object(owner, pawn) then return component end
        end
    end
    return nil
end

local function game_time(world)
    local gs = attempt(function() return StaticFindObject(GAMEPLAY_STATICS_PATH) end)
    if not gs or not gs:IsValid() or not world then return nil end
    local value = attempt(function() return gs:GetTimeSeconds(world) end)
    if type(value) == 'number' then return value end
    return nil
end

-- ReceiveFrames is the game's own list of armed attacks against this pawn.
-- Entries carry the exact impact time and whether the attack must be dodged.
local function read_incoming(component, now)
    if not component or not now then return nil, 0 end
    local map = attempt(function() return component.ReceiveFrames end)
    if not map then return nil, 0 end
    local best = nil
    local count = 0
    attempt(function()
        map:ForEach(function(key, value)
            local frame = attempt(function() return value:get() end)
            if frame == nil then return end
            local hit = tonumber(attempt(function() return frame.HitGameTime end))
            if hit == nil then return end
            count = count + 1
            local eta = hit - now
            if eta >= -0.08 then
                local item = {
                    eta = eta,
                    isDodge = (attempt(function() return frame.IsDodge end) == true)
                        or (attempt(function() return frame.bIsDodge end) == true),
                    strength = attempt(function() return frame.DeflectStrength.TagName:ToString() end) or '?',
                    handle = tostring(attempt(function() return key:get() end) or key),
                    hit = hit,
                }
                if best == nil or item.eta < best.eta then best = item end
            end
        end)
    end)
    return best, count
end

local function apply_cvar(enabled, reason)
    if State.cvar == enabled and State.cvarErr == '' then return end
    local ok, err = pcall(function()
        local cdo = StaticFindObject(NATIVE_PLAYER_CDO_PATH)
        if not cdo or not cdo:IsValid() then error('PBZCharacter_Player CDO unavailable') end
        cdo:SetForcePerfectDeflectCVar(enabled)
    end)
    if ok then
        State.cvar = enabled
        State.cvarErr = ''
        log(string.format('GE_PerfectDeflect %s (%s)', enabled and 'ON' or 'OFF', tostring(reason)))
    else
        State.cvar = false
        State.cvarErr = tostring(err)
        log('SetForcePerfectDeflectCVar failed: ' .. tostring(err))
    end
end

-- ------------------------------------------------------------------ status + loop

local function write_native()
    if not base_dir then return end
    State.seq = State.seq + 1
    local inc = State.incoming
    local incoming = 'null'
    if inc then
        incoming = string.format(
            '{"eta":%.3f,"isDodge":%s,"strength":"%s","handle":"%s"}',
            inc.eta, tostring(inc.isDodge), json_escape(inc.strength), json_escape(inc.handle))
    end
    local text = string.format(
        '{"ok":true,"seq":%d,"at":%d,"gen":%d,"state":"%s","kind":"%s","dance":%s,'
        .. '"ticks":%d,"pollMs":%.1f,"frames":%d,"incoming":%s,"exec":null,'
        .. '"cvar":%s,"cvarErr":"%s","err":"%s"}\n',
        State.seq, os.time(), State.bridge.gen, json_escape(State.bridge.state),
        json_escape(State.bridge.kind), tostring(State.bridge.state == 'dance'),
        State.ticks, State.pollMs, State.frames, incoming,
        tostring(State.cvar), json_escape(State.cvarErr), json_escape(State.err))
    write_file(base_dir .. 'native.json', text)
end

local function tick()
    State.ticks = State.ticks + 1
    local started = os.clock()
    local ok, err = pcall(function()
        refresh_bridge()
        local pc, pawn, world = find_player()
        if not pawn or not pawn:IsValid() then
            State.deflect = nil
            return
        end
        State.pawn = pawn
        State.world = world
        -- FindAllOf scans the object array; the component does not move, so a
        -- 30-tick (about 3 s) refresh is enough and keeps the loop cheap.
        local component = State.deflect
        if component ~= nil then
            local owner = attempt(function() return component:GetOwner() end)
            if not same_object(owner, pawn) then component = nil end
        end
        if component == nil or State.ticks % 30 == 1 then
            component = find_deflect(pawn)
            State.deflect = component
        end
        local now = game_time(world)
        local incoming, count = read_incoming(component, now)
        State.incoming = incoming
        State.frames = count or 0

        local dancing = State.bridge.state == 'dance'
        if CONFIG.autoDeflect then
            apply_cvar(dancing, dancing and 'dance' or 'idle')
        elseif State.cvar then
            apply_cvar(false, 'config off')
        end

        if component == nil then State.drops = State.drops + 1 end
    end)
    if not ok then
        State.err = tostring(err)
        log('tick error: ' .. tostring(err))
    end
    State.pollMs = (os.clock() - started) * 1000
    if State.ticks % 2 == 0 then write_native() end
end

-- ------------------------------------------------------------------ lifecycle

load_config()

if not base_dir then
    log('content folder not found; native bridge idle')
else
    log('bridge folder ' .. base_dir)
    -- No UFunction hook: the native execution must run untouched so its death
    -- and teleport-unlock flow completes. The L key is the only trigger.
    if type(RegisterLoadMapPostHook) == 'function' then
        RegisterLoadMapPostHook(function()
            State.incoming = nil
            State.deflect = nil
            State.pawn = nil
            State.world = nil
            if State.cvar then apply_cvar(false, 'map change') end
        end)
    end
    if type(RegisterLoadMapPreHook) == 'function' then
        RegisterLoadMapPreHook(function()
            if State.cvar then apply_cvar(false, 'map change pre') end
            State.incoming = nil
        end)
    end
    write_native(nil)
end

local function loop_body()
    local ok, err = pcall(tick)
    if not ok then log('loop error: ' .. tostring(err)) end
end

if type(LoopInGameThreadAfterFrames) == 'function' then
    LoopInGameThreadAfterFrames(POLL_FRAMES, loop_body)
elseif type(LoopAsync) == 'function' then
    LoopAsync(100, loop_body)
else
    log('no loop API available; native bridge inactive')
end

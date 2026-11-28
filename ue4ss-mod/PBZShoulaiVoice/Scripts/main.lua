--[[
    PBZShoulaiVoice
    Phantom Blade Zero / 影之刃零 - UE4SS Lua companion for the 寿来 dance mod.

    The PuerTS mod cannot start processes and the game ships no media player
    plugin, so the voice takes leave the engine: the JS mod writes
    voice/play.txt (token + wav path) and voice/stop.txt (token).

    A PowerShell daemon is started once at game launch and kept warm for the
    whole session. It polls those files and plays the WAV through the OS mixer.
    Starting PowerShell per dance cost a cold CLR load and an antivirus scan
    during gameplay, which dropped the frame rate; the daemon keeps that cost
    on the loading screen.
]]
local MOD_NAME = 'PBZShoulaiVoice'
local BEAT_MS = 5000

local function log(message)
    print(string.format('[%s] %s\n', MOD_NAME, tostring(message)))
end

local script_dir
do
    local info = debug and debug.getinfo and debug.getinfo(1, 'S') or nil
    local src = info and info.source or ''
    local dir = src:match('^@(.+)[/\\][^/\\]+$')
    if dir then script_dir = dir end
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

local function file_exists(path)
    local handle = io.open(path, 'rb')
    if handle then handle:close(); return true end
    return false
end

-- The voice folder is <game>/ProjectPBZ/Content/Paks/~mods/pbz-shoulai/voice.
-- UE4SS can sit beside PBZ.exe (platform/steam/ue4ss) or at the game root.
local voice_dir
do
    local ups = { '\\..\\..\\..\\..\\..\\..\\', '\\..\\..\\..\\..\\', '\\..\\..\\..\\..\\..\\' }
    for _, up in ipairs(ups) do
        if script_dir then
            local root = script_dir .. up
            if file_exists(root .. 'ProjectPBZ\\Binaries\\Win64\\8za_v2.exe') then
                voice_dir = root .. 'ProjectPBZ\\Content\\Paks\\~mods\\pbz-shoulai\\voice\\'
                break
            end
        end
    end
end

local temp_dir = os.getenv('TEMP') or script_dir or '.'
local pid_file = temp_dir .. '\\pbz_shoulai_voice.pid'
local pid_file2 = temp_dir .. '\\pbz_shoulai_voice2.pid'
local beat_file = temp_dir .. '\\pbz_shoulai_voice_beat.txt'
local daemon_script = script_dir and (script_dir .. '\\shoulai_voice_daemon.ps1') or nil

local exec_available = false
if type(os.execute) == 'function' then
    -- Lua 5.4 returns true on success, older builds return exit code 0.
    local code = os.execute('cmd /c exit 0')
    exec_available = (code == true or code == 0)
end

-- Two daemons: channel 1 plays the protagonist (play.txt), channel 2 the enemy
-- (play2.txt). The OS player interrupts itself inside one process, so the taunt
-- needs a second process to overlap the chant.
local function kill_previous(path)
    local data = read_file(path)
    local pid = data and data:match('%d+')
    if pid then
        -- Filter by image name so a recycled PID can never kill another process.
        os.execute('taskkill /F /FI "PID eq ' .. pid .. '" /FI "IMAGENAME eq powershell.exe" >nul 2>&1')
    end
    os.remove(path)
end

local function start_daemon(path, channel)
    if not (voice_dir and daemon_script) then return false end
    if not file_exists(daemon_script) then
        log('daemon script missing: ' .. daemon_script)
        return false
    end
    -- The daemon exits when this heartbeat goes stale, so it cannot outlive the game.
    write_file(beat_file, tostring(os.time()))
    -- A folder ending in "\" makes PowerShell read the closing quote as escaped and
    -- swallow every following argument, so the daemon saw an empty folder and quit.
    local dir_arg = voice_dir:gsub('[/\\]+$', '')
    -- Launch through a VBS with window style 0: PowerShell's -WindowStyle Hidden
    -- still creates its console before hiding it, and that console stayed on
    -- screen for the whole session. wscript is a GUI host, so nothing appears.
    local launcher = script_dir and (script_dir .. '\\shoulai_voice_daemon.vbs') or nil
    local command
    if launcher and file_exists(launcher) then
        command = string.format(
            'wscript.exe //nologo //B "%s" "%s" "%s" "%s" "%d"',
            launcher, dir_arg, path, beat_file, channel)
    else
        command = string.format(
            'start "" powershell -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "%s" -Dir "%s" -PidFile "%s" -BeatFile "%s" -Channel %d',
            daemon_script, dir_arg, path, beat_file, channel)
    end
    local code = os.execute(command)
    local ok = (code == true or code == 0)
    if not ok then log('daemon launch failed: channel ' .. tostring(channel) .. ' ' .. tostring(code)) end
    return ok
end

if not voice_dir then
    log('voice folder not found; is the game layout standard?')
else
    log('voice bridge ' .. voice_dir .. ' exec=' .. tostring(exec_available))
end

local launch_ok = nil
local launch2_ok = nil
if voice_dir and exec_available then
    -- Daemons from a crashed session may still hold the previous pid files.
    kill_previous(pid_file)
    kill_previous(pid_file2)
    launch_ok = start_daemon(pid_file, 1)
    launch2_ok = start_daemon(pid_file2, 2)
end

do
    local stamp = tostring(os.time()) .. ' script_dir=' .. tostring(script_dir)
        .. ' voice_dir=' .. tostring(voice_dir) .. ' exec=' .. tostring(exec_available)
        .. ' daemon=' .. tostring(daemon_script) .. ' launch=' .. tostring(launch_ok)
        .. ' launch2=' .. tostring(launch2_ok)
    -- Lets the JS side and the user check whether this companion came up at all.
    local report = (voice_dir or (script_dir and script_dir .. '\\') or '') .. 'ue4ss.txt'
    write_file(report, stamp .. '\n')
end

-- Keep the daemons alive while the game runs. A file write every 5 s is cheap;
-- all playback polling happens outside the game process.
local last_launch = os.time()
local function beat()
    local ok, err = pcall(function()
        if not voice_dir then return end
        write_file(beat_file, tostring(os.time()))
        -- Only restart after a clean daemon exit (it deletes its pid file).
        if exec_available and os.time() - last_launch >= 20 then
            local restarted = false
            if not file_exists(pid_file) then
                log('daemon 1 missing, restarting')
                start_daemon(pid_file, 1)
                restarted = true
            end
            if not file_exists(pid_file2) then
                log('daemon 2 missing, restarting')
                start_daemon(pid_file2, 2)
                restarted = true
            end
            if restarted then last_launch = os.time() end
        end
    end)
    if not ok then
        log('beat error: ' .. tostring(err))
    end
    return false
end

LoopAsync(BEAT_MS, beat)

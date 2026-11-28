'use strict';
// Inlines the clip bundle into the player template and installs the mod.
const fs = require('fs');
const path = require('path');

const here = __dirname;
// Works both from the original temp work folder (out/ and voice/ beside this
// file) and from the project copy (src/out, mod/pbz-shoulai/voice).
const projectRoot = fs.existsSync(path.join(here, '..', '..', 'src', 'out', 'bundle.json'))
    ? path.resolve(here, '..', '..') : here;
const bundleFile = fs.existsSync(path.join(here, 'out', 'bundle.json'))
    ? path.join(here, 'out', 'bundle.json')
    : path.join(projectRoot, 'src', 'out', 'bundle.json');
const outDir = path.dirname(bundleFile);
const templateFile = path.join(here, 'mod-template.js');
const voiceDir = fs.existsSync(path.join(here, 'voice'))
    ? path.join(here, 'voice')
    : path.join(projectRoot, 'mod', 'pbz-shoulai', 'voice');
const ue4ssSourceRoot = fs.existsSync(path.join(here, 'ue4ss-mod'))
    ? path.join(here, 'ue4ss-mod')
    : path.join(projectRoot, 'ue4ss-mod');
const bundle = JSON.parse(fs.readFileSync(bundleFile, 'utf8'));
const template = fs.readFileSync(templateFile, 'utf8');

// Overwrite in place instead of deleting the destination first: a half-finished
// wipe leaves an empty folder behind, which is how a UE4SS companion silently
// lost its main.lua while the build still printed "installed".
function copyTreeOver(src, dst, label) {
    if (!fs.existsSync(src)) throw new Error(label + ' source missing: ' + src);
    fs.mkdirSync(dst, { recursive: true });
    fs.cpSync(src, dst, { recursive: true, force: true });
}

function requireTreeFile(dir, rel, label) {
    const file = path.join(dir, rel);
    if (!fs.existsSync(file)) {
        throw new Error(label + ' install incomplete (' + rel + ' missing): ' + dir +
            ' — close the game and rebuild');
    }
}

function setIniValue(text, key, value) {
    const line = key + '=' + value;
    const pattern = new RegExp('^\\s*' + key + '\\s*=.*$', 'm');
    if (pattern.test(text)) return text.replace(pattern, line);
    if (/\[Mods\]/i.test(text)) {
        return text.replace(/(\[Mods\][^\[]*)/i, block =>
            block.replace(/\s*$/, '') + '\n' + line + '\n');
    }
    return text.replace(/\s*$/, '') + '\n\n[Mods]\n' + line + '\n';
}

// UE4SS reads mods.txt and (newer builds) mods.json; a disabled entry must be
// flipped back on, not just added.
function setUe4ssMod(text, name) {
    const pattern = new RegExp('^(\\s*' + name + '\\s*:\\s*)(\\S+)', 'm');
    if (pattern.test(text)) return text.replace(pattern, (line, head) => head + '1');
    const marker = text.search(/\n*;\s*Built-in keybinds/);
    const entry = '\n' + name + ' : 1\n';
    return marker >= 0 ? text.slice(0, marker) + entry + '\n' + text.slice(marker) : text + entry;
}

function setJsonMod(file, name) {
    try {
        const mods = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : [];
        if (!Array.isArray(mods)) return;
        const existing = mods.find(mod => mod && mod.mod_name === name);
        if (existing) {
            if (existing.mod_enabled === true) return;
            existing.mod_enabled = true;
        } else {
            mods.push({ mod_name: name, mod_enabled: true });
        }
        fs.writeFileSync(file, JSON.stringify(mods, null, 4) + '\n');
    } catch (error) {
        console.log('mods.json update skipped for ' + name + ':', error.message);
    }
}

// A take can now run ~15 s (439 frames); anything longer is a source video, not
// a dance, and only bloats main.js.
const clips = bundle.clips.filter(item => item.frames <= 460);
const json = JSON.stringify({ schema: bundle.schema, rig: bundle.rig, clips });

// Take lengths drive the runtime chaining, so read them from the WAVs that ship
// beside main.js rather than hard-coding a table by hand.
function wavMs(file) {
    const buf = fs.readFileSync(file);
    let off = 12;
    while (off + 8 <= buf.length) {
        const id = buf.toString('ascii', off, off + 4);
        const size = buf.readUInt32LE(off + 4);
        if (id === 'fmt ') {
            var rate = buf.readUInt32LE(off + 12);
            var channels = buf.readUInt16LE(off + 10);
            var bits = buf.readUInt16LE(off + 22);
        }
        if (id === 'data' && rate) return Math.round(size / (rate * channels * bits / 8) * 1000);
        off += 8 + size + (size & 1);
    }
    return 0;
}
const voiceMs = [0];
const takeFiles = fs.existsSync(voiceDir)
    ? fs.readdirSync(voiceDir)
        .filter(name => /^take\d+\.wav$/i.test(name))
        .sort((a, b) => parseInt(a.slice(4), 10) - parseInt(b.slice(4), 10))
    : [];
for (const name of takeFiles) voiceMs.push(wavMs(path.join(voiceDir, name)));
const voiceTakes = takeFiles.length;
// Context lines are a second, independent pool: one playback channel, so the
// runtime needs their exact lengths to know when the channel frees up.
const lineMs = [0];
for (let i = 1; i <= 20; i++) {
    const file = path.join(voiceDir, 'lines', 'line' + (i < 10 ? '0' + i : String(i)) + '.wav');
    lineMs.push(fs.existsSync(file) ? wavMs(file) : 4000);
}
// Captions come straight from the exported mapping table so the spoken take and
// the on-screen text can never drift apart.
const lineTextFile = path.join(voiceDir, 'lines', 'line-text.json');
let lineText = [''];
try {
    const parsed = JSON.parse(fs.readFileSync(lineTextFile, 'utf8'));
    if (Array.isArray(parsed) && parsed.length > 1) lineText = parsed;
} catch (error) {
    console.log('line text missing ->', lineTextFile, error.message);
}
// Enemy lines live in voice/enemy/<folder>/ and are selected by the target's
// class name. map.json stays data so the timbre assignment can be tuned
// without touching code; a missing map leaves every enemy on the default pack.
const enemyRoot = path.join(voiceDir, 'enemy');
function readLinePack(dir) {
    const files = fs.existsSync(dir)
        ? fs.readdirSync(dir)
            .filter(name => /^line\d+\.wav$/i.test(name))
            .sort((a, b) => parseInt(a.slice(4), 10) - parseInt(b.slice(4), 10))
        : [];
    let captions = [];
    try {
        const parsed = JSON.parse(fs.readFileSync(path.join(dir, 'line-text.json'), 'utf8'));
        if (Array.isArray(parsed)) captions = parsed;
    } catch (error) { }
    const ms = [0], text = [''];
    for (let i = 0; i < files.length; i++) {
        ms.push(wavMs(path.join(dir, files[i])));
        text.push(typeof captions[i + 1] === 'string' ? captions[i + 1] : '');
    }
    return { files, ms, text };
}
const enemyVoicePack = { default: '', defaultDirs: [], nonHuman: [], map: [], labels: {}, names: [], dirs: {} };
if (fs.existsSync(enemyRoot)) {
    for (const name of fs.readdirSync(enemyRoot)) {
        const dir = path.join(enemyRoot, name);
        try { if (!fs.statSync(dir).isDirectory()) continue; } catch (error) { continue; }
        const pack = readLinePack(dir);
        if (pack.files.length) enemyVoicePack.dirs[name] = pack;
    }
    try {
        const names = JSON.parse(fs.readFileSync(path.join(enemyRoot, 'names.json'), 'utf8'));
        if (Array.isArray(names)) {
            // Speaker names come from docs/敌人声线分类.xlsx (中文名) and are
            // matched exactly like the packs: longest class first, so a boss
            // suffix never loses its name to a shorter generic class. The
            // sheet's Boss flag decides whether the name is shown at all.
            enemyVoicePack.names = names
                .map(item => (item && Array.isArray(item.match) && item.name
                    ? { match: item.match.map(String), name: String(item.name),
                        boss: item.boss === true } : null))
                .filter(Boolean);
        }
    } catch (error) {
        console.log('enemy voice names missing ->', enemyRoot, error.message);
    }
    try {
        const cfg = JSON.parse(fs.readFileSync(path.join(enemyRoot, 'map.json'), 'utf8'));
        if (cfg && typeof cfg === 'object') {
            // default may be one folder or a pool; types may carry "dir" (one
            // dedicated timbre) or "dirs" (a pool the instance draws from).
            const defaults = (Array.isArray(cfg.default) ? cfg.default
                : (typeof cfg.default === 'string' ? [cfg.default] : []))
                .map(String).filter(name => enemyVoicePack.dirs[name]);
            if (defaults.length) {
                enemyVoicePack.default = defaults[0];
                enemyVoicePack.defaultDirs = defaults;
            }
            // Beasts have no humanoid rig: the list stays even when the beast
            // pack is empty, because the runtime uses it to skip the co-dance.
            if (Array.isArray(cfg.nonHuman)) {
                enemyVoicePack.nonHuman = cfg.nonHuman.map(String);
            }
            // A label is the short fallback name for a dedicated boss pack when
            // the xlsx name table has no class match.
            if (cfg.labels && typeof cfg.labels === 'object') {
                for (const name of Object.keys(cfg.labels)) {
                    const label = cfg.labels[name];
                    if (enemyVoicePack.dirs[name] && typeof label === 'string' && label) {
                        enemyVoicePack.labels[name] = label;
                    }
                }
            }
            if (Array.isArray(cfg.types)) {
                enemyVoicePack.map = cfg.types
                    .map(item => {
                        if (!item || !Array.isArray(item.match)) return null;
                        const list = Array.isArray(item.dirs) ? item.dirs
                            : (typeof item.dir === 'string' ? [item.dir] : []);
                        const dirs = list.map(String).filter(name => enemyVoicePack.dirs[name]);
                        return dirs.length ? { dirs, match: item.match.map(String) } : null;
                    })
                    .filter(Boolean);
            }
        }
    } catch (error) {
        console.log('enemy voice map missing ->', enemyRoot, error.message);
    }
    if (!enemyVoicePack.default) enemyVoicePack.default = Object.keys(enemyVoicePack.dirs)[0] || '';
    if (!enemyVoicePack.defaultDirs.length && enemyVoicePack.default) {
        enemyVoicePack.defaultDirs = [enemyVoicePack.default];
    }
}
// Intro narration: one WAV plus its timed captions, data-only so the text can
// be re-cut without touching the template. Missing file ships an empty intro
// (the runtime then unlocks nothing until L is long-pressed and shows no cues).
const introJson = path.join(voiceDir, 'intro', 'intro.json');
let intro = { file: '', endMs: 0, lines: [] };
try {
    const parsed = JSON.parse(fs.readFileSync(introJson, 'utf8'));
    if (parsed && typeof parsed === 'object' && Array.isArray(parsed.lines)) {
        intro = {
            file: typeof parsed.file === 'string' ? parsed.file : '',
            endMs: Number(parsed.endMs) || 0,
            lines: parsed.lines
                .filter(item => item && typeof item === 'object')
                .map(item => ({
                    s: Math.max(0, Math.round(Number(item.s) || 0)),
                    e: Math.max(0, Math.round(Number(item.e) || 0)),
                    who: String(item.who || ''),
                    text: String(item.text || ''),
                }))
                .sort((a, b) => a.s - b.s),
        };
        if (!intro.endMs && intro.lines.length) {
            intro.endMs = intro.lines[intro.lines.length - 1].e;
        }
    }
} catch (error) {
    console.log('intro narration missing ->', introJson, error.message);
}
const source = template.split('__VOICE_MS__').join(JSON.stringify(voiceMs))
    .split('__VOICE_TAKES__').join(String(voiceTakes))
    .split('__LINE_MS__').join(JSON.stringify(lineMs))
    .split('__LINE_TEXT__').join(JSON.stringify(lineText))
    .split('__ENEMY_VOICE__').join(JSON.stringify(enemyVoicePack))
    .split('__INTRO__').join(JSON.stringify(intro))
    .split('__BUNDLE__').join(json);
const target = path.join(outDir, 'main.js');
fs.writeFileSync(target, source);
console.log('main.js', Math.round(fs.statSync(target).size / 1024), 'kb',
    'clips', clips.map(c => c.id + ':' + c.frames).join(' '),
    'takes', voiceTakes, 'lines', lineMs.length - 1,
    'intro', intro.lines.length + ' cues',
    'enemyPacks', Object.keys(enemyVoicePack.dirs).join(',') || 'none');

const gameMods = 'C:\\SteamLibrary\\steamapps\\common\\PBZ\\ProjectPBZ\\PBZModLoader\\mods';
const gameDir = path.join(gameMods, 'pbz-shoulai');
fs.mkdirSync(gameDir, { recursive: true });
fs.copyFileSync(target, path.join(gameDir, 'main.js'));

// The settings sheet imports this PNG at runtime (ImportFileAsTexture2D), so it
// has to sit beside main.js in the mod folder.
const panelImage = path.join(projectRoot, 'assets', 'panel', 'panel-bg.png');
if (fs.existsSync(panelImage)) {
    fs.copyFileSync(panelImage, path.join(outDir, 'panel-bg.png'));
    fs.copyFileSync(panelImage, path.join(gameDir, 'panel-bg.png'));
    console.log('panel-bg.png', Math.round(fs.statSync(panelImage).size / 1024), 'kb');
} else {
    console.log('panel background missing ->', panelImage);
}

// PBZ_JS_ONLY=1: refresh only the PuerTS script. UE4SS keeps the voice mod and
// its Mods folder busy while the game runs, and wiping those mid-session left
// the daemon without its scripts, so a hot JS deploy must not touch them.
if (process.env.PBZ_JS_ONLY === '1') {
    console.log('js-only: skipped voice pack and UE4SS install');
    process.exit(0);
}

const gameVoice = 'C:\\SteamLibrary\\steamapps\\common\\PBZ\\ProjectPBZ\\Content\\Paks\\~mods\\pbz-shoulai\\voice';
if (fs.existsSync(voiceDir)) {
    copyTreeOver(voiceDir, gameVoice, 'voice');
    console.log('voice', fs.readdirSync(voiceDir).length, 'entries ->', gameVoice);
}

// The voice leaves the PuerTS VM: a UE4SS Lua companion plays the WAV through
// a hidden PowerShell (see ue4ss-mod/PBZShoulaiVoice). Install it beside the
// PuerTS loader and make sure UE4SS's mod lists enable it.
const ue4ssRoot = 'C:\\SteamLibrary\\steamapps\\common\\PBZ\\platform\\steam\\ue4ss';
const ue4ssSource = path.join(ue4ssSourceRoot, 'PBZShoulaiVoice');
const ue4ssMod = path.join(ue4ssRoot, 'Mods', 'PBZShoulaiVoice');
if (fs.existsSync(ue4ssRoot) && fs.existsSync(ue4ssSource)) {
    copyTreeOver(ue4ssSource, ue4ssMod, 'PBZShoulaiVoice');
    requireTreeFile(ue4ssMod, 'Scripts/main.lua', 'PBZShoulaiVoice');
    const listFile = path.join(ue4ssRoot, 'Mods', 'mods.txt');
    const list = fs.existsSync(listFile) ? fs.readFileSync(listFile, 'utf8') : '';
    const enabledList = setUe4ssMod(list, 'PBZShoulaiVoice');
    if (enabledList !== list) fs.writeFileSync(listFile, enabledList);
    const jsonFile = path.join(ue4ssRoot, 'Mods', 'mods.json');
    setJsonMod(jsonFile, 'PBZShoulaiVoice');
    // UE4SS hooks UObject::ProcessEvent globally, and PuerTS routes every bone
    // write (about 280 per frame while dancing) through ProcessEvent. The hook's
    // per-call bookkeeping dropped the frame rate from 120 to 20, so only the
    // hooks this session needs (EngineTick for LoopAsync, rare lifecycle ones)
    // stay enabled.
    const settingsFile = path.join(ue4ssRoot, 'UE4SS-settings.ini');
    const disabledHooks = [
        'HookUObjectProcessEvent',
        'HookProcessInternal',
        'HookProcessLocalScriptFunction',
        'HookCallFunctionByNameWithArguments',
        'HookProcessConsoleExec',
        'HookUStructLink',
        'HookAActorTick',
        'HookGameViewportClientTick',
    ];
    if (fs.existsSync(settingsFile)) {
        let settings = fs.readFileSync(settingsFile, 'utf8');
        const flipped = [];
        for (const key of disabledHooks) {
            const pattern = new RegExp('^(\\s*' + key + '\\s*=\\s*)(\\S+)', 'm');
            settings = settings.replace(pattern, (line, head, value) => {
                if (value === '0') return line;
                flipped.push(key);
                return head + '0';
            });
        }
        if (flipped.length) {
            fs.writeFileSync(settingsFile, settings);
            console.log('ue4ss hooks off:', flipped.join(', '));
        }
    } else {
        console.log('UE4SS-settings.ini missing ->', settingsFile);
    }
    console.log('ue4ss voice mod installed ->', ue4ssMod);

    // Native bridge: the UE4SS half of the 卡拉彼丘-style architecture. It hooks
    // ExecutionComponent:PerformExecution and reads DeflectComponent frames, then
    // talks to main.js through bridge.txt / native.json.
    const nativeSource = path.join(ue4ssSourceRoot, 'PBZShoulaiNative');
    const nativeMod = path.join(ue4ssRoot, 'Mods', 'PBZShoulaiNative');
    if (fs.existsSync(nativeSource)) {
        copyTreeOver(nativeSource, nativeMod, 'PBZShoulaiNative');
        requireTreeFile(nativeMod, 'Scripts/main.lua', 'PBZShoulaiNative');
        const list2 = fs.existsSync(listFile) ? fs.readFileSync(listFile, 'utf8') : '';
        const enabledList2 = setUe4ssMod(list2, 'PBZShoulaiNative');
        if (enabledList2 !== list2) fs.writeFileSync(listFile, enabledList2);
        setJsonMod(jsonFile, 'PBZShoulaiNative');
        console.log('ue4ss native bridge installed ->', nativeMod);
    }

    // Default config for the bridge; never overwrites an edited file.
    const contentDir = 'C:\\SteamLibrary\\steamapps\\common\\PBZ\\ProjectPBZ\\Content\\Paks\\~mods\\pbz-shoulai';
    const nativeConfig = path.join(contentDir, 'native-config.txt');
    if (!fs.existsSync(nativeConfig)) {
        fs.mkdirSync(contentDir, { recursive: true });
        fs.writeFileSync(nativeConfig,
            '; PBZShoulaiNative\n' +
            '; autoDeflect=1 applies the game\'s GE_PerfectDeflect for the whole dance.\n' +
            'autoDeflect=0\n' +
            'log=1\n');
        console.log('native config ->', nativeConfig);
    }
}

const projectDir = path.join(projectRoot, 'mod', 'pbz-shoulai');
if (fs.existsSync(projectRoot)) {
    fs.mkdirSync(projectDir, { recursive: true });
    fs.copyFileSync(target, path.join(projectDir, 'main.js'));
    if (fs.existsSync(panelImage)) {
        const panelCopy = path.join(projectDir, 'panel-bg.png');
        if (path.resolve(panelImage) !== path.resolve(panelCopy)) fs.copyFileSync(panelImage, panelCopy);
    }
    // When this file already lives in the project, source and destination are
    // the same tree; deleting the destination first would delete the source.
    const copyTree = (src, dst) => {
        if (!fs.existsSync(src) || path.resolve(src) === path.resolve(dst)) return;
        fs.rmSync(dst, { recursive: true, force: true });
        fs.mkdirSync(path.dirname(dst), { recursive: true });
        fs.cpSync(src, dst, { recursive: true });
    };
    copyTree(voiceDir, path.join(projectDir, 'voice'));
    copyTree(ue4ssSource, path.join(projectRoot, 'ue4ss-mod', 'PBZShoulaiVoice'));
    copyTree(path.join(ue4ssSourceRoot, 'PBZShoulaiNative'),
        path.join(projectRoot, 'ue4ss-mod', 'PBZShoulaiNative'));
    // Keep the build scripts with the project so the temp folder is no longer
    // the only copy.
    const toolsProject = path.join(projectRoot, 'src', 'tools');
    fs.mkdirSync(toolsProject, { recursive: true });
    for (const name of ['mod-template.js', 'harness.js', 'build-mod.js']) {
        const src = path.join(here, name);
        const dst = path.join(toolsProject, name);
        if (path.resolve(src) !== path.resolve(dst)) fs.copyFileSync(src, dst);
    }
    console.log('copied to project', projectDir);
}

const ini = [
    '[Loader]',
    'Enabled=1',
    'Version=1',
    '; Total evidence directory budget in MiB (120-4096).',
    'LogDirectoryLimitMiB=2048',
    '; Number of ordinary runs to keep, including this run. 0 disables loader.log.',
    'LogRetentionRuns=10',
    '',
    '; Automatically loads mods/<id>/main.js in ID order on each launch.',
    '; Add an ID below with value 0 to disable it; remove the line or use 1 to enable.',
    '[Mods]',
    'pbz-probe=0',
    'pbz-skelprobe=0',
    'pbz-skelprobe2=0',
    'pbz-skelprobe3=0',
    'pbz-skelprobe4=0',
    'pbz-shoulai=1',
    '',
].join('\n');
const iniFile = path.join(gameMods, '..', 'mods.ini');
const existingIni = fs.existsSync(iniFile) ? fs.readFileSync(iniFile, 'utf8') : ini;
fs.writeFileSync(iniFile, setIniValue(existingIni, 'pbz-shoulai', '1'));
console.log('mods.ini enables pbz-shoulai (other entries kept)');

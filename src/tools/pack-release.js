'use strict';
// Builds the standalone release folder and zip in dist/.
// Layout follows the reference mods: files/ + install/uninstall + readme.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

const VERSION = '1.0.0';
const ROOT = path.resolve(__dirname, '..', '..');
const SRC = path.join(ROOT, 'src', 'release');
const MOD = path.join(ROOT, 'mod', 'pbz-shoulai');
const UE4SS = path.join(ROOT, 'ue4ss-mod');
const DIST = path.join(ROOT, 'dist');
const NAME = '影之刃零-寿来mod-v' + VERSION;
const STAGE = path.join(DIST, NAME);
const ZIP = path.join(DIST, NAME + '.zip');

function fail(message) {
    console.error('\n[pack-release] ' + message + '\n');
    process.exit(1);
}

function hashFile(file, algo) {
    const hash = crypto.createHash(algo);
    const fd = fs.openSync(file, 'r');
    const buffer = Buffer.allocUnsafe(1024 * 1024);
    let read = 0;
    while ((read = fs.readSync(fd, buffer, 0, buffer.length, null)) > 0) {
        hash.update(buffer.subarray(0, read));
    }
    fs.closeSync(fd);
    return hash.digest('hex');
}

function copyTree(src, dst, filter) {
    fs.mkdirSync(dst, { recursive: true });
    for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
        const from = path.join(src, entry.name);
        const to = path.join(dst, entry.name);
        if (filter && !filter(entry.name, from, entry.isDirectory())) continue;
        if (entry.isDirectory()) copyTree(from, to, filter);
        else if (entry.isFile()) fs.copyFileSync(from, to);
    }
}

// Files the running mod leaves in voice/ (play requests, acks, panned copies,
// heartbeat); none of them belong in a release.
const TRANSIENT = /^(play\d*\.txt|stop\d*\.txt|ack\d*\.txt|ue4ss\.txt|native_bridge\.log|beat\d*\.txt|.*\.pid|pan\d*-.*\.wav|bridge\.txt|native\.json)$/i;
const voiceFilter = name => !TRANSIENT.test(name);

function writeText(file, text, options) {
    const bom = options && options.bom ? '\uFEFF' : '';
    const normalized = String(text).replace(/\r?\n/g, '\r\n');
    fs.writeFileSync(file, bom + normalized, 'utf8');
}

function readTemplate(name) {
    return fs.readFileSync(path.join(SRC, name), 'utf8');
}

function fill(text, map) {
    return Object.keys(map).reduce(
        (out, key) => out.split(key).join(String(map[key])), text);
}

function countPacks(dir) {
    let packs = 0;
    let wavs = 0;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const files = fs.readdirSync(path.join(dir, entry.name))
            .filter(name => /^line\d+\.wav$/i.test(name));
        if (files.length) {
            packs++;
            wavs += files.length;
        }
    }
    return { packs, wavs };
}

function dirSize(dir) {
    let total = 0;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const item = path.join(dir, entry.name);
        if (entry.isDirectory()) total += dirSize(item);
        else if (entry.isFile()) total += fs.statSync(item).size;
    }
    return total;
}

const mainSource = path.join(MOD, 'main.js');
const panelSource = path.join(MOD, 'panel-bg.png');
const voiceSource = path.join(MOD, 'voice');
for (const file of [mainSource, panelSource]) {
    if (!fs.existsSync(file)) fail('missing ' + file);
}
if (!fs.existsSync(voiceSource)) fail('missing ' + voiceSource);
for (const mod of ['PBZShoulaiVoice', 'PBZShoulaiNative']) {
    if (!fs.existsSync(path.join(UE4SS, mod, 'Scripts', 'main.lua'))) {
        fail('missing UE4SS mod: ' + mod);
    }
}

// The release must ship the same script that was built and tested.
const mainText = fs.readFileSync(mainSource, 'utf8');
if (!/diag:\s*false/.test(mainText)) fail('main.js still ships diag:true');
if (!/BRIDGE_WRITE_MS\s*=\s*5000/.test(mainText)) fail('main.js bridge heartbeat is not 5 s');
const mainMd5 = hashFile(mainSource, 'md5');
const mainSha = hashFile(mainSource, 'sha256');
const mainSize = fs.statSync(mainSource).size;
const deployed = 'C:\\SteamLibrary\\steamapps\\common\\PBZ\\ProjectPBZ\\PBZModLoader\\mods\\pbz-shoulai\\main.js';
if (fs.existsSync(deployed) && hashFile(deployed, 'md5') !== mainMd5) {
    fail('deployed main.js differs from mod/pbz-shoulai/main.js; rebuild first');
}

const packs = countPacks(path.join(voiceSource, 'enemy'));
const today = new Date();
const date = today.getFullYear() + '-' +
    String(today.getMonth() + 1).padStart(2, '0') + '-' +
    String(today.getDate()).padStart(2, '0');

fs.rmSync(STAGE, { recursive: true, force: true });
fs.rmSync(ZIP, { force: true });
fs.mkdirSync(path.join(STAGE, 'files', 'ProjectPBZ', 'PBZModLoader', 'mods', 'pbz-shoulai'), { recursive: true });
fs.mkdirSync(path.join(STAGE, 'files', 'ProjectPBZ', 'Content', 'Paks', '~mods', 'pbz-shoulai'), { recursive: true });
fs.mkdirSync(path.join(STAGE, 'files', 'platform', 'steam', 'ue4ss', 'Mods'), { recursive: true });

fs.copyFileSync(mainSource, path.join(STAGE, 'files', 'ProjectPBZ', 'PBZModLoader', 'mods', 'pbz-shoulai', 'main.js'));
fs.copyFileSync(panelSource, path.join(STAGE, 'files', 'ProjectPBZ', 'PBZModLoader', 'mods', 'pbz-shoulai', 'panel-bg.png'));

const stageVoice = path.join(STAGE, 'files', 'ProjectPBZ', 'Content', 'Paks', '~mods', 'pbz-shoulai', 'voice');
copyTree(voiceSource, stageVoice, voiceFilter);

const nativeConfig = [
    '; PBZShoulaiNative',
    '; autoDeflect=1 applies the game GE_PerfectDeflect for the whole dance; 0 keeps it off.',
    'autoDeflect=0',
    'log=1',
    ''
].join('\r\n');
fs.writeFileSync(path.join(STAGE, 'files', 'ProjectPBZ', 'Content', 'Paks', '~mods', 'pbz-shoulai', 'native-config.txt'), nativeConfig, 'utf8');

for (const mod of ['PBZShoulaiVoice', 'PBZShoulaiNative']) {
    copyTree(path.join(UE4SS, mod), path.join(STAGE, 'files', 'platform', 'steam', 'ue4ss', 'Mods', mod));
}

const tokens = {
    __VERSION__: VERSION,
    __DATE__: date,
    __MAIN_SIZE__: mainSize.toLocaleString('en-US'),
    __MAIN_MD5__: mainMd5,
    __MAIN_SHA256__: mainSha,
    __PACKS__: packs.packs
};
writeText(path.join(STAGE, 'install.ps1'), fill(readTemplate('install.ps1'), tokens), { bom: true });
writeText(path.join(STAGE, 'uninstall.ps1'), fill(readTemplate('uninstall.ps1'), tokens), { bom: true });
writeText(path.join(STAGE, '安装说明_ReadMe.txt'), fill(readTemplate('安装说明_ReadMe.txt'), tokens), { bom: true });
writeText(path.join(STAGE, '版本信息.txt'), fill(readTemplate('版本信息.txt'), tokens), { bom: true });
writeText(path.join(STAGE, '安装_Install.bat'), readTemplate('安装_Install.bat'));
writeText(path.join(STAGE, '卸载_Uninstall.bat'), readTemplate('卸载_Uninstall.bat'));

const required = [
    'install.ps1',
    'uninstall.ps1',
    '安装说明_ReadMe.txt',
    '版本信息.txt',
    '安装_Install.bat',
    '卸载_Uninstall.bat',
    'files/ProjectPBZ/PBZModLoader/mods/pbz-shoulai/main.js',
    'files/ProjectPBZ/PBZModLoader/mods/pbz-shoulai/panel-bg.png',
    'files/ProjectPBZ/Content/Paks/~mods/pbz-shoulai/native-config.txt',
    'files/ProjectPBZ/Content/Paks/~mods/pbz-shoulai/voice/take01.wav',
    'files/ProjectPBZ/Content/Paks/~mods/pbz-shoulai/voice/intro/intro.wav',
    'files/ProjectPBZ/Content/Paks/~mods/pbz-shoulai/voice/lines/line20.wav',
    'files/platform/steam/ue4ss/Mods/PBZShoulaiVoice/Scripts/main.lua',
    'files/platform/steam/ue4ss/Mods/PBZShoulaiVoice/Scripts/shoulai_voice_daemon.ps1',
    'files/platform/steam/ue4ss/Mods/PBZShoulaiVoice/Scripts/shoulai_voice_daemon.vbs',
    'files/platform/steam/ue4ss/Mods/PBZShoulaiNative/Scripts/main.lua'
];
for (const rel of required) {
    const file = path.join(STAGE, rel.replace(/\//g, path.sep));
    if (!fs.existsSync(file)) fail('staged file missing: ' + rel);
}

const stagedMain = path.join(STAGE, 'files', 'ProjectPBZ', 'PBZModLoader', 'mods', 'pbz-shoulai', 'main.js');
if (hashFile(stagedMain, 'md5') !== mainMd5) fail('staged main.js hash mismatch');

// The sources are UTF-8 without BOM; Windows PowerShell 5.1 only reads the
// Chinese strings correctly from the BOM copies written above, so parse the
// staged files, not the sources.
for (const name of ['install.ps1', 'uninstall.ps1']) {
    const file = path.join(STAGE, name);
    const command = '$t=$null;$e=$null;[void][System.Management.Automation.Language.Parser]::ParseFile(' +
        "'" + file.replace(/'/g, "''") + "',[ref]$t,[ref]$e);" +
        'if($e.Count){$e|ForEach-Object{Write-Output $_.Message};exit 1}';
    const check = spawnSync('powershell', ['-NoProfile', '-Command', command], { encoding: 'utf8' });
    if (check.status !== 0) {
        if (check.stdout) process.stdout.write(check.stdout);
        if (check.stderr) process.stderr.write(check.stderr);
        fail('PowerShell syntax error in ' + name);
    }
}

const stageSize = dirSize(STAGE);
const packScript = path.join(ROOT, 'scripts', 'Pack-Project.ps1');
console.log('staged ' + NAME);
console.log('  main.js ' + mainSize + ' B md5 ' + mainMd5);
console.log('  voice packs ' + packs.packs + ' (' + packs.wavs + ' lines)');
console.log('  stage ' + (stageSize / 1024 / 1024).toFixed(1) + ' MB');
if (process.env.PACK_SKIP_ZIP === '1') {
    console.log('PACK_SKIP_ZIP=1: stage ready, zip skipped');
    process.exit(0);
}
console.log('zipping (this takes a few minutes for the 360+ MB voice set)...');

const zip = spawnSync('powershell', [
    '-NoProfile', '-ExecutionPolicy', 'Bypass',
    '-File', packScript,
    '-SourceDir', STAGE,
    '-Destination', ZIP
], { encoding: 'utf8' });
if (zip.status !== 0) {
    if (zip.stdout) process.stdout.write(zip.stdout);
    if (zip.stderr) process.stderr.write(zip.stderr);
    fail('zip failed with exit code ' + zip.status);
}
if (!fs.existsSync(ZIP)) fail('zip output missing: ' + ZIP);
const zipSize = fs.statSync(ZIP).size;
console.log('zip ' + ZIP);
console.log('  size ' + (zipSize / 1024 / 1024).toFixed(1) + ' MB');
console.log('  sha256 ' + hashFile(ZIP, 'sha256'));
console.log('done');

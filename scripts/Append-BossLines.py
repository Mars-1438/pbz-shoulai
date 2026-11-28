# -*- coding: utf-8 -*-
"""Append a later line batch to a dedicated boss pack (or create a new one).

Input : <src>/<boss>_单句_*.zip  (0001_<text>.wav ...) and <src>/<boss>_映射_*.csv
Output: enemy/<dir>/lineNN.wav + line-text.json. A missing pack is created
        from the whole batch, duplicates kept, so line numbers match the takes.
        An existing pack gets the new takes appended after its last line, so
        they join the post-dance monologue pool (lines 1-3 stay the 寿回 echo).

The deployed packs were normalised by gain only: a plain linear scaling to
-20 dB gated RMS with the same gate Tune-BossPack uses. No trim, no EQ, no
pitch shift, no fade - those would move the take away from the 20 lines it is
appended to. Only the Python standard library is used.
"""
import array
import glob
import io
import json
import math
import os
import re
import sys
import wave
import zipfile

sys.stdout.reconfigure(encoding='utf-8')

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.dirname(HERE)
ENEMY_ROOT = os.path.join(REPO, 'mod', 'pbz-shoulai', 'voice', 'enemy')
DEFAULT_SRC = os.path.join(os.path.dirname(REPO), '寿回-特殊boss', '追加台词')

TARGET_RMS_DB = -20.0
PEAK_CEIL_DB = -1.5

BOSS_DIRS = {
    '叶问': 'yewen',
    '左殇': 'zuoshang',
    '梦差': 'mengcha',
    '毕远掌门': 'biyuan',
    '沐小葵': 'muxiaokui',
    '白赤练': 'chilian',
    '碧海大师': 'bihai',
    '舞狮尊主': 'wushizunzhu',
    '荒行子': 'huangxingzi',
    '长鸿': 'changhong',
    '阿花': 'ahua',
    '雷当': 'leidang',
    '风雪刀客': 'fengxue',
    '红衣女剑客': 'hongyi',
    '大师兄': 'dashixiong',
}


def read_wav_bytes(data):
    with wave.open(io.BytesIO(data), 'rb') as w:
        ch = w.getnchannels()
        if w.getsampwidth() != 2:
            raise ValueError('expected 16-bit pcm')
        rate = w.getframerate()
        raw = w.readframes(w.getnframes())
    arr = array.array('h')
    arr.frombytes(raw)
    if sys.byteorder == 'big':
        arr.byteswap()
    return ch, rate, arr


def write_wav(path, samples, ch, rate):
    out = array.array('h', bytes(2 * len(samples)))
    for i, v in enumerate(samples):
        out[i] = 32767 if v > 32767 else (-32768 if v < -32768 else int(round(v)))
    with wave.open(path, 'wb') as w:
        w.setnchannels(ch)
        w.setsampwidth(2)
        w.setframerate(rate)
        w.writeframes(out.tobytes())


def gated_rms(samples, ch, rate):
    frames = len(samples) // ch
    win = max(1, int(rate * 0.02))
    peak = 0.0
    for v in samples:
        if abs(v) > peak:
            peak = abs(v)
    if peak <= 0:
        return 0.0
    gate = max(peak * 0.03, 3.0)
    acc = 0.0
    used = 0
    i = 0
    while i + win <= frames:
        base = i * ch
        energy = 0.0
        for j in range(win):
            for c in range(ch):
                v = samples[base + j * ch + c]
                energy += v * v
        rms = math.sqrt(energy / (win * ch))
        if rms > gate:
            acc += rms * rms
            used += 1
        i += win
    if not used:
        return 0.0
    return math.sqrt(acc / used)


def normalise(seq, ch, rate):
    samples = array.array('f', (float(v) for v in seq))
    rms = gated_rms(seq, ch, rate)
    target = 32768.0 * (10.0 ** (TARGET_RMS_DB / 20.0))
    gain = target / rms if rms > 0 else 1.0
    gain = max(0.2, min(4.0, gain))
    ceil = 32768.0 * (10.0 ** (PEAK_CEIL_DB / 20.0))
    for j in range(len(samples)):
        v = samples[j] * gain
        if abs(v) > ceil:
            v = ceil * math.tanh(v / ceil)
        samples[j] = v
    return samples, gain


def read_csv(path):
    with open(path, encoding='utf-8-sig') as f:
        rows = [line for line in f.read().splitlines() if line.strip()]
    head = rows[0].split(',')
    i_text = head.index('正文')
    i_dur = [i for i, h in enumerate(head) if h.startswith('时长')][0]
    out = []
    for line in rows[1:]:
        cells = line.split(',')
        out.append((cells[i_text].strip(), float(cells[i_dur])))
    return out


def zip_wavs(path):
    z = zipfile.ZipFile(path)
    names = [n for n in z.namelist() if n.lower().endswith('.wav')]

    def num(n):
        m = re.match(r'(\d+)', os.path.basename(n))
        return int(m.group(1)) if m else 0

    names.sort(key=num)
    return z, names


def main():
    src = sys.argv[1] if len(sys.argv) > 1 else DEFAULT_SRC
    total = 0
    for boss, dirname in BOSS_DIRS.items():
        zips = glob.glob(os.path.join(src, boss + '_单句_*.zip'))
        csvs = glob.glob(os.path.join(src, boss + '_映射_*.csv'))
        if len(zips) != 1 or len(csvs) != 1:
            sys.exit('%s: expected one zip and one csv, got %d/%d' % (boss, len(zips), len(csvs)))
        rows = read_csv(csvs[0])
        z, names = zip_wavs(zips[0])
        if len(names) != len(rows):
            sys.exit('%s: %d wav vs %d csv rows' % (boss, len(names), len(rows)))
        pack = os.path.join(ENEMY_ROOT, dirname)
        text_path = os.path.join(pack, 'line-text.json')
        is_new = not os.path.exists(text_path)
        if is_new:
            # A fresh batch is the whole pack: rows 1-3 are the echo, so
            # duplicate captions must stay to keep line numbers aligned.
            os.makedirs(pack, exist_ok=True)
            texts = [None]
            known = set()
            have = 0
        else:
            with open(text_path, encoding='utf-8') as f:
                texts = json.load(f)
            have = len(texts) - 1
            known = set(t for t in texts if t)
        start = have + 1
        added = 0
        for i, (text, want) in enumerate(rows):
            ch, rate, raw = read_wav_bytes(z.read(names[i]))
            got = len(raw) / ch / rate
            if abs(got - want) > 0.06:
                sys.exit('%s #%d: %.2fs vs csv %.2fs' % (boss, i + 1, got, want))
            if not is_new and text in known:
                continue
            samples, gain = normalise(raw, ch, rate)
            n = start + added
            write_wav(os.path.join(pack, 'line%02d.wav' % n), samples, ch, rate)
            texts.append(text)
            known.add(text)
            added += 1
            print('%-6s line%02d  %-28s %.2fs  gain %.2f' % (dirname, n, text[:26], got, gain))
        if is_new or added:
            tmp = text_path + '.tmp'
            with open(tmp, 'w', encoding='utf-8') as f:
                json.dump(texts, f, ensure_ascii=False, indent=2)
                f.write('\n')
            os.replace(tmp, text_path)
        print('%-10s %s: %d -> %d lines (+%d)' % (boss, dirname, have, len(texts) - 1, added))
        total += added
    print('appended %d lines' % total)


if __name__ == '__main__':
    main()

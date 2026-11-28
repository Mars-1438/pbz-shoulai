# -*- coding: utf-8 -*-
"""Tune a dedicated boss voice pack: lower the pitch, warm the tone, normalise.

Input : a zip or folder of 0001_<text>.wav (or any sorted *.wav)
Output: <out>/lineNN.wav + line-text.json (44.1 kHz 16-bit stereo)

Pitch is moved by resampling, so formants drop together with F0 (the "big
body" effect); the line also gets 1/p longer, which reads as a heavier,
slower delivery. Tone: low-shelf warmth, a small 3 kHz cut and a 6.5 kHz
shelf cut. Levels follow the other packs (-20 dB gated RMS, -1.5 dB ceiling).

Only the Python standard library is used.
"""
import argparse
import array
import io
import json
import math
import os
import re
import sys
import wave
import zipfile

sys.stdout.reconfigure(encoding='utf-8')

OUT_RATE = 44100
TARGET_RMS_DB = -20.0
PEAK_CEIL_DB = -1.5


def read_wav_bytes(data):
    with wave.open(io.BytesIO(data), 'rb') as w:
        ch = w.getnchannels()
        width = w.getsampwidth()
        rate = w.getframerate()
        raw = w.readframes(w.getnframes())
    if width != 2:
        raise ValueError('expected 16-bit pcm, got %d bit' % (width * 8))
    arr = array.array('h')
    arr.frombytes(raw)
    if sys.byteorder == 'big':
        arr.byteswap()
    return ch, rate, arr


def trim(seq, ch, rate):
    frames = len(seq) // ch
    peak = 0
    for v in seq:
        if abs(v) > peak:
            peak = abs(v)
    if peak <= 0:
        return seq
    floor = peak * 0.015
    loud = [False] * frames
    for i in range(frames):
        base = i * ch
        for c in range(ch):
            if abs(seq[base + c]) >= floor:
                loud[i] = True
                break
    head = 0
    while head < frames and not loud[head]:
        head += 1
    tail = frames - 1
    while tail > head and not loud[tail]:
        tail -= 1
    if head >= tail:
        return seq
    head = max(0, head - int(rate * 0.03))
    tail = min(frames, tail + int(rate * 0.08))
    return array.array('h', seq[head * ch:tail * ch])


def to_float(seq):
    return array.array('f', (float(v) for v in seq))


def shelf_low(w0, gain_db, q):
    a = 10 ** (gain_db / 40.0)
    alpha = math.sin(w0) / (2 * q)
    cw = math.cos(w0)
    k = 2 * math.sqrt(a) * alpha
    b0 = a * ((a + 1) - (a - 1) * cw + k)
    b1 = 2 * a * ((a - 1) - (a + 1) * cw)
    b2 = a * ((a + 1) - (a - 1) * cw - k)
    a0 = (a + 1) + (a - 1) * cw + k
    a1 = -2 * ((a - 1) + (a + 1) * cw)
    a2 = (a + 1) + (a - 1) * cw - k
    return b0 / a0, b1 / a0, b2 / a0, a1 / a0, a2 / a0


def shelf_high(w0, gain_db, q):
    a = 10 ** (gain_db / 40.0)
    alpha = math.sin(w0) / (2 * q)
    cw = math.cos(w0)
    k = 2 * math.sqrt(a) * alpha
    b0 = a * ((a + 1) + (a - 1) * cw + k)
    b1 = -2 * a * ((a - 1) + (a + 1) * cw)
    b2 = a * ((a + 1) + (a - 1) * cw - k)
    a0 = (a + 1) - (a - 1) * cw + k
    a1 = 2 * ((a - 1) - (a + 1) * cw)
    a2 = (a + 1) - (a - 1) * cw - k
    return b0 / a0, b1 / a0, b2 / a0, a1 / a0, a2 / a0


def peak_eq(w0, gain_db, q):
    a = 10 ** (gain_db / 40.0)
    alpha = math.sin(w0) / (2 * q)
    cw = math.cos(w0)
    b0 = 1 + alpha * a
    b1 = -2 * cw
    b2 = 1 - alpha * a
    a0 = 1 + alpha / a
    a1 = -2 * cw
    a2 = 1 - alpha / a
    return b0 / a0, b1 / a0, b2 / a0, a1 / a0, a2 / a0


def apply_eq(samples, ch, rate, low, mid, high):
    stages = []
    if low[0]:
        stages.append(shelf_low(2 * math.pi * low[1] / rate, low[0], low[2]))
    if mid[0]:
        stages.append(peak_eq(2 * math.pi * mid[1] / rate, mid[0], mid[2]))
    if high[0]:
        stages.append(shelf_high(2 * math.pi * high[1] / rate, high[0], high[2]))
    if not stages:
        return samples
    n = len(samples) // ch
    for (b0, b1, b2, a1, a2) in stages:
        out = array.array('f', bytes(4 * len(samples)))
        x1 = [0.0] * ch
        x2 = [0.0] * ch
        y1 = [0.0] * ch
        y2 = [0.0] * ch
        for i in range(n):
            base = i * ch
            for c in range(ch):
                x = samples[base + c]
                y = b0 * x + b1 * x1[c] + b2 * x2[c] - a1 * y1[c] - a2 * y2[c]
                x2[c] = x1[c]
                x1[c] = x
                y2[c] = y1[c]
                y1[c] = y
                out[base + c] = y
        samples = out
    return samples


def resample(samples, ch, factor):
    """Linear-interpolation resample; factor > 1 = longer and lower."""
    frames = len(samples) // ch
    n_out = int(frames * factor)
    out = array.array('f', bytes(4 * n_out * ch))
    for i in range(n_out):
        pos = i / factor
        i0 = int(pos)
        if i0 > frames - 1:
            i0 = frames - 1
        i1 = min(i0 + 1, frames - 1)
        fr = pos - i0
        base0 = i0 * ch
        base1 = i1 * ch
        base = i * ch
        for c in range(ch):
            a = samples[base0 + c]
            out[base + c] = a + (samples[base1 + c] - a) * fr
    return out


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


def fade_edges(samples, ch, rate, ms_in=0.005, ms_out=0.012):
    frames = len(samples) // ch
    a = min(frames, int(rate * ms_in / 1000.0))
    b = min(frames, int(rate * ms_out / 1000.0))
    for i in range(a):
        g = i / a
        for c in range(ch):
            samples[i * ch + c] *= g
    for i in range(b):
        g = i / b
        idx = (frames - 1 - i) * ch
        for c in range(ch):
            samples[idx + c] *= g
    return samples


def write_wav(path, samples, ch, rate):
    out = array.array('h', bytes(2 * len(samples)))
    for i, v in enumerate(samples):
        out[i] = 32767 if v > 32767 else (-32768 if v < -32768 else int(round(v)))
    with wave.open(path, 'wb') as w:
        w.setnchannels(ch)
        w.setsampwidth(2)
        w.setframerate(rate)
        w.writeframes(out.tobytes())


def collect(zip_path, src_dir):
    items = []
    if zip_path:
        z = zipfile.ZipFile(zip_path)
        for name in z.namelist():
            if name.lower().endswith('.wav'):
                items.append((name, z.read(name)))
    else:
        for name in sorted(os.listdir(src_dir)):
            if name.lower().endswith('.wav'):
                with open(os.path.join(src_dir, name), 'rb') as f:
                    items.append((name, f.read()))
    items.sort(key=lambda item: item[0])
    return items


def text_of(name):
    base = os.path.splitext(os.path.basename(name))[0]
    m = re.match(r'^\d+[_\-](.+)$', base)
    return (m.group(1) if m else '').strip()


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--zip')
    ap.add_argument('--src')
    ap.add_argument('--out', required=True)
    ap.add_argument('--semitones', type=float, default=-2.0)
    ap.add_argument('--low', default='3.0,170,0.7', help='dB,freqHz,Q')
    ap.add_argument('--mid', default='-1.5,3000,1.0', help='dB,freqHz,Q')
    ap.add_argument('--high', default='-2.0,6500,0.7', help='dB,freqHz,Q')
    ap.add_argument('--rms', type=float, default=TARGET_RMS_DB)
    ap.add_argument('--mirror', help='copy the processed pack here as well')
    args = ap.parse_args()

    def band(spec):
        parts = [float(x) for x in spec.split(',')]
        return (parts[0], parts[1], parts[2])

    pitch = 2 ** (args.semitones / 12.0)
    factor = 1.0 / pitch
    low, mid, high = band(args.low), band(args.mid), band(args.high)
    items = collect(args.zip, args.src)
    if not items:
        sys.exit('no wav files found')
    os.makedirs(args.out, exist_ok=True)

    texts = [None]
    for i, (name, data) in enumerate(items):
        ch, rate, raw = read_wav_bytes(data)
        if rate != OUT_RATE:
            print('! %s is %d Hz, expected %d' % (name, rate, OUT_RATE))
        raw = trim(raw, ch, OUT_RATE)
        samples = to_float(raw)
        dur_in = len(raw) / ch / OUT_RATE
        samples = apply_eq(samples, ch, OUT_RATE, low, mid, high)
        samples = resample(samples, ch, factor)
        rms = gated_rms(samples, ch, OUT_RATE)
        target = 32768.0 * (10.0 ** (args.rms / 20.0))
        gain = target / rms if rms > 0 else 1.0
        gain = max(0.2, min(4.0, gain))
        ceil = 32768.0 * (10.0 ** (PEAK_CEIL_DB / 20.0))
        peak = 0.0
        for j in range(len(samples)):
            v = samples[j] * gain
            if abs(v) > ceil:
                v = ceil * math.tanh(v / ceil)
            samples[j] = v
            if abs(v) > peak:
                peak = abs(v)
        samples = fade_edges(samples, ch, OUT_RATE)
        dst = os.path.join(args.out, 'line%02d.wav' % (i + 1))
        write_wav(dst, samples, ch, OUT_RATE)
        texts.append(text_of(name))
        print('%02d %-24s %.2fs -> %.2fs  gain %.2f  peak %.1f dBFS  %s'
              % (i + 1, text_of(name)[:22], dur_in, len(samples) / ch / OUT_RATE,
                 gain, 20 * math.log10(peak / 32768.0), os.path.basename(dst)))

    with open(os.path.join(args.out, 'line-text.json'), 'w', encoding='utf-8') as f:
        json.dump(texts, f, ensure_ascii=False, indent=2)
        f.write('\n')
    print('pitch %.3f (%+.2f st), %d lines -> %s' % (pitch, args.semitones, len(items), args.out))

    if args.mirror:
        os.makedirs(args.mirror, exist_ok=True)
        for name in os.listdir(args.out):
            src = os.path.join(args.out, name)
            if os.path.isfile(src):
                with open(src, 'rb') as f:
                    data = f.read()
                with open(os.path.join(args.mirror, name), 'wb') as f:
                    f.write(data)
        print('mirrored ->', args.mirror)


if __name__ == '__main__':
    main()

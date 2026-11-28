<#
    PBZShoulaiVoice audio daemon.
    Started once at game launch by main.lua and kept warm for the whole session.
    Polling play.txt/stop.txt here (instead of spawning PowerShell per dance)
    keeps process creation and CLR startup out of the gameplay frames.

    Writes %TEMP%\pbz_shoulai_voice_daemon.log so a silent failure is impossible.
#>
param(
    [string]$Dir,
    [string]$PidFile,
    [string]$BeatFile,
    [int]$Channel = 1
)

# Two daemons run at once: channel 1 is the protagonist's chant (play.txt),
# channel 2 the enemy's taunt (play2.txt). SoundPlayer interrupts itself inside
# one process, so true simultaneous playback needs a second process, and every
# shared resource below is suffixed per channel.
$suffix = if ($Channel -gt 1) { [string]$Channel } else { '' }
$logFile = Join-Path $env:TEMP ('pbz_shoulai_voice_daemon' + $suffix + '.log')
try { Remove-Item -LiteralPath $logFile -ErrorAction SilentlyContinue } catch { }

function Write-Log([string]$text) {
    try {
        [IO.File]::AppendAllText($logFile, ('{0:HH:mm:ss.fff} [{1}] {2}' -f (Get-Date), $PID, $text) + "`r`n")
    } catch { }
}

function Find-VoiceDir([string]$value) {
    if (-not [string]::IsNullOrWhiteSpace($value)) { return $value.Trim().TrimEnd('\') }
    # Launched in place, so the game root is a fixed number of levels above Scripts.
    $probe = $PSScriptRoot
    for ($i = 0; $i -lt 7 -and $probe; $i++) {
        if (Test-Path -LiteralPath (Join-Path $probe 'ProjectPBZ\Binaries\Win64\8za_v2.exe')) {
            return (Join-Path $probe 'ProjectPBZ\Content\Paks\~mods\pbz-shoulai\voice').TrimEnd('\')
        }
        $parent = Split-Path -Parent $probe
        if (-not $parent -or $parent -eq $probe) { break }
        $probe = $parent
    }
    return $null
}

$ErrorActionPreference = 'Stop'

Write-Log ("start channel={0} Dir='{1}' PidFile='{2}' BeatFile='{3}' script='{4}'" -f $Channel, $Dir, $PidFile, $BeatFile, $PSScriptRoot)

$dirPath = Find-VoiceDir $Dir
if (-not $dirPath) {
    Write-Log 'no voice directory: argument empty and game layout not found'
    exit 2
}
$dirPath = $dirPath.TrimEnd('\') + '\'
if (-not [IO.Directory]::Exists($dirPath)) {
    Write-Log ('missing voice directory: ' + $dirPath)
    exit 3
}
if ([string]::IsNullOrWhiteSpace($PidFile)) { $PidFile = Join-Path $env:TEMP ('pbz_shoulai_voice' + $suffix + '.pid') }
if ([string]::IsNullOrWhiteSpace($BeatFile)) { $BeatFile = Join-Path $env:TEMP ('pbz_shoulai_voice_beat' + $suffix + '.txt') }

$mutex = $null
try {
    $mutex = New-Object System.Threading.Mutex($false, ('Global\PBZShoulaiVoice' + $suffix))
    if (-not $mutex.WaitOne(0)) {
        Write-Log 'another daemon already owns the mutex; exiting'
        exit 0
    }
} catch {
    # An abandoned mutex (previous daemon killed) is still acquired and usable.
    Write-Log ('mutex: ' + $_.Exception.Message)
}

# Never compete with the game: the daemon only polls tiny files and mixes audio.
try { (Get-Process -Id $PID).PriorityClass = [System.Diagnostics.ProcessPriorityClass]::BelowNormal } catch { }

try { [IO.File]::WriteAllText($PidFile, [string]$PID) } catch { Write-Log ('pid file: ' + $_.Exception.Message) }

$started = Get-Date
$lastCheck = $started
$script:sound = $null
# A finished line must not collide with the next one's first syllable: the next
# play request waits until this moment (previous WAV end + this silence). One
# second is the spacing the mod's own player/enemy lines use; both channels run
# their own daemon process, so each enforces it independently.
$GapMs = 1000
$script:soundEndsAt = $null
# A panned/attenuated copy of the requested WAV; removed when playback stops.
$script:tempWav = $null

# SoundPlayer exposes no length, so read the PCM byte rate and the data chunk
# size out of the RIFF header. Unreadable headers return 0: the caller then only
# keeps the silence gap.
function Get-WavDurationMs([string]$path) {
    $stream = $null
    try {
        $stream = [IO.File]::OpenRead($path)
        $reader = New-Object System.IO.BinaryReader($stream)
        $riff = [Text.Encoding]::ASCII.GetString($reader.ReadBytes(12))
        if ($riff.Length -lt 12 -or $riff.Substring(0, 4) -ne 'RIFF' -or $riff.Substring(8, 4) -ne 'WAVE') {
            return 0
        }
        $rate = 0; $channels = 0; $bits = 0; $bytes = 0
        while ($stream.Position + 8 -le $stream.Length) {
            $id = [Text.Encoding]::ASCII.GetString($reader.ReadBytes(4))
            $size = [int64]$reader.ReadUInt32()
            $body = $stream.Position
            if ($id -eq 'fmt ') {
                $null = $reader.ReadUInt16()          # audio format
                $channels = [int]$reader.ReadUInt16()
                $rate = [int]$reader.ReadUInt32()
                $null = $reader.ReadUInt32()          # byte rate
                $null = $reader.ReadUInt16()          # block align
                $bits = [int]$reader.ReadUInt16()
            } elseif ($id -eq 'data') {
                $bytes = [Math]::Min($size, $stream.Length - $body)
                if ($rate -gt 0 -and $channels -gt 0 -and $bits -gt 0) { break }
            }
            $stream.Position = $body + $size + ($size % 2)
        }
        $byteRate = [double]$rate * $channels * ($bits / 8)
        if ($byteRate -le 0 -or $bytes -le 0) { return 0 }
        return [int][Math]::Round($bytes / $byteRate * 1000)
    } catch {
        Write-Log ('wav header failed: ' + $_.Exception.Message)
        return 0
    } finally {
        if ($stream) { $stream.Dispose() }
    }
}

function Read-Line([string]$path, [int]$index) {
    if (-not [IO.File]::Exists($path)) { return $null }
    try {
        $lines = [IO.File]::ReadAllText($path).Split("`n")
        if ($lines.Length -gt $index) { return $lines[$index].Trim() }
    } catch { }
    return $null
}

function Stop-Sound {
    if ($script:sound) {
        try { $script:sound.Stop() } catch { }
        try { $script:sound.Dispose() } catch { }
        $script:sound = $null
    }
    if ($script:tempWav) {
        try { Remove-Item -LiteralPath $script:tempWav -Force -ErrorAction SilentlyContinue } catch { }
        $script:tempWav = $null
    }
    # A deliberate stop means silence from now on; only a natural end reserves
    # the gap before the next request is allowed to start.
    $script:soundEndsAt = $null
}

function Write-Ack([string]$text) {
    try { [IO.File]::WriteAllText((Join-Path $dirPath ('ack' + $suffix + '.txt')), $text + "`n") } catch { }
}

# SoundPlayer has no balance or volume API, so a request that carries pan/gain
# gets a temporary stereo WAV with those baked in. C# keeps the per-sample loop
# out of the PowerShell interpreter, where a 4 s line would take seconds.
$pannerReady = $false
try {
    Add-Type -TypeDefinition @'
using System;
using System.IO;
using System.Text;

public static class PbzVoicePcm {
    public static bool PanWav(string src, string dst, double pan, double gain) {
        byte[] b = File.ReadAllBytes(src);
        if (b.Length < 44) return false;
        int channels = 0, bits = 0, dataOff = -1, dataLen = 0;
        uint rate = 0;
        bool pcm = false;
        int pos = 12;
        while (pos + 8 <= b.Length) {
            string id = Encoding.ASCII.GetString(b, pos, 4);
            uint size = BitConverter.ToUInt32(b, pos + 4);
            int body = pos + 8;
            if (id == "fmt ") {
                pcm = BitConverter.ToUInt16(b, body) == 1;
                channels = BitConverter.ToUInt16(b, body + 2);
                rate = BitConverter.ToUInt32(b, body + 4);
                bits = BitConverter.ToUInt16(b, body + 14);
            } else if (id == "data") {
                dataOff = body;
                dataLen = (int)Math.Min((long)size, b.Length - body);
                break;
            }
            pos = body + (int)size + ((int)size & 1);
        }
        if (!pcm || channels < 1 || channels > 2 || bits != 16 || dataOff < 0) return false;
        double gl = gain * (1.0 - Math.Max(0.0, pan));
        double gr = gain * (1.0 + Math.Min(0.0, pan));
        int frames = dataLen / (2 * channels);
        byte[] d = new byte[frames * 4];
        int j = 0;
        for (int i = 0; i < frames; i++) {
            int off = dataOff + i * 2 * channels;
            int l, r;
            if (channels == 1) {
                int s = BitConverter.ToInt16(b, off);
                l = (int)Math.Round(s * gl);
                r = (int)Math.Round(s * gr);
            } else {
                l = (int)Math.Round(BitConverter.ToInt16(b, off) * gl);
                r = (int)Math.Round(BitConverter.ToInt16(b, off + 2) * gr);
            }
            if (l > 32767) l = 32767; else if (l < -32768) l = -32768;
            if (r > 32767) r = 32767; else if (r < -32768) r = -32768;
            d[j++] = (byte)(l & 0xFF); d[j++] = (byte)((l >> 8) & 0xFF);
            d[j++] = (byte)(r & 0xFF); d[j++] = (byte)((r >> 8) & 0xFF);
        }
        using (FileStream fs = File.Create(dst)) {
            byte[] h = new byte[44];
            Encoding.ASCII.GetBytes("RIFF").CopyTo(h, 0);
            Array.Copy(BitConverter.GetBytes((uint)(36 + d.Length)), 0, h, 4, 4);
            Encoding.ASCII.GetBytes("WAVEfmt ").CopyTo(h, 8);
            Array.Copy(BitConverter.GetBytes((uint)16), 0, h, 16, 4);
            Array.Copy(BitConverter.GetBytes((ushort)1), 0, h, 20, 2);
            Array.Copy(BitConverter.GetBytes((ushort)2), 0, h, 22, 2);
            Array.Copy(BitConverter.GetBytes(rate), 0, h, 24, 4);
            Array.Copy(BitConverter.GetBytes(rate * 4), 0, h, 28, 4);
            Array.Copy(BitConverter.GetBytes((ushort)4), 0, h, 32, 2);
            Array.Copy(BitConverter.GetBytes((ushort)16), 0, h, 34, 2);
            Encoding.ASCII.GetBytes("data").CopyTo(h, 36);
            Array.Copy(BitConverter.GetBytes((uint)d.Length), 0, h, 40, 4);
            fs.Write(h, 0, h.Length);
            fs.Write(d, 0, d.Length);
        }
        return true;
    }
}
'@
    $pannerReady = $true
} catch {
    Write-Log ('panner unavailable: ' + $_.Exception.Message)
}

try {
    Get-ChildItem -LiteralPath $dirPath -Filter ('pan' + $suffix + '-*.wav') -ErrorAction SilentlyContinue |
        Remove-Item -Force -ErrorAction SilentlyContinue
} catch { }

$playFile = Join-Path $dirPath ('play' + $suffix + '.txt')
$stopFile = Join-Path $dirPath ('stop' + $suffix + '.txt')
$lastPlay = Read-Line $playFile 0
$lastStop = Read-Line $stopFile 0
Write-Log ('watching ' + $dirPath + ' (lastPlay=' + $lastPlay + ')')

try {
    while ($true) {
        $token = Read-Line $playFile 0
        if ($token -and $token -ne $lastPlay) {
            $lastPlay = $token
            $path = Read-Line $playFile 1
            # Hold the new take until the previous one has finished plus the
            # configured silence, so two lines never run their syllables together.
            # A fifth line "now" marks a priority request (the partner answering
            # the protagonist's take): it interrupts the current line instead of
            # queueing behind it.
            $mode = Read-Line $playFile 4
            if ($script:soundEndsAt -and $mode -ne 'now') {
                $waitMs = [int][Math]::Ceiling(($script:soundEndsAt - (Get-Date)).TotalMilliseconds)
                if ($waitMs -gt 0) {
                    Write-Log ('gap ' + $waitMs + 'ms before ' + $token)
                    Start-Sleep -Milliseconds $waitMs
                }
            }
            Stop-Sound
            # Lines 2/3 are optional: older requests stop at the path, which
            # keeps the default center pan and full gain.
            $pan = 0.0
            $gain = 1.0
            $panText = Read-Line $playFile 2
            $gainText = Read-Line $playFile 3
            $tmp = 0.0
            if ($panText -and [double]::TryParse($panText, [ref]$tmp)) { $pan = $tmp }
            $tmp = 0.0
            if ($gainText -and [double]::TryParse($gainText, [ref]$tmp)) { $gain = $tmp }
            $pan = [Math]::Max(-1.0, [Math]::Min(1.0, $pan))
            $gain = [Math]::Max(0.0, [Math]::Min(1.0, $gain))
            $playPath = $path
            if ($path -and $pannerReady -and [IO.File]::Exists($path) -and
                ([Math]::Abs($pan) -gt 0.005 -or $gain -lt 0.995)) {
                $safe = $token -replace '[^A-Za-z0-9_-]', '_'
                $panned = Join-Path $dirPath (('pan' + $suffix + '-') + $safe + '.wav')
                # A missing or corrupt WAV must not escape this loop: the catch
                # below sits outside the poll, so one bad request would end the
                # daemon for the rest of the session.
                try {
                    if ([PbzVoicePcm]::PanWav($path, $panned, $pan, $gain)) {
                        $playPath = $panned
                        $script:tempWav = $panned
                    } else {
                        Write-Log ('pan skipped: unsupported wav ' + $path)
                    }
                } catch {
                    Write-Log ('pan failed: ' + $_.Exception.Message)
                }
            }
            $played = $false
            if ($playPath -and [IO.File]::Exists($playPath)) {
                try {
                    $player = New-Object System.Media.SoundPlayer
                    $player.SoundLocation = $playPath
                    $player.Load()
                    $player.Play()
                    $script:sound = $player
                    $takeMs = Get-WavDurationMs $path
                    $script:soundEndsAt = (Get-Date).AddMilliseconds($takeMs + $GapMs)
                    Write-Log ('length ' + $takeMs + 'ms')
                    $played = $true
                } catch {
                    Write-Log ('play failed: ' + $_.Exception.Message)
                }
            } else {
                Write-Log ('missing wav: ' + $path)
            }
            Write-Ack ("play:{0}`n{1}`npan={2} gain={3}" -f $token, [int]$played, $pan, $gain)
            Write-Log ('play ' + $token + ' ' + $path + ' pan=' + $pan + ' gain=' + $gain + ' ok=' + $played)
        }

        $stopToken = Read-Line $stopFile 0
        if ($stopToken -and $stopToken -ne $lastStop) {
            $lastStop = $stopToken
            Stop-Sound
            Write-Ack ("stop:{0}`n1" -f $stopToken)
            Write-Log ('stop ' + $stopToken)
        }

        Start-Sleep -Milliseconds 100

        if (((Get-Date) - $lastCheck).TotalSeconds -ge 5) {
            $lastCheck = Get-Date
            $alive = $false
            if ([IO.File]::Exists($BeatFile)) {
                try {
                    $age = ((Get-Date) - [IO.File]::GetLastWriteTime($BeatFile)).TotalSeconds
                    $alive = $age -lt 20
                } catch { }
            }
            if (-not $alive -and ((Get-Date) - $started).TotalSeconds -gt 60) {
                Write-Log 'heartbeat stale and startup grace over; exiting'
                break
            }
        }
    }
} catch {
    Write-Log ('loop error: ' + $_.Exception.Message)
}

Stop-Sound
try { [IO.File]::Delete($PidFile) } catch { }
if ($mutex) { try { $mutex.ReleaseMutex() } catch { } }
Write-Log 'exit'

#!/usr/bin/env python3
"""Turns the sound in an audio or video file into text, on the bots' computer.

One JSON object in on stdin, exactly one JSON object out on stdout:
  {"path": "/workspace/talk.m4a", "language": "auto", "from_seconds": 0, "seconds": 5400,
   "quality": "best", "hint": "Names and terms", "wait_seconds": 0, "cache": true}
Only "path" is required. The text is also saved beside the file, as <file>.transcript.txt and,
with times, <file>.timestamps.txt. Finished pieces are kept, so a call that was cut off goes on.
Standard library only.
"""
import fcntl
import hashlib
import json
import math
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
import wave

# Tune here.
MODELS = '/opt/rgos/models'
MODEL_FILES = {'fast': 'ggml-base.bin', 'best': 'ggml-small.bin'}
THREADS = 4
WHISPER_FLAGS = []
PIECE = 600  # Seconds of audio given to whisper at a time.
MOST = 5400  # Seconds of audio per call.
HINT_MOST = 200
WAIT_MOST = 2400
# Only files on this computer, and only plain media: nothing that names other files or addresses.
LOCAL_ONLY = ['-protocol_whitelist', 'file', '-format_whitelist',
              'aac,ac3,aiff,amr,asf,au,avi,caf,dts,eac3,flac,flv,gif,matroska,webm,mov,mp4,m4a,mp3,mpeg,mpegts,'
              'mxf,ogg,rm,tta,voc,w64,wav,wv']

ROOTS = ('/workspace', '/tmp')
SLACK = 0.5  # Shorter than this is not worth another run.
# What whisper writes when there is no talking: [BLANK_AUDIO], (music), *applause*.
NOISE = re.compile(r'^(\s*(\[[^\]]*\]|\([^)]*\)|\*[^*]*\*|[♪♫]+))*[\s.]*$')


class Stop(Exception):
    def __init__(self, reason, detail):
        super().__init__(detail)
        self.reason = reason
        self.detail = detail


def number(request, name, fallback, least):
    value = request.get(name)
    if value is None:
        return fallback
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value) or value < least:
        raise Stop('failed', f'{name} must be a number of at least {least}.')
    return value


def shown(real):
    """The path as a bot knows it, or None when it is not in an allowed folder."""
    for root in ROOTS:
        base = os.path.realpath(root)
        if real.startswith(base + os.sep):
            return root + real[len(base):]
    return None


def find(path):
    if not isinstance(path, str) or not path or '\0' in path:
        raise Stop('failed', 'Give the path of an audio or video file.')
    real = os.path.realpath(os.path.join(ROOTS[0], path))
    name = shown(real)
    if not name:
        raise Stop('failed', 'Only files under /workspace or /tmp can be transcribed.')
    if not os.path.isfile(real):
        raise Stop('not_found', 'There is no file at that path.')
    return real, name


def scrub(line, real):
    """An error line with no paths from outside /workspace."""
    line = line.replace(real, os.path.basename(real))
    line = re.sub(r'(?<![\w.])/(?!workspace/)(?:[^\s/:\'"]+/)*([^\s/:\'"]*)', r'\1', line)
    return line.strip()[:200].rstrip('.')


def call(step, command, real):
    try:
        done = subprocess.run(command, stdin=subprocess.DEVNULL, capture_output=True)
    except FileNotFoundError:
        raise Stop('failed', f'{step} failed because its program is not installed on this computer.') from None
    if done.returncode:
        lines = done.stderr.decode('utf-8', 'replace').strip().splitlines()
        last = scrub(lines[-1], real) if lines else ''
        raise Stop('failed', f'{step} failed: {last or f"it stopped with code {done.returncode}"}.')
    return done.stdout.decode('utf-8', 'replace')


def seconds_of(value):
    try:
        length = float(value)
    except (TypeError, ValueError):
        return None
    return length if math.isfinite(length) and length > 0 else None


def refuse_playlist(real):
    # A playlist in disguise would have ffmpeg read other files, whatever its name says.
    with open(real, 'rb') as file:
        head = file.read(65536).removeprefix(b'\xef\xbb\xbf').lstrip()
    if head.startswith((b'ffconcat', b'#EXTM3U')):
        raise Stop('no_audio', 'That file is a list of other files, not sound, so send the sound file itself.')


def probe(real):
    program = os.environ.get('RGOS_FFPROBE') or 'ffprobe'
    out = call('Reading the file', [program, '-v', 'error', *LOCAL_ONLY, '-show_entries',
                                    'format=duration:stream=codec_type,duration', '-of', 'json', real], real)
    try:
        info = json.loads(out)
        audio = [s for s in info.get('streams', []) if s.get('codec_type') == 'audio']
        length = seconds_of(info.get('format', {}).get('duration'))
    except (ValueError, AttributeError):
        raise Stop('failed', 'Reading the file failed: the answer made no sense.') from None
    if not audio:
        raise Stop('no_audio', 'The file has no sound in it.')
    return length or seconds_of(audio[0].get('duration'))


def convert(real, target, start=None, length=None):
    command = [os.environ.get('RGOS_FFMPEG') or 'ffmpeg', '-nostdin', '-v', 'error', '-y']
    if start is not None:
        command += ['-ss', f'{start:.3f}']
    command += [*LOCAL_ONLY, '-i', real]
    if length is not None:
        command += ['-t', f'{length:.3f}']
    command += ['-map', '0:a:0', '-vn', '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', target]
    call('Converting the sound', command, real)
    if not os.path.isfile(target):
        raise Stop('failed', 'Converting the sound failed: nothing came out.')


def wav_seconds(path):
    try:
        with wave.open(path, 'rb') as audio:
            return audio.getnframes() / audio.getframerate()
    except (wave.Error, EOFError, OSError):
        return None


def listen(piece, model, language, hint, real):
    out = piece[:-4]
    command = [os.environ.get('RGOS_WHISPER_BIN') or 'whisper-cli', '-m', model, '-f', piece,
               '-l', language, '-t', str(THREADS), '-np', '-oj', '-of', out, *WHISPER_FLAGS]
    if hint:
        command += ['--prompt', hint]
    call('Transcribing', command, real)
    try:
        # whisper can split a letter between two segments, so bad bytes are expected.
        with open(out + '.json', encoding='utf-8', errors='replace') as file:
            data = json.load(file, strict=False)
        segments = [(s['offsets']['from'] / 1000, s['offsets']['to'] / 1000, ' '.join(s['text'].split()))
                    for s in data['transcription']]
        heard = data.get('result', {}).get('language')
    except (OSError, ValueError, KeyError, TypeError, AttributeError):
        raise Stop('failed', 'Transcribing failed: it wrote no readable result.') from None
    return [s for s in segments if not NOISE.match(s[2])], heard


def save(path, text):
    # Written whole then moved into place, so a cut-off call never leaves half a file,
    # and a link at that name is replaced rather than written through.
    handle, part = tempfile.mkstemp(dir=os.path.dirname(path), prefix='.part-')
    try:
        os.fchmod(handle, 0o644)
        with os.fdopen(handle, 'w', encoding='utf-8') as file:
            file.write(text)
        os.replace(part, path)
    finally:
        if os.path.lexists(part):
            os.unlink(part)


def open_cache(real, model, language):
    """The folder of finished pieces for this file, as it is now, with this model and language."""
    folder, name = os.path.split(real)
    digest = hashlib.sha256(os.fsencode(name)).hexdigest()[:8]
    base = os.path.join(folder, f'.{name[:60]}.{digest}.transcribe')
    info = os.stat(real)
    made_for = {'size': info.st_size, 'mtime': info.st_mtime_ns,
                'model': os.path.basename(model), 'language': language}
    version = f'{info.st_size}-{info.st_mtime_ns}-'
    mine = os.path.join(base, f'{version}{made_for["model"]}-{language}')
    os.makedirs(mine, exist_ok=True)
    for entry in os.listdir(base):
        if not entry.startswith(version):
            shutil.rmtree(os.path.join(base, entry), ignore_errors=True)
    return mine, made_for


def read_cache(cache, made_for):
    pieces = []
    for entry in os.listdir(cache):
        if not entry.endswith('.json'):
            continue
        try:
            with open(os.path.join(cache, entry), encoding='utf-8') as file:
                piece = json.load(file)
            # A piece must say it was made from this very file, and look like one of ours.
            if (piece['made_for'] == made_for and 0 <= piece['from'] < piece['to'] <= piece['from'] + PIECE
                    and entry == piece_name(piece['from'], piece['to'])
                    and all(piece['from'] <= a <= b <= piece['to'] and isinstance(text, str)
                            for a, b, text in piece['segments'])):
                pieces.append(piece)
        except (OSError, ValueError, KeyError, TypeError):
            pass
    return sorted(pieces, key=lambda piece: piece['from'])


def piece_name(start, end):
    return f'{round(start * 1000)}-{round(end * 1000)}.json'


def missing(pieces, start, end):
    """The parts of the span not done yet, cut at every ten minutes of the file."""
    gaps = []
    at = start
    for piece in [*pieces, {'from': end, 'to': end}]:
        stop = min(piece['from'], end)
        while stop - at >= SLACK or (stop > at and not pieces):
            cut = min((math.floor(at / PIECE + 1e-6) + 1) * PIECE, stop)
            gaps.append((at, cut))
            at = cut
        at = max(at, piece['to'])
    return gaps


def clock(seconds):
    whole = int(seconds)
    return f'{whole // 3600:02}:{whole // 60 % 60:02}:{whole % 60:02}'


def write_texts(real, pieces):
    segments = [s for piece in pieces for s in piece['segments']]
    save(real + '.transcript.txt', ''.join(f'{text}\n' for _, _, text in segments))
    save(real + '.timestamps.txt', ''.join(f'[{clock(a)}] {text}\n' for a, _, text in segments))


def take_lock(quality, wait):
    """One run at a time for each quality, so a long file never holds up a voice note.
    The system drops the lock when its owner dies, however it dies."""
    path = os.path.join(tempfile.gettempdir(), f'rgos-transcribe-{quality}.lock')
    handle = os.open(path, os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o666)
    deadline = time.monotonic() + wait
    while True:
        try:
            fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
            break
        except BlockingIOError:
            if time.monotonic() >= deadline:
                os.close(handle)
                raise Stop('busy', 'Another file is being transcribed right now, so try again in a few minutes.') from None
            time.sleep(0.2)
    os.ftruncate(handle, 0)
    os.write(handle, f'{os.getpid()}\n'.encode())
    return handle


def work_prefix(quality):
    return f'rgos-transcribe-work-{quality}-'


def sweep(quality):
    # A call stopped at its time limit cannot tidy up. We hold this quality's lock, so these are all old.
    root = tempfile.gettempdir()
    for entry in os.listdir(root):
        if entry.startswith(work_prefix(quality)):
            shutil.rmtree(os.path.join(root, entry), ignore_errors=True)


def transcribe(request):
    real, name = find(request.get('path'))
    language = request.get('language') or 'auto'
    if not isinstance(language, str) or not re.fullmatch(r'auto|[a-z]{2,3}', language.strip().lower()):
        raise Stop('failed', 'language must be a code like en or es, or auto.')
    language = language.strip().lower()
    quality = request.get('quality') or 'best'
    if quality not in ('fast', 'best'):
        raise Stop('failed', 'quality must be fast or best.')
    hint = request.get('hint') or ''
    if not isinstance(hint, str):
        raise Stop('failed', 'hint must be text.')
    hint = ' '.join(hint.replace('\0', ' ').split())[:HINT_MOST]
    start = number(request, 'from_seconds', 0, 0)
    wanted = min(number(request, 'seconds', MOST, 1), MOST)
    wait = min(number(request, 'wait_seconds', 0, 0), WAIT_MOST)
    keep = request.get('cache', True)
    if not isinstance(keep, bool):
        raise Stop('failed', 'cache must be true or false.')
    model = os.environ.get('RGOS_WHISPER_MODEL') or os.path.join(MODELS, MODEL_FILES[quality])
    if not os.path.isfile(model):
        raise Stop('failed', 'The speech model is not installed on this computer.')

    refuse_playlist(real)
    lock = take_lock(quality, wait)
    try:
        sweep(quality)
        duration = probe(real)
        with tempfile.TemporaryDirectory(prefix=work_prefix(quality)) as work:
            whole = None
            if duration is None:
                # Recordings made in a browser often do not say how long they are.
                whole = os.path.join(work, 'whole.wav')
                convert(real, whole)
                duration = wav_seconds(whole)
                if not duration:
                    raise Stop('no_speech', 'No speech was heard in the file.')
            if start >= duration:
                raise Stop('failed', f'from_seconds is past the end of the file, which is {duration:.0f} seconds long.')
            end = min(duration, start + wanted)
            cache, made_for = open_cache(real, model, language) if keep else (None, None)
            pieces = read_cache(cache, made_for) if keep else []
            for a, b in missing(pieces, start, end):
                wav = os.path.join(work, 'piece.wav')
                convert(whole or real, wav, a, b - a)
                segments, heard = [], None
                length = wav_seconds(wav)
                # The sound can end before the picture does.
                if length is None or length >= 0.1:
                    segments, heard = listen(wav, model, language, hint, real)
                # whisper's last segment often runs past the sound it was given.
                piece = {'from': a, 'to': b, 'made_for': made_for, 'heard': heard, 'segments': [
                    [round(a + s, 3), round(min(a + e, b), 3), text] for s, e, text in segments if a + s < b]}
                if keep:
                    save(os.path.join(cache, piece_name(a, b)), json.dumps(piece))
                pieces = sorted([*pieces, piece], key=lambda p: p['from'])
                write_texts(real, pieces)
            write_texts(real, pieces)
    finally:
        os.close(lock)

    text = ' '.join(words for piece in pieces for a, b, words in piece['segments'] if start <= (a + b) / 2 < end)
    more = duration - end >= SLACK
    # With more to come, a quiet stretch is not the end of the story.
    if not text and not more:
        raise Stop('no_speech', 'No speech was heard in the file.')
    if language == 'auto':
        language = next((p['heard'] for p in pieces if p['to'] > start and p.get('heard')), 'auto')
    return {
        'ok': True,
        'duration': round(duration, 2),
        'language': language,
        'text': text,
        'text_path': name + '.transcript.txt',
        'timed_path': name + '.timestamps.txt',
        'from_seconds': round(start, 3),
        'to_seconds': round(end, 3),
        'next_seconds': round(end, 3) if more else None,
    }


def main():
    try:
        try:
            request = json.loads(sys.stdin.buffer.read().decode('utf-8'))
        except ValueError:
            request = None
        if not isinstance(request, dict):
            raise Stop('failed', 'Give one JSON object with a path.')
        reply = transcribe(request)
    except Stop as stop:
        reply = {'ok': False, 'reason': stop.reason, 'detail': stop.detail}
    except OSError as error:
        why = os.strerror(error.errno) if error.errno else 'a file error'
        reply = {'ok': False, 'reason': 'failed', 'detail': f'Reading or saving a file failed: {why}.'}
    except Exception as error:  # Never a traceback where the caller expects JSON.
        reply = {'ok': False, 'reason': 'failed', 'detail': f'Transcribing failed: {type(error).__name__}.'}
    # Plain ASCII, so the locale of the caller cannot break it.
    sys.stdout.write(json.dumps(reply) + '\n')


if __name__ == '__main__':
    main()

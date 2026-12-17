"""Run Chromium as the guest user. Keep the controller in the caller's sandbox."""
from contextlib import ExitStack
import os
from pathlib import Path
import pwd
import shutil
import subprocess
import sys
import tempfile
import time

ROOT = Path(__file__).resolve().parent
LIB = ROOT / 'usr/lib'
CHROME = LIB / 'chromium/chromium-headless-shell'
GUEST = pwd.getpwnam('guest')


def node(chrome, args):
    # Edge.js can only read shared files. Stage the single bundled driver beside
    # the script in the writable workspace for the lifetime of this command.
    with tempfile.NamedTemporaryFile(dir='.', prefix='.puppeteer-', suffix='.cjs') as driver:
        with (ROOT / 'runner.cjs').open('rb') as source:
            shutil.copyfileobj(source, driver)
        driver.flush()
        return subprocess.call(['node', driver.name, *args], stdin=chrome.stdout, stdout=chrome.stdin)


def python(chrome, profile, args):
    portfile = profile / 'DevToolsActivePort'
    for _ in range(600):
        if chrome.poll() is not None:
            sys.exit(f'Chromium exited before startup ({chrome.returncode})')
        if portfile.exists():
            lines = portfile.read_text().splitlines()
            if len(lines) == 2:
                break
        time.sleep(.05)
    else:
        sys.exit('Timed out waiting for Chromium')
    host = '127.0.0.1:' + lines[0]
    env = dict(os.environ, CDP_URL='http://' + host, CDP_WS_URL='ws://' + host + lines[1],
               PYTHONPATH=str(ROOT / 'websocket.whl') + os.pathsep + os.environ['PYTHONPATH'])
    return subprocess.call(['python3', *args], env=env)


def shell(argv, options, home):
    # 9p workspaces are owned by the caller. Give Chrome only the requested
    # output files, then copy from our original file descriptors on success.
    outputs = []
    defaults = {'--screenshot': 'screenshot.png', '--print-to-pdf': 'output.pdf'}
    with ExitStack() as files:
        for i, arg in enumerate(argv):
            flag, _, path = arg.partition('=')
            if flag in defaults:
                target = Path(path or defaults[flag])
                tmp = files.enter_context(tempfile.NamedTemporaryFile(dir=home, suffix=target.suffix))
                os.fchown(tmp.fileno(), GUEST.pw_uid, GUEST.pw_gid)
                argv[i] = flag + '=' + tmp.name
                outputs.append((tmp, target))
        result = subprocess.call(argv, **options)
        if result == 0:
            for tmp, target in outputs:
                if not os.fstat(tmp.fileno()).st_size:
                    sys.exit(f'Chromium produced no output for {target}')
                with target.open('wb') as dest:
                    shutil.copyfileobj(tmp, dest)
        return result


def run(command, args, log):
    if command != 'chromium-headless-shell' and not args:
        sys.exit(f'Usage: {command} script [args...]')
    with tempfile.TemporaryDirectory(dir='/dev/shm') as home:
        os.chown(home, GUEST.pw_uid, GUEST.pw_gid)
        profile = Path(home) / 'profile'
        env = dict(HOME=home, TMPDIR=home, PATH='/usr/bin:/bin', LANG='C.UTF-8',
                   LD_LIBRARY_PATH=f'{LIB}:{LIB}/pulseaudio')
        options = dict(env=env, user=GUEST.pw_uid, group=GUEST.pw_gid, extra_groups=[], stderr=log)
        flags = [str(CHROME), '--disable-gpu', '--disable-software-rasterizer', f'--user-data-dir={profile}']
        if command == 'chromium-headless-shell':
            return shell([*flags, *args], options, home)
        if command == 'chromium-node':
            # Chrome reads CDP on fd 3 and writes on fd 4. No listening socket.
            argv = ['sh', '-c', 'exec "$@" 3<&0 4>&1 </dev/null >/dev/null', 'sh',
                    *flags, '--remote-debugging-pipe', 'about:blank']
            stream = subprocess.PIPE
        else:
            argv = [*flags, '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=0', 'about:blank']
            stream = subprocess.DEVNULL
        chrome = subprocess.Popen(argv, cwd=home, stdin=stream, stdout=stream, **options)
        try:
            if command == 'chromium-node':
                return node(chrome, args)
            return python(chrome, profile, args)
        finally:
            if chrome.poll() is None:
                chrome.terminate()
                try:
                    chrome.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    chrome.kill()
                    chrome.wait()


# Desktop services such as D-Bus are absent in this VM. Keep Chromium's
# diagnostics for failures without mixing them into the controller's output.
with tempfile.TemporaryFile(dir='/dev/shm') as log:
    try:
        status = run(sys.argv[1], sys.argv[2:], log)
        if status:
            sys.exit(status)
    except BaseException:
        log.seek(0)
        shutil.copyfileobj(log, sys.stderr.buffer)
        raise

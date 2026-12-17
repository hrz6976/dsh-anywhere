"""Run Chromium as the guest user. Keep the controller in the caller's sandbox."""
from contextlib import ExitStack
import json
import os
from pathlib import Path
import pwd
import shutil
import subprocess
import sys
import tempfile
from bridge import relay

ROOT = Path(__file__).resolve().parent
LIB = ROOT / 'usr/lib'
CHROME = LIB / 'chromium/chromium-headless-shell'
GUEST = pwd.getpwnam('guest')


def node(chrome, args, command):
    # The Edge.js filesystem only includes shared volumes.
    with tempfile.TemporaryDirectory(dir='.', prefix='.browser-') as tmp:
        path = Path(tmp).resolve()
        shutil.copytree(ROOT / 'drivers', path, dirs_exist_ok=True)
        env = dict(os.environ, PLAYWRIGHT_BROWSERS_PATH=str(path), TMPDIR=str(path),
                   PWTEST_DAEMON_SESSION_DIR=str(path), PLAYWRIGHT_MCP_EXECUTABLE_PATH='/usr/bin/chromium-headless-shell')
        cmd = ['/usr/bin/node', '--require', str(path / 'edge.cjs')]
        driver = command == 'playwright' and args == ['run-driver']
        if driver:
            env['PW_LANG_NAME'] = 'python'
        if command == 'playwright-cli':
            cmd.append(str(path / 'playwright-cli.cjs'))
        elif command == 'playwright':
            cmd.append(str(path / 'playwright-core/cli.js'))
        elif args[0] == '-' or (args[0] == '--input-type=module' and (len(args) == 1 or args[1] == '-')):
            # stdin will carry CDP once Edge.js starts.
            module = args[0] == '--input-type=module'
            source = path / ('stdin.mjs' if module else 'stdin.js')
            source.write_bytes(sys.stdin.buffer.read())
            args[:2 if module else 1] = [str(source)]
        cmd.extend(args)
        with subprocess.Popen(cmd, env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE) as edge:
            try:
                relay(edge, chrome, driver)
            finally:
                edge.stdin.close()
                try:
                    edge.wait(timeout=3)
                except subprocess.TimeoutExpired:
                    stop(edge)
            return edge.returncode


def stop(process):
    if process.poll() is None:
        process.terminate()
        try:
            process.wait(timeout=5)
        except subprocess.TimeoutExpired:
            process.kill()
            process.wait()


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
    if command == 'puppeteer':
        with tempfile.TemporaryDirectory(dir='.', prefix='.browser-') as tmp:
            cli = Path(tmp) / 'cli.mjs'
            shutil.copyfile(ROOT / 'cli.mjs', cli)
            env = dict(os.environ, CHROMIUM_VERSION=(ROOT / 'version').read_text().strip())
            status = subprocess.call(['/usr/bin/node', cli, *args], env=env)
            request = cli.with_name('launch.json')
            if status or not request.exists():
                return status
            args = json.loads(request.read_text())
            command = 'chromium-headless-shell'
    if command == 'playwright':
        if args[:1] == ['install']:
            if any(a not in ('chromium', 'chromium-headless-shell', '--only-shell', '--list') for a in args[1:]):
                sys.exit('Only the packaged headless Chromium is available')
            print('Chromium', (ROOT / 'version').read_text().strip(), '/usr/bin/chromium-headless-shell')
            return 0
        if args[:1] not in (['screenshot'], ['pdf'], ['run-driver']):
            with tempfile.TemporaryDirectory(dir='.', prefix='.browser-') as tmp:
                path = Path(tmp).resolve()
                shutil.copytree(ROOT / 'drivers/playwright-core', path, dirs_exist_ok=True)
                return subprocess.call(['/usr/bin/node', path / 'cli.js', *args],
                                       env=dict(os.environ, PLAYWRIGHT_BROWSERS_PATH=str(path)))
    with tempfile.TemporaryDirectory(dir='/dev/shm') as home:
        os.chown(home, GUEST.pw_uid, GUEST.pw_gid)
        profile = Path(home) / 'profile'
        env = dict(HOME=home, TMPDIR=home, PATH='/usr/bin:/bin', LANG='C.UTF-8',
                   LD_LIBRARY_PATH=f'{LIB}:{LIB}/pulseaudio')
        options = dict(env=env, user=GUEST.pw_uid, group=GUEST.pw_gid, extra_groups=[], stderr=log)
        flags = [str(CHROME), '--disable-gpu', '--disable-software-rasterizer', f'--user-data-dir={profile}']
        if command == 'chromium-headless-shell':
            return shell([*flags, *args], options, home)
        # Chromium reads CDP on fd 3 and writes on fd 4.
        argv = ['sh', '-c', 'exec "$@" 3<&0 4>&1 </dev/null >/dev/null', 'sh',
                *flags, '--remote-debugging-pipe', '--no-startup-window']
        with subprocess.Popen(argv, cwd=home, stdin=subprocess.PIPE, stdout=subprocess.PIPE, **options) as chrome:
            try:
                return node(chrome, args, command)
            finally:
                stop(chrome)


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

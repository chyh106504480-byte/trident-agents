#!/usr/bin/env python3
"""Session-scoped Claude asyncRewake hook with an observable native-process lease."""
import time

# Capture the invocation before imports, identity checks or a competing writer can delay this event.
HOOK_EVENT_AT = time.time()

import argparse
import contextlib
import errno
import fcntl
import json
import math
import os
from pathlib import Path
import signal
import subprocess
import sys
import threading

sys.path.insert(0, str(Path(__file__).resolve().parent))
import desktop_claude_wake as wake
from desktop_claude_wake import save_record


def read_record(path):
    if path.is_symlink() or not path.is_file() or path.stat().st_size > 16384:
        return {}
    return json.loads(path.read_text())


def process_identity(pid):
    """Capture process birth as well as PID, so recycled PIDs are never healthy."""
    if type(pid) is not int or pid <= 1:
        return None
    result = subprocess.run(['/bin/ps', '-p', str(pid), '-o', 'pid=,ppid=,lstart=,comm='],
                            capture_output=True, text=True, timeout=3,
                            env={**os.environ, 'LC_ALL': 'C'})
    fields = result.stdout.strip().split(None, 7)
    if result.returncode or len(fields) != 8:
        return None
    return {'pid': int(fields[0]), 'ppid': int(fields[1]),
            'started': ' '.join(fields[2:7]), 'command': fields[7]}


def same_process(identity):
    if not isinstance(identity, dict):
        return False
    current = process_identity(identity.get('pid'))
    return current is not None and all(current[k] == identity.get(k) for k in ('pid', 'started', 'command'))


def native_parent():
    """Find the real lowercase Claude CLI ancestor; never claim the GUI as a session."""
    pid = os.getppid()
    for _ in range(12):
        identity = process_identity(pid)
        if not identity:
            break
        if Path(identity['command']).name == 'claude':
            return identity
        pid = identity['ppid']
    return None


def valid_native_event(payload, control, box):
    if not wake.valid_scope(box, payload, control):
        return False
    if payload['hook_event_name'] == 'ConfigChange':
        if payload.get('source') != 'local_settings':
            return False
        changed = payload.get('file_path')
        expected = Path(control['claude_cwd']) / '.claude/settings.local.json'
        if changed is not None and (not isinstance(changed, str) or Path(changed).resolve() != expected.resolve()):
            return False
    return True


class _ActivityLockTimeout(TimeoutError):
    pass


@contextlib.contextmanager
def activity_lock(root, timeout=5.0):
    """Acquire an exclusive per-endpoint flock on activity.lock without following symlinks."""
    lock_path = Path(root) / 'activity.lock'
    if lock_path.is_symlink():
        raise ValueError('Hook lock cannot be a symlink')
    flags = os.O_CREAT | os.O_RDWR | getattr(os, 'O_NOFOLLOW', 0)
    try:
        fd = os.open(lock_path, flags, 0o600)
    except OSError as exc:
        if exc.errno == errno.ELOOP:
            raise ValueError('Hook lock cannot be a symlink') from exc
        raise
    locked = False
    try:
        os.fchmod(fd, 0o600)
        deadline = time.monotonic() + max(0.0, float(timeout))
        while True:
            try:
                fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                locked = True
                break
            except OSError as exc:
                if exc.errno not in (errno.EACCES, errno.EAGAIN, errno.EWOULDBLOCK):
                    raise
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    raise _ActivityLockTimeout(f'Timed out waiting for activity lock: {lock_path}') from exc
                time.sleep(min(0.02, remaining))
        yield lock_path
    finally:
        if locked:
            try:
                fcntl.flock(fd, fcntl.LOCK_UN)
            except OSError:
                pass
        os.close(fd)


def record_activity(root, payload, parent, timeout=None, *, event_at=None):
    event_at = time.time() if event_at is None else event_at
    root = Path(root)
    path = root / 'activity.json'
    event = payload['hook_event_name']
    lock_timeout = parse_lock_timeout(os.environ.get('TRIDENT_HOOK_LOCK_TIMEOUT', '5')) if timeout is None else timeout
    try:
        with activity_lock(root, timeout=lock_timeout):
            previous = read_record(path) if path.exists() else {}
            if not isinstance(previous, dict) or previous.get('nativeId') != payload['session_id']:
                previous = {}
            updated = previous.get('updatedAt')
            last_stop = previous.get('lastStopAt', updated if previous.get('event') == 'Stop' else None)
            if type(last_stop) not in (float, int) or not math.isfinite(last_stop):
                last_stop = None
            advances_stop = event == 'Stop' and (last_stop is None or event_at > last_stop)
            if type(updated) in (float, int) and math.isfinite(updated) and updated > event_at:
                # Lock acquisition can lag a newer event. Only the independent Stop history may advance.
                if not advances_stop:
                    return True
                activity = previous
            else:
                state = {'UserPromptSubmit': 'busy', 'Stop': 'idle', 'SessionStart': 'idle', 'SessionEnd': 'offline'}.get(
                    event, previous.get('state', 'idle'))
                activity = {'nativeId': payload['session_id'], 'state': state, 'event': event,
                            'nativeParent': parent, 'updatedAt': event_at}
            if advances_stop:
                last_stop = event_at
            if last_stop is not None:
                activity['lastStopAt'] = last_stop
            save_record(path, activity)
        return True
    except _ActivityLockTimeout as exc:
        print('Trident Claude activity lock timeout: ' + str(exc), file=sys.stderr)
        return False


def watch_lease(root, native_id, parent, stopped, seconds, interval=2, on_parent_lost=None):
    """Publish only while this hook owns the listener, and stop orphan hooks."""
    deadline = time.time() + seconds
    own = None
    while not stopped.is_set():
        try:
            alive = same_process(parent)
            if not alive and on_parent_lost:
                on_parent_lost()
            if own is None:
                try:
                    own = process_identity(os.getpid())
                except (OSError, ValueError, subprocess.SubprocessError) as exc:
                    if alive:
                        raise
                    print('Trident Claude identity error on exit: ' + str(exc), file=sys.stderr)
            state_path = root / '.peer-mailbox/wake-state.json'
            try:
                state = read_record(state_path) if state_path.exists() else {}
                if not isinstance(state, dict):
                    raise ValueError('Invalid wake-state record')
            except (OSError, ValueError) as exc:
                if alive:
                    raise
                print('Trident Claude wake-state read error: ' + str(exc), file=sys.stderr)
                state = {}
            owner = state.get('pid') == os.getpid() and state.get('status') == 'listening'
            activity_path = root / 'activity.json'
            try:
                activity = read_record(activity_path) if activity_path.exists() else {}
                if not isinstance(activity, dict):
                    raise ValueError('Invalid activity record')
                ended = activity.get('nativeId') == native_id and activity.get('state') == 'offline'
            except (OSError, ValueError) as exc:
                if alive:
                    raise
                print('Trident Claude activity read error: ' + str(exc), file=sys.stderr)
                ended = False
            if owner:
                try:
                    save_record(root / 'listener.json', {
                        'version': 2, 'nativeId': native_id,
                        'status': 'session_ended' if ended else 'listening' if alive else 'parent_lost',
                        'hook': own, 'nativeParent': parent,
                        'heartbeatAt': time.time(), 'expiresAt': deadline,
                    })
                except (OSError, ValueError) as exc:
                    if alive and not ended:
                        raise
                    print('Trident Claude lease write error on exit: ' + str(exc), file=sys.stderr)
            if not alive or ended:
                if alive and on_parent_lost:
                    on_parent_lost()
                return
        except (OSError, ValueError, subprocess.SubprocessError) as exc:
            print('Trident Claude lease watcher error: ' + str(exc), file=sys.stderr)
        if stopped.wait(interval):
            return


def _parse_timeout(raw_timeout, default, minimum=0.05, maximum=30.0):
    try:
        parsed = float(raw_timeout)
    except (TypeError, ValueError):
        return default
    if not math.isfinite(parsed):
        return default
    return min(maximum, max(minimum, parsed))


def parse_shutdown_timeout(raw_timeout):
    return _parse_timeout(raw_timeout, 4.0)


def parse_lock_timeout(raw_timeout):
    return _parse_timeout(raw_timeout, 5.0)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--state', required=True)
    parser.add_argument('--native-id', required=True)
    parser.add_argument('--cwd', required=True)
    parser.add_argument('--legacy-root', help=argparse.SUPPRESS)
    parser.add_argument('--seconds', type=float, default=86400)
    args = parser.parse_args()
    if not 1 <= args.seconds <= 86400:
        raise ValueError('Invalid listener duration')
    os.umask(0o077)
    raw = sys.stdin.read(262145)
    if len(raw) > 262144:
        raise ValueError('Hook input too large')
    payload = json.loads(raw)
    root = Path(args.state)
    box = wake.Mailbox(root)
    try:
        control = read_record(root / '.peer-mailbox/wake-control.json')
        if control.get('session_id') != args.native_id or Path(control['claude_cwd']).resolve() != Path(args.cwd).resolve():
            return 0
        if not valid_native_event(payload, control, box):
            return 0
        parent = native_parent()
        if not parent:
            return 0
        if not record_activity(root, payload, parent, event_at=HOOK_EVENT_AT):
            return 0
    finally:
        box.close()
    if payload['hook_event_name'] == 'SessionEnd':
        return 0
    stopped = threading.Event()
    parent_lost = threading.Event()
    cleanup_done = threading.Event()
    in_cleanup = threading.Event()
    shutdown_timeout = parse_shutdown_timeout(os.environ.get('TRIDENT_HOOK_SHUTDOWN_TIMEOUT', '4'))

    def notify_parent_lost():
        if parent_lost.is_set():
            return
        parent_lost.set()

        def force_exit_on_timeout():
            if not cleanup_done.wait(shutdown_timeout):
                os._exit(0)

        threading.Thread(target=force_exit_on_timeout, daemon=True).start()
        try:
            os.kill(os.getpid(), signal.SIGTERM)
        except OSError:
            os._exit(0)

    previous_sigterm = None
    on_main_thread = threading.current_thread() is threading.main_thread()
    if on_main_thread:
        previous_sigterm = signal.getsignal(signal.SIGTERM)

        def handle_sigterm(_signum, _frame):
            if not in_cleanup.is_set():
                raise SystemExit(0)

        signal.signal(signal.SIGTERM, handle_sigterm)

    watcher = threading.Thread(
        target=watch_lease,
        args=(root, args.native_id, parent, stopped, args.seconds),
        kwargs={'on_parent_lost': notify_parent_lost},
        daemon=True,
    )
    watcher.start()
    try:
        try:
            result = wake.listen(root, payload, args.seconds)
            return 0 if parent_lost.is_set() else result
        except SystemExit as exc:
            if parent_lost.is_set() and (exc.code is None or exc.code == 0):
                return 0
            raise
    finally:
        in_cleanup.set()
        stopped.set()
        watcher.join(shutdown_timeout if parent_lost.is_set() else 4)
        try:
            lease_path = root / 'listener.json'
            lease = read_record(lease_path) if lease_path.exists() else {}
            if (lease.get('hook') or {}).get('pid') == os.getpid():
                state_path = root / '.peer-mailbox/wake-state.json'
                state = read_record(state_path) if state_path.exists() else {}
                status = lease.get('status')
                if status not in ('parent_lost', 'session_ended'):
                    status = 'parent_lost' if parent_lost.is_set() else state.get('status', 'stopped')
                    if status == 'listening':
                        status = 'stopped'
                save_record(lease_path, {**lease, 'status': status, 'heartbeatAt': time.time()})
        except Exception as exc:
            print('Trident Claude cleanup error: ' + str(exc), file=sys.stderr)
        finally:
            if on_main_thread and previous_sigterm is not None:
                signal.signal(signal.SIGTERM, previous_sigterm)
            cleanup_done.set()


if __name__ == '__main__':
    try:
        raise SystemExit(main())
    except Exception as exc:
        print('Trident Claude listener stopped: ' + str(exc), file=sys.stderr)
        raise SystemExit(1)

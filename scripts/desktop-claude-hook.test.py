import contextlib
import importlib.util
import io
import json
import os
from pathlib import Path
import signal
import subprocess
import sys
import tempfile
import threading
import time
import sqlite3
import unittest

sys.dont_write_bytecode = True
spec = importlib.util.spec_from_file_location('trident_hook', Path(__file__).with_name('desktop-claude-hook.py'))
hook = importlib.util.module_from_spec(spec)
spec.loader.exec_module(hook)


def _can_run_ps():
    try:
        subprocess.run(['/bin/ps', '-p', str(os.getpid()), '-o', 'pid='],
                       capture_output=True, text=True, timeout=3)
        return True
    except PermissionError:
        return False


CAN_RUN_PS = _can_run_ps()

# Every fresh python3 exec waits its turn in syspolicyd's single exec-check queue. Under a full
# npm test that wait has passed 10 s, so process start gets its own bound, counted from spawn,
# and is never charged to the readiness or shutdown bounds under test.
PROCESS_START_LIMIT = 30.0


def _make_ps_stub():
    real_run = subprocess.run

    def stub_run(cmd, *args, **kwargs):
        if isinstance(cmd, (list, tuple)) and cmd and cmd[0] == '/bin/ps':
            pid = int(cmd[2])
            try:
                os.kill(pid, 0)
            except OSError:
                return subprocess.CompletedProcess(cmd, 1, stdout='', stderr='')
            ppid = os.getppid() if pid == os.getpid() else 1
            return subprocess.CompletedProcess(
                cmd, 0,
                stdout=f'{pid} {ppid} Thu Nov 19 14:00:00 2026 python3\n',
                stderr='',
            )
        return real_run(cmd, *args, **kwargs)

    return stub_run


class NativeHookTests(unittest.TestCase):
    def setUp(self):
        self._real_subprocess_run = hook.subprocess.run
        if not CAN_RUN_PS:
            hook.subprocess.run = _make_ps_stub()
        self.temp = tempfile.TemporaryDirectory(prefix='trident-hook-test-')
        self.root = Path(self.temp.name)
        self.native_id = '00000000-0000-4000-8000-000000000001'
        self.box = hook.wake.Mailbox(self.root)
        self.box.bind_session(self.native_id)
        self.control = {'version': 1, 'enabled': True, 'session_id': self.native_id, 'claude_cwd': str(self.root)}
        self.payload = {'session_id': self.native_id, 'cwd': str(self.root), 'hook_event_name': 'ConfigChange', 'source': 'local_settings', 'file_path': str(self.root / '.claude/settings.local.json')}

    def tearDown(self):
        hook.subprocess.run = self._real_subprocess_run
        self.box.close()
        self.temp.cleanup()

    def test_real_config_change_scope_keeps_native_id_and_rejects_other_sources(self):
        self.assertTrue(hook.valid_native_event(self.payload, self.control, self.box))
        for replacement in [{'session_id': 'another'}, {'source': 'user_settings'}, {'file_path': '/tmp/other.json'}, {'agent_id': 'subagent'}]:
            self.assertFalse(hook.valid_native_event({**self.payload, **replacement}, self.control, self.box))

    def test_existing_mailbox_wakes_once_with_only_unread_mail_ids(self):
        root = self.root / 'old-endpoint'
        directory = root / '.peer-mailbox'
        directory.mkdir(parents=True)
        # Independent fixture from the original bridge DDL, including its additional table.
        with contextlib.closing(sqlite3.connect(directory / 'messages.sqlite3')) as db:
            db.executescript("""
                CREATE TABLE IF NOT EXISTS messages (
                    seq INTEGER PRIMARY KEY AUTOINCREMENT,
                    id TEXT NOT NULL UNIQUE,
                    from_peer TEXT NOT NULL CHECK (from_peer IN ('codex', 'claude')),
                    to_peer TEXT NOT NULL CHECK (to_peer IN ('codex', 'claude')),
                    subject TEXT NOT NULL, body TEXT NOT NULL, created_at TEXT NOT NULL,
                    reply_to TEXT REFERENCES messages(id), read_at TEXT, request_id TEXT NOT NULL,
                    CHECK (from_peer <> to_peer), UNIQUE (from_peer, request_id));
                CREATE INDEX IF NOT EXISTS messages_inbox ON messages (to_peer, read_at, seq);
                CREATE TABLE IF NOT EXISTS primary_sessions (
                    peer TEXT PRIMARY KEY, session_id TEXT NOT NULL, bound_at TEXT NOT NULL);
                CREATE TABLE IF NOT EXISTS hook_hints (peer TEXT NOT NULL, session_id TEXT NOT NULL,
                    fingerprint TEXT NOT NULL, hinted_at REAL NOT NULL, PRIMARY KEY (peer, session_id));
            """)
            db.execute("INSERT INTO primary_sessions VALUES ('claude', ?, 'before')", (self.native_id,))
            for mid, timestamp in [('read', 'before'), ('fresh', None)]:
                db.execute("""INSERT INTO messages(id, from_peer, to_peer, subject, body, created_at, read_at, request_id)
                           VALUES (?, 'codex', 'claude', 'subject', 'secret body', 'before', ?, ?)""",
                           ('uuid-' + mid, timestamp, 'mail-' + mid))
            db.commit()
        (directory / 'wake-control.json').write_text(json.dumps({**self.control, 'inbox_command': 'local-command inbox'}))
        stderr = io.StringIO()
        with contextlib.redirect_stderr(stderr):
            self.assertEqual(hook.wake.listen(root, self.payload, 1), 2)
            state = json.loads((directory / 'wake-state.json').read_text())
            self.assertEqual((state['after_seq'], state['message_ids']), (2, ['uuid-fresh']))
            self.assertEqual(hook.wake.listen(root, self.payload, 0.02, 0.01), 0)
        prompt = stderr.getvalue()
        self.assertEqual(prompt.count('mail-fresh'), 1)
        for expected in ['local-command inbox', 'trident_chat_inbox', 'next page', 'read and accepted',
                         'automatically after this turn ends', 'explicitly ACK it by mail ID']:
            self.assertIn(expected, prompt)
        for private in ['mail-read', 'uuid-', 'secret body', 'peer_inbox']:
            self.assertNotIn(private, prompt)
        self.assertEqual(directory.stat().st_mode & 0o777, 0o700)
        self.assertEqual((directory / 'messages.sqlite3').stat().st_mode & 0o777, 0o600)

    def test_mailbox_refuses_symlinks_and_non_regular_files(self):
        root = self.root / 'endpoint'
        root.mkdir()
        folder = root / '.peer-mailbox'
        folder.symlink_to(self.root)
        with self.assertRaises(ValueError):
            hook.wake.Mailbox(root)
        folder.unlink()
        folder.mkdir()
        target = self.root / 'outside'
        for name in ['messages.sqlite3', 'messages.sqlite3-wal']:
            path = folder / name
            path.symlink_to(target)
            with self.assertRaises(ValueError):
                hook.wake.Mailbox(root)
            path.unlink()
            os.mkfifo(path)
            with self.assertRaises(ValueError):
                hook.wake.Mailbox(root)
            path.unlink()
        self.assertFalse(target.exists())

    def test_config_change_preserves_busy_activity(self):
        parent = hook.process_identity(os.getpid())
        self.assertIsNotNone(parent)
        hook.record_activity(self.root, {**self.payload, 'hook_event_name': 'UserPromptSubmit'}, parent)
        hook.record_activity(self.root, self.payload, parent)
        self.assertEqual(json.loads((self.root / 'activity.json').read_text())['state'], 'busy')
        hook.record_activity(self.root, {**self.payload, 'hook_event_name': 'Stop'}, parent)
        self.assertEqual(json.loads((self.root / 'activity.json').read_text())['state'], 'idle')

    def test_last_stop_survives_next_events_only_for_same_native_session(self):
        def record(event, native_id):
            hook.record_activity(self.root, {**self.payload, 'session_id': native_id, 'hook_event_name': event}, {})
            return json.loads((self.root / 'activity.json').read_text())

        stop = record('Stop', self.native_id)
        self.assertEqual(stop['lastStopAt'], stop['updatedAt'])
        for event in ['UserPromptSubmit', 'ConfigChange', 'SessionEnd']:
            activity = record(event, self.native_id)
            self.assertEqual(activity['lastStopAt'], stop['updatedAt'])
            self.assertEqual(activity['event'], event)
        self.assertNotIn('lastStopAt', record('SessionStart', 'another-session'))

    def test_delayed_stop_advances_stop_time_and_preserves_newer_busy_record(self):
        path = self.root / 'activity.json'
        stop = {**self.payload, 'hook_event_name': 'Stop'}
        prompt = {**self.payload, 'hook_event_name': 'UserPromptSubmit'}
        hook.record_activity(self.root, stop, {'pid': 1}, event_at=10)
        hook.record_activity(self.root, prompt, {'pid': 3}, event_at=30)
        busy = json.loads(path.read_text())
        self.assertEqual(busy['state'], 'busy')
        hook.record_activity(self.root, stop, {'pid': 2}, event_at=20)
        self.assertEqual(json.loads(path.read_text()), {**busy, 'lastStopAt': 20})
        hook.record_activity(self.root, {**self.payload, 'hook_event_name': 'SessionEnd'}, {}, event_at=25)
        self.assertEqual(json.loads(path.read_text()), {**busy, 'lastStopAt': 20})

    def test_stop_waiting_on_activity_lock_predates_next_read_and_cannot_regress_newer_stop(self):
        parent = {'pid': 2}
        stop = {**self.payload, 'hook_event_name': 'Stop'}
        for newer_stop in [False, True]:
            with hook.activity_lock(self.root):
                worker = self._spawn_record_activity_worker(stop, parent, report_lock_wait=True)
                self.addCleanup(self._close_proc, worker)
                self._readline_with_timeout(worker, 'LOCK_WAIT')
                read_at = time.time()
                if newer_stop:
                    # A newer Stop already owns the lock and commits before the delayed writer.
                    hook.save_record(self.root / 'activity.json', {'nativeId': self.native_id, 'event': 'Stop',
                                     'updatedAt': read_at, 'lastStopAt': read_at})
            self.assertEqual(worker.wait(4), 0)
            last_stop = json.loads((self.root / 'activity.json').read_text())['lastStopAt']
            if newer_stop:
                self.assertEqual(last_stop, read_at)
            else:
                self.assertLessEqual(last_stop, read_at)

    def test_process_generation_rejects_pid_reuse(self):
        parent = hook.process_identity(os.getpid())
        self.assertTrue(hook.same_process(parent))
        self.assertFalse(hook.same_process({**parent, 'started': 'wrong generation'}))
        self.assertIsNone(hook.process_identity(0))

    def test_only_lock_owner_publishes_lease(self):
        state = self.root / '.peer-mailbox/wake-state.json'
        state.write_text(json.dumps({'pid': os.getpid() + 100000, 'status': 'listening'}))
        stopped = threading.Event()
        parent = hook.process_identity(os.getpid())
        thread = threading.Thread(target=hook.watch_lease, args=(self.root, self.native_id, parent, stopped, 2), kwargs={'interval': 0.02, 'on_parent_lost': lambda: None})
        thread.start(); time.sleep(0.08); stopped.set(); thread.join(2)
        self.assertFalse((self.root / 'listener.json').exists())

    def test_parent_loss_marks_lease_and_exits_watcher(self):
        child = self._spawn_sleeper()
        try:
            parent = hook.process_identity(child.pid)
            (self.root / '.peer-mailbox/wake-state.json').write_text(json.dumps({'pid': os.getpid(), 'status': 'listening'}))
            stopped = threading.Event(); lost = threading.Event()
            thread = threading.Thread(target=hook.watch_lease, args=(self.root, self.native_id, parent, stopped, 3), kwargs={'interval': 0.02, 'on_parent_lost': lost.set})
            thread.start()
            limit = time.monotonic() + 2
            while not (self.root / 'listener.json').exists() and time.monotonic() < limit: time.sleep(0.01)
            self.assertTrue((self.root / 'listener.json').exists())
            child.terminate(); child.wait(timeout=2)
            self.assertTrue(lost.wait(2)); thread.join(2)
            self.assertFalse(thread.is_alive())
            lease = json.loads((self.root / 'listener.json').read_text())
            self.assertEqual(lease['status'], 'parent_lost')
            self.assertEqual(lease['nativeId'], self.native_id)
        finally:
            if child.poll() is None:
                child.kill()
                child.wait(timeout=2)

    def test_session_end_revokes_the_existing_listener_while_parent_is_alive(self):
        parent = hook.process_identity(os.getpid())
        (self.root / '.peer-mailbox/wake-state.json').write_text(json.dumps({'pid': os.getpid(), 'status': 'listening'}))
        hook.record_activity(self.root, {**self.payload, 'hook_event_name': 'SessionStart'}, parent)
        stopped = threading.Event(); ended = threading.Event()
        thread = threading.Thread(target=hook.watch_lease, args=(self.root, self.native_id, parent, stopped, 3), kwargs={'interval': 0.02, 'on_parent_lost': ended.set})
        thread.start()
        limit = time.monotonic() + 2
        while not (self.root / 'listener.json').exists() and time.monotonic() < limit: time.sleep(0.01)
        hook.record_activity(self.root, {**self.payload, 'hook_event_name': 'SessionEnd'}, parent)
        try:
            self.assertTrue(ended.wait(1))
            self.assertTrue(hook.same_process(parent))
            self.assertEqual(json.loads((self.root / 'listener.json').read_text())['status'], 'session_ended')
        finally:
            stopped.set(); thread.join(2)

    def test_session_start_rearms_idle_and_session_end_stops(self):
        parent = hook.process_identity(os.getpid())
        hook.record_activity(self.root, {**self.payload, 'hook_event_name': 'SessionStart'}, parent)
        self.assertEqual(json.loads((self.root / 'activity.json').read_text())['state'], 'idle')
        hook.record_activity(self.root, {**self.payload, 'hook_event_name': 'SessionEnd'}, parent)
        self.assertEqual(json.loads((self.root / 'activity.json').read_text())['state'], 'offline')

    def test_save_record_avoids_stale_tmp_conflict_and_cleans_up_on_error(self):
        target = self.root / 'listener.json'
        stale_pid_tmp = self.root / f'listener.json.{os.getpid()}.tmp'
        stale_pid_tmp.write_text('stale')
        hook.save_record(target, {'ok': True})
        self.assertEqual(json.loads(target.read_text()), {'ok': True})
        self.assertEqual(target.stat().st_mode & 0o777, 0o600)
        self.assertTrue(stale_pid_tmp.exists())

        before_tmps = {p.name for p in self.root.glob('listener.json.*.tmp')}
        with self.assertRaises(TypeError):
            hook.save_record(target, {'bad': object()})
        after_tmps = {p.name for p in self.root.glob('listener.json.*.tmp')}
        self.assertEqual(after_tmps, before_tmps)
        self.assertEqual(json.loads(target.read_text()), {'ok': True})

        real_replace = hook.os.replace

        def failing_replace(_src, _dst):
            raise OSError('simulated replace failure')

        hook.os.replace = failing_replace
        try:
            with self.assertRaises(OSError):
                hook.save_record(target, {'ok': False})
        finally:
            hook.os.replace = real_replace
        self.assertEqual({p.name for p in self.root.glob('listener.json.*.tmp')}, before_tmps)
        self.assertEqual(json.loads(target.read_text()), {'ok': True})

    def test_watch_lease_recovers_from_partial_json_and_ps_timeout(self):
        parent = hook.process_identity(os.getpid())
        state_path = self.root / '.peer-mailbox/wake-state.json'
        activity_path = self.root / 'activity.json'
        state_path.write_text('{"pid": ')
        activity_path.write_text('{"nativeId": ')
        stopped = threading.Event()
        lost = threading.Event()
        stderr = io.StringIO()
        thread = threading.Thread(
            target=hook.watch_lease,
            args=(self.root, self.native_id, parent, stopped, 5),
            kwargs={'interval': 0.02, 'on_parent_lost': lost.set},
        )
        try:
            with contextlib.redirect_stderr(stderr):
                thread.start()
                time.sleep(0.08)
                self.assertTrue(thread.is_alive())
                self.assertFalse(lost.is_set())
                state_path.write_text(json.dumps({'pid': os.getpid(), 'status': 'listening'}))
                activity_path.write_text(json.dumps({'nativeId': self.native_id, 'state': 'idle', 'nativeParent': parent}))
                limit = time.monotonic() + 2
                while not (self.root / 'listener.json').exists() and time.monotonic() < limit:
                    time.sleep(0.01)
                self.assertTrue((self.root / 'listener.json').exists())

                real_run = hook.subprocess.run
                calls = {'count': 0}

                def flaky_run(*args, **kwargs):
                    calls['count'] += 1
                    if calls['count'] <= 2:
                        raise subprocess.TimeoutExpired(cmd='/bin/ps', timeout=3)
                    return real_run(*args, **kwargs)

                hook.subprocess.run = flaky_run
                try:
                    limit = time.monotonic() + 2
                    while calls['count'] < 3 and time.monotonic() < limit:
                        time.sleep(0.01)
                finally:
                    hook.subprocess.run = real_run

                self.assertTrue(thread.is_alive())
                self.assertFalse(lost.is_set())
                before_hb = json.loads((self.root / 'listener.json').read_text())['heartbeatAt']
                limit = time.monotonic() + 2
                renewed = before_hb
                while time.monotonic() < limit:
                    renewed = json.loads((self.root / 'listener.json').read_text())['heartbeatAt']
                    if renewed > before_hb:
                        break
                    time.sleep(0.01)
                self.assertGreater(renewed, before_hb)
        finally:
            stopped.set()
            thread.join(2)
        self.assertFalse(thread.is_alive())
        self.assertIn('Trident Claude lease watcher error', stderr.getvalue())

    def _wait_started(self, proc, marker, name, spawned):
        limit = spawned + PROCESS_START_LIMIT
        while not marker.exists():
            if proc.poll() is not None:
                self.fail(f'{name} exited with {proc.returncode} before it started')
            if time.monotonic() >= limit:
                self.fail(f'{name} did not start within {PROCESS_START_LIMIT:.0f} s')
            time.sleep(0.01)

    def _spawn_sleeper(self):
        """Start a stand-in parent process and return once it is running."""
        self._sleepers = getattr(self, '_sleepers', 0) + 1
        marker = self.root / f'sleeper-{self._sleepers}.started'
        spawned = time.monotonic()
        # It lives until the test kills it or closes its stdin, never by a timer of its own.
        child = subprocess.Popen([sys.executable, '-I', '-c',
                                  'import sys; open(sys.argv[1], "x").close(); sys.stdin.read()', str(marker)],
                                 stdin=subprocess.PIPE)
        self.addCleanup(self._stop_sleeper, child)
        # A child still waiting to start has no settled identity and may not die on SIGTERM in time.
        self._wait_started(child, marker, 'stand-in parent', spawned)
        return child

    def _stop_sleeper(self, child):
        if child.poll() is None:
            child.kill()
            child.wait(2)
        child.stdin.close()

    def _run_hook_subprocess(self, ignore_sigterm=False, shutdown_timeout='4', block_lease_write=False, fail_lease_write=False):
        (self.root / '.peer-mailbox/wake-control.json').write_text(json.dumps(self.control))
        hook_marker = self.root / 'hook-started'
        dummy_parent = None
        try:
            harness = (
                'import os\n'
                'open(os.environ["TEST_STARTED_MARKER"], "x").close()\n'
                'import importlib.util, io, json, subprocess, sys, time\n'
                'from pathlib import Path\n'
                'sys.dont_write_bytecode = True\n'
                'spec = importlib.util.spec_from_file_location("trident_hook", sys.argv[1])\n'
                'mod = importlib.util.module_from_spec(spec)\n'
                'spec.loader.exec_module(mod)\n'
                'if os.environ.get("TEST_STUB_PS") == "1":\n'
                '    real_run = subprocess.run\n'
                '    def stub_run(cmd, *a, **kw):\n'
                '        if isinstance(cmd, (list, tuple)) and cmd and cmd[0] == "/bin/ps":\n'
                '            pid = int(cmd[2])\n'
                '            try:\n'
                '                os.kill(pid, 0)\n'
                '            except OSError:\n'
                '                return subprocess.CompletedProcess(cmd, 1, stdout="", stderr="")\n'
                '            ppid = os.getppid() if pid == os.getpid() else 1\n'
                '            return subprocess.CompletedProcess(cmd, 0, stdout=f"{pid} {ppid} Thu Nov 19 14:00:00 2026 python3\\n", stderr="")\n'
                '        return real_run(cmd, *a, **kw)\n'
                '    mod.subprocess.run = stub_run\n'
                'if os.environ.get("TEST_BLOCK_LEASE_WRITE") == "1":\n'
                '    real_save = mod.save_record\n'
                '    def blocking_save(path, value):\n'
                '        if Path(path).name == "listener.json" and value.get("status") != "listening":\n'
                '            time.sleep(20)\n'
                '        return real_save(path, value)\n'
                '    mod.save_record = blocking_save\n'
                'if os.environ.get("TEST_FAIL_LEASE_WRITE") == "1":\n'
                '    real_save = mod.save_record\n'
                '    def failing_save(path, value):\n'
                '        if Path(path).name == "listener.json" and value.get("status") != "listening":\n'
                '            raise OSError("simulated lease write failure")\n'
                '        return real_save(path, value)\n'
                '    mod.save_record = failing_save\n'
                'if os.environ.get("TEST_IGNORE_SIGTERM") == "1":\n'
                '    import signal\n'
                '    original_listen = mod.wake.listen\n'
                '    def stubborn_listener(*args):\n'
                '        signal.signal(signal.SIGTERM, signal.SIG_IGN)\n'
                '        return original_listen(*args)\n'
                '    mod.wake.listen = stubborn_listener\n'
                'parent = json.loads(sys.stdin.readline())\n'
                'mod.native_parent = lambda: parent\n'
                'sys.argv = ["desktop-claude-hook.py", "--state", sys.argv[2], "--native-id", sys.argv[3], "--cwd", sys.argv[4], "--legacy-root", sys.argv[5], "--seconds", "20"]\n'
                'sys.stdin = io.StringIO(os.environ["TEST_HOOK_PAYLOAD"])\n'
                'raise SystemExit(mod.main())\n'
            )
            env = {
                **os.environ,
                'TEST_STARTED_MARKER': str(hook_marker),
                'TEST_HOOK_PAYLOAD': json.dumps({**self.payload, 'hook_event_name': 'SessionStart'}),
                'TRIDENT_HOOK_SHUTDOWN_TIMEOUT': shutdown_timeout,
                'TEST_STUB_PS': '0' if CAN_RUN_PS else '1',
                'TEST_IGNORE_SIGTERM': '1' if ignore_sigterm else '0',
                'TEST_BLOCK_LEASE_WRITE': '1' if block_lease_write else '0',
                'TEST_FAIL_LEASE_WRITE': '1' if fail_lease_write else '0',
            }
            hook_spawned = time.monotonic()
            hook_proc = subprocess.Popen(
                [sys.executable, '-I', '-c', harness, str(Path(__file__).with_name('desktop-claude-hook.py')),
                 str(self.root), self.native_id, str(self.root), str(self.root / 'absent-old-runtime')],
                env=env,
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
            )
            try:
                # Spawned before its parent so both starts wait in the exec queue together.
                dummy_parent = self._spawn_sleeper()
                parent_identity = hook.process_identity(dummy_parent.pid)
                self.assertIsNotNone(parent_identity)
                self._wait_started(hook_proc, hook_marker, 'hook', hook_spawned)
                # The hook holds before main() until it has its parent, so its 20 s window opens after this.
                hook_started = time.monotonic()
                hook_proc.stdin.write(json.dumps(parent_identity) + '\n')
                hook_proc.stdin.flush()
                # Readiness only, not the shutdown bound under test (npm test runs many suites at once).
                # Stay well inside the hook's 20 s --seconds window so a natural exit cannot pass as a forced one.
                limit = time.monotonic() + 10
                while time.monotonic() < limit:
                    if (self.root / 'listener.json').exists():
                        lease = json.loads((self.root / 'listener.json').read_text())
                        if lease.get('status') == 'listening':
                            break
                    if hook_proc.poll() is not None:
                        break
                    time.sleep(0.02)
                self.assertIsNone(hook_proc.poll(), hook_proc.stderr.read() if hook_proc.poll() is not None else '')
                self.assertTrue((self.root / 'listener.json').exists())
                self.assertEqual(json.loads((self.root / 'listener.json').read_text()).get('status'), 'listening')

                # Measure from parent loss so slow suite startup under load is not charged to shutdown.
                shutdown_started = time.monotonic()
                # Parent loss plus the 5 s bound must end before the hook's 20 s natural exit.
                self.assertLess(shutdown_started - hook_started, 12.0)
                dummy_parent.terminate()
                # Killed by this SIGTERM, so the parent was alive until shutdown_started.
                self.assertEqual(dummy_parent.wait(2), -signal.SIGTERM)

                returncode = hook_proc.wait(timeout=6)
                self.last_shutdown_seconds = time.monotonic() - shutdown_started
                stdout_data, stderr_data = hook_proc.communicate(timeout=2)
                self.assertEqual(returncode, 0, stderr_data)
                return stdout_data, stderr_data
            finally:
                if hook_proc.poll() is None:
                    hook_proc.kill()
                    hook_proc.wait(2)
                for stream in (hook_proc.stdin, hook_proc.stdout, hook_proc.stderr):
                    # A hook that died before reading its parent leaves an unflushable stdin; keep the real failure.
                    with contextlib.suppress(BrokenPipeError):
                        stream.close()
        finally:
            if dummy_parent is not None and dummy_parent.poll() is None:
                dummy_parent.kill()
                dummy_parent.wait(2)

    def test_parent_loss_runs_graceful_cleanup_before_exit(self):
        self._run_hook_subprocess(ignore_sigterm=False)
        self.assertEqual(json.loads((self.root / '.peer-mailbox/wake-state.json').read_text())['status'], 'stopped')
        lease = json.loads((self.root / 'listener.json').read_text())
        self.assertEqual(lease['status'], 'parent_lost')

    def test_parent_loss_forces_exit_after_bounded_wait_when_listener_hangs(self):
        self._run_hook_subprocess(ignore_sigterm=True, shutdown_timeout='0.2')
        self.assertLess(self.last_shutdown_seconds, 5.0)
        lease = json.loads((self.root / 'listener.json').read_text())
        self.assertEqual(lease['status'], 'parent_lost')

    def test_parent_loss_still_notifies_and_exits_when_lease_write_fails(self):
        child = self._spawn_sleeper()
        try:
            parent = hook.process_identity(child.pid)
            (self.root / '.peer-mailbox/wake-state.json').write_text(json.dumps({'pid': os.getpid(), 'status': 'listening'}))
            (self.root / 'listener.json').symlink_to(self.root / 'missing-target')
            child.terminate()
            child.wait(timeout=2)
            stopped = threading.Event()
            lost = threading.Event()
            stderr = io.StringIO()
            thread = threading.Thread(
                target=hook.watch_lease,
                args=(self.root, self.native_id, parent, stopped, 3),
                kwargs={'interval': 0.02, 'on_parent_lost': lost.set},
            )
            try:
                with contextlib.redirect_stderr(stderr):
                    thread.start()
                    self.assertTrue(lost.wait(2))
                    thread.join(2)
            finally:
                stopped.set()
                thread.join(2)
            self.assertFalse(thread.is_alive())
            self.assertIn('Trident Claude lease write error on exit', stderr.getvalue())
        finally:
            if child.poll() is None:
                child.kill()
                child.wait(timeout=2)

    def test_shutdown_timeout_rejects_non_finite_and_unbounded_values(self):
        for raw, expected in [('inf', 4.0), ('-inf', 4.0), ('nan', 4.0), ('not-a-number', 4.0), ('1e20', 30.0), ('0', 0.05), ('0.2', 0.2)]:
            self.assertEqual(hook.parse_shutdown_timeout(raw), expected)
        self._run_hook_subprocess(ignore_sigterm=False, shutdown_timeout='inf')
        self.assertEqual(json.loads((self.root / 'listener.json').read_text())['status'], 'parent_lost')

    def test_parent_loss_exits_within_bound_when_lease_write_blocks(self):
        self._run_hook_subprocess(ignore_sigterm=False, shutdown_timeout='0.2', block_lease_write=True)
        self.assertLess(self.last_shutdown_seconds, 5.0)
        self.assertEqual(json.loads((self.root / '.peer-mailbox/wake-state.json').read_text())['status'], 'stopped')

    def test_parent_loss_exits_within_bound_when_lease_write_raises(self):
        _stdout, stderr_data = self._run_hook_subprocess(ignore_sigterm=False, shutdown_timeout='0.2', fail_lease_write=True)
        self.assertLess(self.last_shutdown_seconds, 5.0)
        self.assertEqual(json.loads((self.root / '.peer-mailbox/wake-state.json').read_text())['status'], 'stopped')
        self.assertIn('simulated lease write failure', stderr_data)

    def _spawn_record_activity_worker(self, payload, parent, pause_on_read=False, report_lock_wait=False):
        worker = (
            'import importlib.util, json, os, sys\n'
            'from pathlib import Path\n'
            'sys.dont_write_bytecode = True\n'
            'spec = importlib.util.spec_from_file_location("trident_hook", sys.argv[1])\n'
            'mod = importlib.util.module_from_spec(spec)\n'
            'spec.loader.exec_module(mod)\n'
            'if os.environ.get("TEST_PAUSE_ON_READ") == "1":\n'
            '    real_read = mod.read_record\n'
            '    def pausing_read(path):\n'
            '        data = real_read(path)\n'
            '        if Path(path).name == "activity.json":\n'
            '            print("READ_DONE", flush=True)\n'
            '            sys.stdin.readline()\n'
            '        return data\n'
            '    mod.read_record = pausing_read\n'
            'if os.environ.get("TEST_REPORT_LOCK_WAIT") == "1":\n'
            '    real_flock = mod.fcntl.flock\n'
            '    reported = {"sent": False}\n'
            '    def tracking_flock(fd, op):\n'
            '        try:\n'
            '            return real_flock(fd, op)\n'
            '        except OSError:\n'
            '            if not reported["sent"]:\n'
            '                reported["sent"] = True\n'
            '                print("LOCK_WAIT", flush=True)\n'
            '            raise\n'
            '    mod.fcntl.flock = tracking_flock\n'
            'ok = mod.record_activity(Path(sys.argv[2]), json.loads(os.environ["TEST_PAYLOAD"]), json.loads(os.environ["TEST_PARENT"]))\n'
            'raise SystemExit(0 if ok else 2)\n'
        )
        return subprocess.Popen(
            [sys.executable, '-I', '-c', worker, str(Path(__file__).with_name('desktop-claude-hook.py')), str(self.root)],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            env={
                **os.environ,
                'TEST_PAYLOAD': json.dumps(payload),
                'TEST_PARENT': json.dumps(parent),
                'TEST_PAUSE_ON_READ': '1' if pause_on_read else '0',
                'TEST_REPORT_LOCK_WAIT': '1' if report_lock_wait else '0',
            },
        )

    def _close_proc(self, proc):
        if proc is None:
            return
        if proc.poll() is None:
            proc.kill()
            proc.wait(2)
        for stream in (proc.stdin, proc.stdout, proc.stderr):
            if stream is not None and not stream.closed:
                stream.close()

    def _readline_with_timeout(self, proc, expected, timeout=4.0):
        line = []
        done = threading.Event()

        def reader():
            line.append(proc.stdout.readline().strip())
            done.set()

        thread = threading.Thread(target=reader, daemon=True)
        thread.start()
        if not done.wait(timeout):
            self._close_proc(proc)
            thread.join(1)
            self.fail(f'Timed out waiting for {expected!r} from worker')
        if line[0] != expected:
            if proc.poll() is None:
                try:
                    proc.wait(timeout=1)
                except subprocess.TimeoutExpired:
                    proc.kill()
                    proc.wait(2)
            self.fail(f'Expected {expected!r} from worker, got {line[0]!r}: {proc.stderr.read()}')

    def test_activity_lock_prevents_config_change_from_clobbering_concurrent_user_prompt(self):
        parent = hook.process_identity(os.getpid())
        self.assertIsNotNone(parent)
        self.assertTrue(hook.record_activity(self.root, {**self.payload, 'hook_event_name': 'SessionStart'}, parent))

        # Scenario 1: ConfigChange reads idle first, UserPromptSubmit contends on the lock before ConfigChange writes.
        config_proc = self._spawn_record_activity_worker(self.payload, parent, pause_on_read=True)
        prompt_proc = None
        try:
            self._readline_with_timeout(config_proc, 'READ_DONE', timeout=4.0)
            prompt_proc = self._spawn_record_activity_worker(
                {**self.payload, 'hook_event_name': 'UserPromptSubmit'}, parent, report_lock_wait=True
            )
            self._readline_with_timeout(prompt_proc, 'LOCK_WAIT', timeout=4.0)
            self.assertIsNone(prompt_proc.poll())
            config_proc.stdin.write('GO\n')
            config_proc.stdin.flush()
            self.assertEqual(config_proc.wait(timeout=4), 0, config_proc.stderr.read())
            self.assertEqual(prompt_proc.wait(timeout=4), 0, prompt_proc.stderr.read())
            self.assertEqual(json.loads((self.root / 'activity.json').read_text())['state'], 'busy')
        finally:
            self._close_proc(config_proc)
            self._close_proc(prompt_proc)

        # Scenario 2: UserPromptSubmit pauses mid-update, ConfigChange contends on the lock and must preserve busy.
        self.assertTrue(hook.record_activity(self.root, {**self.payload, 'hook_event_name': 'Stop'}, parent))
        prompt_proc = self._spawn_record_activity_worker(
            {**self.payload, 'hook_event_name': 'UserPromptSubmit'}, parent, pause_on_read=True
        )
        config_proc = None
        try:
            self._readline_with_timeout(prompt_proc, 'READ_DONE', timeout=4.0)
            config_proc = self._spawn_record_activity_worker(self.payload, parent, report_lock_wait=True)
            self._readline_with_timeout(config_proc, 'LOCK_WAIT', timeout=4.0)
            self.assertIsNone(config_proc.poll())
            prompt_proc.stdin.write('GO\n')
            prompt_proc.stdin.flush()
            self.assertEqual(prompt_proc.wait(timeout=4), 0, prompt_proc.stderr.read())
            self.assertEqual(config_proc.wait(timeout=4), 0, config_proc.stderr.read())
            self.assertEqual(json.loads((self.root / 'activity.json').read_text())['state'], 'busy')
        finally:
            self._close_proc(prompt_proc)
            self._close_proc(config_proc)

    def test_activity_lock_timeout_skips_write_and_returns_without_blocking_hook(self):
        parent = hook.process_identity(os.getpid())
        self.assertIsNotNone(parent)
        self.assertTrue(hook.record_activity(self.root, {**self.payload, 'hook_event_name': 'SessionStart'}, parent))

        holder_code = (
            'import fcntl, os, sys\n'
            'fd = os.open(sys.argv[1], os.O_CREAT | os.O_RDWR, 0o600)\n'
            'fcntl.flock(fd, fcntl.LOCK_EX)\n'
            'print("LOCKED", flush=True)\n'
            'sys.stdin.readline()\n'
        )
        holder = subprocess.Popen(
            [sys.executable, '-I', '-c', holder_code, str(self.root / 'activity.lock')],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )
        try:
            self._readline_with_timeout(holder, 'LOCKED', timeout=4.0)
            direct_code = (
                'import importlib.util, json, os, sys\n'
                'from pathlib import Path\n'
                'sys.dont_write_bytecode = True\n'
                'spec = importlib.util.spec_from_file_location("trident_hook", sys.argv[1])\n'
                'mod = importlib.util.module_from_spec(spec)\n'
                'spec.loader.exec_module(mod)\n'
                'ok = mod.record_activity(Path(sys.argv[2]), json.loads(os.environ["TEST_HOOK_PAYLOAD"]), json.loads(os.environ["TEST_PARENT_IDENTITY"]), timeout=0.15)\n'
                'raise SystemExit(0 if ok else 2)\n'
            )
            started = time.monotonic()
            direct_result = subprocess.run(
                [sys.executable, '-I', '-c', direct_code, str(Path(__file__).with_name('desktop-claude-hook.py')), str(self.root)],
                env={
                    **os.environ,
                    'TEST_PARENT_IDENTITY': json.dumps(parent),
                    'TEST_HOOK_PAYLOAD': json.dumps({**self.payload, 'hook_event_name': 'UserPromptSubmit'}),
                },
                capture_output=True,
                text=True,
                timeout=4,
            )
            elapsed = time.monotonic() - started
            self.assertEqual(direct_result.returncode, 2, direct_result.stderr)
            self.assertGreaterEqual(elapsed, 0.1)
            self.assertLess(elapsed, 2.0)
            self.assertIn('Trident Claude activity lock timeout', direct_result.stderr)
            self.assertEqual(json.loads((self.root / 'activity.json').read_text())['state'], 'idle')

            (self.root / '.peer-mailbox/wake-control.json').write_text(json.dumps(self.control))
            harness = (
                'import importlib.util, io, json, os, sys\n'
                'sys.dont_write_bytecode = True\n'
                'spec = importlib.util.spec_from_file_location("trident_hook", sys.argv[1])\n'
                'mod = importlib.util.module_from_spec(spec)\n'
                'spec.loader.exec_module(mod)\n'
                'parent = json.loads(os.environ["TEST_PARENT_IDENTITY"])\n'
                'mod.native_parent = lambda: parent\n'
                'sys.argv = ["desktop-claude-hook.py", "--state", sys.argv[2], "--native-id", sys.argv[3], "--cwd", sys.argv[4], "--legacy-root", sys.argv[5], "--seconds", "20"]\n'
                'sys.stdin = io.StringIO(os.environ["TEST_HOOK_PAYLOAD"])\n'
                'raise SystemExit(mod.main())\n'
            )
            started = time.monotonic()
            result = subprocess.run(
                [sys.executable, '-I', '-c', harness, str(Path(__file__).with_name('desktop-claude-hook.py')),
                 str(self.root), self.native_id, str(self.root), str(self.root / 'absent-old-runtime')],
                env={
                    **os.environ,
                    'TEST_PARENT_IDENTITY': json.dumps(parent),
                    'TEST_HOOK_PAYLOAD': json.dumps({**self.payload, 'hook_event_name': 'SessionEnd'}),
                    'TRIDENT_HOOK_LOCK_TIMEOUT': '0.15',
                },
                capture_output=True,
                text=True,
                timeout=4,
            )
            elapsed = time.monotonic() - started
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertLess(elapsed, 2.0)
            self.assertIn('Trident Claude activity lock timeout', result.stderr)
            self.assertEqual(json.loads((self.root / 'activity.json').read_text())['state'], 'idle')

            # UserPromptSubmit through main() must also exit immediately on lock timeout without starting watcher or listener.
            prompt_harness = (
                'import importlib.util, io, json, os, sys\n'
                'from pathlib import Path\n'
                'sys.dont_write_bytecode = True\n'
                'spec = importlib.util.spec_from_file_location("trident_hook", sys.argv[1])\n'
                'mod = importlib.util.module_from_spec(spec)\n'
                'spec.loader.exec_module(mod)\n'
                'parent = json.loads(os.environ["TEST_PARENT_IDENTITY"])\n'
                'mod.native_parent = lambda: parent\n'
                'state_dir = Path(sys.argv[2])\n'
                'def unexpected_watcher(*args, **kwargs):\n'
                '    (state_dir / "watcher-started.txt").write_text("started")\n'
                'mod.watch_lease = unexpected_watcher\n'
                'sys.argv = ["desktop-claude-hook.py", "--state", sys.argv[2], "--native-id", sys.argv[3], "--cwd", sys.argv[4], "--legacy-root", sys.argv[5], "--seconds", "20"]\n'
                'sys.stdin = io.StringIO(os.environ["TEST_HOOK_PAYLOAD"])\n'
                'raise SystemExit(mod.main())\n'
            )
            started = time.monotonic()
            prompt_result = subprocess.run(
                [sys.executable, '-I', '-c', prompt_harness, str(Path(__file__).with_name('desktop-claude-hook.py')),
                 str(self.root), self.native_id, str(self.root), str(self.root / 'absent-old-runtime')],
                env={
                    **os.environ,
                    'TEST_PARENT_IDENTITY': json.dumps(parent),
                    'TEST_HOOK_PAYLOAD': json.dumps({**self.payload, 'hook_event_name': 'UserPromptSubmit'}),
                    'TRIDENT_HOOK_LOCK_TIMEOUT': '0.15',
                },
                capture_output=True,
                text=True,
                timeout=4,
            )
            elapsed = time.monotonic() - started
            self.assertEqual(prompt_result.returncode, 0, prompt_result.stderr)
            self.assertLess(elapsed, 2.0)
            self.assertIn('Trident Claude activity lock timeout', prompt_result.stderr)
            activity = json.loads((self.root / 'activity.json').read_text())
            self.assertEqual(activity['state'], 'idle')
            self.assertEqual(activity['event'], 'SessionStart')
            self.assertFalse((self.root / 'watcher-started.txt').exists())
            self.assertFalse((self.root / '.peer-mailbox/wake-state.json').exists())
            self.assertFalse((self.root / 'listener.json').exists())
        finally:
            if holder.poll() is None:
                holder.stdin.close()
                try:
                    holder.wait(timeout=2)
                except subprocess.TimeoutExpired:
                    holder.kill()
                    holder.wait(2)
            self._close_proc(holder)

    def test_activity_lock_refuses_symlinks_and_enforces_0600_permissions(self):
        parent = hook.process_identity(os.getpid())
        self.assertIsNotNone(parent)
        lock_path = self.root / 'activity.lock'
        lock_path.write_text('')
        os.chmod(lock_path, 0o644)
        self.assertTrue(hook.record_activity(self.root, {**self.payload, 'hook_event_name': 'SessionStart'}, parent))
        self.assertEqual(lock_path.stat().st_mode & 0o777, 0o600)

        lock_path.unlink()
        outside = self.root / 'outside-target.txt'
        lock_path.symlink_to(outside)
        with self.assertRaises(ValueError):
            hook.record_activity(self.root, {**self.payload, 'hook_event_name': 'UserPromptSubmit'}, parent)
        self.assertFalse(outside.exists())
        self.assertEqual(json.loads((self.root / 'activity.json').read_text())['state'], 'idle')


if __name__ == '__main__':
    unittest.main()

"""Run after the npm backend build on Windows with Node, rg, pnpm and pywin32."""
import contextlib
import hashlib
import http.client
import json
import os
from pathlib import Path
import shutil
import socket
import subprocess
import tempfile
import time
import unittest

import win32job
import win32process

ROOT = Path(__file__).resolve().parents[1]
APP = ROOT / 'apps/kimi-code'
CORE = ROOT / 'packages/agent-core-v2'
NODE = shutil.which('node')
MIB = 1024 * 1024


def until(read, accept, seconds=60):
    end = time.monotonic() + seconds
    while True:
        value = read()
        if accept(value):
            return value
        if time.monotonic() >= end:
            raise TimeoutError('Backend state did not settle')
        time.sleep(.1)


class BackendTest(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory(prefix='kiki-backend-')))
        self.home = self.root / 'home'
        self.home.mkdir()
        self.env = {k: v for k, v in os.environ.items() if k.upper() in {
            'SYSTEMROOT', 'SYSTEMDRIVE', 'WINDIR', 'COMSPEC', 'PATH', 'PATHEXT',
            'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE', 'PROGRAMFILES', 'ALLUSERSPROFILE'}}
        self.env.update({k: str(self.root) for k in ['HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'TEMP', 'TMP']})
        self.env.update(KIKI_HOME=str(self.home), KIMI_CODE_HOME=str(self.home))
        self.job = win32job.CreateJobObject(None, '')
        self.addCleanup(self.job.Close)
        self.ports = set()
        self.children = []
        self.addCleanup(self.reap)
        info = win32job.QueryInformationJobObject(self.job, win32job.JobObjectExtendedLimitInformation)
        info['BasicLimitInformation']['LimitFlags'] |= win32job.JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
        win32job.SetInformationJobObject(self.job, win32job.JobObjectExtendedLimitInformation, info)

    def spawn(self, *args, stdin=None):
        p = subprocess.Popen([NODE, *args], cwd=self.root, env=self.env, stdin=stdin, stdout=subprocess.PIPE,
                             stderr=subprocess.STDOUT, creationflags=subprocess.CREATE_NO_WINDOW)
        self.children.append(p)
        win32job.AssignProcessToJobObject(self.job, int(p._handle))
        return p

    def reap(self):
        win32job.TerminateJobObject(self.job, 1)
        for child in self.children:
            child.wait(10)
            child.stdout.close()
        until(self.active, lambda n: n == 0, 10)
        for port in self.ports:
            self.assert_closed(port)
        print('Job empty; listeners closed', sorted(self.ports), flush=True)

    def assert_closed(self, port):
        with socket.socket() as client:
            client.settimeout(1)
            self.assertNotEqual(client.connect_ex(('127.0.0.1', port)), 0)

    def active(self):
        return win32job.QueryInformationJobObject(self.job, win32job.JobObjectBasicAccountingInformation)['ActiveProcesses']

    def stopped(self):
        writer = until(self.status, lambda s: s['writer']['phase'] == 'exited')['writer']
        self.assertEqual(writer['exitReceipt']['resourcesAfter'], 0)
        until(win32process.EnumProcesses, lambda pids: writer['pid'] not in pids, 15)
        self.assert_closed(writer['port'])

    def test_grep(self):
        info = win32job.QueryInformationJobObject(self.job, win32job.JobObjectExtendedLimitInformation)
        info['BasicLimitInformation']['LimitFlags'] |= win32job.JOB_OBJECT_LIMIT_PROCESS_MEMORY
        info['ProcessMemoryLimit'] = 320 * MIB
        win32job.SetInformationJobObject(self.job, win32job.JobObjectExtendedLimitInformation, info)
        job = win32job.QueryInformationJobObject(self.job, win32job.JobObjectExtendedLimitInformation)
        self.assertEqual(job['ProcessMemoryLimit'], 320 * MIB)
        print('node', NODE, 'process limit', job['ProcessMemoryLimit'], flush=True)
        out = self.enterContext(tempfile.TemporaryDirectory(dir=APP))
        fixture = CORE / 'test/os/backends/node-local/tools/grep-memory.mjs'
        subprocess.run([shutil.which('pnpm.cmd'), 'exec', 'tsdown', str(fixture), '--config', 'tsdown.config.ts', '--out-dir', out], cwd=APP, check=True, timeout=90)
        shutil.copytree(APP / 'native/search-native', Path(out) / 'node_modules/@kiki/search-native')
        addon = 'prebuilds/win32-x64/search-native.node'
        roots = (ROOT / 'packages/search-native', APP / 'native/search-native', Path(out) / 'node_modules/@kiki/search-native')
        hashes = [hashlib.sha256((root / addon).read_bytes()).hexdigest() for root in roots]
        print('source, npm and loaded addon', hashes, flush=True)
        self.assertEqual(len(set(hashes)), 1)
        self.env['NODE_PATH'] = str(CORE / 'node_modules')
        block = (b'z' * 127 + b'\n') * (MIB // 128)
        tail = b'needle\nsecond\n'

        def write_sample(path, length, binary=False):
            blocks, remainder = divmod(length - (1 if binary else len(tail)), MIB)
            with path.open('wb') as f:
                if binary:
                    f.write(b'\0')
                for _ in range(blocks):
                    f.write(block)
                if remainder:
                    f.write(block[:remainder - 1] + b'\n')
                if not binary:
                    f.write(tail)
            self.assertEqual(path.stat().st_size, length)

        limit = 8 * MIB
        cases = [
            (limit - 1, 1, False), (limit - 1, 12, False),
            (7 * MIB, 12, False), (7 * MIB + len(tail), 12, False),
            (limit, 12, False), (limit + 1, 12, False),
            (129 * MIB + len(tail), 1, False), (257 * MIB + len(tail), 1, False),
            (20 * MIB + len(tail), 12, False), (20 * MIB + 1, 12, True),
        ]
        for length, count, binary in cases:
            with self.subTest(length=length, count=count, binary=binary), tempfile.TemporaryDirectory(dir=self.root) as folder:
                path = Path(folder) / 'one.txt'
                write_sample(path, length, binary)
                for i in range(count - 1):
                    os.link(path, path.with_name(f'{i}.txt'))
                print('bytes', length, 'files', count, 'binary', binary, flush=True)
                expected = [x.name for x in Path(folder).iterdir()]
                if binary:
                    path.with_name('small.txt').write_bytes(tail)
                    expected = ['small.txt']
                    self.run_grep(out, folder, 'native', expected)
                    write_sample(path.with_name('large.txt'), 129 * MIB + len(tail))
                    expected.append('large.txt')
                self.run_grep(out, folder, 'auto' if length < limit else 'rg', expected)

        with tempfile.TemporaryDirectory(dir=self.root) as folder:
            path = Path(folder) / 'one.txt'
            path.write_bytes(b'z' * (7 * MIB - 15) + b'\n' + tail)
            self.assertEqual(path.stat().st_size, 7 * MIB)
            for i in range(11):
                os.link(path, path.with_name(f'{i}.txt'))
            self.env['GREP_TEST_PATTERN'] = 'needle'
            with self.subTest(case='long first line'):
                self.run_grep(out, folder, 'rg', [p.name for p in Path(folder).iterdir()])
            del self.env['GREP_TEST_PATTERN']

        with tempfile.TemporaryDirectory(dir=self.root) as folder:
            path = Path(folder) / 'one.txt'
            path.write_bytes(b'needle' + b'z' * (limit - 15) + b'\nsecond\n')
            self.assertEqual(path.stat().st_size, limit - 1)
            self.env['GREP_TEST_CONTENT'] = '1'
            for budget in (None, 4 * MIB):
                if budget is not None:
                    self.env['KIKI_GREP_HEAP_BYTES'] = str(budget)
                with self.subTest(case='long content', budget=budget):
                    self.run_grep(out, folder, 'rg', ['one.txt'])
            del self.env['GREP_TEST_CONTENT'], self.env['KIKI_GREP_HEAP_BYTES']
            path.write_bytes(b'\xff\xfe' + 'needle\nsecond\n'.encode('utf-16-le'))
            self.run_grep(out, folder, 'native', ['one.txt'])
            write_sample(path, MIB + len(tail))
            self.env['KIKI_GREP_HEAP_BYTES'] = '0'
            self.run_grep(out, folder, 'native', ['one.txt'])
            write_sample(path, 9 * MIB + len(tail))
            self.env['KIKI_GREP_HEAP_BYTES'] = str(16 * MIB)
            self.run_grep(out, folder, 'auto', ['one.txt'])

    def run_grep(self, out, folder, engine, expected):
        p = self.spawn(Path(out) / 'main.mjs', folder, engine, *expected, stdin=subprocess.PIPE)
        result = p.communicate(b'start', timeout=60)[0].decode(errors='replace')
        print(engine, expected, hex(p.returncode), result[:500], flush=True)
        self.assertEqual(p.returncode, 0)
        receipt = json.loads(result.splitlines()[-1])
        self.assertEqual(receipt['paths'], len(expected))
        self.assertEqual(Path(receipt['addon']).resolve(), Path(out, 'node_modules/@kiki/search-native/prebuilds/win32-x64/search-native.node').resolve())
        until(self.active, lambda n: n == 0, 10)

    def cli(self, *args, expect_success=True):
        p = self.spawn('--use-system-ca', '--max-old-space-size=8192', APP / 'dist/main.mjs', *args, '--home', self.home, '--json')
        if args[:2] == ('runtime', 'supervise'):
            return p
        output = p.communicate(timeout=75)[0]
        self.assertEqual(p.returncode, 0 if expect_success else 1, args[:2])
        if expect_success and args[0] == 'runtime':
            return json.loads(output.splitlines()[-1])

    def status(self):
        state = self.cli('runtime', 'status')
        if not state.get('writer', {}).get('port'):
            return state
        writer = state['writer']
        self.ports.add(writer['port'])
        print('writer', writer['pid'], writer['phase'], state.get('operation', {}).get('phase'), flush=True)
        return state

    def request(self, writer, path, body=None):
        token = (self.home / 'server.local-owner').read_text().strip()
        with contextlib.closing(http.client.HTTPConnection('127.0.0.1', writer['port'], timeout=15)) as client:
            client.request('GET' if body is None else 'POST', f'/api/{path}', None if body is None else json.dumps(body),
                           {'authorization': f'Bearer {token}', 'content-type': 'application/json'})
            response = client.getresponse()
            self.assertEqual(response.status, 200)
            return json.loads(response.read())

    def supervise(self):
        self.cli('runtime', 'supervise', '--port', '0')
        endpoint = self.home / 'runtime/controller.json'
        until(endpoint.exists, bool)
        self.ports.add(json.loads(endpoint.read_text())['port'])
        return until(self.status, lambda s: s.get('writer', {}).get('phase') == 'ready')['writer']

    def restart_and_stop(self, mode):
        first = self.supervise()
        self.assertEqual(self.request(first, 'meta')['data']['storage_mode'], mode)
        operation = self.cli('runtime', 'restart')['operation']
        state = until(self.status, lambda s: s['operation']['phase'] == 'completed')
        self.assertEqual(state['operation']['id'], operation['id'])
        self.assertNotEqual(first['pid'], state['writer']['pid'])
        self.assertEqual(state['writer']['phase'], 'ready')
        self.assertEqual(self.request(state['writer'], 'meta')['data']['storage_mode'], mode)
        until(win32process.EnumProcesses, lambda pids: first['pid'] not in pids, 15)
        self.cli('runtime', 'cancel', operation['id'], expect_success=False)
        self.assertEqual(self.status()['operation']['phase'], 'completed')
        self.cli('serve', '--stop')
        self.stopped()

    def test_normal(self):
        self.restart_and_stop('normal')

    def test_legacy(self):
        (self.home / 'store/thread-mailbox-v3').mkdir(parents=True)
        self.restart_and_stop('maintenance')

    def test_cancel_during_migration(self):
        legacy = self.home / 'store/thread-mailbox-v1'
        legacy.mkdir(parents=True)
        for i in range(4096):
            (legacy / f'{i}.bak').touch()
        writer = self.supervise()
        self.assertEqual(self.request(writer, 'storage', {'action': 'migrate'})['code'], 0)
        storage = lambda: self.request(writer, 'storage')['data']['status']
        until(storage, lambda s: s['phase'] == 'backing_up')
        operation = self.cli('runtime', 'restart')['operation']
        self.assertEqual(operation['phase'], 'draining')
        cancelled = self.cli('runtime', 'cancel', operation['id'])
        self.assertEqual(cancelled['operation']['phase'], 'cancelled')
        self.assertEqual(cancelled['writer']['phase'], 'ready')
        current = self.status()['writer']
        self.assertEqual((current['pid'], current['phase']), (writer['pid'], 'ready'))
        self.assertEqual(storage()['state'], 'running')
        self.assertEqual(self.request(writer, 'storage', {'action': 'cancel'})['code'], 0)
        until(storage, lambda s: s['state'] not in ('running', 'cancelling'))
        self.cli('serve', '--stop')
        self.stopped()

    def test_desktop(self):
        (self.home / 'store/thread-mailbox-v3').mkdir(parents=True)
        self.env['KIKI_DESKTOP_BUNDLED'] = '1'
        writer = self.supervise()
        lifecycle = lambda action: self.request(writer, 'desktop-lifecycle', {'action': action, 'server_id': writer['serverId'], 'consent': True, 'interrupt_work': False})
        for action in ['prepare-update', 'cancel-update']:
            self.assertEqual(lifecycle(action)['code'], 40925)
            self.assertEqual(self.request(writer, 'meta')['data']['server_id'], writer['serverId'])
            self.assertEqual(self.status()['writer']['pid'], writer['pid'])
        self.assertEqual(lifecycle('quit')['code'], 0)
        self.stopped()


if __name__ == '__main__':
    unittest.main(verbosity=2)

import assert from 'node:assert/strict';
import { subscribe } from 'node:diagnostics_channel';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import { basename } from 'node:path';
import { GrepTool } from '#/agent/tools/os/grep/grepTool';
import { GrepInputSchema } from '#/agent/tools/os/grep/grep';
import { LocalRuntime } from '#/runtime/localRuntime';
import { HostProcessService } from '#/os/backends/node-local/hostProcessService';
import { HostFileSystem } from '#/os/backends/node-local/hostFsService';
import { noopTelemetryService } from '#/app/telemetry/telemetry';
import { getSearchNative } from '#/os/backends/node-local/tools/searchNative';

const [root, engine, ...expected] = process.argv.slice(2);
const pattern = process.env.GREP_TEST_PATTERN ?? 'needle.*?second';
const content = process.env.GREP_TEST_CONTENT === '1';
await once(process.stdin, 'data');
assert.ok(getSearchNative().isNativeSearchAvailable());
const runtime = new LocalRuntime('example', { pathClass: 'win32', osKind: 'Windows', homeDir: root, shellName: 'bash' }, new HostFileSystem(), new HostProcessService());
const tool = new GrepTool({ inspect: () => runtime, acquire: () => ({ runtime, dispose() {} }) }, { workDir: root, additionalDirs: [] }, noopTelemetryService);
const children = [];
subscribe('child_process', ({ process: child }) => children.push(child));
try {
  const start = process.resourceUsage().maxRSS;
  const execution = await tool.resolveExecution(GrepInputSchema.parse({ pattern, multiline: true, output_mode: content ? 'content' : 'files_with_matches' }));
  const result = await execution.execute({ signal: new AbortController().signal, toolCallId: 'memory-test' });
  assert.ok(!result.isError);
  if (content) {
    assert.ok(result.output.startsWith('one.txt:1:needlezzz'));
    assert.ok(result.output.endsWith('\none.txt:2:second'));
    assert.ok(result.output.includes('omitted end of long line') || result.output.length === 8_388_626);
  } else {
    assert.deepEqual(result.output.split('\n').toSorted(), expected.toSorted());
  }
  const searches = children.filter(child => /^rg(?:\.exe)?$/i.test(basename(child.spawnfile)) && child.spawnargs.includes(pattern));
  if (engine === 'auto') assert.ok(searches.length <= 1);
  else assert.equal(searches.length, engine === 'native' ? 0 : 1);
  for (const child of searches) {
    assert.deepEqual(child.spawnargs.slice(1, 3), ['-j', '1']);
    assert.equal(child.exitCode, 0);
  }
  const addons = Object.keys(createRequire(import.meta.url).cache).filter(path => basename(path) === 'search-native.node');
  assert.equal(addons.length, 1);
  process.stdout.write(JSON.stringify({
    pid: process.pid, paths: expected.length, chars: result.output.length,
    rg: searches.map(child => child.spawnfile), peakGrowthKiB: process.resourceUsage().maxRSS - start,
    pattern, content, heap: process.env.KIKI_GREP_HEAP_BYTES ?? 'default', addon: addons[0],
  }) + '\n');
} finally {
  await runtime.dispose();
}

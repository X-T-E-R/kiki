import assert from 'node:assert/strict';
import { subscribe } from 'node:diagnostics_channel';
import { once } from 'node:events';
import { basename } from 'node:path';
import { GrepTool } from '#/agent/tools/os/grep/grepTool';
import { GrepInputSchema } from '#/agent/tools/os/grep/grep';
import { LocalRuntime } from '#/runtime/localRuntime';
import { HostProcessService } from '#/os/backends/node-local/hostProcessService';
import { HostFileSystem } from '#/os/backends/node-local/hostFsService';
import { noopTelemetryService } from '#/app/telemetry/telemetry';
import { getSearchNative } from '#/os/backends/node-local/tools/searchNative';

const [root, engine, ...expected] = process.argv.slice(2);
await once(process.stdin, 'data');
assert.ok(getSearchNative().isNativeSearchAvailable());
const runtime = new LocalRuntime('example', { pathClass: 'win32', osKind: 'Windows', homeDir: root, shellName: 'bash' }, new HostFileSystem(), new HostProcessService());
const tool = new GrepTool({ inspect: () => runtime, acquire: () => ({ runtime, dispose() {} }) }, { workDir: root, additionalDirs: [] }, noopTelemetryService);
const children = [];
subscribe('child_process', ({ process: child }) => children.push(child));
try {
  const start = process.resourceUsage().maxRSS;
  const execution = await tool.resolveExecution(GrepInputSchema.parse({ pattern: 'needle.*?second', multiline: true, output_mode: 'files_with_matches' }));
  const result = await execution.execute({ signal: new AbortController().signal, toolCallId: 'memory-test' });
  assert.deepEqual(result.output.split('\n').toSorted(), expected.toSorted());
  const searches = children.filter(child => /^rg(?:\.exe)?$/i.test(basename(child.spawnfile)) && child.spawnargs.includes('needle.*?second'));
  if (engine === 'auto') assert.ok(searches.length <= 1);
  else assert.equal(searches.length, engine === 'native' ? 0 : 1);
  for (const child of searches) {
    assert.deepEqual(child.spawnargs.slice(1, 3), ['-j', '1']);
    assert.equal(child.exitCode, 0);
  }
  process.stdout.write(JSON.stringify({ pid: process.pid, paths: expected.length, rg: searches.map(child => child.spawnfile), peakGrowthKiB: process.resourceUsage().maxRSS - start }) + '\n');
} finally {
  await runtime.dispose();
}

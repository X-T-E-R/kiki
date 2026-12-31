import { once } from 'node:events';
import { writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { buildWindowsProcessHelper } from '../../../../packages/agent-core-v2/scripts/build-windows-process-helper.mjs';
import { PluginHost } from '../../../../packages/agent-core-v2/src/app/plugin/host';

const [home, action] = process.argv.slice(2);
process.env.KIKI_WINDOWS_PROCESS_HELPER = (await buildWindowsProcessHelper({ outputDir: home })).path;
const host = new PluginHost('mixed', join(home, 'entry.mjs'), [], [], [], undefined, home);
const controller = new AbortController();
const invoke = (slot, kind) => host.invokeSlot({ pluginId: 'mixed', generation: 1, slot, payload: { kind }, signal: controller.signal }, {});
const { value } = await invoke('E5:prompt-context', 'prompt-context');
const server = createServer((request, response) => {
  let body = '';
  request.setEncoding('utf8').on('data', chunk => { body += chunk; });
  request.once('end', () => {
    const data = JSON.parse(body);
    if (request.method !== 'POST' || request.url !== '/api/desktop-lifecycle' || data.action !== action ||
        data.server_id !== 'managed-test' || !data.consent || !data.interrupt_work) {
      response.writeHead(400).end();
      return;
    }
    response.end(JSON.stringify({ code: 0, data: { ok: true } }));
    setImmediate(() => {
      controller.abort();
      server.close();
    });
  });
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
writeFileSync(join(home, 'ready'), JSON.stringify({ ...value, port: server.address().port }));
try {
  await invoke('E12:server-gui-slots', 'http-route');
} catch (error) {
  writeFileSync(join(home, 'outcome'), JSON.stringify({ code: error.code, cleanup: error.details?.cleanupComplete }));
}

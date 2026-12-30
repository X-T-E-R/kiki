import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';

function identity(context) {
  const { homeId, workspaceId, sessionId, principal, origin, agentId, panelId, panelInstanceId, callId, generation } = context;
  return { homeId, workspaceId, sessionId, principal, origin, agentId, panelId, panelInstanceId, callId, generation };
}

export function register(api) {
  const path = new URL('./kimi.plugin.json', import.meta.url);
  const manifest = JSON.parse(readFileSync(path, 'utf8'));
  const definition = manifest['x-kiki'].tools.find(tool => tool.name === 'InspectScope');
  if (definition) api.registerTool(definition, async (args, context) => {
    if (args.wait) {
      await context.bindControl({ runtimeInstance: 'device', emergencyEpoch: args.epoch ?? '9007199254740992', domains: ['local'] });
      context.progress({ kind: 'status', text: 'pending' });
      await new Promise(resolve => context.signal.addEventListener('abort', () => {
        writeFileSync(args.abortedPath, context.signal.reason.name);
        resolve();
      }, { once: true }));
    }
    return { output: JSON.stringify(identity(context)) };
  });
}

export async function handlePanelRequest(action, args, context) {
  if (args?.inputPath) appendFileSync(args.inputPath, `${action}\n`);
  if (action === 'control') return context.reportControl(args);
  if (action === 'wait') {
    await new Promise(resolve => context.signal.addEventListener('abort', () => {
      writeFileSync(args.abortedPath, 'request aborted');
      resolve();
    }, { once: true }));
  }
  return identity(context);
}

export async function openPanelStream(name, args, session, context) {
  if (args?.startedPath) writeFileSync(args.startedPath, 'started');
  context.signal.addEventListener('abort', () => {
    if (args?.abortedPath) writeFileSync(args.abortedPath, 'aborted');
  }, { once: true });
  if (name === 'catalog') {
    session.onText(text => {
      if (args?.inputPath) appendFileSync(args.inputPath, `${text}\n`);
      if (text === 'stop') {
        void context.reportControl({ runtimeInstance: 'device', emergencyEpoch: '9007199254740993', latched: true, affectedDomains: ['local'] })
          .then(receipt => session.sendText(receipt), error => session.sendText({ error: error.message }));
      } else session.sendText(text);
    });
    session.onBinary(() => { if (args?.inputPath) appendFileSync(args.inputPath, 'binary\n'); });
    return identity(context);
  }
  if (name === 'slow') {
    await new Promise((resolve) => setTimeout(resolve, 3000));
    if (args?.completedPath) writeFileSync(args.completedPath, 'completed');
  }
  if (name === 'fail') throw new Error('Stream fixture failure');
  session.sendBinary(new Uint8Array([0, 255, 2, 3]));
  session.sendText({ hello: name });
  const handlers = {
    onBinary: (chunk) => {
      if (args?.inputPath) appendFileSync(args.inputPath, 'binary\n');
      session.sendBinary(chunk);
    },
    onText: (text) => {
      if (args?.inputPath) appendFileSync(args.inputPath, `${text}\n`);
      if (text === 'exit') { process.exit(0); return; }
      if (text === 'close') session.close('Plugin finished');
      else session.sendText(text);
    },
    onClose: (reason) => {
      if (args?.closedPath) writeFileSync(args.closedPath, JSON.stringify({ reason, aborted: context.signal.aborted }));
    },
  };
  if (name === 'handlers') return { result: { protocol: 'h264-scrcpy-v1' }, ...handlers };
  session.onBinary(handlers.onBinary);
  session.onText(handlers.onText);
  session.onClose(handlers.onClose);
  return { protocol: 'h264-scrcpy-v1', width: 1080, height: 1920, panelId: context.panelId, sessionId: context.sessionId, workspaceId: context.workspaceId };
}

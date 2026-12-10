import { readFileSync } from 'node:fs';

const manifest = JSON.parse(readFileSync(new URL('./kimi.plugin.json', import.meta.url), 'utf8'));

export function register(api) {
  api.registerTool(manifest['x-kiki'].tools[0], (args, context) => ({
    output: JSON.stringify({
      pid: process.pid,
      supplied: args.chatId,
      chatId: context.chatId,
      isUndefined: context.chatId === undefined,
    }),
  }));
}

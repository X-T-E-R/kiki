import { register } from 'node:module';
import { register as registerTsx } from 'tsx/esm/api';

registerTsx();
register('./dev-hooks.mjs', import.meta.url);

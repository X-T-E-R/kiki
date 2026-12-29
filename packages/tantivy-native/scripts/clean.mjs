import { rmSync } from 'node:fs';
import { resolve } from 'node:path';

const packageRoot = resolve(import.meta.dirname, '..');
rmSync(resolve(packageRoot, 'prebuilds'), { recursive: true, force: true });

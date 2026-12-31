import { execFile } from 'node:child_process';
import { readFile, readdir, readlink } from 'node:fs/promises';
import { endianness } from 'node:os';
import { promisify } from 'node:util';
import { queryWin32TcpOwner } from '#/persistence/backends/node-fs/sparseFile';

const execute = promisify(execFile);

interface Owner {
  readonly address: string;
  readonly identity: string;
}

function addresses(host: string): string[] {
  return host === 'localhost' ? ['127.0.0.1', '::1'] : [host];
}

async function macOwner(host: string, port: number, peerPort: number, signal?: AbortSignal): Promise<Owner | undefined> {
  const options = { signal, env: { LC_ALL: 'C' } };
  const { stdout } = await execute('/usr/sbin/lsof', ['-nP', '-a', `-iTCP:${port}`, `-sTCP:${peerPort ? 'LISTEN,ESTABLISHED' : 'LISTEN'}`, '-Fpnt'], options)
    .catch((error: unknown) => {
      if (error instanceof Error && 'code' in error && error.code === 1) return { stdout: '' };
      throw error;
    });
  let pid = '', family = '', owner = '', peer = '', address = '';
  for (const field of stdout.split('\n')) {
    if (field.startsWith('p')) pid = field.slice(1);
    if (field.startsWith('t')) family = field.slice(1);
    if (!field.startsWith('n')) continue;
    const [local, remote] = field.slice(1).split('->');
    for (const ip of addresses(host)) {
      const v6 = ip.includes(':');
      const endpoint = `${v6 ? `[${ip}]` : ip}:${port}`;
      if (remote !== undefined) {
        if (peerPort && local === endpoint && remote.endsWith(`:${peerPort}`)) {
          if (peer && peer !== pid) return undefined;
          peer = pid;
        }
      } else if (local === endpoint || (local === `*:${port}` && family === (v6 ? 'IPv6' : 'IPv4'))) {
        if (owner && owner !== pid) return undefined;
        owner = pid;
        address = ip;
      }
    }
  }
  if (!owner || (peerPort && peer !== owner)) return undefined;
  const created = (await execute('/bin/ps', ['-p', owner, '-o', 'lstart='], options)).stdout.trim();
  return created ? { address, identity: `${owner}:${created}` } : undefined;
}

function procAddress(ip: string): string {
  const bytes = ip === '::1' ? Buffer.from('00000000000000000000000000000001', 'hex') : Buffer.from(ip.split('.').map(Number));
  if (endianness() === 'LE') bytes.swap32();
  return bytes.toString('hex').toUpperCase();
}

function goneOrInaccessible(error: NodeJS.ErrnoException): undefined {
  if (error.code !== 'ENOENT' && error.code !== 'EACCES' && error.code !== 'EPERM') throw error;
  return undefined;
}

async function linuxOwner(host: string, port: number, peerPort: number, signal?: AbortSignal): Promise<Owner | undefined> {
  const listeners = new Set<string>();
  let peer = '', address = '';
  for (const ip of addresses(host)) {
    const target = procAddress(ip);
    const path = ip === '::1' ? '/proc/net/tcp6' : '/proc/net/tcp';
    const rows = await readFile(path, { encoding: 'utf8', signal }).catch((error: NodeJS.ErrnoException) => {
      if (ip === '::1' && error.code === 'ENOENT') return '';
      throw error;
    });
    for (const row of rows.trim().split('\n').slice(1)) {
      const fields = row.trim().split(/\s+/);
      const [local, localPort] = fields[1]!.split(':');
      if (Number.parseInt(localPort!, 16) !== port) continue;
      if (fields[3] === '0A' && (local === target || /^0+$/.test(local!))) {
        listeners.add(`socket:[${fields[9]}]`);
        address = ip;
      } else if (peerPort && fields[3] === '01' && local === target && Number.parseInt(fields[2]!.split(':')[1]!, 16) === peerPort) {
        if (peer) return undefined;
        peer = `socket:[${fields[9]}]`;
      }
    }
  }
  if (listeners.size === 0 || (peerPort && !peer)) return undefined;
  let identity: string | undefined;
  for (const pid of await readdir('/proc')) {
    if (!/^\d+$/.test(pid)) continue;
    signal?.throwIfAborted();
    const dir = `/proc/${pid}`;
    const fds = await readdir(`${dir}/fd`).catch(goneOrInaccessible);
    if (!fds) continue;
    const sockets = await Promise.all(fds.map((fd) => readlink(`${dir}/fd/${fd}`).catch(goneOrInaccessible)));
    if (!sockets.some((socket) => socket && listeners.has(socket))) continue;
    if (identity || ![...listeners].every((inode) => sockets.includes(inode)) || (peerPort && !sockets.includes(peer))) return undefined;
    const stat = await readFile(`${dir}/stat`, { encoding: 'utf8', signal });
    const started = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19];
    if (!started) return undefined;
    identity = `${pid}:${started}`;
  }
  return identity ? { address, identity } : undefined;
}

export async function tcpOwner(host: string, port: number, peerPort = 0, signal?: AbortSignal): Promise<Owner | undefined> {
  switch (process.platform) {
    case 'win32': return queryWin32TcpOwner(host, port, peerPort, signal);
    case 'darwin': return macOwner(host, port, peerPort, signal);
    case 'linux': return linuxOwner(host, port, peerPort, signal);
    default: return undefined;
  }
}

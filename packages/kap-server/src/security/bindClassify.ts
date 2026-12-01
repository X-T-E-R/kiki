import net, { BlockList } from 'node:net';

export type BindClass = 'loopback' | 'lan' | 'public';

export interface ClassifyOptions {
  /** Override classification of wildcard binds (`0.0.0.0` / `::` / empty). */
  readonly bindClass?: 'lan' | 'public';
}

const WILDCARD_BLOCK_LIST = new BlockList();
WILDCARD_BLOCK_LIST.addAddress('0.0.0.0', 'ipv4');
WILDCARD_BLOCK_LIST.addAddress('::', 'ipv6');

const LOOPBACK_BLOCK_LIST = new BlockList();
LOOPBACK_BLOCK_LIST.addSubnet('127.0.0.0', 8, 'ipv4');
LOOPBACK_BLOCK_LIST.addAddress('::1', 'ipv6');

const LAN_BLOCK_LIST = new BlockList();
LAN_BLOCK_LIST.addSubnet('10.0.0.0', 8, 'ipv4');
LAN_BLOCK_LIST.addSubnet('100.64.0.0', 10, 'ipv4');
LAN_BLOCK_LIST.addSubnet('172.16.0.0', 12, 'ipv4');
LAN_BLOCK_LIST.addSubnet('192.168.0.0', 16, 'ipv4');
LAN_BLOCK_LIST.addSubnet('169.254.0.0', 16, 'ipv4');
LAN_BLOCK_LIST.addSubnet('fe80::', 10, 'ipv6');

/**
 * Classify a bind host by the network exposure it implies.
 *
 * See the module header for the tier definitions. A non-IP hostname that is
 * not `localhost` is treated conservatively as `public` — a DNS name could
 * resolve to a public address.
 */
export function classify(host: string, opts?: ClassifyOptions): BindClass {
  if (host === '') {
    return opts?.bindClass ?? 'public';
  }
  if (host === 'localhost') {
    return 'loopback';
  }
  const family = net.isIP(host);
  if (family === 4 || family === 6) {
    const ipType = family === 4 ? 'ipv4' : 'ipv6';
    if (WILDCARD_BLOCK_LIST.check(host, ipType)) {
      return opts?.bindClass ?? 'public';
    }
    if (LOOPBACK_BLOCK_LIST.check(host, ipType)) {
      return 'loopback';
    }
    if (LAN_BLOCK_LIST.check(host, ipType)) {
      return 'lan';
    }
  }
  return 'public';
}

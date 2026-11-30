import { BlockList, isIP } from 'node:net';

const BLOCKED_IPV4_LIST = new BlockList();
BLOCKED_IPV4_LIST.addSubnet('0.0.0.0', 8, 'ipv4');
BLOCKED_IPV4_LIST.addSubnet('10.0.0.0', 8, 'ipv4');
BLOCKED_IPV4_LIST.addSubnet('100.64.0.0', 10, 'ipv4');
BLOCKED_IPV4_LIST.addSubnet('127.0.0.0', 8, 'ipv4');
BLOCKED_IPV4_LIST.addSubnet('169.254.0.0', 16, 'ipv4');
BLOCKED_IPV4_LIST.addSubnet('172.16.0.0', 12, 'ipv4');
BLOCKED_IPV4_LIST.addSubnet('192.0.0.0', 24, 'ipv4');
BLOCKED_IPV4_LIST.addSubnet('192.0.2.0', 24, 'ipv4');
BLOCKED_IPV4_LIST.addSubnet('192.168.0.0', 16, 'ipv4');
BLOCKED_IPV4_LIST.addSubnet('198.18.0.0', 15, 'ipv4');
BLOCKED_IPV4_LIST.addSubnet('198.51.100.0', 24, 'ipv4');
BLOCKED_IPV4_LIST.addSubnet('203.0.113.0', 24, 'ipv4');
BLOCKED_IPV4_LIST.addSubnet('224.0.0.0', 4, 'ipv4');
BLOCKED_IPV4_LIST.addSubnet('240.0.0.0', 4, 'ipv4');

const BLOCKED_IPV6_LIST = new BlockList();
BLOCKED_IPV6_LIST.addAddress('::', 'ipv6');
BLOCKED_IPV6_LIST.addAddress('::1', 'ipv6');
BLOCKED_IPV6_LIST.addSubnet('100::', 64, 'ipv6');
BLOCKED_IPV6_LIST.addSubnet('64:ff9b:1::', 48, 'ipv6');
BLOCKED_IPV6_LIST.addSubnet('2001:db8::', 32, 'ipv6');
BLOCKED_IPV6_LIST.addSubnet('fc00::', 7, 'ipv6');
BLOCKED_IPV6_LIST.addSubnet('fe80::', 10, 'ipv6');
BLOCKED_IPV6_LIST.addSubnet('fec0::', 10, 'ipv6');
BLOCKED_IPV6_LIST.addSubnet('ff00::', 8, 'ipv6');

const FAKE_IP_BLOCK_LIST = new BlockList();
FAKE_IP_BLOCK_LIST.addSubnet('198.18.0.0', 15, 'ipv4');

/** Removes surrounding brackets from an IPv6 host literal. */
export function stripHostBrackets(hostname: string): string {
  return hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname;
}

/** Returns whether a host string is an explicit loopback host (`localhost`, `127.0.0.1`, or `::1`). */
export function isExplicitLoopbackHost(hostname: string): boolean {
  const bare = stripHostBrackets(hostname).toLowerCase();
  return bare === 'localhost' || bare === '127.0.0.1' || bare === '::1';
}

function ipv4FromHextets(hi: number, lo: number): string {
  return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
}

function expandIpv6Hextets(bare: string): readonly number[] | undefined {
  let normalized = bare;
  try {
    normalized = new URL(`https://[${bare}]/`).hostname.slice(1, -1).toLowerCase();
  } catch {
    return undefined;
  }
  if (!normalized.includes('::')) {
    const parts = normalized.split(':');
    if (parts.length !== 8) return undefined;
    const nums = parts.map((part) => Number.parseInt(part, 16));
    return nums.some((n) => !Number.isInteger(n) || n < 0 || n > 0xffff) ? undefined : nums;
  }
  const halves = normalized.split('::');
  if (halves.length !== 2) return undefined;
  const head = halves[0] === '' ? [] : halves[0]!.split(':');
  const tail = halves[1] === '' ? [] : halves[1]!.split(':');
  const missing = 8 - head.length - tail.length;
  if (missing < 0) return undefined;
  const full = [...head, ...Array<string>(missing).fill('0'), ...tail];
  if (full.length !== 8) return undefined;
  const nums = full.map((part) => Number.parseInt(part || '0', 16));
  return nums.some((n) => !Number.isInteger(n) || n < 0 || n > 0xffff) ? undefined : nums;
}

/** Checks whether an IPv4 address falls into a private, loopback, link-local, CGNAT, benchmark, or reserved range. */
export function isBlockedIpv4(ip: string): boolean {
  if (isIP(ip) !== 4) return true;
  return BLOCKED_IPV4_LIST.check(ip, 'ipv4');
}

/** Checks whether an IPv4 or IPv6 address (including IPv4-mapped, NAT64, 6to4, and Teredo embeddings) is blocked for SSRF protection. */
export function isBlockedIp(rawIp: string): boolean {
  const bare = stripHostBrackets(rawIp.trim()).split('%', 1)[0]!.toLowerCase();
  const kind = isIP(bare);
  if (kind === 4) return isBlockedIpv4(bare);
  if (kind !== 6) return true;
  if (BLOCKED_IPV6_LIST.check(bare, 'ipv6')) return true;
  const hextets = expandIpv6Hextets(bare);
  if (hextets === undefined) return true;
  const [h0, h1, h2, h3, h4, h5, h6, h7] = hextets as [number, number, number, number, number, number, number, number];
  const allZeroPrefix6 = h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0;
  if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0xffff) {
    return isBlockedIpv4(ipv4FromHextets(h6, h7));
  }
  if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0xffff && h5 === 0) {
    return isBlockedIpv4(ipv4FromHextets(h6, h7));
  }
  if (allZeroPrefix6) {
    return isBlockedIpv4(ipv4FromHextets(h6, h7));
  }
  if (h0 === 0x0064 && h1 === 0xff9b && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0) {
    return isBlockedIpv4(ipv4FromHextets(h6, h7));
  }
  if (h0 === 0x2002) {
    return isBlockedIpv4(ipv4FromHextets(h1, h2));
  }
  if (h0 === 0x2001 && h1 === 0x0000) {
    const serverIpv4 = ipv4FromHextets(h2, h3);
    const clientIpv4 = ipv4FromHextets((~h6) & 0xffff, (~h7) & 0xffff);
    return isBlockedIpv4(serverIpv4) || isBlockedIpv4(clientIpv4);
  }
  return false;
}

/** Checks whether a hostname or IP literal targets a loopback, local, internal, private, or reserved address. */
export function isPrivateOrBlockedHost(rawHost: string): boolean {
  const withoutBrackets = stripHostBrackets(rawHost.trim());
  const withoutZone = withoutBrackets.split('%', 1)[0] ?? withoutBrackets;
  const normalized = withoutZone.toLowerCase().replace(/\.+$/u, '');
  if (
    normalized.length === 0
    || normalized === 'localhost'
    || normalized.endsWith('.localhost')
    || normalized.endsWith('.local')
    || normalized.endsWith('.internal')
  ) {
    return true;
  }
  if (isIP(normalized) !== 0) {
    return isBlockedIp(normalized);
  }
  try {
    const canonicalHost = stripHostBrackets(new URL(`http://${normalized}`).hostname).toLowerCase();
    if (isIP(canonicalHost) !== 0) {
      return isBlockedIp(canonicalHost);
    }
  } catch {
    return true;
  }
  return false;
}

/** Checks whether an IPv4 or IPv4-mapped IPv6 address falls in the RFC 2544 / Fake-IP benchmark range (`198.18.0.0/15`). */
export function isFakeIpAddress(rawIp: string): boolean {
  const bare = stripHostBrackets(rawIp.trim()).split('%', 1)[0]!.toLowerCase();
  const kind = isIP(bare);
  if (kind === 4) {
    return FAKE_IP_BLOCK_LIST.check(bare, 'ipv4');
  }
  if (kind !== 6) return false;
  const hextets = expandIpv6Hextets(bare);
  if (hextets === undefined) return false;
  const [h0, h1, h2, h3, h4, h5, h6, h7] = hextets as [number, number, number, number, number, number, number, number];
  if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0xffff) {
    return FAKE_IP_BLOCK_LIST.check(ipv4FromHextets(h6, h7), 'ipv4');
  }
  return false;
}

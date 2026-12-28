import { BlockList, isIP } from 'node:net';
import { lookup as dnsLookup, type LookupAddress } from 'node:dns';
import { buildConnector } from 'undici';

/**
 * Resolve-then-connect guard (outbound hardening II; PR #1 review note:
 * under `FMD_HTTP_ALLOW_HOSTS=*` a public-LOOKING hostname whose DNS
 * answer is 127.0.0.1 / 10.x / 169.254.169.254 / ::1 / fc00:: reached
 * the private network, because the SSRF guard only inspected IP
 * literals).
 *
 * The guard runs where the socket is made — the worker transport's
 * net `lookup` hook (http-transport.ts worker script, driven by
 * {@link PRIVATE_SUBNETS} and the same exemptions) and the undici connector ({@link guardedConnector}): the
 * addresses it checks are exactly the addresses the socket connects to — one resolution per
 * connection, no second lookup a rebinding DNS server could answer
 * differently. Every address of the answer is checked (A and AAAA, the
 * `all: true` form Happy Eyeballs asks for); one private address refuses
 * the whole hostname (a mixed answer is the classic rebinding probe).
 *
 * By design (documented exemptions, unchanged from the literal guard):
 * - loopback NAMES (`localhost`, `*.localhost`, a 127/8 or `::1` IP
 *   LITERAL — never a DNS name that merely starts with `127.`) may
 *   resolve to loopback ADDRESSES — the hermetic posture (DESIGN §13:
 *   the offline suite and local mock servers live on loopback);
 * - a host the operator names EXACTLY in FMD_HTTP_ALLOW_HOSTS (a compose
 *   mock container, a LAN site) may resolve privately, and a listed IP
 *   literal / CIDR admits those addresses. `*` never re-admits a
 *   private address.
 *
 * Boundaries (documented, not guarded here): a proxied hop is resolved
 * by the proxy (SOCKS5 domain CONNECT / HTTP CONNECT) — the operator's
 * proxy is the egress point and its resolver is its own; the proxy host
 * itself is operator configuration and is not range-checked. IPv4-
 * compatible ::a.b.c.d (::/96) is refused outright. NAT64
 * (64:ff9b::/96) and 6to4 (2002::/16) embeddings are not unwrapped:
 * they route through a gateway/relay, never to this host's own network.
 */

/** [address, prefix, family] — the ranges no `*` hop may reach. */
export const PRIVATE_SUBNETS: ReadonlyArray<readonly [string, number, 'ipv4' | 'ipv6']> = [
  ['0.0.0.0', 8, 'ipv4'], // this host / unspecified
  ['10.0.0.0', 8, 'ipv4'], // RFC1918
  ['100.64.0.0', 10, 'ipv4'], // CGNAT shared space (RFC6598)
  ['127.0.0.0', 8, 'ipv4'], // loopback
  ['169.254.0.0', 16, 'ipv4'], // link-local (cloud metadata)
  ['172.16.0.0', 12, 'ipv4'], // RFC1918
  ['192.0.0.0', 24, 'ipv4'], // IETF protocol assignments
  ['192.168.0.0', 16, 'ipv4'], // RFC1918
  ['198.18.0.0', 15, 'ipv4'], // benchmarking
  ['224.0.0.0', 4, 'ipv4'], // multicast
  ['240.0.0.0', 4, 'ipv4'], // reserved + broadcast
  ['::', 128, 'ipv6'], // unspecified
  ['::', 96, 'ipv6'], // IPv4-compatible ::a.b.c.d (deprecated; ::7f00:1 = 127.0.0.1)
  ['::1', 128, 'ipv6'], // loopback
  ['fc00::', 7, 'ipv6'], // ULA
  ['fe80::', 10, 'ipv6'], // link-local
  ['fec0::', 10, 'ipv6'], // deprecated site-local
  ['ff00::', 8, 'ipv6'], // multicast
];

const LOOPBACK_SUBNETS: ReadonlyArray<readonly [string, number, 'ipv4' | 'ipv6']> = [
  ['127.0.0.0', 8, 'ipv4'],
  ['::1', 128, 'ipv6'],
];

function blockListOf(subnets: ReadonlyArray<readonly [string, number, 'ipv4' | 'ipv6']>): BlockList {
  const list = new BlockList();
  for (const [address, prefix, family] of subnets) {
    list.addSubnet(address, prefix, family);
  }
  return list;
}

const PRIVATE = blockListOf(PRIVATE_SUBNETS);
const LOOPBACK = blockListOf(LOOPBACK_SUBNETS);

function bare(address: string): string {
  return address.startsWith('[') && address.endsWith(']') ? address.slice(1, -1) : address;
}

function familyOf(address: string): 'ipv4' | 'ipv6' | undefined {
  const f = isIP(address);
  return f === 4 ? 'ipv4' : f === 6 ? 'ipv6' : undefined;
}

/**
 * True for an address in {@link PRIVATE_SUBNETS} (IPv4-mapped IPv6 such
 * as ::ffff:127.0.0.1 is matched against the IPv4 rules). A string that
 * is not an IP address is never private here.
 */
export function isPrivateAddress(address: string): boolean {
  const ip = bare(address);
  const family = familyOf(ip);
  return family !== undefined && PRIVATE.check(ip, family);
}

function isLoopbackAddress(address: string): boolean {
  const ip = bare(address);
  const family = familyOf(ip);
  return family !== undefined && LOOPBACK.check(ip, family);
}

/**
 * Loopback by NAME (the hermetic posture's hosts): `localhost`,
 * `*.localhost`, or an IP LITERAL in 127/8 / `::1`. Decided by parsing,
 * never by text prefix — `127.0.0.1.nip.io` / `127.evil.test` are
 * ordinary DNS names whose answer is attacker-controlled (PR #8 review
 * finding 1), so they get no loopback exemption.
 */
export function isLoopbackName(host: string): boolean {
  const s = bare(host.toLowerCase());
  return s === 'localhost' || s.endsWith('.localhost') || (isIP(s) === 4 && s.startsWith('127.')) || s === '::1';
}

/** The refusal text (carries the stable `outbound refused` prefix). */
export function privateAddressRefusal(host: string, address: string): string {
  return (
    `outbound refused: ${host} resolved to private/link-local address ${address} ` +
    '(name the host exactly in FMD_HTTP_ALLOW_HOSTS to allow it; `*` never does)'
  );
}

/**
 * The decision for ONE (hostname, resolved address) pair under the
 * allow-list: undefined = may connect, else the refusal text.
 */
export function checkResolvedAddress(
  host: string,
  address: string,
  allowedHosts: readonly string[],
): string | undefined {
  if (!isPrivateAddress(address)) {
    return undefined;
  }
  const name = bare(host).toLowerCase();
  if (isLoopbackName(name) && isLoopbackAddress(address)) {
    return undefined;
  }
  const listed = allowedHosts.map((h): string => bare(h).toLowerCase());
  if (listed.includes(name) || listed.includes(bare(address).toLowerCase())) {
    return undefined;
  }
  if (allowListRanges(allowedHosts).check(bare(address), familyOf(bare(address)) ?? 'ipv4')) {
    return undefined;
  }
  return privateAddressRefusal(host, address);
}

/**
 * CIDR entries of the allow-list (EgressPolicy parity: `10.0.0.0/8`
 * re-admits that range for literals, so it does for DNS answers too).
 */
function allowListRanges(allowedHosts: readonly string[]): BlockList {
  const list = new BlockList();
  for (const entry of allowedHosts) {
    const slash = entry.indexOf('/');
    if (slash === -1) {
      continue;
    }
    const address = bare(entry.slice(0, slash));
    const prefix = Number(entry.slice(slash + 1));
    const family = familyOf(address);
    if (family === undefined || !Number.isInteger(prefix) || prefix < 0 || prefix > (family === 'ipv4' ? 32 : 128)) {
      continue;
    }
    list.addSubnet(address, prefix, family);
  }
  return list;
}

/** One resolution: every address of the answer (A + AAAA). */
export type ResolveAll = (hostname: string) => Promise<readonly string[]>;

/** The system resolver (getaddrinfo, both families, every address). */
export const systemResolveAll: ResolveAll = (hostname: string): Promise<readonly string[]> =>
  new Promise<readonly string[]>((resolve, reject): void => {
    dnsLookup(hostname, { all: true, verbatim: true }, (error, addresses: LookupAddress[]): void => {
      if (error !== null) {
        reject(error);
        return;
      }
      resolve(addresses.map((a): string => a.address));
    });
  });

/** Typed refusal raised from the lookup hook (socket error → hop error). */
export class PrivateAddressRefusedError extends Error {
  readonly code = 'EOUTBOUNDREFUSED';
  constructor(message: string) {
    super(message);
    this.name = 'PrivateAddressRefusedError';
  }
}

/**
 * The undici flavour of the guard (async page-image / cover hops): a
 * connector that resolves ONCE, checks EVERY address, then hands the
 * base connector the checked IP itself (TLS keeps the original name for
 * SNI + certificate verification via the Host-derived servername). The
 * socket never resolves the name again — the pin. An IP-literal origin
 * is range-checked as-is (loopback literals stay admitted by design).
 */
export function guardedConnector(
  allowedHosts: readonly string[],
  resolveAll: ResolveAll = systemResolveAll,
): buildConnector.connector {
  const base = buildConnector({});
  return (options: buildConnector.Options, callback: buildConnector.Callback): void => {
    const name = bare(options.hostname);
    const connectTo = (address: string, next?: () => void): void => {
      const done: buildConnector.Callback = (...args: Parameters<buildConnector.Callback>): void => {
        if (args[0] !== null && next !== undefined) {
          next();
          return;
        }
        callback(...args);
      };
      // a synchronous connect throw (bad options) must fail THIS hop,
      // never escape as an unhandled error and wedge the request
      try {
        base(
          {
            ...options,
            hostname: address,
            ...(options.servername === undefined && isIP(name) === 0 && options.protocol === 'https:'
              ? { servername: name }
              : {}),
          },
          done,
        );
      } catch (error: unknown) {
        done(error instanceof Error ? error : new Error(String(error)), null);
      }
    };
    if (isIP(name) !== 0) {
      const refusal = checkResolvedAddress(name, name, allowedHosts);
      if (refusal !== undefined) {
        callback(new PrivateAddressRefusedError(refusal), null);
        return;
      }
      connectTo(name);
      return;
    }
    resolveAll(name).then(
      (answer: readonly string[]): void => {
        const addresses = answer.map(bare).filter((a): boolean => familyOf(a) !== undefined);
        for (const address of addresses) {
          const refusal = checkResolvedAddress(name, address, allowedHosts);
          if (refusal !== undefined) {
            callback(new PrivateAddressRefusedError(refusal), null);
            return;
          }
        }
        if (addresses.length === 0) {
          const error: NodeJS.ErrnoException = new Error(`getaddrinfo ENOTFOUND ${name}`);
          error.code = 'ENOTFOUND';
          callback(error, null);
          return;
        }
        // every address was checked: try them in answer order (a dual-
        // stack name such as localhost → [::1, 127.0.0.1] must fall back
        // when the first family refuses), never anything unchecked
        let index = 0;
        const attempt = (): void => {
          const address = addresses[index] as string;
          index += 1;
          connectTo(address, index < addresses.length ? attempt : undefined);
        };
        attempt();
      },
      (error: unknown): void => {
        callback(error instanceof Error ? error : new Error(String(error)), null);
      },
    );
  };
}

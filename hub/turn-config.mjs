/**
 * turn-config.mjs — coturn config generation for the hub TURN relay.
 *
 * Split out of hub.mjs so the deny-list generation is unit-testable
 * without starting a hub (hub.mjs runs the supervisor at import).
 *
 * Peer ranges a hub TURN relay must never reach: "this network",
 * RFC1918, CGNAT, link-local, multicast, and the v6 equivalents.
 * TURN credentials are shared with every client of the hub BY DESIGN,
 * so the relay itself must refuse to proxy toward the operator's LAN
 * or the hub host — otherwise anyone with the (effectively public)
 * credential can allocate relays to internal addresses. coturn's
 * denied-peer-ip takes address RANGES (lo-hi), not CIDRs, hence the
 * spelled-out bounds.
 *
 * M1 (2026-12-31 review): the emulator-subnet carve-out is OFF by
 * default. Q20 (2026-11-29) split 10/8 around the emulator subnet
 * (10.0.2/24) in EVERY packed hub so CI emulator-to-emulator relay
 * could work — but on a home/small-office LAN numbered inside that
 * /24, the shipped carve-out let any holder of the shared TURN
 * credential allocate relays to internal hosts in exactly the range
 * the deny list exists to protect. The carve-out is now config-gated
 * (`turn.allowEmulatorSubnet: true` in hub.conf.json, default
 * false): production hubs deny all of 10/8, and only a dev/CI rig
 * hub whose config explicitly opts in gets the split. An
 * allowed-peer-ip line alone cannot express the carve-out: denied
 * wins over allowed in coturn, so the denied range itself is split.
 */
export function deniedPeerRanges(allowEmulatorSubnet = false) {
  return [
    '0.0.0.0-0.255.255.255', // 0.0.0.0/8
    ...(allowEmulatorSubnet
      ? [
          '10.0.0.0-10.0.1.255', // 10/8 below the emulator-subnet carve-out
          '10.0.3.0-10.255.255.255', // 10/8 above the carve-out
        ]
      : ['10.0.0.0-10.255.255.255']), // 10/8 (RFC1918), whole range denied
    '100.64.0.0-100.127.255.255', // 100.64.0.0/10 (CGNAT)
    '127.0.0.0-127.255.255.255', // 127.0.0.0/8 (loopback)
    '169.254.0.0-169.254.255.255', // 169.254.0.0/16 (link-local)
    '172.16.0.0-172.31.255.255', // 172.16.0.0/12
    '192.168.0.0-192.168.255.255', // 192.168.0.0/16
    '224.0.0.0-239.255.255.255', // 224.0.0.0/4 (multicast)
    '192.0.0.0-192.0.0.255', // 192.0.0.0/24 (IETF protocol assignments)
    '198.18.0.0-198.19.255.255', // 198.18.0.0/15 (benchmarking)
    '240.0.0.0-255.255.255.255', // 240.0.0.0/4 (reserved; includes 255.255.255.255/32)
    '::1', // v6 loopback
    'ff00::-ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff', // ff00::/8 (v6 multicast)
    'fc00::-fdff:ffff:ffff:ffff:ffff:ffff:ffff:ffff', // fc00::/7 (ULA)
    'fe80::-febf:ffff:ffff:ffff:ffff:ffff:ffff:ffff', // fe80::/10 (link-local)
  ]
}

/**
 * L10 (2026-12-31 review): config values are interpolated into
 * turnserver.conf line by line, so a value containing a newline
 * silently rewrites coturn's config (an extra `denied-peer-ip`
 * removal is not expressible, but e.g. a second `user=` or a
 * `listening-ip=` line is). The config is operator-trusted, so this
 * is a footgun guard, not a security boundary — but a stray newline
 * in a pasted password/realm must be a loud startup error, never a
 * silently different relay. Reject CR/LF and other C0 controls in
 * every interpolated value.
 */
export function assertTurnConfigValue(name, value) {
  const s = String(value)
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(s)) {
    throw new Error(
      `turn config value ${name} contains a newline or control character — refusing to write turnserver.conf (check hub.conf.json)`,
    )
  }
  return s
}

// M10 — TURN quotas/caps. The relay credential is shared with every
// client of the hub by design, so the relay itself is capped: at most
// 100 concurrent allocations in total (total-quota; user-quota matches
// it because the hub has exactly one TURN user), 1 MiB/s per session
// (max-bps, bytes/s) and 50 MiB/s of relay capacity overall
// (bps-capacity, bytes/s). A single abusive client can still burn its
// own share, but it cannot take the relay — or the host's uplink —
// without bound. Rotation: delete data/turn-password.txt (or set a new
// turn.password) and restart the hub; clients must update their hub
// entry to the new credential (see README "Rotating the TURN password").
export const TURN_TOTAL_QUOTA = 100
export const TURN_USER_QUOTA = 100
export const TURN_MAX_BPS = 1024 * 1024
export const TURN_BPS_CAPACITY = 50 * 1024 * 1024

/**
 * The turnserver.conf lines for one hub config. Throws (via
 * assertTurnConfigValue) on any interpolated value carrying a
 * newline/control character. `allowEmulatorSubnet` defaults OFF
 * (M1); only an explicit `true` splits 10/8.
 */
export function buildTurnConfigLines({
  port,
  realm = 'longtable',
  username = 'longtable',
  password,
  allowEmulatorSubnet = false,
  externalIp = null,
  relayIp = null,
  listeningIp = null,
  logFile,
} = {}) {
  const lines = [
    `listening-port=${assertTurnConfigValue('turn.port', port)}`,
    `realm=${assertTurnConfigValue('turn.realm', realm)}`,
    `user=${assertTurnConfigValue('turn.username', username)}:${assertTurnConfigValue('turn.password', password)}`,
    'lt-cred-mech',
    'fingerprint',
    // No 'no-loopback-peers' line: coturn 4.6.1's config parser rejects
    // it ("Bad configuration format", verified against the real binary);
    // loopback is covered by the 127.0.0.0/8 and ::1 denied ranges.
    ...deniedPeerRanges(allowEmulatorSubnet === true).map((r) => `denied-peer-ip=${r}`),
    // M10 quotas/caps (see TURN_* above).
    `total-quota=${TURN_TOTAL_QUOTA}`,
    `user-quota=${TURN_USER_QUOTA}`,
    `max-bps=${TURN_MAX_BPS}`,
    `bps-capacity=${TURN_BPS_CAPACITY}`,
    `log-file=${assertTurnConfigValue('turn log file path', logFile)}`,
    'simple-log',
  ]
  if (listeningIp) lines.push(`listening-ip=${assertTurnConfigValue('bindHost', listeningIp)}`)
  if (externalIp) lines.push(`external-ip=${assertTurnConfigValue('turn.externalIp', externalIp)}`)
  if (relayIp) lines.push(`relay-ip=${assertTurnConfigValue('turn.relayIp', relayIp)}`)
  return lines
}

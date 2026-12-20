// Lab topology for the packet walker. Derived from lab.yml and each node's
// frr.conf / <node>.sh. Coordinates are in the SVG viewBox (0 0 1130 580).
//
// Every scenario shares this file: add a node or link here once and any
// scenario can walk across it.
window.PW = window.PW || { scenarios: [] };

PW.topology = {
  viewBox: [0, 0, 1130, 580],

  nodes: [
    // Core: the RED plane on top, the BLUE plane below, cross-links between.
    { id: 'p1', label: 'p1', role: 'p', x: 350, y: 210,
      meta: { lo: '2001:face::2', locator: 'fcdd:dd00:102::/48', uN: '0102', plane: 'RED' } },
    { id: 'p2', label: 'p2', role: 'p', x: 600, y: 210,
      meta: { lo: '2001:face::3', locator: 'fcdd:dd00:103::/48', uN: '0103', plane: 'RED' } },
    { id: 'p3', label: 'p3', role: 'p', x: 850, y: 210,
      meta: { lo: '2001:face::4', locator: 'fcdd:dd00:104::/48', uN: '0104', plane: 'RED' } },
    { id: 'p4', label: 'p4', role: 'p', x: 350, y: 420,
      meta: { lo: '2001:face::5', locator: 'fcdd:dd00:105::/48', uN: '0105', plane: 'BLUE' } },
    { id: 'p5', label: 'p5', role: 'p', x: 600, y: 420,
      meta: { lo: '2001:face::6', locator: 'fcdd:dd00:106::/48', uN: '0106', plane: 'BLUE' } },
    { id: 'p6', label: 'p6', role: 'p', x: 850, y: 420,
      meta: { lo: '2001:face::7', locator: 'fcdd:dd00:107::/48', uN: '0107', plane: 'BLUE' } },

    // Edge
    { id: 'pe11', label: 'pe11', role: 'pe', x: 140, y: 315,
      meta: { lo: '2001:face::11', locator: 'fcdd:dd00:111::/48', vrfs: 'RED, BLUE, GREEN-INTERNET', note: 'Client-facing eth3 (VLAN 10 RED, 20 BLUE) and eth4 (GREEN-INTERNET, untagged)' } },
    { id: 'pe12', label: 'pe12', role: 'pe', x: 1060, y: 315,
      meta: { lo: '2001:face::12', locator: 'fcdd:dd00:112::/48', vrfs: 'RED, BLUE', note: 'Client-facing eth3 (VLAN 10 RED, 20 BLUE)' } },
    { id: 'bdr13', label: 'bdr13', role: 'border', x: 1060, y: 110,
      cloud: { dx: 0, dy: -62, text: '99.99.99.99' },
      meta: { lo: '2001:face::13', locator: 'fcdd:dd00:113::/48', vrfs: 'GREEN-INTERNET', note: 'The Internet is 99.99.99.99/32 on internet0, inside VRF GREEN-INTERNET' } },
    { id: 'rr14', label: 'rr14', role: 'rr', sub: 'RR', x: 350, y: 75,
      meta: { lo: '2001:face::14', note: 'VPNv4/VPNv6 route reflector. Control plane only: no locator, never on a data path.' } },

    // Clients
    { id: 'c1', label: 'c1', role: 'host', x: 70, y: 500,
      meta: { RED: '10.10.1.2/30 · 2001:c0de:10:1::2/64 (eth1.10)', BLUE: '10.10.1.6/30 (eth1.20)' } },
    { id: 'c3', label: 'c3', role: 'host', x: 210, y: 500, tenant: 'GREEN-INTERNET',
      meta: { ip: '10.11.1.2/30 (eth1, untagged)', route: '99.99.99.99 via 10.11.1.1' } },
    { id: 'c2', label: 'c2', role: 'host', x: 1060, y: 500,
      meta: { RED: '10.10.2.2/30 · 2001:c0de:10:2::2/64 (eth1.10)', BLUE: '10.10.2.6/30 (eth1.20)' } },
  ],

  // Interface names from lab.yml. plane = affinity colour (pe/p links of each
  // plane); metric is set only where IS-IS is not the default 10.
  links: [
    { a: ['pe11', 'eth1'], b: ['p1', 'eth1'], kind: 'core', plane: 'red' },
    { a: ['p1', 'eth2'], b: ['p2', 'eth1'], kind: 'core', plane: 'red' },
    { a: ['p2', 'eth2'], b: ['p3', 'eth2'], kind: 'core', plane: 'red' },
    { a: ['p3', 'eth1'], b: ['pe12', 'eth1'], kind: 'core', plane: 'red' },
    { a: ['pe11', 'eth2'], b: ['p4', 'eth1'], kind: 'core', plane: 'blue' },
    { a: ['p4', 'eth2'], b: ['p5', 'eth1'], kind: 'core', plane: 'blue' },
    { a: ['p5', 'eth2'], b: ['p6', 'eth2'], kind: 'core', plane: 'blue', metric: 100 },
    { a: ['p6', 'eth1'], b: ['pe12', 'eth2'], kind: 'core', plane: 'blue' },
    { a: ['p1', 'eth3'], b: ['p4', 'eth3'], kind: 'core' },
    { a: ['p2', 'eth3'], b: ['p5', 'eth3'], kind: 'core', metric: 100 },
    { a: ['p3', 'eth3'], b: ['p6', 'eth3'], kind: 'core' },
    { a: ['p1', 'eth4'], b: ['rr14', 'eth1'], kind: 'core' },
    { a: ['p3', 'eth4'], b: ['bdr13', 'eth1'], kind: 'core' },
    { a: ['c1', 'eth1'], b: ['pe11', 'eth3'], kind: 'access' },
    { a: ['c3', 'eth1'], b: ['pe11', 'eth4'], kind: 'access' },
    { a: ['c2', 'eth1'], b: ['pe12', 'eth3'], kind: 'access' },
  ],

  // Node uSIDs (16 bits after the fcdd:dd00 block), for labelling carriers.
  usids: { 102: 'p1', 103: 'p2', 104: 'p3', 105: 'p4', 106: 'p5', 107: 'p6', 111: 'pe11', 112: 'pe12', 113: 'bdr13' },

  // Colours for VRFs, used in decision tables and badges. table = Linux VRF table.
  vrfs: {
    RED: { color: 'var(--vrf-red)', table: 10 },
    BLUE: { color: 'var(--vrf-blue)', table: 20 },
    'GREEN-INTERNET': { color: 'var(--vrf-green)', table: 100 },
    ORANGE: { color: 'var(--vrf-orange)', table: 30 },
    default: { color: 'var(--vrf-u)', table: 254 },
  },
};

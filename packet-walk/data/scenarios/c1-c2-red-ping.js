// c1 pings c2 across the RED L3VPN (BGP VPNv4 + per-VRF uDT46 SIDs).
//
// Every hop below was seen in a capture on the live lab (2026-12-20), and the
// hop limits / TTLs are the captured values. The core path is the IS-IS
// shortest path in both directions: pe11–p1–p2–p3–pe12 (cost 40).
(() => {
  const { F, row, RT, eth, ip4, echo, outer, ethCore, isis, localSid, transit, vty, dx, cap } = PW.layers;

  const REQ = { src: '10.10.1.2', dst: '10.10.2.2' };
  const SID_PE12 = 'fcdd:dd00:112:e000::';
  const SID_PE11 = 'fcdd:dd00:111:e000::';
  const reqInner = (ttl) => [ip4(REQ.src, REQ.dst, ttl, 'Inner IPv4'), echo(false, 'icmp.id.c1')];
  const repInner = (ttl) => [ip4(REQ.dst, REQ.src, ttl, 'Inner IPv4'), echo(true, 'icmp.id.c1')];

  PW.scenarios.push({
    id: 'c1-c2-red-ping',
    title: 'c1 → c2 · ping over the RED L3VPN (BGP + uDT46)',
    src: { node: 'c1', ip: REQ.src, label: 'c1 · VRF RED' },
    dst: { node: 'c2', ip: REQ.dst, label: 'c2 · VRF RED' },
    protocol: 'ICMP echo',
    functions: { e000: 'uDT46 RED' },
    summary: [
      'An L3VPN over SRv6 in its simplest form. pe12 advertises 10.10.2.0/30 in VPNv4 (through route reflector rr14) with a <strong>service SID</strong> attached: <code>fcdd:dd00:112:e000::</code>, the uDT46 SID FRR allocated for VRF RED (<code>sid vpn per-vrf export auto</code>). pe11 imports the route into RED by route target <code>65000:10</code> and installs it as "encapsulate towards that SID".',
      'That one address is the whole transport. The core has no VPN state, no labels and no tunnels: p1, p2 and p3 forward the outer IPv6 packet on the <code>fcdd:dd00:112::/48</code> locator route IS-IS gave them. pe12 recognises its own SID, strips the outer header and looks the inner packet up in RED. The reply does the same in reverse towards <code>fcdd:dd00:111:e000::</code>.',
    ],
    expect: {
      text: 'ping reports <strong>ttl=63</strong>. The inner TTL is untouched inside the tunnel: the ingress PE encapsulates before its IPv4 forward, and only the egress PE decrements it, when it decapsulates and forwards to the client. Confirmed on the live lab.',
      cmd: dx('c1', 'ping -c1 10.10.2.2'),
    },

    steps: [
      // ===================================================================== REQUEST
      {
        phase: 'request', at: 'c1',
        title: 'c1 builds the echo request',
        body: [
          'c1 reaches RED through its VLAN 10 subinterface <code>eth1.10</code> (10.10.1.2/30). It has a static route for the far side, <code>10.10.2.0/30 via 10.10.1.1</code>, the address of pe11\'s <code>eth3.10</code>.',
        ],
        lookups: [{
          title: 'c1 · main table', key: REQ.dst, headers: RT, live: true,
          rows: [
            row(['10.10.1.0/30', '—', 'eth1.10', 'connected']),
            row(['10.10.2.0/30', '10.10.1.1', 'eth1.10', 'static (client1.sh)'], true),
            row(['default', '172.28.1.1', 'eth0', 'management']),
          ],
        }],
        changes: ['Frame tagged VLAN 10 by eth1.10'],
        captured: 'c1 eth1',
        hop: { from: ['c1', 'eth1'], to: ['pe11', 'eth3'] },
        packet: [eth(['c1', 'eth1'], ['pe11', 'eth3'], 10), ip4(REQ.src, REQ.dst, 64), echo(false, 'icmp.id.c1')],
        verify: [{ label: 'Route choice', cmd: dx('c1', `ip route get ${REQ.dst}`) }],
      },
      {
        phase: 'request', at: 'pe11',
        title: 'pe11: VRF RED lookup hits a BGP route that says "encapsulate"',
        body: [
          '<code>eth3.10</code> pops the VLAN tag and is enslaved to the Linux VRF device <code>RED</code>, so the lookup runs in table 10.',
          'The hit is the VPNv4 route pe12 originated, imported by RT <code>65000:10</code>. Its next hop is not an address to forward to but an instruction: <code>encap seg6 mode encap.red segs 1 [ fcdd:dd00:112:e000:: ]</code>. That SID came in BGP with the route (in the SRv6 Prefix-SID attribute, function bits transposed into the label field).',
          'pe11 pushes an outer IPv6 header: source its encapsulation address <code>2001:face::11</code>, destination the SID. With H.Encaps.Red and a single segment, no Segment Routing Header is needed: the destination address <em>is</em> the segment list. The inner packet keeps TTL 64.',
        ],
        lookups: [{
          title: 'pe11 · VRF RED (table 10)', key: REQ.dst, headers: RT, vrf: 'RED', live: true,
          rows: [
            row(['10.10.1.0/30', '—', 'eth3.10', 'connected']),
            row(['10.10.2.0/30', `encap seg6 → ${SID_PE12}`, 'eth1 (via p1)', 'BGP · VPNv4 from pe12, RD 172.16.0.12:10'], true),
          ],
        }],
        changes: ['VLAN tag removed', 'Outer IPv6 pushed (DA = pe12\'s RED SID)', 'Inner TTL unchanged (64)'],
        packet: [outer('2001:face::11', SID_PE12, 64), ...reqInner(64)],
        verify: [
          { label: 'Installed VRF route with its seg6 encap', cmd: dx('pe11', `ip route show vrf RED ${'10.10.2.0/30'}`) },
          { label: 'The VPN route and its SID', cmd: vty('pe11', 'show bgp ipv4 vpn 10.10.2.0/30 json') },
        ],
      },
      {
        phase: 'request', at: 'pe11',
        title: 'pe11: route the outer packet on pe12\'s locator',
        body: [
          'The outer destination is looked up in the <em>default</em> table. Every node advertises its <code>/48</code> locator in IS-IS, so <code>fcdd:dd00:112::/48</code> (pe12) is an ordinary IS-IS route. The shortest path is over the RED plane through p1, cost 40; the BLUE plane would cost 130 because of the metric-100 link p5–p6.',
          'The outer packet is forwarded like any transit packet, so its hop limit starts at 64 and is decremented to 63 on the way out.',
        ],
        lookups: [{
          title: 'pe11 · default table (IPv6)', key: SID_PE12, headers: RT,
          rows: [
            localSid('fcdd:dd00:111::/48', 'uN pe11'),
            isis('fcdd:dd00:105::/48', ['p4', 'eth1'], 'eth2', 10),
            isis('fcdd:dd00:112::/48', ['p1', 'eth1'], 'eth1', 40, true),
            isis('fcdd:dd00:113::/48', ['p1', 'eth1'], 'eth1', 40),
          ],
        }],
        changes: ['Hop limit 64 → 63'],
        captured: 'pe11 eth1 (hlim 63, next-header IPIP, no SRH)',
        hop: { from: ['pe11', 'eth1'], to: ['p1', 'eth1'] },
        packet: [ethCore(['pe11', 'eth1'], ['p1', 'eth1']), outer('2001:face::11', SID_PE12, 63), ...reqInner(64)],
        verify: [
          { label: 'Forwarding decision', cmd: dx('pe11', `ip -6 route get ${SID_PE12}`) },
          { label: 'Watch it leave', cmd: cap('pe11', 'eth1') },
        ],
      },
      transit({
        phase: 'request', at: 'p1', out: ['p1', 'eth2'], to: ['p2', 'eth1'], src: '2001:face::11', da: SID_PE12, hlim: 62, inner: reqInner(64),
        key: 'pe12 locator', captured: 'p1 eth2 (hlim 62)',
        rows: [localSid('fcdd:dd00:102::/48', 'uN p1'), isis('fcdd:dd00:111::/48', ['pe11', 'eth1'], 'eth1', 10), isis('fcdd:dd00:112::/48', ['p2', 'eth1'], 'eth2', 30, true)],
      }),
      transit({
        phase: 'request', at: 'p2', out: ['p2', 'eth2'], to: ['p3', 'eth2'], src: '2001:face::11', da: SID_PE12, hlim: 61, inner: reqInner(64),
        key: 'pe12 locator', captured: 'p2 eth2 (hlim 61)',
        rows: [localSid('fcdd:dd00:103::/48', 'uN p2'), isis('fcdd:dd00:111::/48', ['p1', 'eth2'], 'eth1', 20), isis('fcdd:dd00:112::/48', ['p3', 'eth2'], 'eth2', 20, true)],
      }),
      transit({
        phase: 'request', at: 'p3', out: ['p3', 'eth1'], to: ['pe12', 'eth1'], src: '2001:face::11', da: SID_PE12, hlim: 60, inner: reqInner(64),
        key: 'pe12 locator', captured: 'p3 eth1 (hlim 60)',
        rows: [localSid('fcdd:dd00:104::/48', 'uN p3'), isis('fcdd:dd00:112::/48', ['pe12', 'eth1'], 'eth1', 10, true), isis('fcdd:dd00:113::/48', ['bdr13', 'eth1'], 'eth4', 10)],
      }),
      {
        phase: 'request', at: 'pe12',
        title: 'pe12: the destination is its RED SID, so decapsulate (uDT46)',
        body: [
          'The longest match for <code>fcdd:dd00:112:e000::</code> is not the <code>/48</code> uN SID but the more specific <code>/128</code> BGP installed for VRF RED: <code>seg6local action End.DT46 vrftable 10</code>.',
          'End.DT46 removes the outer IPv6 header and looks the inner packet up in table 10, whether it is IPv4 or IPv6 (one SID per VRF covers both families). The function bits <code>e000</code> are what selects RED; BLUE on the same PE is <code>e001</code>.',
        ],
        lookups: [{
          title: 'pe12 · default table (IPv6)', key: SID_PE12, headers: RT, live: true,
          rows: [
            localSid('fcdd:dd00:112::/48', 'uN pe12'),
            row(['fcdd:dd00:112:e000::/128', '—', 'RED', 'BGP · End.DT46 vrftable 10'], true),
            row(['fcdd:dd00:112:e001::/128', '—', 'BLUE', 'BGP · End.DT46 vrftable 20']),
          ],
        }],
        changes: ['Outer IPv6 removed', 'Inner packet now in VRF RED'],
        packet: reqInner(64),
        verify: [
          { label: 'pe12\'s SIDs', cmd: vty('pe12', 'show segment-routing srv6 sid') },
          { label: 'The decap route in the kernel', cmd: dx('pe12', `ip -6 route show ${SID_PE12}`) },
        ],
      },
      {
        phase: 'request', at: 'pe12',
        title: 'pe12: VRF RED delivers to c2',
        body: [
          '10.10.2.2 is on RED\'s connected subnet behind <code>eth3.10</code>. This is a real IPv4 forward, so the inner TTL drops to 63, the only decrement the request sees.',
        ],
        lookups: [{
          title: 'pe12 · VRF RED (table 10)', key: REQ.dst, headers: RT, vrf: 'RED', live: true,
          rows: [
            row(['10.10.1.0/30', `encap seg6 → ${SID_PE11}`, 'eth1 (via p3)', 'BGP · VPNv4 from pe11']),
            row(['10.10.2.0/30', '—', 'eth3.10', 'connected'], true),
          ],
        }],
        changes: ['Inner TTL 64 → 63', 'Frame tagged VLAN 10'],
        captured: 'pe12 eth3 (ttl 63)',
        hop: { from: ['pe12', 'eth3'], to: ['c2', 'eth1'] },
        packet: [eth(['pe12', 'eth3'], ['c2', 'eth1'], 10), ip4(REQ.src, REQ.dst, 63), echo(false, 'icmp.id.c1')],
        verify: [{ label: 'VRF route', cmd: dx('pe12', 'ip route get 10.10.2.2 vrf RED') }],
      },

      // ===================================================================== REPLY
      {
        phase: 'reply', at: 'c2',
        title: 'c2 answers',
        body: ['c2 sends the echo reply with TTL 64 via its route <code>10.10.1.0/30 via 10.10.2.1</code>.'],
        lookups: [{
          title: 'c2 · main table', key: REQ.src, headers: RT, live: true,
          rows: [row(['10.10.1.0/30', '10.10.2.1', 'eth1.10', 'static (client2.sh)'], true), row(['10.10.2.0/30', '—', 'eth1.10', 'connected'])],
        }],
        captured: 'c2 eth1',
        hop: { from: ['c2', 'eth1'], to: ['pe12', 'eth3'] },
        packet: [eth(['c2', 'eth1'], ['pe12', 'eth3'], 10), ip4(REQ.dst, REQ.src, 64), echo(true, 'icmp.id.c1')],
        verify: [{ label: 'Route choice', cmd: dx('c2', `ip route get ${REQ.src}`) }],
      },
      {
        phase: 'reply', at: 'pe12',
        title: 'pe12: encapsulate towards pe11\'s RED SID',
        body: [
          'The mirror image of the request. VRF RED holds pe11\'s route with pe11\'s service SID, <code>fcdd:dd00:111:e000::</code>. pe12 pushes an outer header from <code>2001:face::12</code> and routes it on pe11\'s locator, IS-IS cost 40 via p3.',
        ],
        lookups: [
          { title: 'pe12 · VRF RED (table 10)', key: REQ.src, headers: RT, vrf: 'RED', live: true,
            rows: [row(['10.10.1.0/30', `encap seg6 → ${SID_PE11}`, 'eth1 (via p3)', 'BGP · VPNv4 from pe11, RD 172.16.0.11:10'], true), row(['10.10.2.0/30', '—', 'eth3.10', 'connected'])] },
          { title: 'pe12 · default table (IPv6)', key: SID_PE11, headers: RT,
            rows: [isis('fcdd:dd00:111::/48', ['p3', 'eth1'], 'eth1', 40, true), localSid('fcdd:dd00:112::/48', 'uN pe12')] },
        ],
        changes: ['VLAN tag removed', 'Outer IPv6 pushed (DA = pe11\'s RED SID)', 'Hop limit 64 → 63'],
        captured: 'p3 eth1 (hlim 63)',
        hop: { from: ['pe12', 'eth1'], to: ['p3', 'eth1'] },
        packet: [ethCore(['pe12', 'eth1'], ['p3', 'eth1']), outer('2001:face::12', SID_PE11, 63), ...repInner(64)],
        verify: [
          { label: 'Installed VRF route', cmd: dx('pe12', 'ip route show vrf RED 10.10.1.0/30') },
          { label: 'Watch it leave', cmd: cap('pe12', 'eth1') },
        ],
      },
      transit({
        phase: 'reply', at: 'p3', out: ['p3', 'eth2'], to: ['p2', 'eth2'], src: '2001:face::12', da: SID_PE11, hlim: 62, inner: repInner(64),
        key: 'pe11 locator', captured: 'p2 eth2 (hlim 62)',
        rows: [localSid('fcdd:dd00:104::/48', 'uN p3'), isis('fcdd:dd00:111::/48', ['p2', 'eth2'], 'eth2', 30, true)],
      }),
      transit({
        phase: 'reply', at: 'p2', out: ['p2', 'eth1'], to: ['p1', 'eth2'], src: '2001:face::12', da: SID_PE11, hlim: 61, inner: repInner(64),
        key: 'pe11 locator', captured: 'p1 eth2 (hlim 61)',
        rows: [localSid('fcdd:dd00:103::/48', 'uN p2'), isis('fcdd:dd00:111::/48', ['p1', 'eth2'], 'eth1', 20, true)],
      }),
      transit({
        phase: 'reply', at: 'p1', out: ['p1', 'eth1'], to: ['pe11', 'eth1'], src: '2001:face::12', da: SID_PE11, hlim: 60, inner: repInner(64),
        key: 'pe11 locator', captured: 'pe11 eth1 (hlim 60)',
        rows: [localSid('fcdd:dd00:102::/48', 'uN p1'), isis('fcdd:dd00:111::/48', ['pe11', 'eth1'], 'eth1', 10, true), isis('fcdd:dd00:112::/48', ['p2', 'eth1'], 'eth2', 30)],
      }),
      {
        phase: 'reply', at: 'pe11',
        title: 'pe11: its RED SID, so decapsulate (uDT46)',
        body: [
          '<code>fcdd:dd00:111:e000::/128</code> is pe11\'s End.DT46 for table 10. The outer header comes off and the reply is looked up in RED.',
          'This SID only works because <code>net.vrf.strict_mode=1</code> was set before the VRF existed: the kernel refuses End.DT4/DT46 while strict mode is off, and the init script used to set it last, so zebra could lose the race and leave the SID uninstalled.',
        ],
        lookups: [{
          title: 'pe11 · default table (IPv6)', key: SID_PE11, headers: RT, live: true,
          rows: [
            localSid('fcdd:dd00:111::/48', 'uN pe11'),
            row(['fcdd:dd00:111:e000::/128', '—', 'RED', 'BGP · End.DT46 vrftable 10'], true),
            row(['fcdd:dd00:111:e001::/128', '—', 'BLUE', 'BGP · End.DT46 vrftable 20']),
            row(['fcdd:dd00:111:e002::/128', '—', 'GREEN-INTERNET', 'BGP · End.DT46 vrftable 100']),
          ],
        }],
        changes: ['Outer IPv6 removed', 'Inner packet now in VRF RED'],
        packet: repInner(64),
        verify: [
          { label: 'The decap route is installed (Status: Installed)', cmd: vty('pe11', `show ipv6 route ${SID_PE11}`) },
          { label: 'strict_mode', cmd: dx('pe11', 'sysctl net.vrf.strict_mode') },
        ],
      },
      {
        phase: 'reply', at: 'pe11',
        title: 'pe11: VRF RED delivers to c1',
        body: ['10.10.1.2 is connected on <code>eth3.10</code>. The forward decrements the inner TTL to 63, which is what ping prints.'],
        lookups: [{
          title: 'pe11 · VRF RED (table 10)', key: REQ.src, headers: RT, vrf: 'RED', live: true,
          rows: [row(['10.10.1.0/30', '—', 'eth3.10', 'connected'], true), row(['10.10.2.0/30', `encap seg6 → ${SID_PE12}`, 'eth1 (via p1)', 'BGP · VPNv4 from pe12'])],
        }],
        changes: ['Inner TTL 64 → 63', 'Frame tagged VLAN 10'],
        captured: 'c1 eth1 (ttl 63)',
        hop: { from: ['pe11', 'eth3'], to: ['c1', 'eth1'] },
        packet: [eth(['pe11', 'eth3'], ['c1', 'eth1'], 10), ip4(REQ.dst, REQ.src, 63), echo(true, 'icmp.id.c1')],
        verify: [{ label: 'End to end', cmd: dx('c1', 'ping -c1 10.10.2.2') }],
      },
    ],
  });
})();

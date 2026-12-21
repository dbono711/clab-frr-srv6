// c3 pings "the Internet" (99.99.99.99 on bdr13) over GREEN-INTERNET, an
// Internet-in-a-VRF L3VPN between pe11 and the border router bdr13.
//
// Every hop below was seen in a capture on the live lab (2026-12-20); hop
// limits and TTLs are the captured values. Path both ways: pe11–p1–p2–p3–bdr13.
(() => {
  const { row, RT, eth, ip4, echo, outer, ethCore, isis, localSid, transit, vty, dx, cap } = PW.layers;

  const C3 = '10.11.1.2', NET = '99.99.99.99';
  const SID_BDR = 'fcdd:dd00:113:e000::';
  const SID_PE11 = 'fcdd:dd00:111:e002::';
  const reqInner = [ip4(C3, NET, 64, 'Inner IPv4'), echo(false, 'icmp.id.c3')];
  const repInner = (ttl) => [ip4(NET, C3, ttl, 'Inner IPv4'), echo(true, 'icmp.id.c3')];

  PW.scenarios.push({
    id: 'c3-internet-ping',
    title: 'c3 → Internet · ping 99.99.99.99 (GREEN-INTERNET)',
    src: { node: 'c3', ip: C3, label: 'c3 · GREEN-INTERNET' },
    dst: { node: 'bdr13', ip: NET, label: 'Internet · bdr13' },
    protocol: 'ICMP echo',
    functions: { e000: 'uDT46 GREEN-INT', e002: 'uDT46 GREEN-INT' },
    summary: [
      'Direct Internet Access as an L3VPN. The Internet table lives in VRF <code>GREEN-INTERNET</code> on pe11 and on the border router bdr13, rather than in the global table. That keeps Internet routes out of the infrastructure table and lets the service ride SRv6 exactly like RED and BLUE.',
      'bdr13 originates 99.99.99.99/32 (<code>network</code> statement, RT <code>65000:100</code>) with its service SID <code>fcdd:dd00:113:e000::</code>. pe11 originates 10.11.1.0/30 with <code>fcdd:dd00:111:e002::</code>. The function bits differ because each PE allocates from its own locator in config order: on pe11, RED and BLUE took <code>e000</code> and <code>e001</code> first.',
    ],
    expect: {
      text: 'ping reports <strong>ttl=63</strong>. The request is delivered locally on bdr13 with TTL 64. The reply leaves bdr13 with TTL 64, and pe11 decrements it to 63 when it decapsulates and forwards to c3. Confirmed on the live lab.',
      cmd: dx('c3', `ping -c1 ${NET}`),
    },

    steps: [
      // ===================================================================== REQUEST
      {
        phase: 'request', at: 'c3',
        title: 'c3 builds the echo request',
        body: ['c3 is untagged on <code>eth1</code> (10.11.1.2/30) with a host route <code>99.99.99.99 via 10.11.1.1</code>, pe11\'s <code>eth4</code>.'],
        lookups: [{
          title: 'c3 · main table', key: NET, headers: RT, live: true,
          rows: [row(['10.11.1.0/30', '—', 'eth1', 'connected']), row(['99.99.99.99/32', '10.11.1.1', 'eth1', 'static (client3.sh)'], true), row(['default', '172.28.1.1', 'eth0', 'management'])],
        }],
        captured: 'c3 eth1',
        hop: { from: ['c3', 'eth1'], to: ['pe11', 'eth4'] },
        packet: [eth(['c3', 'eth1'], ['pe11', 'eth4']), ip4(C3, NET, 64), echo(false, 'icmp.id.c3')],
        verify: [{ label: 'Route choice', cmd: dx('c3', `ip route get ${NET}`) }],
      },
      {
        phase: 'request', at: 'pe11',
        title: 'pe11: GREEN-INTERNET lookup, encapsulate towards bdr13',
        body: [
          'pe11\'s <code>eth4</code> is enslaved directly to VRF <code>GREEN-INTERNET</code> (table 100). No VLAN here: the whole port belongs to the Internet service.',
          'The route to 99.99.99.99 came from bdr13 in VPNv4 (RD <code>172.16.0.13:100</code>) carrying bdr13\'s service SID. pe11 pushes an outer IPv6 header towards it, from <code>2001:face::11</code>, and routes it on bdr13\'s locator <code>fcdd:dd00:113::/48</code>: through p1, IS-IS cost 40.',
        ],
        lookups: [
          { title: 'pe11 · VRF GREEN-INTERNET (table 100)', key: NET, headers: RT, vrf: 'GREEN-INTERNET', live: true,
            rows: [row(['10.11.1.0/30', '—', 'eth4', 'connected']), row(['99.99.99.99/32', `encap seg6 → ${SID_BDR}`, 'eth1 (via p1)', 'BGP · VPNv4 from bdr13'], true)] },
          { title: 'pe11 · default table (IPv6)', key: SID_BDR, headers: RT,
            rows: [localSid('fcdd:dd00:111::/48', 'uN pe11'), isis('fcdd:dd00:112::/48', ['p1', 'eth1'], 'eth1', 40), isis('fcdd:dd00:113::/48', ['p1', 'eth1'], 'eth1', 40, true)] },
        ],
        changes: ['Outer IPv6 pushed (DA = bdr13\'s GREEN-INTERNET SID)', 'Hop limit 64 → 63', 'Inner TTL unchanged (64)'],
        captured: 'pe11 eth1 (hlim 63)',
        hop: { from: ['pe11', 'eth1'], to: ['p1', 'eth1'] },
        packet: [ethCore(['pe11', 'eth1'], ['p1', 'eth1']), outer('2001:face::11', SID_BDR, 63), ...reqInner],
        verify: [
          { label: 'Installed VRF route with its seg6 encap', cmd: dx('pe11', 'ip route show vrf GREEN-INTERNET') },
          { label: 'Watch it leave', cmd: cap('pe11', 'eth1') },
        ],
      },
      transit({
        phase: 'request', at: 'p1', out: ['p1', 'eth2'], to: ['p2', 'eth1'], src: '2001:face::11', da: SID_BDR, hlim: 62, inner: reqInner,
        key: 'bdr13 locator', captured: 'p1 eth2 (hlim 62)',
        rows: [localSid('fcdd:dd00:102::/48', 'uN p1'), isis('fcdd:dd00:111::/48', ['pe11', 'eth1'], 'eth1', 10), isis('fcdd:dd00:113::/48', ['p2', 'eth1'], 'eth2', 30, true)],
      }),
      transit({
        phase: 'request', at: 'p2', out: ['p2', 'eth2'], to: ['p3', 'eth2'], src: '2001:face::11', da: SID_BDR, hlim: 61, inner: reqInner,
        key: 'bdr13 locator', captured: 'p2 eth2 (hlim 61)',
        rows: [localSid('fcdd:dd00:103::/48', 'uN p2'), isis('fcdd:dd00:113::/48', ['p3', 'eth2'], 'eth2', 20, true)],
      }),
      transit({
        phase: 'request', at: 'p3', out: ['p3', 'eth4'], to: ['bdr13', 'eth1'], src: '2001:face::11', da: SID_BDR, hlim: 60, inner: reqInner,
        key: 'bdr13 locator', captured: 'p3 eth4 (hlim 60)',
        body: ['Here the path leaves the RED plane: bdr13 hangs off p3 on <code>eth4</code>.'],
        rows: [localSid('fcdd:dd00:104::/48', 'uN p3'), isis('fcdd:dd00:112::/48', ['pe12', 'eth1'], 'eth1', 10), isis('fcdd:dd00:113::/48', ['bdr13', 'eth1'], 'eth4', 10, true)],
      }),
      {
        phase: 'request', at: 'bdr13',
        title: 'bdr13: decapsulate into GREEN-INTERNET and deliver locally',
        body: [
          '<code>fcdd:dd00:113:e000::/128</code> is bdr13\'s End.DT46 for table 100. The outer header comes off and the inner packet is looked up in GREEN-INTERNET.',
          '99.99.99.99 is bdr13\'s own address on <code>internet0</code>, a dummy interface standing in for the Internet. So this is local delivery, not a forward: the inner TTL stays 64. On a real border router this lookup would hit an eBGP-learned route towards a transit provider instead.',
        ],
        lookups: [
          { title: 'bdr13 · default table (IPv6)', key: SID_BDR, headers: RT, live: true,
            rows: [localSid('fcdd:dd00:113::/48', 'uN bdr13'), row(['fcdd:dd00:113:e000::/128', '—', 'GREEN-INTERNET', 'BGP · End.DT46 vrftable 100'], true)] },
          { title: 'bdr13 · VRF GREEN-INTERNET (table 100)', key: NET, headers: RT, vrf: 'GREEN-INTERNET', live: true,
            rows: [row(['10.11.1.0/30', `encap seg6 → ${SID_PE11}`, 'eth1 (via p3)', 'BGP · VPNv4 from pe11']), row(['99.99.99.99/32', '—', 'internet0', 'local'], true)] },
        ],
        changes: ['Outer IPv6 removed', 'Delivered to 99.99.99.99 (TTL stays 64)'],
        packet: [ip4(C3, NET, 64), echo(false, 'icmp.id.c3')],
        verify: [
          { label: 'bdr13\'s SIDs', cmd: vty('bdr13', 'show segment-routing srv6 sid') },
          { label: 'The Internet address', cmd: dx('bdr13', 'ip -br addr show internet0') },
        ],
      },

      // ===================================================================== REPLY
      {
        phase: 'reply', at: 'bdr13',
        title: 'bdr13: the reply starts here, encapsulated towards pe11',
        body: [
          'bdr13 answers from 99.99.99.99 with TTL 64. GREEN-INTERNET has pe11\'s route for 10.11.1.0/30 with pe11\'s service SID <code>fcdd:dd00:111:e002::</code>.',
          'Because bdr13 generates this packet itself, it goes through the local output path: the encapsulation is not followed by a forward, so the outer hop limit leaves at <strong>64</strong>, not 63 as on a PE that forwards a client\'s packet. The capture on p3 shows exactly that.',
        ],
        lookups: [
          { title: 'bdr13 · VRF GREEN-INTERNET (table 100)', key: C3, headers: RT, vrf: 'GREEN-INTERNET', live: true,
            rows: [row(['10.11.1.0/30', `encap seg6 → ${SID_PE11}`, 'eth1 (via p3)', 'BGP · VPNv4 from pe11, RD 172.16.0.11:100'], true), row(['99.99.99.99/32', '—', 'internet0', 'local'])] },
          { title: 'bdr13 · default table (IPv6)', key: SID_PE11, headers: RT,
            rows: [isis('fcdd:dd00:111::/48', ['p3', 'eth4'], 'eth1', 40, true), localSid('fcdd:dd00:113::/48', 'uN bdr13')] },
        ],
        changes: ['Outer IPv6 pushed (DA = pe11\'s GREEN-INTERNET SID)', 'Hop limit 64 (locally originated)'],
        captured: 'p3 eth4 (hlim 64)',
        hop: { from: ['bdr13', 'eth1'], to: ['p3', 'eth4'] },
        packet: [ethCore(['bdr13', 'eth1'], ['p3', 'eth4']), outer('2001:face::13', SID_PE11, 64), ...repInner(64)],
        verify: [
          { label: 'Installed VRF route', cmd: dx('bdr13', 'ip route show vrf GREEN-INTERNET') },
          { label: 'Watch it leave', cmd: cap('bdr13', 'eth1') },
        ],
      },
      transit({
        phase: 'reply', at: 'p3', out: ['p3', 'eth2'], to: ['p2', 'eth2'], src: '2001:face::13', da: SID_PE11, hlim: 63, inner: repInner(64),
        key: 'pe11 locator', captured: 'p2 eth2 (hlim 63)',
        rows: [localSid('fcdd:dd00:104::/48', 'uN p3'), isis('fcdd:dd00:111::/48', ['p2', 'eth2'], 'eth2', 30, true)],
      }),
      transit({
        phase: 'reply', at: 'p2', out: ['p2', 'eth1'], to: ['p1', 'eth2'], src: '2001:face::13', da: SID_PE11, hlim: 62, inner: repInner(64),
        key: 'pe11 locator', captured: 'p1 eth2 (hlim 62)',
        rows: [localSid('fcdd:dd00:103::/48', 'uN p2'), isis('fcdd:dd00:111::/48', ['p1', 'eth2'], 'eth1', 20, true)],
      }),
      transit({
        phase: 'reply', at: 'p1', out: ['p1', 'eth1'], to: ['pe11', 'eth1'], src: '2001:face::13', da: SID_PE11, hlim: 61, inner: repInner(64),
        key: 'pe11 locator', captured: 'pe11 eth1 (hlim 61)',
        rows: [localSid('fcdd:dd00:102::/48', 'uN p1'), isis('fcdd:dd00:111::/48', ['pe11', 'eth1'], 'eth1', 10, true)],
      }),
      {
        phase: 'reply', at: 'pe11',
        title: 'pe11: its GREEN-INTERNET SID, so decapsulate (uDT46)',
        body: ['<code>fcdd:dd00:111:e002::/128</code> is pe11\'s End.DT46 for table 100. The outer header comes off and the reply is looked up in GREEN-INTERNET.'],
        lookups: [{
          title: 'pe11 · default table (IPv6)', key: SID_PE11, headers: RT, live: true,
          rows: [
            localSid('fcdd:dd00:111::/48', 'uN pe11'),
            row(['fcdd:dd00:111:e000::/128', '—', 'RED', 'BGP · End.DT46 vrftable 10']),
            row(['fcdd:dd00:111:e001::/128', '—', 'BLUE', 'BGP · End.DT46 vrftable 20']),
            row(['fcdd:dd00:111:e002::/128', '—', 'GREEN-INTERNET', 'BGP · End.DT46 vrftable 100'], true),
          ],
        }],
        changes: ['Outer IPv6 removed', 'Inner packet now in VRF GREEN-INTERNET'],
        packet: repInner(64),
        verify: [{ label: 'pe11\'s SIDs', cmd: vty('pe11', 'show segment-routing srv6 sid') }],
      },
      {
        phase: 'reply', at: 'pe11',
        title: 'pe11: deliver to c3',
        body: ['10.11.1.0/30 is connected on <code>eth4</code>. The forward decrements the inner TTL to 63.'],
        lookups: [{
          title: 'pe11 · VRF GREEN-INTERNET (table 100)', key: C3, headers: RT, vrf: 'GREEN-INTERNET', live: true,
          rows: [row(['10.11.1.0/30', '—', 'eth4', 'connected'], true), row(['99.99.99.99/32', `encap seg6 → ${SID_BDR}`, 'eth1 (via p1)', 'BGP · VPNv4 from bdr13'])],
        }],
        changes: ['Inner TTL 64 → 63'],
        captured: 'c3 eth1 (ttl 63)',
        hop: { from: ['pe11', 'eth4'], to: ['c3', 'eth1'] },
        packet: [eth(['pe11', 'eth4'], ['c3', 'eth1']), ip4(NET, C3, 63), echo(true, 'icmp.id.c3')],
        verify: [{ label: 'End to end', cmd: dx('c3', `ping -c1 ${NET}`) }],
      },
    ],
  });
})();

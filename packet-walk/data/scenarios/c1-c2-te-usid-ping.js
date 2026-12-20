// c1 pings c2 over ORANGE, a statically steered service created by
// scripts/srv6_pseudo_controller.py with forward path p4,p5,p6 and reverse
// path p3,p2,p1 (VLAN 500, IPv4 only so the SID behavior is uDT4,
// H_Encaps_Red on).
//
// Every hop below was seen in a capture on the live lab (2026-12-20); hop
// limits and TTLs are the captured values. The capture on p5 eth2 (the
// p5–p6 link) saw nothing: the packet never crosses it.
//
// ORANGE does not exist on a fresh deploy. Create it with the controller
// (forward option 2, reverse option 1) to check this walk live; on a fresh
// lab it gets table 30, SID function fe00 and 10.10.1.8/30 + 10.10.2.8/30.
(() => {
  const { row, RT, eth, ip4, echo, outer, ethCore, isis, localSid, transit, shift, vty, dx, cap } = PW.layers;

  const C1 = '10.10.1.10', C2 = '10.10.2.10';
  const FWD = 'fcdd:dd00:105:106:107:112:fe00:0';
  const REV = 'fcdd:dd00:104:103:102:111:fe00:0';
  const reqInner = [ip4(C1, C2, 64, 'Inner IPv4'), echo(false, 'icmp.id.c1')];
  const repInner = (ttl) => [ip4(C2, C1, ttl, 'Inner IPv4'), echo(true, 'icmp.id.c1')];
  const S11 = '2001:face::11', S12 = '2001:face::12';

  PW.scenarios.push({
    id: 'c1-c2-te-usid-ping',
    title: 'c1 → c2 · hand-steered uSID path (pseudo-controller, ORANGE)',
    src: { node: 'c1', ip: C1, label: 'c1 · VRF ORANGE' },
    dst: { node: 'c2', ip: C2, label: 'c2 · VRF ORANGE' },
    protocol: 'ICMP echo',
    functions: { fe00: 'uDT4 ORANGE' },
    summary: [
      'Traffic engineering with nothing but the packet. No BGP: <code>scripts/srv6_pseudo_controller.py</code> gave each PE a static decap SID (<code>…:fe00::/64</code>, uDT4 into VRF ORANGE) and a static route whose "next hop" is a whole path, written as one IPv6 address: a <strong>uSID carrier</strong>. Forward it asked for <code>p4,p5,p6</code>, the BLUE plane, which IS-IS would never choose. Reverse it asked for <code>p3,p2,p1</code>.',
      'Each node whose uSID is active shifts the carrier left by 16 bits and forwards on the new destination. The catch, and the point of this walk: a <strong>uN SID means "reach this node by the IGP shortest path"</strong>, not "take the link to it". From p5 the shortest path to p6 is not the direct link (metric 100) but p5–p4–p1–p2–p3–p6 (cost 50). So the request crosses 8 links instead of 4, passes p4 twice, returns to the RED plane and goes past pe12 at p3. The p5–p6 link stays silent.',
      'Pinning that link takes a <strong>uA SID</strong> (End.X, "leave over this exact link"). p5 already has one for <code>eth2</code>, <code>fcdd:dd00:106:e002::/64</code>, but the pseudo-controller only encodes uN SIDs.',
    ],
    expect: {
      text: 'ping reports <strong>ttl=63</strong>: only pe12 (request) and pe11 (reply) decrement the inner TTL. The outer hop limit tells the real story. The request reaches pe12 at hlim 56 (8 links), the reply reaches pe11 at hlim 60 (4 links). Confirmed on the live lab.',
      cmd: dx('c1', `ping -c1 ${C2}`),
    },

    steps: [
      // ===================================================================== REQUEST
      {
        phase: 'request', at: 'c1',
        title: 'c1 builds the echo request',
        body: ['The controller gave c1 a VLAN 500 subinterface, <code>eth1.500</code> (10.10.1.10/30), and a route to the far side via pe11\'s <code>eth3.500</code>.'],
        lookups: [{
          title: 'c1 · main table', key: C2, headers: RT, live: true,
          rows: [row(['10.10.1.8/30', '—', 'eth1.500', 'connected']), row(['10.10.2.8/30', '10.10.1.9', 'eth1.500', 'static (controller)'], true)],
        }],
        changes: ['Frame tagged VLAN 500'],
        captured: 'c1 eth1',
        hop: { from: ['c1', 'eth1'], to: ['pe11', 'eth3'] },
        packet: [eth(['c1', 'eth1'], ['pe11', 'eth3'], 500), ip4(C1, C2, 64), echo(false, 'icmp.id.c1')],
        verify: [{ label: 'Route choice', cmd: dx('c1', `ip route get ${C2}`) }],
      },
      {
        phase: 'request', at: 'pe11',
        title: 'pe11: a static route whose next hop is the whole path',
        body: [
          'In VRF ORANGE (table 30) the route to 10.10.2.8/30 is not from BGP. The controller configured it in FRR as <code>ip route 10.10.2.8/30 sr0 vrf ORANGE segments fcdd:dd00:105:106:107:112:fe00:: encap-behavior H_Encaps_Red nexthop-vrf default</code>.',
          'Read the destination 16 bits at a time: block <code>fcdd:dd00</code>, then <code>0105</code> p4, <code>0106</code> p5, <code>0107</code> p6, <code>0112</code> pe12, <code>fe00</code> the uDT4 function on pe12, and one empty slot. Five uSIDs in one 128-bit address, so there is still no SRH.',
        ],
        lookups: [{
          title: 'pe11 · VRF ORANGE (table 30)', key: C2, headers: RT, vrf: 'ORANGE', live: true,
          rows: [row(['10.10.1.8/30', '—', 'eth3.500', 'connected']), row(['10.10.2.8/30', `encap seg6 → ${FWD}`, 'sr0', 'static (controller)'], true)],
        }],
        changes: ['VLAN tag removed', 'Outer IPv6 pushed (DA = the uSID carrier)', 'Inner TTL unchanged (64)'],
        packet: [outer(S11, FWD, 64), ...reqInner],
        verify: [
          { label: 'The steered route', cmd: dx('pe11', 'ip route show vrf ORANGE') },
          { label: 'As FRR has it', cmd: vty('pe11', 'show ip route vrf ORANGE 10.10.2.8/30') },
        ],
      },
      {
        phase: 'request', at: 'pe11',
        title: 'pe11: the active uSID is p4, so route on p4\'s locator',
        body: [
          'pe11 looks up the outer destination like any IPv6 packet. Longest match is <code>fcdd:dd00:105::/48</code>, p4\'s locator, one hop away on <code>eth2</code>. Left to IS-IS alone, pe12 traffic would go via p1 (cost 40); the carrier overrides that by naming p4 first.',
        ],
        lookups: [{
          title: 'pe11 · default table (IPv6)', key: FWD, headers: RT, live: true,
          rows: [localSid('fcdd:dd00:111::/48', 'uN pe11'), isis('fcdd:dd00:105::/48', ['p4', 'eth1'], 'eth2', 10, true), isis('fcdd:dd00:112::/48', ['p1', 'eth1'], 'eth1', 40)],
        }],
        changes: ['Hop limit 64 → 63'],
        captured: 'pe11 eth2 (hlim 63)',
        hop: { from: ['pe11', 'eth2'], to: ['p4', 'eth1'] },
        packet: [ethCore(['pe11', 'eth2'], ['p4', 'eth1']), outer(S11, FWD, 63), ...reqInner],
        verify: [
          { label: 'Forwarding decision', cmd: dx('pe11', `ip -6 route get ${FWD}`) },
          { label: 'Watch it leave', cmd: cap('pe11', 'eth2') },
        ],
      },
      shift({
        phase: 'request', at: 'p4', out: ['p4', 'eth2'], to: ['p5', 'eth1'], src: S11, daIn: FWD, daOut: 'fcdd:dd00:106:107:112:fe00::', hlim: 62, inner: reqInner,
        captured: 'p4 eth2 (hlim 62)',
        body: ['The active uSID is now <code>0106</code>, p5, directly connected over the BLUE plane.'],
        rows: [localSid('fcdd:dd00:105::/48', 'uN p4 (End, next-csid)'), isis('fcdd:dd00:106::/48', ['p5', 'eth1'], 'eth2', 10, true), isis('fcdd:dd00:107::/48', ['p1', 'eth3'], 'eth3', 40)],
      }),
      shift({
        phase: 'request', at: 'p5', out: ['p5', 'eth1'], to: ['p4', 'eth2'], src: S11, daIn: 'fcdd:dd00:106:107:112:fe00::', daOut: 'fcdd:dd00:107:112:fe00::', hlim: 61, inner: reqInner,
        title: 'p5: shift to p6, and the IGP sends it back the way it came',
        captured: 'p4 eth2 (hlim 61, back towards p4); nothing on p5 eth2',
        alt: [{ from: ['p5', 'eth2'], to: ['p6', 'eth2'] }],
        body: [
          'The active uSID is now <code>0107</code>, p6. But <code>0107</code> only says "get to p6", and p5 gets there the way IS-IS tells it to. The direct link p5–p6 has metric 100. Going back through p4 and over the RED plane costs 50: p5–p4–p1–p2–p3–p6. So the packet turns round and leaves on <code>eth1</code>, towards p4.',
          'This is why the operator\'s "path" is not the path. It is a list of waypoints, and between waypoints the IGP decides.',
        ],
        rows: [localSid('fcdd:dd00:106::/48', 'uN p5 (End, next-csid)'), isis('fcdd:dd00:105::/48', ['p4', 'eth2'], 'eth1', 10), isis('fcdd:dd00:107::/48', ['p4', 'eth2'], 'eth1', 50, true), row(['(p5–p6 direct)', '—', 'eth2', 'IS-IS · cost 100, not best'])],
      }),
      transit({
        phase: 'request', at: 'p4', out: ['p4', 'eth3'], to: ['p1', 'eth3'], src: S11, da: 'fcdd:dd00:107:112:fe00::', hlim: 60, inner: reqInner,
        title: 'p4 again: just transit this time', key: 'p6 locator', captured: 'p4 eth3 (hlim 60)',
        body: ['p4 already consumed its uSID on the first pass. Now the destination is p6\'s, so p4 is plain transit and sends it to p1 over the cross-link.'],
        rows: [localSid('fcdd:dd00:105::/48', 'uN p4'), isis('fcdd:dd00:107::/48', ['p1', 'eth3'], 'eth3', 40, true)],
      }),
      transit({
        phase: 'request', at: 'p1', out: ['p1', 'eth2'], to: ['p2', 'eth1'], src: S11, da: 'fcdd:dd00:107:112:fe00::', hlim: 59, inner: reqInner,
        key: 'p6 locator', captured: 'p1 eth2 (hlim 59)',
        rows: [localSid('fcdd:dd00:102::/48', 'uN p1'), isis('fcdd:dd00:107::/48', ['p2', 'eth1'], 'eth2', 30, true)],
      }),
      transit({
        phase: 'request', at: 'p2', out: ['p2', 'eth2'], to: ['p3', 'eth2'], src: S11, da: 'fcdd:dd00:107:112:fe00::', hlim: 58, inner: reqInner,
        key: 'p6 locator', captured: 'p2 eth2 (hlim 58)',
        rows: [localSid('fcdd:dd00:103::/48', 'uN p2'), isis('fcdd:dd00:107::/48', ['p3', 'eth2'], 'eth2', 20, true)],
      }),
      transit({
        phase: 'request', at: 'p3', out: ['p3', 'eth3'], to: ['p6', 'eth3'], src: S11, da: 'fcdd:dd00:107:112:fe00::', hlim: 57, inner: reqInner,
        key: 'p6 locator', captured: 'p3 eth3 (hlim 57)',
        alt: [{ from: ['p3', 'eth1'], to: ['pe12', 'eth1'] }],
        body: ['p3 is one hop from pe12, the final destination, but the carrier still says p6 first, so it goes down the cross-link to p6.'],
        rows: [localSid('fcdd:dd00:104::/48', 'uN p3'), isis('fcdd:dd00:107::/48', ['p6', 'eth3'], 'eth3', 10, true), isis('fcdd:dd00:112::/48', ['pe12', 'eth1'], 'eth1', 10)],
      }),
      shift({
        phase: 'request', at: 'p6', out: ['p6', 'eth1'], to: ['pe12', 'eth2'], src: S11, daIn: 'fcdd:dd00:107:112:fe00::', daOut: 'fcdd:dd00:112:fe00::', hlim: 56, inner: reqInner,
        captured: 'p6 eth1 (hlim 56)',
        body: ['The last waypoint. The active uSID is now <code>0112</code>, pe12, which is directly connected.'],
        rows: [localSid('fcdd:dd00:107::/48', 'uN p6 (End, next-csid)'), isis('fcdd:dd00:112::/48', ['pe12', 'eth2'], 'eth1', 10, true)],
      }),
      {
        phase: 'request', at: 'pe12',
        title: 'pe12: the static uDT4 SID matches, so decapsulate into ORANGE',
        body: [
          '<code>fcdd:dd00:112:fe00::</code> falls in two of pe12\'s SIDs: its uN <code>/48</code> and the controller\'s static <code>fcdd:dd00:112:fe00::/64</code>. The <code>/64</code> wins: <code>End.DT4 vrftable 30</code>. pe12 does not shift past <code>0112</code>; the function bits right behind it select the service.',
          'The SID is <code>uDT4</code>, not uDT46, because the service was created IPv4-only. An IPv6 packet would not be decapsulated by it.',
        ],
        lookups: [{
          title: 'pe12 · default table (IPv6)', key: 'fcdd:dd00:112:fe00::', headers: RT, live: true,
          rows: [localSid('fcdd:dd00:112::/48', 'uN pe12'), row(['fcdd:dd00:112:e000::/128', '—', 'RED', 'BGP · End.DT46 vrftable 10']), row(['fcdd:dd00:112:fe00::/64', '—', 'ORANGE', 'static SID · End.DT4 vrftable 30'], true)],
        }],
        changes: ['Outer IPv6 removed', 'Inner packet now in VRF ORANGE'],
        packet: reqInner,
        verify: [
          { label: 'pe12\'s SIDs (fe00 is "explicit", from static-sids)', cmd: vty('pe12', 'show segment-routing srv6 sid') },
          { label: 'Arrival hop limit: 56 = 8 links', cmd: cap('pe12', 'eth2') },
        ],
      },
      {
        phase: 'request', at: 'pe12',
        title: 'pe12: ORANGE delivers to c2',
        body: ['10.10.2.10 is connected on <code>eth3.500</code>. The forward decrements the inner TTL to 63.'],
        lookups: [{
          title: 'pe12 · VRF ORANGE (table 30)', key: C2, headers: RT, vrf: 'ORANGE', live: true,
          rows: [row(['10.10.1.8/30', `encap seg6 → ${REV}`, 'sr0', 'static (controller)']), row(['10.10.2.8/30', '—', 'eth3.500', 'connected'], true)],
        }],
        changes: ['Inner TTL 64 → 63', 'Frame tagged VLAN 500'],
        captured: 'c2 eth1 (ttl 63)',
        hop: { from: ['pe12', 'eth3'], to: ['c2', 'eth1'] },
        packet: [eth(['pe12', 'eth3'], ['c2', 'eth1'], 500), ip4(C1, C2, 63), echo(false, 'icmp.id.c1')],
        verify: [{ label: 'VRF route', cmd: dx('pe12', `ip route get ${C2} vrf ORANGE`) }],
      },

      // ===================================================================== REPLY
      {
        phase: 'reply', at: 'c2',
        title: 'c2 answers',
        body: ['c2 replies with TTL 64 via <code>10.10.1.8/30 via 10.10.2.9</code>.'],
        lookups: [{
          title: 'c2 · main table', key: C1, headers: RT, live: true,
          rows: [row(['10.10.1.8/30', '10.10.2.9', 'eth1.500', 'static (controller)'], true), row(['10.10.2.8/30', '—', 'eth1.500', 'connected'])],
        }],
        captured: 'c2 eth1',
        hop: { from: ['c2', 'eth1'], to: ['pe12', 'eth3'] },
        packet: [eth(['c2', 'eth1'], ['pe12', 'eth3'], 500), ip4(C2, C1, 64), echo(true, 'icmp.id.c1')],
        verify: [{ label: 'Route choice', cmd: dx('c2', `ip route get ${C1}`) }],
      },
      {
        phase: 'reply', at: 'pe12',
        title: 'pe12: encapsulate with the reverse carrier p3, p2, p1',
        body: [
          'The reverse route carries a different list: <code>0104</code> p3, <code>0103</code> p2, <code>0102</code> p1, <code>0111</code> pe11, <code>fe00</code> uDT4 on pe11. Forward and reverse are independent, so the service is asymmetric by design.',
          'This list happens to be the IS-IS shortest path anyway (cost 40), and every consecutive pair is directly linked at metric 10. So here the uN waypoints and the actual path agree hop for hop.',
        ],
        lookups: [
          { title: 'pe12 · VRF ORANGE (table 30)', key: C1, headers: RT, vrf: 'ORANGE', live: true,
            rows: [row(['10.10.1.8/30', `encap seg6 → ${REV}`, 'sr0', 'static (controller)'], true), row(['10.10.2.8/30', '—', 'eth3.500', 'connected'])] },
          { title: 'pe12 · default table (IPv6)', key: REV, headers: RT, live: true,
            rows: [isis('fcdd:dd00:104::/48', ['p3', 'eth1'], 'eth1', 10, true), isis('fcdd:dd00:111::/48', ['p3', 'eth1'], 'eth1', 40), localSid('fcdd:dd00:112::/48', 'uN pe12')] },
        ],
        changes: ['VLAN tag removed', 'Outer IPv6 pushed (DA = reverse carrier)', 'Hop limit 64 → 63'],
        captured: 'pe12 eth1 (hlim 63)',
        hop: { from: ['pe12', 'eth1'], to: ['p3', 'eth1'] },
        packet: [ethCore(['pe12', 'eth1'], ['p3', 'eth1']), outer(S12, REV, 63), ...repInner(64)],
        verify: [
          { label: 'The steered route', cmd: dx('pe12', 'ip route show vrf ORANGE') },
          { label: 'Watch it leave', cmd: cap('pe12', 'eth1') },
        ],
      },
      shift({
        phase: 'reply', at: 'p3', out: ['p3', 'eth2'], to: ['p2', 'eth2'], src: S12, daIn: REV, daOut: 'fcdd:dd00:103:102:111:fe00::', hlim: 62, inner: repInner(64),
        captured: 'p2 eth2 (hlim 62)',
        rows: [localSid('fcdd:dd00:104::/48', 'uN p3 (End, next-csid)'), isis('fcdd:dd00:103::/48', ['p2', 'eth2'], 'eth2', 10, true)],
      }),
      shift({
        phase: 'reply', at: 'p2', out: ['p2', 'eth1'], to: ['p1', 'eth2'], src: S12, daIn: 'fcdd:dd00:103:102:111:fe00::', daOut: 'fcdd:dd00:102:111:fe00::', hlim: 61, inner: repInner(64),
        captured: 'p1 eth2 (hlim 61)',
        rows: [localSid('fcdd:dd00:103::/48', 'uN p2 (End, next-csid)'), isis('fcdd:dd00:102::/48', ['p1', 'eth2'], 'eth1', 10, true)],
      }),
      shift({
        phase: 'reply', at: 'p1', out: ['p1', 'eth1'], to: ['pe11', 'eth1'], src: S12, daIn: 'fcdd:dd00:102:111:fe00::', daOut: 'fcdd:dd00:111:fe00::', hlim: 60, inner: repInner(64),
        captured: 'pe11 eth1 (hlim 60)',
        rows: [localSid('fcdd:dd00:102::/48', 'uN p1 (End, next-csid)'), isis('fcdd:dd00:111::/48', ['pe11', 'eth1'], 'eth1', 10, true)],
      }),
      {
        phase: 'reply', at: 'pe11',
        title: 'pe11: the static uDT4 SID matches, so decapsulate into ORANGE',
        body: ['<code>fcdd:dd00:111:fe00::/64</code> is pe11\'s static End.DT4 for table 30, the same function value as on pe12 under pe11\'s own locator.'],
        lookups: [{
          title: 'pe11 · default table (IPv6)', key: 'fcdd:dd00:111:fe00::', headers: RT, live: true,
          rows: [localSid('fcdd:dd00:111::/48', 'uN pe11'), row(['fcdd:dd00:111:e000::/128', '—', 'RED', 'BGP · End.DT46 vrftable 10']), row(['fcdd:dd00:111:fe00::/64', '—', 'ORANGE', 'static SID · End.DT4 vrftable 30'], true)],
        }],
        changes: ['Outer IPv6 removed', 'Inner packet now in VRF ORANGE'],
        packet: repInner(64),
        verify: [{ label: 'pe11\'s SIDs', cmd: vty('pe11', 'show segment-routing srv6 sid') }],
      },
      {
        phase: 'reply', at: 'pe11',
        title: 'pe11: ORANGE delivers to c1',
        body: ['10.10.1.10 is connected on <code>eth3.500</code>. The forward decrements the inner TTL to 63.'],
        lookups: [{
          title: 'pe11 · VRF ORANGE (table 30)', key: C1, headers: RT, vrf: 'ORANGE', live: true,
          rows: [row(['10.10.1.8/30', '—', 'eth3.500', 'connected'], true), row(['10.10.2.8/30', `encap seg6 → ${FWD}`, 'sr0', 'static (controller)'])],
        }],
        changes: ['Inner TTL 64 → 63', 'Frame tagged VLAN 500'],
        captured: 'c1 eth1 (ttl 63)',
        hop: { from: ['pe11', 'eth3'], to: ['c1', 'eth1'] },
        packet: [eth(['pe11', 'eth3'], ['c1', 'eth1'], 500), ip4(C2, C1, 63), echo(true, 'icmp.id.c1')],
        verify: [{ label: 'End to end', cmd: dx('c1', `ping -c1 ${C2}`) }],
      },
    ],
  });
})();

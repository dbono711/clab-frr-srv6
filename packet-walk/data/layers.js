// Shared header and step builders for scenarios. Layers are listed outermost
// first and matched by `name` between steps, so a step's diff (added / removed /
// changed fields) is automatic. A layer named 'Outer IPv6' is the SRv6
// encapsulation: the UI tags it and draws its destination as a uSID carrier.
window.PW = window.PW || { scenarios: [] };

PW.layers = (() => {
  const { dx, vty, cap } = PW.cmd;
  const F = (key) => ({ fact: key });
  const row = (cells, hit = false) => ({ cells, hit });
  const RT = ['prefix', 'next hop', 'interface', 'source'];

  // ---- Headers -------------------------------------------------------------
  const mac = (node, ifname) => F(`mac.${node}.${ifname}`);
  const lla = (node, ifname) => F(`lla.${node}.${ifname}`);

  // Access link: an 802.1Q-tagged (or untagged) IPv4 frame.
  const eth = (from, to, vlan) => ({
    name: 'Ethernet',
    fields: { 'src MAC': mac(...from), 'dst MAC': mac(...to), '802.1Q VLAN': vlan || '— (untagged)', ethertype: '0x0800 IPv4' },
  });
  // Core link: the frame carrying the SRv6 packet. Rewritten on every hop.
  const ethCore = (from, to) => ({
    name: 'Ethernet',
    fields: { 'src MAC': mac(...from), 'dst MAC': mac(...to), '802.1Q VLAN': '— (untagged)', ethertype: '0x86dd IPv6' },
  });
  const ip4 = (src, dst, ttl, name = 'IPv4') => ({ name, fields: { src, dst, TTL: ttl, protocol: '1 ICMP' } });
  const echo = (reply, idKey) => ({ name: 'ICMP', fields: { type: reply ? '0 echo reply' : '8 echo request', code: 0, id: F(idKey), seq: 1 } });

  // H.Encaps.Red with a single segment: the whole segment list is the outer
  // destination address, so no Segment Routing Header is pushed at all.
  const outer = (src, dst, hlim) => ({
    name: 'Outer IPv6',
    fields: { src, dst, 'hop limit': hlim, 'next header': '4 (IPv4 inside)', 'flow label': 0, SRH: 'none (H.Encaps.Red, 1 segment)' },
  });

  // ---- Route rows ----------------------------------------------------------
  // An IS-IS route: next hop is the neighbour's link-local on the given link.
  const isis = (prefix, nh, outIf, cost, hit = false) => row([prefix, lla(...nh), outIf, `IS-IS · cost ${cost}`], hit);
  const localSid = (prefix, what, hit = false) => row([prefix, '—', 'sr0', `local SID · ${what}`], hit);

  // ---- Step builders -------------------------------------------------------
  // A P or PE that forwards the outer packet on a plain longest-prefix match:
  // the destination is not one of its own SIDs, so nothing in the packet
  // changes except the hop limit and the Ethernet header.
  function transit({ phase, at, out, to, src, da, hlim, inner, rows, captured, title, body = [], alt, key }) {
    return {
      phase, at, alt,
      title: title || `${at}: plain IPv6 forward on the ${key || 'locator'} route`,
      body: [
        `The destination <code>${da}</code> is not a SID ${at} owns (${at}'s are <code>${PW.topology.nodes.find((n) => n.id === at).meta.locator}</code>), so ${at} does an ordinary IPv6 longest-prefix match in its default table. No VRF, no BGP, no per-service state: the path lives in the packet.`,
        ...body,
      ],
      lookups: [{ title: `${at} · default table (IPv6)`, key: da, headers: RT, rows }],
      changes: [`Hop limit ${hlim + 1} → ${hlim}`, 'Ethernet rewritten for the next link'],
      captured,
      hop: { from: out, to },
      packet: [ethCore(out, to), outer(src, da, hlim), ...inner],
      verify: [
        { label: 'Forwarding decision', cmd: dx(at, `ip -6 route get ${da}`) },
        { label: 'Watch it leave', cmd: cap(at, out[1]) },
      ],
    };
  }

  // A node whose own uN SID is the active uSID: End with the NEXT-C-SID
  // flavor. It shifts the carrier left by 16 bits (zero-filling the end),
  // then forwards on a plain lookup of the new destination.
  function shift({ phase, at, out, to, src, daIn, daOut, hlim, inner, rows, captured, body = [], alt, title }) {
    const me = PW.topology.nodes.find((n) => n.id === at).meta;
    return {
      phase, at, alt,
      title: title || `${at}: its uSID is active, shift and forward`,
      body: [
        `The destination <code>${daIn}</code> falls inside ${at}'s uN SID <code>${me.locator}</code>: the active uSID is <code>${me.uN}</code>, ${at} itself. The kernel runs <code>End</code> with the <code>next-csid</code> flavor: it drops its own 16 bits, shifts the rest of the carrier left and zero-fills the last slot. The new destination is <code>${daOut}</code>.`,
        ...body,
      ],
      lookups: [{ title: `${at} · default table (IPv6)`, key: daOut, headers: RT, rows }],
      changes: [`DA ${daIn} → ${daOut}`, `Hop limit ${hlim + 1} → ${hlim}`, 'Ethernet rewritten for the next link'],
      captured,
      hop: { from: out, to },
      packet: [ethCore(out, to), outer(src, daOut, hlim), ...inner],
      verify: [
        { label: `${at}'s uN SID (End, next-csid)`, cmd: dx(at, `ip -6 route show ${me.locator}`) },
        { label: 'Forwarding decision after the shift', cmd: dx(at, `ip -6 route get ${daOut}`) },
        { label: 'Watch it leave', cmd: cap(at, out[1]) },
      ],
    };
  }

  return { F, row, RT, mac, lla, eth, ethCore, ip4, echo, outer, isis, localSid, transit, shift, vty, dx, cap };
})();

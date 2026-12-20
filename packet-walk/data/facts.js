// Deploy-time values: things the lab assigns when it comes up, so they change
// on every redeploy. Interface MACs (containerlab), the IPv6 link-local
// addresses derived from them (IS-IS next hops), and the ping's ICMP id.
//
// The walkthrough never shows real values for these. Scenarios reference them
// as F('key') and the UI renders a stable token, e.g. ‹p1 eth2 MAC›. `how` is
// the command that reveals the real one on a running lab (shown on hover/click
// and in the "Lab-specific values" dialog).
//
// Values the configs set (IPs, locators, VLANs, VRF tables) are not here:
// scenarios use them literally. The BGP service SIDs (e000, e001, e002) are
// allocated by FRR, but deterministically from config order, and were checked
// on the live lab, so they are written literally too.
window.PW = window.PW || { scenarios: [] };

const dx = (node, cmd) => `docker exec clab-frr-srv6-${node} ${cmd}`;
const vty = (node, cmd) => `docker exec clab-frr-srv6-${node} vtysh -c '${cmd}'`;
// FRR and client images ship no tcpdump: borrow netshoot's inside the node's netns.
const ns = (node, cmd) => `docker run --rm --net container:clab-frr-srv6-${node} nicolaka/netshoot ${cmd}`;
// SRv6 traffic in this lab is IPv4-in-IPv6 (next header 4).
const cap = (node, ifname) => ns(node, `tcpdump -nni ${ifname} -e -v 'ip6 and ip6[6]==4'`);

PW.facts = {};
// One MAC + link-local per link end, generated from the topology.
for (const l of PW.topology.links) {
  for (const [node, ifname] of [l.a, l.b]) {
    PW.facts[`mac.${node}.${ifname}`] = { label: `${node} ${ifname} MAC`, how: dx(node, `ip -br link show ${ifname}`) };
    PW.facts[`lla.${node}.${ifname}`] = { label: `${node} ${ifname} link-local`, how: dx(node, `ip -6 -br addr show dev ${ifname} scope link`) };
  }
}
PW.facts['icmp.id.c1'] = { label: 'ping id', how: ns('c1', 'tcpdump -nni eth1 -c2 icmp') };
PW.facts['icmp.id.c3'] = { label: 'ping id', how: ns('c3', 'tcpdump -nni eth1 -c2 icmp') };

PW.cmd = { dx, vty, ns, cap };

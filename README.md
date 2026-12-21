# clab-frr-srv6

## Overview

A Segment Routing IPv6 (SRv6) network using [CONTAINERlab](https://containerlab.dev/) and [FRRouting (FRR)](https://frrouting.org/) nodes to demonstrate [SRv6](https://docs.frrouting.org/en/latest/zebra.html#segment-routing-ipv6) capabilities in a controlled lab environment. This lab provides a practical environment for learning and testing basic SRv6 concepts including locator blocks, SRv6 transport for (IPv4 + IPv6) BGP L3VPN services, and SRv6 functions and behaviors.

## Requirements

- [CONTAINERlab](https://containerlab.dev/install/)
  - _The [CONTAINERlab](https://containerlab.dev/install/) installation guide outlines various installation methods. This lab assumes all [pre-requisites](https://containerlab.dev/install/#pre-requisites) (including Docker) are met and CONTAINERlab is installed via the [install script](https://containerlab.dev/install/#install-script)._
- Docker FRR image: `quay.io/frrouting/frr:10.7.1` (will be downloaded automatically)
- Docker Network Multitool image: `wbitt/network-multitool:alpine-extra` (for client nodes) (will be downloaded automatically)

## Topology

![Lab topology](images/topology.png)

## Network Resources

- Every router has a node index `y`, equal to the last octet of its management IP (p1–p6 = 2–7, pe11 = 11, pe12 = 12, bdr13 = 13, rr14 = 14). Note that `p1` is `::2`, not `::1`. The loopback, router ID, IS-IS NET and SRv6 locator below are all derived from this index
- The IPv6 loopback addresses are allocated from the 2001:face::/32 subnet and follow the format:
  - 2001:face::y/128 (e.g., 2001:face::11/128 for pe11, 2001:face::2/128 for p1)
- The IPv6 interface addresses are allocated from the 2001:c0de:1::/48 subnet and follow the format:
  - 2001:c0de:1:y::z/64, where y and z vary per link
- SRv6 uSID locators follow the f3216 (32-bit uSID block + 16-bit Node Identifier) format
- **NOTE: as of release 10.7.1, Flex-Algo is not supported in FRR for SRv6, and thus we are only working with what would technically be Flex-Algo 0 (default using SPF/IGP Metric). Nonethless, our locator schema is taking into account expansion for Flex-Algo support.**
- We will configure Flex-Algo 0 as Locator "MAIN", and will be our working example for the locator schema:
  - fcdd:dd00:01yy::/48, where yy is the node index (e.g., fcdd:dd00:0111::/48 for pe11, fcdd:dd00:0102::/48 for p1)
    - uSID block (32 bits) (fcdd:dd00::/32)
      - Base SRv6 locator prefix (network wide) (24 bits) (fcdd:dd::/24)
      - General use identifier (4 bits) (fcdd:dd0::/28)
      - Flex-Algo identifier (4 bits) (fcdd:dd00::/32)
    - Domain identifier (8 bits) (fcdd:dd00:01::/40)
    - Node identifier (8 bits) (fcdd:dd00:0111::/48)
    - This allows our domain's SRv6 SIDs to be summarized per Flex-Algo at the /40 prefix length
- The router ID's (such as for BGP process) are allocated from a 172.16.0.0/24 block that will not be routed in any context within the IPv6 network:
  - 172.16.0.y/32 (e.g., 172.16.0.11/32 for pe11)
- All routers are part of IS-IS Level 2 with IS-IS NET addresses with the following format, based on the router ID:
  - 49.0001.xxxx.xxxx.xxxx.00 (e.g., 49.0001.1721.6000.0011.00 for pe11)
- BGP is configured on the PEs (pe11, pe12, bdr13) with ASN 65000, all peering with the route reflector rr14 (2001:face::14)

### Management Network

The following IP addresses are assigned to the containerLAB nodes for management:

| Node      | Management IP   |
|-----------|----------------|
| p1        | 172.28.1.2/24  |
| p2        | 172.28.1.3/24  |
| p3        | 172.28.1.4/24  |
| p4        | 172.28.1.5/24  |
| p5        | 172.28.1.6/24  |
| p6        | 172.28.1.7/24  |
| pe11      | 172.28.1.11/24 |
| pe12      | 172.28.1.12/24 |
| bdr13     | 172.28.1.13/24 |
| rr14      | 172.28.1.14/24 |
| c1        | 172.28.1.20/24 |
| c2        | 172.28.1.21/24 |
| c3        | 172.28.1.22/24 |
| promtail  | 172.28.1.30/24 |
| loki      | 172.28.1.31/24 |
| grafana   | 172.28.1.32/24 |
| gobgp     | 172.28.1.33/24 |
| kafka     | 172.28.1.34/24 |
| kafka-ui  | 172.28.1.35/24 |
| gobmp     | 172.28.1.36/24 |
| clickhouse| 172.28.1.37/24 |

### Core Design

The core is built as two parallel planes between the PEs, joined by cross-links:

- **RED plane**: `pe11` – `p1` – `p2` – `p3` – `pe12`
- **BLUE plane**: `pe11` – `p4` – `p5` – `p6` – `pe12`
- **Cross-links**: `p1` – `p4`, `p2` – `p5`, `p3` – `p6`
- `rr14` hangs off `p1`, and `bdr13` hangs off `p3`

The `p2` – `p5` and `p5` – `p6` links carry `isis metric 100`, so default SPF prefers the RED plane.

Every router except `bdr13` and `rr14` defines `affinity-map RED bit-position 0` / `affinity-map BLUE bit-position 1` and tags its plane links with `link-params affinity`. This is staging for Flex-Algo and has no forwarding effect today (see the note below).

Every IS-IS interface has a `link-params` block (empty on the cross-links, `rr14` and `bdr13` links) and every router runs `mpls-te on`. That is what puts a link into the IS-IS Traffic Engineering Database: without `link-params` a link carries no TE sub-TLVs, never becomes a TED edge, and so never reaches BGP-LS. `rr14` additionally runs `mpls-te export` and is the BGP-LS exporter (see [BGP-LS / TED](#bgp-ls--ted-analysis)).

TI-LFA (`isis fast-reroute ti-lfa level-2 node-protection link-fallback`) is enabled on every IS-IS link.

`rr14` is control-plane only: it runs IS-IS and BGP, but has no SRv6 locator and no `sr0` interface.

## SRv6-based L3VPN Services

This lab demonstrates SRv6 as a transport for L3VPN services, showcasing how SRv6 can replace traditional MPLS-based transport:

- One single SID is needed
- No new protcol (just BGP)
  - No new SAFI
- Automated
  - No tunnel to configure
- SRv6 for everything
  - No other protocol, just IPv6 with SRv6 (not even SRH required due to use of uSID with reduced encapsulation)

### SRv6 Setup

- **SRv6 Locators**: Every router except `rr14` has a unique SRv6 locator `MAIN` that serves as the foundation for SRv6 functions
- **uSID Format**: The lab uses micro-segment identifiers (uSID) with block-len 32, node-len 16, func-bits 16 format for efficient segment encoding
- **SRv6 Encapsulation Behavior**: The main BGP process includes `segment-routing srv6` with `locator MAIN` and `encap-behavior H_Encaps_Red` configuration, which defines how VPN traffic is encapsulated into SRv6 packets. The `H_Encaps_Red` behavior specifically indicates that the router performs SRv6 header encapsulation with reduced SRH (Segment Routing Header) for VPN traffic
- **BGP VPN SID Generation**: Both 'per-vrf' (generates a SID per VRF covering uDT46 behavior for both IPv4 and IPv6 address families) and 'per-af' (generates a SID per address family for uDT4 and uDT6 behavior respectively) SID configuration is possible to automatically generate SRv6 SIDs for VPN services, however, they are mutually exclusive. In this lab we are using the 'per-vrf' approach with the `sid vpn per-vrf export auto` command configured under each BGP VRF process to automatically generate SRv6 SIDs for VPN services for all address families. Conversely, if we were using the 'per-af' approach instead, the `sid vpn export auto` command would be configured under `address-family ipv4 unicast` and `address-family ipv6 unicast` for the BGP VRF process.

The following table documents the intended Flex-Algo-to-locator mapping for future expansion. At present, FRR SRv6 support in this lab is limited to Flex-Algo `0`, and FRR cannot yet advertise more than one SRv6 locator in IS-IS. This table is therefore a planning reference for the locator schema rather than a fully implemented feature set. For what a full Flex-Algo / SR-TE feature set would enable on this topology, see [SRv6 Traffic Engineering](#srv6-traffic-engineering-sr-policies-odn-and-pce-beyond-this-lab) and [Network Slicing with SRv6](#network-slicing-with-srv6-beyond-this-lab).

| Flex-Algo | Metric Type | Link Affinity / Color | Participating Nodes | Locator | Description |
|-----------|-------------|-----------------------|---------------------|---------|-------------|
| 0 | IGP metric / SPF | None | `p1`–`p6`, `pe11`, `pe12`, `bdr13` | `MAIN` (`fcdd:dd00:01xx::/48`) | Default underlay computation and the only SRv6 locator model currently implemented in FRR for this topology. |

### BGP L3VPN Setup

- **VRF Configuration**: The RED and BLUE VRFs are configured on both PE routers (pe11 and pe12) for IPv4/IPv6 unicast address family.
- **Client Connectivity**: Clients c1 and c2 connect to pe11 and pe12 respectively (on `eth3`) through VLAN interfaces assigned to both VRFs: VLAN 10 for RED and VLAN 20 for BLUE.
- **Route Distinguishers and Route Targets**: Each VRF uses router-specific RDs and a shared RT per VRF across the PEs. In this lab, RED uses `172.16.0.{11,12}:10` / `65000:10`, and BLUE uses `172.16.0.{11,12}:20` / `65000:20`. VPNv4/VPNv6 routes are exchanged through the route reflector `rr14`.
- **Per-VRF SRv6 Service Model**: Each VRF BGP process uses `sid vpn per-vrf export auto`, which allocates one SRv6 VPN service SID per VRF covering both IPv4 and IPv6 address families.
- **End-to-End Service**: The BGP L3VPN control plane exchanges routes between matching VRFs on the PEs, while SRv6 provides the data plane transport across the network.

### Internet (DIA) Service: GREEN-INTERNET VRF

Direct Internet Access between `pe11` and the border router `bdr13` runs as an **Internet-in-a-VRF** service, `GREEN-INTERNET`, carried over SRv6 the same way as RED and BLUE:

| | `pe11` | `bdr13` |
|---|---|---|
| Attachment | `eth4` → client `c3` (untagged), `10.11.1.0/30` | `internet0` dummy, `99.99.99.99/32` (simulated Internet) |
| Linux VRF | `GREEN-INTERNET`, table `100` | `GREEN-INTERNET`, table `100` |
| RD / RT | `172.16.0.11:100` / `65000:100` | `172.16.0.13:100` / `65000:100` |
| Origination | `network 10.11.1.0/30` | `network 99.99.99.99/32` |
| Service SID | per-VRF uDT46 from `fcdd:dd00:111::/48` | per-VRF uDT46 from `fcdd:dd00:113::/48` |

`bdr13` now carries VPNv4/VPNv6 to `rr14` like the PEs, and no router runs the `ipv4 unicast` address family. Table/RD/RT `100` sits outside the range the pseudo-controller allocates (30, 40, …). Verify with:

```shell
docker exec -it clab-frr-srv6-c3 ping -c3 99.99.99.99
docker exec -it clab-frr-srv6-pe11 ip route show vrf GREEN-INTERNET
# 99.99.99.99 encap seg6 mode encap.red segs 1 [ fcdd:dd00:113:e000:: ] ...
```

#### Why not the global table?

The intended design is Internet routes in the **global table**, with a global-table SRv6 service SID (`sid export auto` under `address-family ipv4 unicast`). RFC 9252 supports this, and on a complete implementation it should simply work. 

FRR 10.7.1 can't do it end to end. SID allocation and the BGP advertisement work, but the local service SID (the post-decap lookup) never installs for the default VRF on the egress router. Zebra/kernel errors point at FRR's local-service install path expecting a Linux VRF device for the lookup table. RED and BLUE have one; the global table (`vrf 0`, table `254`) does not.

Moving the Internet into a VRF gives the decap a VRF device, so DIA works today. Internet-in-a-VRF is also a mainstream SP design in its own right. It isolates the Internet table from the infrastructure table, uses the same tooling as every other L3VPN, and is a common intermediate step when migrating a legacy MPLS core to SRv6. Once FRR installs default-table local SIDs, the global-table variant becomes viable again: move `network` and `sid export auto behavior dt46` back under the global `address-family ipv4 unicast` on `pe11` and `bdr13`, and reactivate `ipv4 unicast` towards `rr14`.

## Manual SRv6 Traffic Engineering: Explicit Paths (No BGP Overlay)

The RED and BLUE services above rely on a BGP L3VPN overlay. The PEs learn each other's prefixes through the route reflector, FRR auto-allocates the service SID, and the path across the core is whatever IS-IS SPF (Flex-Algo 0) chooses. That is the right default for most traffic, but you never see a segment list and you cannot choose the path.

Choosing the path is **traffic engineering**, and this section does it in the most basic form Segment Routing TE (SR-TE) has: an **explicit path**. The operator decides the hops, and the headend PE imposes them as a uSID segment list. The core forwards it statelessly. This is genuinely SR-TE: the data plane behaves exactly as it would under an SR policy. What's missing is the *control-plane machinery around* the path: no policy object, color, ODN, PCE, candidate-path failover or automated steering. [How this compares to a full SR-TE policy](#how-this-compares-to-a-full-sr-te-policy) spells out the difference, and [SRv6 Traffic Engineering (Beyond This Lab)](#srv6-traffic-engineering-sr-policies-odn-and-pce-beyond-this-lab) covers the machinery itself.

[`scripts/srv6_pseudo_controller.py`](scripts/srv6_pseudo_controller.py) exists to expose that mechanism. It is a standalone operator tool (not part of the deployed topology, and not started by `clab deploy`) that provisions an additional VRF service against an already-running lab with **no BGP involvement at all**:

- **No overlay control plane.** Nothing is advertised and nothing is learned. Both PEs get a statically configured SID and a static route.
- **The operator picks the path.** Rather than accepting the SPF result, you select the exact sequence of P routers the traffic will traverse, and those hops are encoded directly into a uSID segment list. The script plays the role a PCE or headend path computation would play, with you as the constraint engine.
- **Forward and reverse paths are chosen independently**, so asymmetric routing is a single menu selection away.

The only thing still doing work underneath is IS-IS, which distributes each node's `/48` locator so that plain IPv6 longest-prefix-match forwarding can carry the packet from hop to hop. That is the point of the exercise: SRv6 transport needs an IGP and nothing else.

### Running it

The lab must already be deployed. The script is pure Python 3 standard library — no `pip install`, no virtualenv:

```shell
python3 scripts/srv6_pseudo_controller.py --dry-run
```

It probes both PEs for what is already in use, then interviews you for a VRF name, a VLAN ID, an address-family mode, whether to use `H_Encaps_Red`, and the forward and reverse core paths. The Linux VRF table ID, the SID function, and the IPv4 `/30` and IPv6 `/64` subnet pairs are allocated automatically from the free space, so a new service cannot collide with RED, BLUE, or a service you created earlier.

Every loop-free path through the two-plane core is offered as a menu rather than typed, shortest first, so the default is the RED plane (`p1,p2,p3` forward, `p3,p2,p1` reverse). Paths are capped at four transit hops: a uSID carrier has six slots after the 32-bit block, and the egress PE and service function always take two of them. Longer paths exist in the graph (e.g. `p1,p4,p5,p2,p3,p6`) but cannot be encoded in a single carrier, so they are not offered:

```text
Forward transit path from pe11 to pe12
  1) p1,p2,p3 (default)
  2) p4,p5,p6
  3) p1,p2,p3,p6
  4) p1,p2,p5,p6
  5) p1,p4,p5,p6
  6) p4,p1,p2,p3
  7) p4,p5,p2,p3
  8) p4,p5,p6,p3
Select [1-8]:
```

Answer `--dry-run` (or `y` at the "Dry run only?" prompt) and the tool prints every `ip` and `vtysh` command it would issue, annotated by node, without touching anything. Answer `n` and it applies them to `pe11`, `pe12`, `c1` and `c2` in order.

A first service on a freshly deployed lab, sent down the RED plane and asked to return via `p6,p5,p4`, resolves like this (the return does not actually stay on the BLUE plane; see the note after the shift-and-forward table):

```text
=== Service Summary ===
VRF: GREEN
VLAN: 30
AF mode: dual
VRF table: 30
SID function: fe00
PE11 IPv4 subnet: 10.10.1.8/30
PE12 IPv4 subnet: 10.10.2.8/30
PE11 IPv6 subnet: 2001:c0de:10:5::/64
PE12 IPv6 subnet: 2001:c0de:10:6::/64
Forward core nodes: p1,p2,p3
Reverse core nodes: p6,p5,p4
Forward segment: fcdd:dd00:102:103:104:112:fe00::
Reverse segment: fcdd:dd00:107:106:105:111:fe00::
```

The two commands that make the steering happen are a static SID (the decap endpoint when this PE is the egress) and a static route (the encap when this PE is the ingress). On `pe11` they are:

```text
sid fcdd:dd00:111:fe00::/64 locator MAIN behavior uDT46 vrf GREEN
ip route 10.10.2.8/30 sr0 vrf GREEN segments fcdd:dd00:102:103:104:112:fe00:: nexthop-vrf default
```

`pe12` mirrors this with `sid fcdd:dd00:112:fe00::/64` and a route to `10.10.1.8/30` using the reverse segment.

Note that `segments` takes a **single** value. With uSID, one IPv6 address is the entire segment list.

### Shift-and-Forward: How the Packet Crosses the Core

Take the forward segment from the example above:

```text
fcdd:dd00:102:103:104:112:fe00::
```

Written out as its eight 16-bit groups, that address is not an address in the ordinary sense — it is a **uSID carrier**, a container holding the whole path:

| Bits | Value | Meaning |
|------|-------|---------|
| 0-31 | `fcdd:dd00` | uSID block, common to the whole domain |
| 32-47 | `0102` | `p1` |
| 48-63 | `0103` | `p2` |
| 64-79 | `0104` | `p3` |
| 80-95 | `0112` | `pe12` |
| 96-111 | `fe00` | the `uDT46` service function on `pe12` |
| 112-127 | `0000` | end of carrier (unused slot) |

`pe11` does not appear in the list, because `pe11` is the node doing the encapsulation. After the 32-bit block there are six 16-bit slots, so up to six uSIDs fit in a single address (this path uses five and leaves one empty). That is also why the controller caps paths at four transit hops: four P routers, plus the egress PE and its function, fill all six slots.

When `c1` sends a packet to `10.10.2.10`, `pe11` matches the static route, pushes an outer IPv6 header with that carrier as the destination address, and forwards. Each core node then performs the **uN (shift-and-forward)** behavior. It recognizes the active uSID as its own, **shifts the remaining uSIDs 16 bits to the left**, zero-fills on the right, and forwards on a normal IPv6 lookup of the new destination:

| Node | Destination address on arrival | Active uSID | Action | Destination address on departure |
|------|-------------------------------|-------------|--------|----------------------------------|
| `pe11` | *(inner packet from `c1`)* | — | Encapsulate: push outer IPv6 header | `fcdd:dd00:102:103:104:112:fe00::` |
| `p1` | `fcdd:dd00:102:103:104:112:fe00::` | `0102` (self) | uN: shift left, forward toward `0103` | `fcdd:dd00:103:104:112:fe00::` |
| `p2` | `fcdd:dd00:103:104:112:fe00::` | `0103` (self) | uN: shift left, forward toward `0104` | `fcdd:dd00:104:112:fe00::` |
| `p3` | `fcdd:dd00:104:112:fe00::` | `0104` (self) | uN: shift left, forward toward `0112` | `fcdd:dd00:112:fe00::` |
| `pe12` | `fcdd:dd00:112:fe00::` | `0112` (self), then `fe00` | `uDT46`: decapsulate, look up the inner packet in VRF `GREEN` | *(inner packet to `c2`)* |

Three things are worth drawing out:

- **There is no Segment Routing Header.** The entire path travels in the 128-bit destination address. This is what the overview means by "not even SRH required due to use of uSID with reduced encapsulation" — for six hops or fewer, the address *is* the segment list, and the packet carries no SR extension header at all.
- **Every transit lookup is ordinary IPv6 forwarding.** `p1`, `p2` and `p3` hold no per-path state, no tunnel, and no signaling session. They match `fcdd:dd00:103::/48` in the IS-IS-learned routing table exactly as they would any other prefix. The path is state in the *packet*, not in the network.
- **The last uSID is a function, not a node.** `fe00` is not a router; it is a local instruction on `pe12`, bound by the `static-sids` stanza to `uDT46` and VRF `GREEN`. Reaching it is what tells `pe12` to strip the outer header and resolve the inner packet in that VRF's table.

### Watching It Happen

Because the destination address is rewritten at every hop, the shift is directly observable on the wire. `p2` connects to `p3` on `eth2` (see `lab.yml`), so capturing there shows the carrier already shortened by two uSIDs:

```shell
sudo ip netns exec clab-frr-srv6-p2 tcpdump -nni eth2 ip6
```

Generate traffic from `c1` on the new service and you should see the outer destination as `fcdd:dd00:104:112:fe00::` — `0102` and `0103` consumed by `p1` and `p2` respectively:

```shell
docker exec -it clab-frr-srv6-c1 ping -c 5 10.10.2.10
```

To confirm the control-plane and forwarding state on the PEs themselves, follow the same pattern used in [ROUTE-EXPORT-VALIDATION.md](ROUTE-EXPORT-VALIDATION.md), checking that the route installs in the VRF with the expected `seg6` encapsulation:

```shell
docker exec -it clab-frr-srv6-pe11 vtysh -c "show ip route vrf GREEN 10.10.2.8/30 json"
docker exec -it clab-frr-srv6-pe12 vtysh -c "show segment-routing srv6 sid"
```

### Waypoints, Not Links

A uN SID means "reach this node by the IGP shortest path", not "take the link to it". Between two waypoints, IS-IS decides. With the metric-100 links `p2–p5` and `p5–p6`, a path such as `p4,p5,p6` does not stay on the BLUE plane: after `p5` shifts to `0107`, its shortest path to `p6` is `p5–p4–p1–p2–p3–p6` (cost 50), so the packet doubles back through `p4` and crosses the RED plane. The `p5–p6` link carries nothing. The same applies to `p6,p5,p4` in reverse. Pinning a specific link takes a uA (End.X) SID, which every node already advertises (for example `fcdd:dd00:106:e002::/64` is `p5` out of `eth2`), but the pseudo-controller encodes uN SIDs only. The [packet walk](packet-walk/README.md) shows this hop by hop from a live capture.

### How This Compares to a Full SR-TE Policy

The pseudo-controller builds the **data-plane half** of an SR policy and nothing more. The packet that leaves `pe11` would be identical if a real SR policy had produced it. The differences are all in how the path is defined, chosen, validated and bound to traffic:

| SR policy element (RFC 9256) | Pseudo-controller | Full SR-TE implementation |
|---|---|---|
| Policy identity `<headend, color, endpoint>` | None. The "policy" is one static route per destination prefix in one VRF. | A named policy object that any number of services can reference by color. |
| Segment list | Explicit only, chosen from a menu of loop-free paths through the lab graph. | Explicit, or **dynamic**: computed by the headend or a PCE under constraints, then compressed to a minimal list of uN/uA SIDs. |
| Constraints | You are the constraint engine. | Metric type (IGP, TE, min-delay), affinity include/exclude, SRLG, disjointness from another policy, bandwidth (PCE). |
| Candidate paths | Exactly one. | Several, ordered by preference. The best *valid* one is active, and the rest are pre-computed fallbacks. |
| Validation and liveness | None. If `p2` fails, `fcdd:dd00:103::/48` disappears from IS-IS and the traffic is dropped at `p1`. TI-LFA protects the links *towards* a segment, not the loss of the segment node itself. | The segment list is invalidated when a SID becomes unreachable (or by BFD / performance measurement), and the next candidate path, or the IGP path, takes over. |
| Reaction to topology change | None. Re-run the tool. | The headend or PCE recomputes dynamic paths automatically. |
| Service binding | A hand-configured static `uDT46` SID on each PE. | The BGP-advertised service SID (exactly what RED/BLUE use today) is appended to the policy's segment list. |
| Steering | A static route, per prefix, per VRF. | Automated steering by BGP color + next-hop, ODN, Binding SID, or per-flow (DSCP) classification. |
| Path length | At most 6 uSIDs: one carrier, no SRH. | Longer paths via multiple uSID carriers in an SRH, or by stitching policies with Binding SIDs. |

In short, the lab *does* demonstrate SRv6 traffic engineering. What it can't demonstrate in FRR 10.7.1 is SR-TE **as a managed, automated, self-healing service**.

## SRv6 Traffic Engineering: SR Policies, ODN and PCE (Beyond This Lab)

> **Scope note:** this section is context, not a feature of the lab. In FRR 10.7.1, `pathd` (SR-TE policies and PCEP) builds segment lists from **MPLS labels only**: a segment's value is `mpls label`, and there is no SRv6 SID segment type. bgpd's color-based steering (`set sr-te color`) feeds those SR-MPLS policies. There is no SRv6 headend policy, SRv6 Binding SID, SRv6 PCEP or SRv6 ODN. The [explicit-path steering above](#manual-srv6-traffic-engineering-explicit-paths-no-bgp-overlay) is therefore as far as SRv6 TE goes in this lab. Everything below describes a complete SRv6 SR-TE implementation and how it would apply to this topology.

### Anatomy of an SRv6 SR policy

An SR policy (RFC 9256) is a **headend-local** object. The core never learns about it. It is identified by three things:

- **Headend:** the router that imposes the segment list (here, `pe11` or `pe12`).
- **Color:** a 32-bit number that stands for an *intent*, such as "low latency", "avoid the RED plane" or "disjoint from color 200". The number itself means nothing; the operator's convention gives it meaning.
- **Endpoint:** the destination, normally the remote PE's loopback (`2001:face::12`).

Each policy has one or more **candidate paths** ordered by **preference**. A candidate path comes from local config, BGP (the SR Policy SAFI), or a PCE (PCEP), and holds one or more weighted **segment lists**. A segment list is either:

- **Explicit:** a fixed list of SIDs, as the pseudo-controller builds.
- **Dynamic:** "compute me a path to the endpoint with these constraints". The headend (CSPF) or a PCE resolves it to the *minimal* SID list that makes the IGP follow the computed path. A uN SID means "reach this node by IGP shortest path". A uA SID means "leave over this exact link". The SID list only needs a segment wherever the IGP's own choice would diverge from the computed path.

A policy can also be given a **Binding SID** (SRv6 `End.B6.Encaps`). Traffic sent to the BSID is steered into the policy, which lets policies be stitched end to end or invoked by another domain without that domain knowing the path.

**SR-TE vs Flex-Algo.** Both constrain paths, at different granularity, and real networks combine them:

- **Flex-Algo** is *per topology*. Every node computes the constrained path for everyone, there is no per-policy state anywhere, and it scales to any number of services. It can't express per-flow constraints such as bandwidth, cross-headend disjointness or explicit waypoints.
- **An SR policy** is *per (headend, color, endpoint)*. It can express anything a path-computation engine can solve, at the cost of state on the headend.

A common design is SR policies whose segment lists are built from Flex-Algo SIDs.

### Getting traffic into a policy

Defining a policy is half the job. Something has to decide *which* traffic uses it:

| Mechanism | How it works | Typical use |
|---|---|---|
| **Automated steering (AS)** | The egress PE (or a route policy anywhere along the way) attaches a **color extended community** to its BGP service routes. The ingress PE resolves each route not just by next-hop but by `(color, next-hop)`, and lands it on the policy with that color and endpoint. No per-prefix config. | The default for L3VPN, EVPN and global routes |
| **On-Demand Next-hop (ODN)** | Like AS, but the policy **doesn't have to exist** beforehand. The headend has a per-color *template* ("color 129 = dynamic, affinity include-any BLUE"). When the first route with color 129 and endpoint X arrives, the policy to X is instantiated; when the last one is withdrawn, it is torn down. | Scales SR-TE to large PE meshes without pre-provisioning N² policies |
| **PCE (stateful, PCEP)** | The headend *delegates* the policy to a PCE (PCC-initiated), or the PCE *creates* it (PCE-initiated). The PCE computes from the network-wide TED, learned over **BGP-LS**, and updates paths as the network changes. SRv6 support in PCEP is RFC 9603. | Bandwidth-aware placement, disjointness across different headends, multi-domain paths, controller-driven optimisation |
| **BGP SR Policy SAFI** | A controller *pushes* candidate paths (segment lists included) to headends over BGP. | Controller-centric deployments, DC fabrics |
| **Binding SID** | Any packet arriving with the policy's BSID as its active SID is steered in. | Stitching domains, hiding path detail from upstream nodes |
| **Per-flow steering** | Classify by DSCP (or other fields) and send flows of the *same* destination onto different policies. | Voice vs bulk to the same PE, slicing by traffic class |

### Worked example on this topology (ODN + PCE)

**Goal:** RED VRF traffic from `pe11` to `pe12` must stay on the **BLUE plane** (`p4–p5–p6`), even though IGP shortest path is the RED plane. This is illustrative, vendor-neutral pseudo-config:

```text
pe12:  VRF RED export  -> attach color 129 to VPN routes        (route-policy on export)
pe11:  ODN template color 129
         dynamic path: metric igp, affinity include-any BLUE
         computation: pcep (delegate to PCE), fallback local CSPF
```

1. `pe12` advertises `10.10.2.0/30` with RD `172.16.0.12:10`, RT `65000:10`, **color 129**, and its RED service SID (for example `fcdd:dd00:112:e000::`, `uDT46`). `rr14` reflects it unchanged; BMP on `rr14` would show the color in `ext_communities`.
2. `pe11` imports the route, sees `(color 129, next-hop 2001:face::12)`, finds no such policy, and **ODN instantiates one** from the template.
3. The path is computed under the constraint "BLUE links only": `pe11 → p4 → p5 → p6 → pe12`. Then the SID list is minimised against the real IGP:
   - `pe11 → p5`: IGP shortest is via `p4` (cost 20), so **uN `p5`** is enough.
   - `p5 → p6`: IGP shortest is **not** the direct link (cost 100). It is `p5–p4–p1–p2–p3–p6` (cost 50, through the RED plane). So the direct link has to be forced with **uA `p5→p6`**.
   - `p6 → pe12`: direct, so **uN `pe12`** plus the service function.
4. The route is installed on `pe11` steered into the policy. The outer destination address becomes one uSID carrier:

```text
fcdd:dd00 | 0106 (uN p5) | e00x (uA p5→p6) | 0112 (uN pe12) | e000 (uDT46 RED on pe12)
```

That is the same structure the pseudo-controller builds by hand (`fcdd:dd00:105:106:107:112:fe00::` for its BLUE option). The differences: the path is computed rather than picked, it is shorter because uN/uA compression is applied, the service SID comes from BGP rather than a static SID, and nothing per-prefix was configured. If `p5–p6` fails, the PCE (or the headend) recomputes. If no BLUE path exists, the candidate path becomes invalid and the route falls back to the IGP path, or is withheld if the product says "BLUE or nothing".

### What this lab's TED would give a PCE

The [BGP-LS feed](#bgp-ls--ted-analysis) from `rr14` is exactly the input a PCE would use, and it shows both the promise and the current gaps:

- **Present:** every node, every link in both directions, every node's uN SID (SRv6 SID NLRI) and every link's uA SID (End.X), with SID structure. That is enough to compute and **encode** explicit and IGP-metric dynamic paths: the SIDs a PCE must return are all there.
- **Missing affinities:** FRR doesn't export admin-groups. A PCE can't honour "affinity include-any BLUE" from BGP-LS alone, so the worked example above would need affinities configured on the PCE out of band.
- **Corrupted metrics are a real hazard.** BGP-LS delivers `p5–p6` as metric 36 instead of 100. A PCE trusting it would believe the direct `p5→p6` link is the IGP shortest path and compress step 3 to `[uN p5, uN p6]`. On the real network, `p5` would then forward toward `p6` through the RED plane (cost 50 < 100). The traffic would silently leave the BLUE plane while the PCE reported the constraint as satisfied. This is why `make ted-report` checks metrics against the LSDB.

### Where SR-TE earns its keep for a service provider

[Network Slicing](#network-slicing-with-srv6-beyond-this-lab) covers the slice-level use cases. These are the ones that specifically need **per-policy** TE rather than Flex-Algo alone:

- **Bandwidth-aware placement.** A PCE places policies against reserved bandwidth (RSVP-TE-like guarantees without RSVP state in the core) and re-optimises as demand shifts. This defers upgrades on hot links.
- **Disjointness across different headends.** Two PEs serving a dual-homed customer get policies that are guaranteed disjoint end to end. Only a central PCE can see both.
- **Egress Peer Engineering (BGP-EPE).** Steer traffic to a *specific* peering link or IXP exit using peer SIDs, overriding BGP best-path for cost or performance. BGP-LS already has a `bgp_peer_segment` field for this.
- **Explicit waypoints / service insertion.** Force a customer through a scrubbing centre, firewall or lawful-intercept point as a SID in the list (the same idea as the pseudo-controller's hand-built path, but automated).
- **Inter-domain paths.** Stitch policies across IGP domains or ASes with Binding SIDs, without leaking topology between domains.
- **Low-latency per customer.** When only a few flows need the latency SLA, a delay-metric policy for those colors can be cheaper than a network-wide delay Flex-Algo.

## Network Slicing with SRv6 (Beyond This Lab)

> **Scope note:** this section is context, not a feature of the lab. FRR 10.7.1 gives this topology one SRv6 locator per node and Flex-Algo 0 only. SRv6 traffic engineering stops at the [hand-built explicit paths](#manual-srv6-traffic-engineering-explicit-paths-no-bgp-overlay), with no SR policies, ODN or color-based steering (see [SRv6 Traffic Engineering](#srv6-traffic-engineering-sr-policies-odn-and-pce-beyond-this-lab) for those mechanics). Everything below describes what a **complete** SRv6 deployment (a full-featured vendor stack, or a future FRR) makes possible, and how it would map onto this topology. The lab already contains several building blocks, called out at the end.

### What "slicing" means in an SRv6 network

A network slice is a set of services that get a **distinct, enforceable forwarding behaviour** (latency, diversity, bandwidth, isolation, failure handling) across a *shared* physical network. The IETF framework is RFC 9543 (*A Framework for Network Slices in Networks Built from IETF Technologies*). In SRv6 the slice is built from a few composable primitives:

| Primitive | What it gives a slice | How it is signalled |
|---|---|---|
| **Flex-Algo** (RFC 9350) | A separate IGP topology per algorithm. Each node computes its own path using a chosen metric (IGP, TE or min-delay) and link constraints (affinity include/exclude, SRLG exclusion). | IS-IS FAD; one SRv6 **locator per algorithm** per node (RFC 9352) |
| **SRv6 locator per algo** | The slice *is* an address range. Traffic to `fcdd:dd01:…` is forwarded on Flex-Algo 128's topology by plain LPM, with no state in the core. | IS-IS SRv6 Locator TLV |
| **SR-TE policy** (RFC 9256) | An explicit or computed segment list, identified by `<headend, color, endpoint>`, for constraints Flex-Algo can't express (bandwidth, disjointness across PEs, explicit waypoints). See [SRv6 Traffic Engineering](#srv6-traffic-engineering-sr-policies-odn-and-pce-beyond-this-lab). | Local config, BGP SR Policy SAFI, or PCEP from a PCE |
| **Color + ODN / automated steering** | A service route carrying color `C` is steered onto the policy or Flex-Algo for `C`. With ODN the policy is instantiated **on demand** when the first colored route arrives, so nothing is pre-provisioned. | BGP color extended community on VPN routes |
| **PCE + BGP-LS** | A central view (the TED) for computations no single headend can make: end-to-end disjointness, bandwidth reservation, multi-domain paths. | BGP-LS (RFC 9514 for SRv6), PCEP |
| **TI-LFA per algo** | Sub-50 ms repair **that stays inside the slice**: the backup path obeys the same constraints as the primary. | Local IS-IS computation |
| **Per-slice QoS / NRP** | Isolation of *resources*, not just paths: queues, shapers or reserved bandwidth per slice (a Network Resource Partition). | DiffServ / H-QoS today; NRP selectors are still IETF work in progress |

The key property for a service provider is that **slices cost almost nothing in the core**. A P router holds no per-slice or per-customer state, only a handful of extra locator routes per Flex-Algo. Slices scale with the number of *algorithms and colors*, not with the number of customers or tunnels. That makes slicing commercially viable where RSVP-TE meshes or dedicated overlay networks were not.

### Use cases where slicing earns money

**1. Low-latency slice (5G URLLC backhaul, trading, cloud gaming, real-time media)**
A Flex-Algo with `metric-type min-unidirectional-link-delay`, fed by measured link delay (RFC 8570 extensions, measured by TWAMP/STAMP). Every PE computes the lowest-*latency* path, which is often not the lowest-*cost* one. VPNs that buy the latency SLA carry the matching color and land in that algorithm automatically.
*Value:* a premium, measurable latency SLA sold as a tier on the existing network, without a separate low-latency build-out.

**2. Path-diverse / disjoint slices (utilities teleprotection, financial market data, government, critical infrastructure)**
Two Flex-Algos constrained to disjoint link sets with `affinity include-any`, or a PCE-computed disjoint SR-TE policy pair. A customer gets two services that are *guaranteed* never to share a link (or an SRLG: same duct, same fibre). TI-LFA repair stays inside each plane, so a failure in one plane never moves traffic into the other.
*Value:* replaces dedicated dark fibre or legacy TDM/SDH circuits that regulated industries pay a premium for. Diversity becomes a provable, auditable property instead of a spreadsheet.

**3. 5G transport slicing (eMBB / URLLC / mMTC)**
The mobile core identifies a slice by S-NSSAI. On the transport, each S-NSSAI maps to a color, and each color maps to a Flex-Algo or ODN policy. eMBB rides a high-bandwidth algo, URLLC the low-delay algo, and mMTC best-effort Algo 0. The mapping is orchestrated end to end (RAN, transport and core), typically through an IETF Network Slice Service model (RFC 9543 framework, with a YANG service model).
*Value:* the transport network can actually deliver the per-slice SLAs the operator sells to enterprises and verticals in 5G SA. Without transport slicing, a "slice" ends at the radio.

**4. Tiered enterprise VPN (gold / silver / bronze)**
The same L3VPN product with the tier expressed as a BGP color on the VPN routes: gold on the low-latency algo with priority queuing, silver on Algo 0, bronze on a TE-metric algo that deliberately uses spare long-haul capacity. ODN builds whatever policies are needed when the routes appear. Changing tier is a route-policy change on one PE, with no core provisioning.
*Value:* product differentiation and up-sell on an existing customer base, with near-zero operational cost per tier change.

**5. Bulk / off-peak transport (CDN fill, backup, DC-to-DC replication)**
A Flex-Algo using TE metric (or affinity exclusion of premium links) steers high-volume, latency-tolerant traffic onto under-used paths and off the links protecting premium slices.
*Value:* defers capacity upgrades by using the bandwidth the network already has. This is the "sweat the asset" case that usually pays for the slicing program first.

**6. Sovereignty / compliance-constrained routing**
Affinity-exclude Flex-Algos keep a customer's traffic off links or nodes that leave a jurisdiction, cross a third-party wholesale segment, or traverse untrusted facilities. The constraint is enforced by every node's path computation, including the TI-LFA repair path.
*Value:* lets the operator sell to government, defence, healthcare and regulated finance customers with data-residency requirements.

**7. Service insertion / DDoS scrubbing as a service**
An SR-TE policy (or a BGP-signalled segment list) inserts a scrubbing centre, firewall or other service function as a waypoint SID for one customer's traffic only. Using SRv6 network programming, the waypoint is just another SID in the list.
*Value:* on-demand security services sold per customer, with no PBR or GRE sprawl and no dedicated scrubbing circuits.

**8. Wholesale / MVNO and multi-tenant infrastructure**
Separate slices for wholesale customers (MVNOs, other carriers, neutral-host 5G) with isolated topologies, SLAs and per-slice telemetry. BMP and BGP-LS give per-slice visibility, and PCE gives per-slice capacity planning.
*Value:* new wholesale revenue on shared infrastructure, with enforceable, demonstrable SLAs per tenant.

### How this would map onto this topology

The lab's core is already *drawn* for slicing: two parallel planes (RED `pe11–p1–p2–p3–pe12` and BLUE `pe11–p4–p5–p6–pe12`) with cross-links, affinities on the plane links, and a locator schema that reserves a 4-bit Flex-Algo identifier inside the uSID block (`fcdd:dd0X::/32`). On a complete SRv6 stack it would look like this:

| Slice | Flex-Algo | Definition (FAD) | Locator (per node `yy`) | Who rides it |
|---|---|---|---|---|
| Default | 0 | IGP metric, no constraints | `fcdd:dd00:01yy::/48` (`MAIN`, implemented today) | best-effort, mMTC, internet |
| RED plane | 128 | IGP metric, `affinity include-any RED` | `fcdd:dd01:01yy::/48` | path A of a diverse pair, RED VRF |
| BLUE plane | 129 | IGP metric, `affinity include-any BLUE` | `fcdd:dd02:01yy::/48` | path B of a diverse pair, BLUE VRF |
| Low latency | 130 | min-delay metric, all links | `fcdd:dd03:01yy::/48` | URLLC / gold tier |

- **Steering:**
  - The RED and BLUE VRFs export their routes with color `128` and `129`.
  - The service SID each PE allocates comes from the *algo-specific* locator, so the remote PE encapsulates toward `fcdd:dd01:0112:…`.
  - P routers forward it on the RED-only topology by LPM alone, with no policy and no per-VRF state in the core.
  - RED and BLUE customer traffic would then be physically separated even though both VRFs share PEs. TI-LFA computes repair paths per algorithm, so RED is only ever repaired over links the RED FAD admits. A `p1–p2` link failure could be repaired via `p1–p4–p5–p2` only if the cross-links are admitted. If strict plane separation is the product, it is not repaired at all and the service fails over to its BLUE twin.
- **Where the cross-links matter:** with strict include-any FADs they belong to neither plane. That is the textbook disjoint design, and it means a double failure in one plane takes that slice down by design. Colouring the cross-links with both affinities instead trades strict diversity for resilience. Choosing between the two is exactly the decision an SP turns into a product SKU.
- **The `isis metric 100` on `p2–p5` / `p5–p6`** is the kind of tuning Algo 0 needs today because there is no other way to prefer a plane. With Flex-Algo it becomes unnecessary: plane preference is expressed by the algorithm, not by metric games.

### What the lab already demonstrates vs what's missing

| Building block | In this lab | Notes |
|---|---|---|
| Per-node SRv6 locators, uSID f3216, uN / uA / uDT46 SIDs | ✅ | Algo 0 only |
| Dual-plane topology with affinities flooded in IS-IS | ✅ | `Ext Admin Group` is visible in `show isis database detail`. Only Flex-Algo can act on it. |
| Locator schema with room for per-algo locators | ✅ | `fcdd:dd0X::/32` per algo, summarisable at `/40` |
| Explicit-path SR-TE (hand-built uSID segment list, statically steered) | ✅ | [`srv6_pseudo_controller.py`](scripts/srv6_pseudo_controller.py): the data-plane half of an SR policy. See [how it compares](#how-this-compares-to-a-full-sr-te-policy). |
| TED export for a PCE (BGP-LS with uN/uA SIDs) | ✅ / ⚠️ | No affinities in BGP-LS, and metrics > 63 are corrupted (see [BGP-LS / TED analysis](#bgp-ls--ted-analysis)) |
| Per-VRF service visibility (BMP) | ✅ | Per-slice SLA reporting would build on the same pipeline |
| SRv6 Flex-Algo / multiple locators per node | ❌ | Not supported in FRR 10.7.1 |
| SRv6 SR policies (candidate paths, BSID), color, ODN, automated steering | ❌ | FRR `pathd` is SR-MPLS only |
| Delay measurement (TWAMP/STAMP) and delay-metric Flex-Algo | ❌ | |
| SRv6 PCEP / stateful PCE | ❌ | The BGP-LS TED a PCE would consume *is* available (with caveats) |
| Per-slice QoS / NRP | ❌ | Out of scope for a containerlab dataplane |

When FRR closes the SRv6 Flex-Algo gap, the Flex-Algo table in [SRv6 Setup](#srv6-setup) and the mapping above can be implemented directly: add the FADs, add `locator` stanzas per algo under `segment-routing srv6`, and colour the VRF exports. The addressing, affinities and topology are already in place.

## Packet Walk

[`packet-walk/`](packet-walk/README.md) is a static "life of a packet" page (open `packet-walk/index.html`, no build). It steps through three pings hop by hop, with the lookup at each node, the headers on the wire and the outer destination drawn as a uSID carrier: c1 → c2 over the RED L3VPN, c3 → the Internet over GREEN-INTERNET, and a pseudo-controller service steered over `p4,p5,p6`. Every hop and TTL was confirmed by a capture on the live lab.

## Monitoring

Everything below is deployed by `make lab` as part of `lab.yml`. All collectors live on the management network with fixed IPs, so routers point at addresses, not Docker DNS names.

| UI / endpoint | URL | What |
|---|---|---|
| Grafana | `http://localhost:3000` (admin / `srv6labadmin`) | `Network Logs` (Loki) and `SRv6 — BGP / BMP` (ClickHouse) dashboards |
| Kafka UI | `http://localhost:9000` | raw gobmp topics and messages |
| ClickHouse | `http://localhost:8123`, native `localhost:9001`, or `make ch` | `bmp` database |

### Logs

[Promtail](https://grafana.com/docs/loki/latest/clients/promtail/) tails every router's FRR log from `logs/` into [Loki](https://grafana.com/docs/loki/latest/); see the `Network Logs` dashboard.

### BMP (BGP Monitoring Protocol)

```text
FRR bgpd (-M bmp) ──BMP──▶ gobmp (.36:5000) ──▶ Kafka (.34) ──▶ ClickHouse (.37) ──▶ Grafana
```

BMP is enabled where it says the most about the SRv6 L3VPN service:

| Speaker | Monitored | Why |
|---|---|---|
| `rr14` | ipv4/ipv6 vpn, **pre- and post-policy** Adj-RIB-In | Every route every PE advertises, with its RD, RTs and **SRv6 L3 Service SID** (BGP Prefix-SID, RFC 9252). `soft-reconfiguration inbound` keeps the pre-policy view replayable. |
| `pe11`, `pe12` | ipv4/ipv6 vpn **Loc-RIB** + RED/BLUE VRF Loc-RIB (`bmp import-vrf-view`; pe11 also GREEN-INTERNET) | What each PE actually selected and imported into each VRF. |
| `bdr13` | ipv4/ipv6 vpn Loc-RIB + GREEN-INTERNET VRF Loc-RIB | The DIA service (`99.99.99.99/32`, `10.11.1.0/30`). |

P routers run no `bgpd`, so there is nothing to monitor there.

The `SRv6 — BGP / BMP` dashboard compares the BMP view with the as-built design held in reference tables (`bmp.session_expect`, `bmp.vrf_expect`). Red tiles are deviations: BGP sessions not Up, and per-PE/VRF service checks (correct RT, exactly one per-VRF SID, SID inside the PE's `/48` locator). It also shows the rr14 VPN RIB with full SIDs, the PE VRF tables, the GREEN-INTERNET (DIA) table and route churn. FRR transposes the SID function into the label field, and the schema reassembles the full SID (`fcdd:dd00:111:e000::`, as in `show segment-routing srv6 sid`). Schema, topics and gotchas are in [bmp/README.md](bmp/README.md).

```shell
make bmp                          # BMP session state on all four speakers
make ch                           # clickhouse-client in the bmp database
SELECT * FROM bmp.srv6_service_check;
SELECT origin_pe, vrf, prefix, srv6_sid FROM bmp.l3vpn_rib WHERE speaker = 'rr14' AND stage = 'post';
```

### BGP-LS / TED analysis

`rr14` exports the IS-IS TED over BGP-LS to a [GoBGP](https://github.com/osrg/gobgp) collector (`gobgp`, 172.28.1.33). There is no PCE in the lab; the collector exists so the SRv6 TED can be inspected and checked from outside the routers.

```text
router isis 1                      router bgp 65000
 mpls-te on                         neighbor 172.28.1.33 remote-as internal
 mpls-te export      ──zebra──▶     address-family link-state link-state
                                     neighbor 172.28.1.33 activate
```

One exporter covers the whole L2 domain, because every router holds the full LSDB. `rr14` is the natural choice: it is control-plane only and already the BGP hub.

```shell
make gobgp-neighbor   # rr14 session, ls family
make ted              # gobgp global rib -a ls (one line per NLRI)
make ted-json         # same, JSON
make ted-report       # analysis (below)
make ted-dot          # Graphviz topology -> ted.dot (+ ted.png if graphviz `dot` is installed)
```

`scripts/ted_report.py` (stdlib only) parses the gobgp RIB and prints:

- **Nodes, links, prefixes and SRv6 SIDs**: uN node SIDs from SRv6 SID NLRIs, uA End.X SIDs per link direction, IGP metric and bandwidth.
- **Adjacency check** against `lab.yml` + `frr.conf`, per direction: every IS-IS link present, the right remote, the configured metric, and an End.X SID inside the node's locator.
- **SRv6 node check**: each node's locator and uN SID against its `frr.conf`.
- **Attribute coverage**: each TE/SRv6 attribute counted in three places:
  - the IS-IS LSDB on `rr14`
  - `rr14`'s own BGP-LS table (what FRR encoded)
  - gobgp (what a PCE would receive)

  This shows whether a gap is an FRR export limitation or a collector decoding limitation.

It also works offline (`--input`, `--isis-input`, `--frr-input`); the capture commands are in the script docstring.

**What FRR 10.7.1 + GoBGP 4.9.0 deliver** (90 NLRIs: 10 node, 26 link, 45 prefix, 9 SRv6 SID):

| Attribute | LSDB | FRR BGP-LS | gobgp | Verdict |
|---|---|---|---|---|
| Nodes, links (all 13, both directions), prefixes | ✓ | ✓ | ✓ | OK |
| Node name, IS-IS area, TE router-id | ✓ | ✓ | ✓ | OK |
| SRv6 SID NLRI (uN), behavior, SID structure | ✓ | ✓ | ✓ | OK |
| Link SRv6 End.X SID (uA), max bandwidth | ✓ | ✓ | ✓ | OK |
| Link IGP metric | ✓ | ✓ | metric 100 arrives as **36** | **FRR wire-encoding bug** |
| SRv6 Capabilities TLV, SRv6 Locator TLV, prefix metric | ✓ | ✓ | ✗ | gobgp doesn't decode them |
| SR algorithms, link admin-group (RED/BLUE affinity) | ✓ | ✗ | ✗ | FRR doesn't export them |

SRv6 fares much better here than SR-MPLS does on the same FRR version: the SIDs a PCE needs (uN and uA) are all present. Two caveats:

- **Metrics above 63 are corrupted on the wire.** This was confirmed with a packet capture. FRR encodes the IGP Metric TLV (1095) with a 1-byte length, which is the IS-IS narrow-metric form, even for wide metrics. A receiver keeps the low 6 bits, so 100 becomes 36. FRR's own `show bgp link-state link-state json` still shows 100.
- **No affinities.** Affinity-constrained (RED/BLUE plane) computation isn't possible from BGP-LS alone.

**BGP-LS startup race.** On a clean boot the BGP-LS table on `rr14` can come up empty or partial, and FRR never repairs it by itself. There are two failure modes:

- **isisd's producer registration is lost.** `mpls-te export` registers isisd with zebra as the link-state *producer*. If that registration is lost at boot, bgpd's "Requested initial Link State database sync" never reaches isisd: no `isis_te_sync_ted: Received TED synchro` appears with `debug isis te-events`. The table stays empty, and re-activating the BGP neighbor can **never** fix it, because there is no producer to answer.
- **The sync is answered while the TED is still converging.** The result is a partial table (some node NLRIs missing) that later incremental updates don't fill in.

The fix is to re-register isisd first, then make bgpd re-register and re-request the sync. `rr14.sh` does this automatically:

- It starts a detached loop that waits for the TED to be stable (it has edges, and the counts haven't changed for 30 s).
- It compares the BGP-LS node and link counts against the TED vertex and edge counts.
- If they differ, it runs the sequence below. Each attempt resets the gobgp session once.
- It makes at most 3 attempts, 60 s apart, so it can't keep the session flapping.
- It logs to `/tmp/bgpls-kick.log` in `rr14`.

To do it by hand:

```shell
docker exec clab-frr-srv6-rr14 vtysh -c "conf" -c "router isis 1" -c "no mpls-te export" -c "mpls-te export"
docker exec clab-frr-srv6-rr14 vtysh -c "conf" -c "router bgp 65000" -c "address-family link-state link-state" \
  -c "no neighbor 172.28.1.33 activate" -c "neighbor 172.28.1.33 activate"
docker exec clab-frr-srv6-rr14 vtysh -c "show bgp link-state link-state" | tail -1   # expect 90 routes
```

If the gobgp session ever flaps continuously with `Cease/Other Configuration Change` sent by rr14, something is repeatedly re-activating the neighbor. Check `/tmp/bgpls-kick.log`.

## Deployment

Clone this repository and start the lab:

```shell
git clone https://github.com/dbono711/clab-frr-srv6.git
cd clab-frr-srv6
sudo clab deploy -t lab.yml
```

**_NOTE: CONTAINERlab requires SUDO privileges in order to execute_**

The deployment process:

- Creates the [CONTAINERlab network](lab.yml) based on the topology definition
- Applies the FRR configuration files from the respective router folders on each node
- Executes the initialization scripts for each router and client

## Accessing the Container Shell

The container shell can be accessed by using the `docker exec` command, as follows:

```shell
docker exec -it <container> bash
```

For example, to access the shell on the `pe11` FRR container:

```shell
docker exec -it clab-frr-srv6-pe11 bash
```

## Accessing the FRR CLI (vtysh)

The FRR CLI can be accessed by using the `docker exec` command, as follows:

```shell
docker exec -it <container> vtysh
```

For example, to access the FRR CLI on the `pe11` container:

```shell
docker exec -it clab-frr-srv6-pe11 vtysh
```

## Capturing Packets

Here is an example on how to capture packets directly on the host which CONTAINERlab is running:

```shell
sudo ip netns exec clab-frr-srv6-pe11 tcpdump -nni eth1
```

## Cleanup

Stop the lab and tear down the CONTAINERlab containers:

```shell
clab destroy -t lab.yml
```

## Author

- Darren Bono - [darren.bono@att.net](mailto://darren.bono@att.net)

## License

This project is licensed under the MIT License. See [LICENSE](LICENSE) for details

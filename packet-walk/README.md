# Packet walk

A step-by-step, "life of a packet" visualizer for this lab. It animates a packet across the SRv6 core and, at each node, shows the lookup that decided where it went next, the headers on the wire (with what changed highlighted), the outer destination drawn as a uSID carrier, and the commands that check it on the live lab.

No build step and no dependencies. Open `index.html` in a browser, or serve the folder:

```sh
python3 -m http.server 8765 --directory packet-walk   # then http://localhost:8765
```

Keys: `←` / `→` step, `space` play/pause, `Home` / `End`. Each step has its own URL (`#/<scenario>/<step>`).

## Scenarios

| Scenario | What it shows |
|---|---|
| `c1-c2-red-ping` | c1 → c2 over the RED L3VPN. pe11 encapsulates towards pe12's BGP-advertised uDT46 SID `fcdd:dd00:112:e000::`; p1–p3 forward on the IS-IS `/48` locator route; pe12 decapsulates into RED. No SRH. ttl=63 |
| `c3-internet-ping` | c3 → 99.99.99.99 over GREEN-INTERNET (Internet-in-a-VRF) to bdr13. Same mechanism towards bdr13's SID, local delivery on `internet0`, and a reply whose outer hop limit starts at 64 because bdr13 originates it. ttl=63 |
| `c1-c2-te-usid-ping` | c1 → c2 over ORANGE, a statically steered service from `scripts/srv6_pseudo_controller.py`, forward `p4,p5,p6`, reverse `p3,p2,p1`. Shows uN shift-and-forward, and that uN waypoints are reached by IGP shortest path: p5 reaches p6 via p4–p1–p2–p3 (cost 50) rather than the metric-100 direct link. 8 links forward, 4 back. ttl=63 |

ORANGE is not part of the deployed topology. To check that walk live, run the controller on a freshly deployed lab: any VRF name, IPv4, `H_Encaps_Red` yes, forward option 2, reverse option 1. The walk assumes VRF ORANGE and VLAN 500; on a fresh lab the controller allocates table 30, SID function `fe00` and `10.10.1.8/30` + `10.10.2.8/30`.

## Where the data comes from

| File | Contents |
|---|---|
| `data/topology.js` | Nodes, links (with RED/BLUE plane and non-default IS-IS metrics), node uSIDs, VRF colours. Shared by every scenario. Derived from `lab.yml` and the node configs |
| `data/facts.js` | Deploy-time values that change on every redeploy: interface MACs, the IPv6 link-local addresses IS-IS uses as next hops (derived from those MACs), the ICMP id. Shown as stable tokens (`‹p1 eth2 MAC›`), never real values; each carries the command that reveals it (hover a token, or **Lab-specific values** in the header). Generated per link end from `topology.js` |
| `data/layers.js` | Shared header builders (`eth`, `ethCore`, `ip4`, `echo`, `outer`) and step builders: `transit` (a node forwarding on a plain LPM) and `shift` (a node whose uN SID is active: shift the carrier, then forward) |
| `data/scenarios/*.js` | One file per walk |

Values set in config (addresses, locators, VLANs, VRF tables) are written literally. So are the BGP service SIDs (`e000`, `e001`, `e002`): FRR allocates them, but deterministically from config order, and they were checked on the live lab.

Every hop in the three walks was seen in a capture on the live lab, and hop limits / TTLs are the captured values (`captured` badge). Lookups marked `live ✓` match `ip route` / `vtysh` output from the running lab; IS-IS rows without it are derived from the link metrics.

## TTL and hop limit, as measured

- The **inner** TTL is not touched by the ingress PE: the encapsulation happens before its IPv4 forward. Only the egress PE decrements it, when it decapsulates and forwards to the client. Local delivery (bdr13's `internet0`) doesn't decrement it at all. Every walk ends with ttl=63.
- The **outer** hop limit is 63 leaving a PE that forwards a client's packet, 64 leaving bdr13 for a reply it generated itself, and drops by one per P hop.

## Adding a scenario

1. Create `data/scenarios/<id>.js` that calls `PW.scenarios.push({...})`. Build headers and transit/shift steps with the helpers in `data/layers.js`; `c1-c2-te-usid-ping.js` uses all of them.
2. Add a `<script>` tag for it in `index.html` above `assets/app.js`.
3. Never paste a real MAC, link-local address or ICMP id into a scenario: use `F('mac.<node>.<if>')`, `lla(node, if)` or a fact key.

Each step:

```js
{
  phase: 'request' | 'reply',
  at: 'p3',                                 // node doing the work
  title, body: ['<p> html', ...],
  lookups: [{ title, key, vrf?, live?, headers: [...], rows: [{ cells: [...], hit }] }],
  changes: ['Hop limit 61 → 60', ...],      // chips
  hop:  { from: [node, if], to: [node, if] },  // optional: the wire it leaves on
  alt:  [{ from, to }],                     // optional: a link the packet did not take, drawn dashed
  captured: 'where it was seen',            // optional: badge for hops confirmed by a live capture
  packet: [ { name: 'Outer IPv6', fields: {...} }, ... ],  // outermost first
  verify: [{ label, cmd }],
}
```

The packet diff is automatic: layers are matched by `name` with the previous step, so a new `Outer IPv6` shows as added, a missing one as removed, and changed fields are highlighted. Any step with an `Outer IPv6` layer gets the uSID carrier strip, and its destination is drawn on the active hop. A scenario's `functions` map labels function uSIDs in the strip (`{ e000: 'uDT46 RED' }`).

# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Overview

This is a [CONTAINERlab](https://containerlab.dev/) network lab of [FRRouting (FRR)](https://frrouting.org/) nodes demonstrating Segment Routing IPv6 (SRv6) — specifically SRv6 uSID as the transport for IPv4/IPv6 BGP L3VPN services. It is a config/infra repo, not an application: the "source code" is FRR configuration files, container init shell scripts, and a CONTAINERlab topology definition. See `images/topology.png` for the physical/logical topology.

## Lab lifecycle commands

There is no build/lint/test suite here — "testing" a change means redeploying the lab and inspecting control-plane/data-plane state via `vtysh`. `ROUTE-EXPORT-VALIDATION.md` documents the reference pattern for proving a route/service works end to end (VRF RIB → VRF BGP table → VPN table → advertisement → remote install with `seg6` forwarding info); follow that pattern when validating new services.

- `make lab` (or `sudo clab deploy -t lab.yml`) — deploy the topology; applies each node's `frr.conf` and runs its init script
- `make clean` (or `clab destroy -t lab.yml`) — tear down the lab
- `make inspect` — show running lab state
- `make p1` … `p6` / `pe11` / `pe12` / `bdr13` / `rr14` — drop into `vtysh` on that router
- `make c1` / `c2` / `c3` — shell into a client container
- Direct access: `docker exec -it clab-frr-srv6-<node> vtysh` or `bash`
- Packet capture on the host: `sudo ip netns exec clab-frr-srv6-<node> tcpdump -nni <iface>`

CONTAINERlab requires sudo. `sudo clab deploy` requires no prior `make initialize-log` step — `make lab`/`make clean` handle that and log to `setup.log`.

## Repository structure

Each router has its own directory (`p1/`–`p6/`, `pe11/`, `pe12/`, `bdr13/`, `rr14/`) containing a consistent 4-file set, all bind-mounted into the container by `lab.yml`:

- `frr.conf` — the FRR configuration (interfaces, IS-IS, BGP, SRv6 locator/segment-routing stanzas)
- `daemons` — which FRR daemons run (`bgpd`+`isisd` only; everything else disabled). On `pe11`/`pe12`/`bdr13`/`rr14`, `bgpd_options` loads the BMP module (`-M bmp`)
- `vtysh.conf`
- `<node>.sh` — container init script run at deploy time (sysctl `net.ipv6.conf.all.forwarding`/`seg6_enabled`, creates the dummy `sr0` SRv6 interface (all except `rr14`), and on PEs, wires up VLAN subinterfaces + Linux VRF devices for the RED/BLUE services)

To change a router's behavior, edit its `frr.conf` and/or `.sh`, then redeploy. `lab.yml` is the single source of truth for topology — node roles, management IPs, and the interface link map (`p1:eth2` ↔ `p2:eth1`, etc.); `frr.conf` interface `description` lines mirror these links, so cross-reference `lab.yml` when tracing what a given `ethN` connects to.

Other directories:

- `clients/` — `client1.sh`/`client2.sh`/`client3.sh`, analogous init scripts for the `wbitt/network-multitool` client containers (c1→pe11 eth3, c2→pe12 eth3, c3→pe11 eth4 untagged in GREEN-INTERNET), adding VLAN subinterfaces into the RED/BLUE VRFs
- `scripts/ted_report.py` — standalone BGP-LS TED analysis (stdlib only; `make ted-report`). Reads gobgp's `global rib -a ls -j`, rr14's IS-IS LSDB and rr14's own BGP-LS table, and checks them against `lab.yml` + every `frr.conf` (links, metrics, locators, uN/uA SIDs), plus a three-way attribute coverage matrix (LSDB → FRR export → gobgp). `--input/--isis-input/--frr-input` for offline use
- `scripts/srv6_pseudo_controller.py` — standalone operator tool (not part of the deployed topology) that interactively provisions an additional ad hoc SRv6 L3VPN VRF service against an already-running lab, driving `pe11`/`pe12`/`c1`/`c2` live via `docker exec`/`vtysh`. Supports `--dry-run` to print commands without applying them.
- `packet-walk/` — static "life of a packet" page (open `index.html`; no build, no dependencies). `data/topology.js` (nodes/links/uSIDs), `data/facts.js` (deploy-time MACs/link-locals as tokens with the command that reveals them), `data/layers.js` (header + `transit`/`shift` step builders), one file per walk in `data/scenarios/`. Hops and TTLs are from live captures; any config change that alters a path, SID or TTL must update the affected walk. Narrate the design, not lab plumbing. See `packet-walk/README.md`
- `grafana/`, `loki/`, `promtail/` — logging/observability stack config wired into `lab.yml`; once deployed, browse to `http://localhost:3000` (Grafana) → "Network Logs" (Loki) and "SRv6 — BGP / BMP" (ClickHouse) dashboards. Datasource UIDs are pinned (`P8E80F9AEF21F6940` Loki, `clickhouse`) because dashboards reference them; the ClickHouse plugin is vendored in `grafana/plugins/` (linux_arm64). `srv6-bmp.json` is generated JSON — edit SQL in place, keep `uid: srv6-bmp`
- `bmp/` — BMP pipeline: `clickhouse-init.sql` (schema, reference tables `session_expect`/`vrf_expect` that must track `frr.conf`), `clickhouse-config.d/kafka.xml`, users. See `bmp/README.md` for gotchas (SID transposition, `router_ip` identity, `auto_offset_reset=earliest`, a throwing MV stalls its Kafka table)
- `gobgp/gobgp.toml` — BGP-LS collector config (iBGP to rr14, `ls` family only)
- `clab-frr-srv6/` — gitignored, generated by CONTAINERlab at deploy time (runtime state, TLS certs, inventories); not source
- `logs/` — per-node FRR logs, gitignored except `.gitkeep`

## Network design conventions

- Node index `y` = last octet of the node's mgmt IP (p1–p6 → 2–7, pe11 → 11, pe12 → 12, bdr13 → 13, rr14 → 14; note p1 is `::2`). It drives the loopback, router ID, NET and locator below
- IPv6 loopbacks: `2001:face::y/128` per node
- IPv6 point-to-point links: `2001:c0de:1:N::z/64`, `N` per link
- Core: two planes joined by cross-links — RED `pe11–p1–p2–p3–pe12`, BLUE `pe11–p4–p5–p6–pe12`, cross-links `p1–p4`, `p2–p5`, `p3–p6`; `rr14` hangs off `p1`, `bdr13` off `p3`. `p2–p5` and `p5–p6` have `isis metric 100`, so SPF prefers RED. `affinity-map RED/BLUE`, per-link `link-params affinity` are Flex-Algo staging with no forwarding effect yet (not on bdr13/rr14). TI-LFA node-protection is on every IS-IS link. Every IS-IS interface has a `link-params` block (empty where uncoloured) and every router has `mpls-te on`: without `link-params` a link never becomes a TED edge and is invisible to BGP-LS. `rr14` is the sole BGP-LS exporter (`mpls-te export` + `address-family link-state` to gobgp); the `mpls-te export` lines on the other routers predate it and have no consumer
- SRv6 locators: uSID `f3216` format (32-bit block + 16-bit node ID), `fcdd:dd00:01yy::/48` per node (e.g. pe11 = `fcdd:dd00:111::/48`, p1 = `102`), locator name `MAIN`, on every router except `rr14` (control-plane only: no locator, no `sr0`). Only Flex-Algo 0 is implemented — FRR 10.7.1 doesn't yet support multiple SRv6 locators or Flex-Algo, though the locator schema reserves bits for future expansion (see README for the bit breakdown)
- Management IPs (`172.28.1.0/24`): routers `.y`, clients `.20–.22`, promtail/loki/grafana `.30–.32`, gobgp `.33`, kafka `.34`, kafka-ui `.35`, gobmp `.36`, clickhouse `.37`. Collectors are addressed by IP (not Docker DNS); gobgp and gobmp images are pinned by digest
- BGP/IS-IS router IDs: `172.16.0.y/32` (unrouted, ID-only)
- IS-IS: single Level-2 area, NET `49.0001.1721.6000.00yy.00` derived from the router ID
- BGP: ASN 65000, `pe11`, `pe12`, `bdr13` peer with route reflector `rr14` (`2001:face::14`) for VPNv4/VPNv6; no router runs the `ipv4 unicast` AF. L3VPN uses the per-VRF SID model (`sid vpn per-vrf export auto`, one SID per VRF covering both address families) rather than per-AF. RED VRF = RD `172.16.0.{11,12}:10` / RT `65000:10`, BLUE VRF = RD `:20` / RT `65000:20`

**BMP**: `rr14` sends pre+post-policy Adj-RIB-In for ipv4/ipv6 vpn (needs `soft-reconfiguration inbound` on RRV6); `pe11`/`pe12` send VPN Loc-RIB + RED/BLUE VRF Loc-RIB via `bmp import-vrf-view` (pe11 also GREEN-INTERNET); `bdr13` sends VPN Loc-RIB + GREEN-INTERNET Loc-RIB. All `bmp connect 172.28.1.36 port 5000 ... source-interface eth0`. Adding a VRF/PE/session means updating `bmp.vrf_expect`/`session_expect` in `bmp/clickhouse-init.sql`.

**BGP-LS (FRR 10.7.1 + GoBGP 4.9.0) — do not debug these as config problems**: (1) startup race — at boot isisd's zebra registration as link-state producer (`mpls-te export`) can be lost, so bgpd's sync request is never answered (empty table; re-activating the BGP neighbor alone can NEVER fix it), or the sync lands mid-convergence (partial table). Fix is always: toggle `mpls-te export` under `router isis 1`, THEN re-activate 172.28.1.33 in the link-state AF. `rr14.sh` runs a detached loop that does this only once the TED is stable and BGP-LS node/link counts ≠ TED vertex/edge counts, max 3 attempts 60s apart (log `/tmp/bgpls-kick.log`). Each attempt resets the gobgp session once; a continuously flapping gobgp session with rr14 sending Cease 6/6 means something is re-activating in a loop. (2) FRR encodes the IGP Metric TLV 1095 with a 1-byte length (narrow form) even for wide metrics, so metric 100 arrives as 36 (low 6 bits) — proven by pcap; FRR's own `show bgp link-state link-state json` shows 100. (3) FRR doesn't export admin-groups or SR algorithms; gobgp doesn't decode SRv6 Capabilities, SRv6 Locator TLV or prefix metric (FRR does send them). uN (SRv6 SID NLRI) and uA (End.X) SIDs arrive intact. `make ted-report` prints all of this.

**DIA / Internet-in-a-VRF**: Internet service between `pe11` (c3 on eth4, `10.11.1.0/30`) and `bdr13` (`internet0`, `99.99.99.99/32`) runs in VRF `GREEN-INTERNET` (Linux table 100, RD `172.16.0.{11,13}:100`, RT `65000:100`, per-VRF uDT46), created in `pe11.sh`/`bdr13.sh` and fully working. It is deliberately not in the global table (the preferred SP design) because FRR 10.7.1 allocates and advertises global-table SIDs but can't install the default-VRF local (decap) SID, likely because its install path expects a Linux VRF device, which table 254 lacks. Don't move DIA back to the global table unless a newer FRR fixes that; see README "Internet (DIA) Service".

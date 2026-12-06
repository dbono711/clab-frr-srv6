# BMP pipeline

```text
rr14 / pe11 / pe12 / bdr13            gobmp              kafka               clickhouse            grafana
bgpd -M bmp  ──BMP (tcp/5000)──▶  172.28.1.36  ──▶  172.28.1.34:9093  ──▶  172.28.1.37 (db bmp)  ──▶  "SRv6 — BGP / BMP"
```

All four services are `lab.yml` nodes with fixed mgmt IPs. Routers use `bmp connect 172.28.1.36 port 5000 ... source-interface eth0`.

## What each router sends

| Router | `bmp monitor` | Lands in |
|---|---|---|
| rr14 | `ipv4 vpn`, `ipv6 vpn`: pre-policy + post-policy | `gobmp_parsed_l3vpn` (stage `pre` / `post`) |
| pe11, pe12 | `ipv4 vpn`, `ipv6 vpn`: loc-rib | `gobmp_parsed_l3vpn` (stage `loc-rib`) |
| pe11, pe12 | `ipv4/ipv6 unicast` loc-rib + `bmp import-vrf-view RED` / `BLUE` (pe11 also `GREEN-INTERNET`) | `gobmp_parsed_unicast` (`vrf = RED/BLUE/GREEN-INTERNET/global`) |
| bdr13 | `ipv4 vpn`, `ipv6 vpn`: loc-rib | `gobmp_parsed_l3vpn` (stage `loc-rib`) |
| bdr13 | `ipv4 unicast` loc-rib + `bmp import-vrf-view GREEN-INTERNET` | `gobmp_parsed_unicast` (`vrf = GREEN-INTERNET/global`) |

Pre-policy on rr14 relies on `neighbor RRV6 soft-reconfiguration inbound` (Adj-RIB-In retained).

## Files

- `clickhouse-init.sql`: schema, run by the ClickHouse entrypoint on first start. ClickHouse has no volume, so every `make lab` starts empty and re-ingests from Kafka.
- `clickhouse-config.d/kafka.xml`: librdkafka settings. `auto_offset_reset=earliest` matters most (see gotchas).
- `clickhouse-users.d/00-default-user.xml`: passwordless `default` user reachable from the lab network.

## Tables and views (database `bmp`)

| Object | Purpose |
|---|---|
| `gobmp_parsed_peer` → `peer_state` | Latest Up/Down per (speaker, neighbor). Loc-RIB pseudo-peers are excluded and listed separately in `locrib_instances`. |
| `gobmp_parsed_l3vpn` → `l3vpn_rib` | Current VPNv4/VPNv6 routes per speaker and stage: RD, RTs, next-hop, **full SRv6 SID**, behavior. `origin_pe` / `vrf` are joined in from `vrf_expect`. |
| `srv6_service_check` | One row per PE/VRF at rr14 post-policy, with checks: `rt_ok`, `one_sid_per_vrf`, `sid_in_locator`. |
| `gobmp_parsed_unicast` → `unicast_rib` | PE/bdr13 VRF Loc-RIBs (RED, BLUE, GREEN-INTERNET) and the global Loc-RIB, which is empty because DIA lives in `GREEN-INTERNET`. |
| `router_names` / `bmp_name()` | Maps mgmt IP, loopback or router-id to hostname. |
| `srv6_full_sid()`, `srv6_behavior_name()` | Rebuild the full SID from the transposed label (RFC 9252), and map codepoint 64 to `uDT46`. |
| `session_expect`, `vrf_expect` | As-built design. **Keep them in sync** with `frr.conf` when sessions or VRFs change. |

Every route table keeps the raw gobmp JSON in `payload`, so fields that aren't extracted can still be read with `JSONExtract*`.

## Gotchas

- **The SID in the Prefix-SID attribute is not the full SID.** FRR transposes the 16-bit function into the MPLS label field: the attribute carries `fcdd:dd00:111::` and label `0xE00000`. Use `srv6_sid`, not `srv6_locator_sid`.
- **The speaker identity is `router_ip`**, which is either the mgmt IP or the BGP update-source, depending on the Peer Up message. Always resolve it with `bmp_name(router_ip)`. Peer-down messages carry no `local_bgp_id`.
- **Pre vs post comes from `is_adj_rib_in_post_policy`.** gobmp doesn't set `is_prepolicy` on route rows.
- **Messages published before ClickHouse joins are lost unless `auto_offset_reset=earliest` is set.** Routers dump their RIB within seconds of boot, before ClickHouse is up. Hence `clickhouse-config.d/kafka.xml`.
- **A throwing materialized view stalls its Kafka table.** The MV fails on every retry of the same batch, so nothing more is ingested. ClickHouse evaluates both branches of `if()`, which is why `srv6_full_sid()` uses `IPv6StringToNumOrDefault`. To diagnose:
  `SELECT table, num_messages_read, exceptions.text FROM system.kafka_consumers`.
- **Each Kafka table has its own consumer group** (`clickhouse.<topic>`).
- **gobmp logs `invalid ADD-PATH capability`** for FRR's Peer Up messages. This is harmless: sessions and routes still decode.
- **gobmp is pinned by digest** in `lab.yml`. Older `latest` builds stamped `router_ip = 0.0.0.0` and the same `router_hash` on every speaker, which made per-router views impossible.

-- BMP → ClickHouse schema for the FRR SRv6 L3VPN lab.
--
-- Flow:  FRR bgpd (-M bmp) → gobmp (172.28.1.36:5000) → Kafka (172.28.1.34:9093)
--        → Kafka engine tables → materialized views → MergeTree tables → Grafana
--
-- BMP speakers (see bmp/README.md for the full matrix):
--   rr14       Adj-RIB-In pre + post policy for ipv4/ipv6 vpn
--              (every route each PE advertises, with its SRv6 L3 Service SID)
--   pe11/pe12  Loc-RIB for ipv4/ipv6 vpn + RED/BLUE VRF Loc-RIB (import-vrf-view;
--              pe11 also GREEN-INTERNET)
--   bdr13      Loc-RIB for ipv4/ipv6 vpn + GREEN-INTERNET VRF Loc-RIB (DIA)
--
-- Topics (gobmp --split-af=true):
--   gobmp.parsed.peer                 peer up/down
--   gobmp.parsed.l3vpn_v4 / _v6       VPNv4 / VPNv6 routes (RD, RTs, SRv6 SID)
--   gobmp.parsed.unicast_prefix_v4/_v6 global + VRF unicast routes
--
-- Each Kafka engine table has its OWN consumer group ('clickhouse.<topic>'),
-- so tables don't share rebalances and offsets can be reset per topic.
-- If a table stops filling, check its consumer:
--   SELECT table, num_messages_read, exceptions.text FROM system.kafka_consumers
--
-- Every table keeps kafka_partition/kafka_offset (offset is the tie-free "latest
-- event" key for argMax) and the raw JSON `payload`, so anything not extracted
-- into a typed column is still queryable with JSONExtract*.
--
-- Router identity: gobmp stamps every row with `router_ip` (the speaker's BMP
-- identity — its mgmt IP 172.28.1.y, or its BGP update-source 2001:face::y,
-- depending on which Peer Up gobmp latched first). Both forms are in
-- bmp.router_names, so views always resolve the speaker with bmp_name(router_ip).
--
-- SRv6 SIDs: FRR uses SID transposition (RFC 9252 §4). The Prefix-SID attribute
-- carries only the locator part ('fcdd:dd00:111::') and the 16-bit function is
-- moved into the MPLS label field. srv6_full_sid() puts it back
-- ('fcdd:dd00:111:e000::'), which is what `show segment-routing srv6 sid` shows.

CREATE DATABASE IF NOT EXISTS bmp;

-- =============================================================================
-- REFERENCE DATA + HELPER FUNCTIONS
-- Created first: the views below call these. Keep the reference tables in sync
-- with frr.conf / lab.yml when the topology or services change.
-- =============================================================================

-- Every identifier a router shows up as in BMP data → hostname.
-- (ClickHouse does not allow comments inside a VALUES list.)
CREATE TABLE IF NOT EXISTS bmp.router_names
(
  key       String,
  hostname  String,
  role      LowCardinality(String)
)
ENGINE = MergeTree
ORDER BY key;

TRUNCATE TABLE bmp.router_names;
INSERT INTO bmp.router_names (key, hostname, role) VALUES
  ('172.16.0.11', 'pe11',  'pe'),     ('2001:face::11', 'pe11',  'pe'),     ('172.28.1.11', 'pe11',  'pe'),
  ('172.16.0.12', 'pe12',  'pe'),     ('2001:face::12', 'pe12',  'pe'),     ('172.28.1.12', 'pe12',  'pe'),
  ('172.16.0.13', 'bdr13', 'border'), ('2001:face::13', 'bdr13', 'border'), ('172.28.1.13', 'bdr13', 'border'),
  ('172.16.0.14', 'rr14',  'rr'),     ('2001:face::14', 'rr14',  'rr'),     ('172.28.1.14', 'rr14',  'rr'),
  ('172.28.1.33', 'gobgp', 'collector');

CREATE DICTIONARY IF NOT EXISTS bmp.router_dict
(
  key       String,
  hostname  String,
  role      String
)
PRIMARY KEY key
SOURCE(CLICKHOUSE(DB 'bmp' TABLE 'router_names'))
LIFETIME(MIN 0 MAX 300)
LAYOUT(COMPLEX_KEY_HASHED());

-- bmp_name('172.28.1.14') = 'rr14'; unknown addresses pass through unchanged.
CREATE FUNCTION IF NOT EXISTS bmp_name AS (x) ->
  dictGetOrDefault('bmp.router_dict', 'hostname', tuple(x), x);

-- Undo RFC 9252 SID transposition: splice the top `tlen` bits of the 24-bit
-- label field back into the SID at bit offset `toff`. Nibble-aligned offsets/
-- lengths only (true for uSID f3216: offset 48, length 16).
-- ClickHouse evaluates BOTH branches of if(), so the parse must not throw on
-- routes without a SID ('') - hence IPv6StringToNumOrDefault. A throwing MV
-- stalls its Kafka consumer on the same batch forever.
CREATE FUNCTION IF NOT EXISTS srv6_full_sid AS (sid, label, toff, tlen) ->
  if(tlen = 0 OR sid = '',
     sid,
     IPv6NumToString(toFixedString(unhex(concat(
       substring(hex(IPv6StringToNumOrDefault(sid)), 1, intDiv(toff, 4)),
       leftPad(hex(bitShiftRight(toUInt32(label), 24 - tlen)), intDiv(tlen, 4), '0'),
       substring(hex(IPv6StringToNumOrDefault(sid)), intDiv(toff, 4) + intDiv(tlen, 4) + 1))), 16)));

-- IANA SRv6 Endpoint Behavior codepoints seen in this lab (uSID flavours).
CREATE FUNCTION IF NOT EXISTS srv6_behavior_name AS (b) ->
  transform(toUInt16(b),
    [1, 5, 18, 19, 20, 43, 52, 62, 63, 64],
    ['End', 'End.X', 'End.DT6', 'End.DT4', 'End.DT46', 'uN', 'uA', 'uDT6', 'uDT4', 'uDT46'],
    toString(b));

-- Every BGP session a BMP speaker should report (rr14 hub-and-spoke + gobgp).
CREATE TABLE IF NOT EXISTS bmp.session_expect
(
  router        String,
  neighbor      String,                   -- as seen in peer remote_ip
  neighbor_name String,
  afs           String
)
ENGINE = MergeTree
ORDER BY (router, neighbor);

TRUNCATE TABLE bmp.session_expect;
INSERT INTO bmp.session_expect VALUES
  ('rr14',  '2001:face::11', 'pe11',  'ipv4-vpn ipv6-vpn'),
  ('rr14',  '2001:face::12', 'pe12',  'ipv4-vpn ipv6-vpn'),
  ('rr14',  '2001:face::13', 'bdr13', 'ipv4-vpn ipv6-vpn'),
  ('rr14',  '172.28.1.33',   'gobgp', 'link-state'),
  ('pe11',  '2001:face::14', 'rr14',  'ipv4-vpn ipv6-vpn'),
  ('pe12',  '2001:face::14', 'rr14',  'ipv4-vpn ipv6-vpn'),
  ('bdr13', '2001:face::14', 'rr14',  'ipv4-vpn ipv6-vpn');

-- L3VPN service design: each PE exports each VRF with this RD/RT, and its
-- per-VRF SRv6 SID must be carved from that PE's locator.
CREATE TABLE IF NOT EXISTS bmp.vrf_expect
(
  pe          String,
  nexthop     String,                     -- PE loopback (BGP next-hop)
  vrf         String,
  rd          String,
  rt          String,                     -- as rendered by gobmp ext_community_list
  locator     String                      -- SRv6 locator the service SID must sit in
)
ENGINE = MergeTree
ORDER BY (pe, vrf);

TRUNCATE TABLE bmp.vrf_expect;
INSERT INTO bmp.vrf_expect VALUES
  ('pe11', '2001:face::11', 'RED',  '172.16.0.11:10', 'rt=65000:10', 'fcdd:dd00:111::/48'),
  ('pe11', '2001:face::11', 'BLUE', '172.16.0.11:20', 'rt=65000:20', 'fcdd:dd00:111::/48'),
  ('pe12', '2001:face::12', 'RED',  '172.16.0.12:10', 'rt=65000:10', 'fcdd:dd00:112::/48'),
  ('pe12', '2001:face::12', 'BLUE', '172.16.0.12:20', 'rt=65000:20', 'fcdd:dd00:112::/48'),
  ('pe11', '2001:face::11', 'GREEN-INTERNET', '172.16.0.11:100', 'rt=65000:100', 'fcdd:dd00:111::/48'),
  ('bdr13', '2001:face::13', 'GREEN-INTERNET', '172.16.0.13:100', 'rt=65000:100', 'fcdd:dd00:113::/48');

-- =============================================================================
-- PEER (gobmp.parsed.peer)
-- Down events carry no local_bgp_id, so the speaker key is router_ip.
-- =============================================================================

CREATE TABLE IF NOT EXISTS bmp.gobmp_parsed_peer
(
  kafka_partition  UInt64,
  kafka_offset     UInt64,
  ingested_at      DateTime64(3) DEFAULT now64(3),
  action           LowCardinality(String),  -- 'add' (up) / 'down'
  router_ip        String,                  -- BMP speaker; resolve with bmp_name()
  local_bgp_id     String,                  -- set on 'add' only
  local_ip         String,
  local_asn        UInt32,
  remote_ip        String,                  -- neighbor; '' = loc-rib pseudo-peer
  remote_bgp_id    String,
  remote_asn       UInt32,
  peer_rd          String,                  -- '0:0' default instance; VRF RD on loc-rib VRF views
  peer_type        UInt8,                   -- 0 global, 3 loc-rib
  bmp_reason       UInt8,
  is_loc_rib       Bool,
  bmp_timestamp    DateTime64(3),
  payload          String
)
ENGINE = MergeTree
ORDER BY (router_ip, remote_ip, peer_rd, kafka_offset);

CREATE TABLE IF NOT EXISTS bmp.gobmp_parsed_peer_kafka (payload String)
ENGINE = Kafka('172.28.1.34:9093', 'gobmp.parsed.peer', 'clickhouse.gobmp.parsed.peer', 'JSONAsString')
SETTINGS kafka_num_consumers = 1, kafka_thread_per_consumer = 0;

CREATE MATERIALIZED VIEW IF NOT EXISTS bmp.mv_gobmp_parsed_peer
TO bmp.gobmp_parsed_peer
AS
SELECT
  _partition                                                                  AS kafka_partition,
  _offset                                                                     AS kafka_offset,
  now64(3)                                                                    AS ingested_at,
  JSONExtractString(payload, 'action')                                        AS action,
  JSONExtractString(payload, 'router_ip')                                     AS router_ip,
  JSONExtractString(payload, 'local_bgp_id')                                  AS local_bgp_id,
  JSONExtractString(payload, 'local_ip')                                      AS local_ip,
  toUInt32(JSONExtractUInt(payload, 'local_asn'))                             AS local_asn,
  JSONExtractString(payload, 'remote_ip')                                     AS remote_ip,
  JSONExtractString(payload, 'remote_bgp_id')                                 AS remote_bgp_id,
  toUInt32(JSONExtractUInt(payload, 'remote_asn'))                            AS remote_asn,
  JSONExtractString(payload, 'peer_rd')                                       AS peer_rd,
  toUInt8(JSONExtractUInt(payload, 'peer_type'))                              AS peer_type,
  toUInt8(JSONExtractUInt(payload, 'bmp_reason'))                             AS bmp_reason,
  JSONExtractBool(payload, 'is_loc_rib')                                      AS is_loc_rib,
  parseDateTime64BestEffortOrZero(JSONExtractString(payload, 'timestamp'), 3) AS bmp_timestamp,
  payload                                                                     AS payload
FROM bmp.gobmp_parsed_peer_kafka;

-- Current state of every real BGP session, one row per (speaker, neighbor).
CREATE VIEW IF NOT EXISTS bmp.peer_state AS
SELECT
  bmp_name(router_ip)                                     AS router,
  remote_ip                                               AS neighbor,
  bmp_name(remote_ip)                                     AS neighbor_name,
  argMax(remote_asn, kafka_offset)                        AS remote_asn,
  if(argMax(action, kafka_offset) = 'add', 'Up', 'Down')  AS state,
  argMax(bmp_reason, kafka_offset)                        AS last_down_reason,
  max(ingested_at)                                        AS last_change
FROM bmp.gobmp_parsed_peer
WHERE is_loc_rib = false AND remote_ip NOT IN ('', '0.0.0.0', '::')
GROUP BY router, neighbor;

-- Loc-RIB instances each speaker exports (global table + import-vrf-view VRFs).
CREATE VIEW IF NOT EXISTS bmp.locrib_instances AS
SELECT
  bmp_name(router_ip)                                     AS router,
  peer_rd,
  if(argMax(action, kafka_offset) = 'add', 'Up', 'Down')  AS state,
  max(ingested_at)                                        AS last_change
FROM bmp.gobmp_parsed_peer
WHERE is_loc_rib = true
GROUP BY router, peer_rd;

-- =============================================================================
-- L3VPN (gobmp.parsed.l3vpn_v4 + gobmp.parsed.l3vpn_v6 → one table)
-- =============================================================================

CREATE TABLE IF NOT EXISTS bmp.gobmp_parsed_l3vpn
(
  kafka_partition  UInt64,
  kafka_offset     UInt64,
  ingested_at      DateTime64(3) DEFAULT now64(3),
  afi              LowCardinality(String),  -- 'ipv4' | 'ipv6'
  action           LowCardinality(String),  -- 'add' | 'del'
  router_ip        String,                  -- BMP speaker; resolve with bmp_name()
  remote_bgp_id    String,                  -- per-peer header BGP-ID (speaker's own on loc-rib)
  peer_ip          String,                  -- neighbor the route came from; '0.0.0.0' on loc-rib
  peer_asn         UInt32,
  table_name       String,                  -- loc-rib only: 'global' | VRF name
  prefix           String,
  prefix_len       UInt8,
  nexthop          String,
  ext_communities  Array(String),           -- e.g. ['rt=65000:10']
  originator_id    String,                  -- set by rr14 when reflecting
  labels           Array(UInt32),           -- carries the transposed SID function
  srv6_locator_sid String,                  -- SID as carried in the Prefix-SID attribute
  srv6_sid         String,                  -- full SID after un-transposition
  srv6_behavior    UInt16,                  -- 64 = uDT46 (see srv6_behavior_name)
  is_prepolicy     Bool,                    -- not set by gobmp for route rows; use the next column
  is_adj_rib_in_post_policy Bool,           -- true = post-policy, false (and not loc-rib) = pre-policy
  is_loc_rib       Bool,
  is_eor           Bool,
  bmp_timestamp    DateTime64(3),
  payload          String,
  vpn_rd           String
)
ENGINE = MergeTree
ORDER BY (router_ip, vpn_rd, prefix, prefix_len, kafka_offset);

CREATE TABLE IF NOT EXISTS bmp.gobmp_parsed_l3vpn_v4_kafka (payload String)
ENGINE = Kafka('172.28.1.34:9093', 'gobmp.parsed.l3vpn_v4', 'clickhouse.gobmp.parsed.l3vpn_v4', 'JSONAsString')
SETTINGS kafka_num_consumers = 1, kafka_thread_per_consumer = 0;

CREATE TABLE IF NOT EXISTS bmp.gobmp_parsed_l3vpn_v6_kafka (payload String)
ENGINE = Kafka('172.28.1.34:9093', 'gobmp.parsed.l3vpn_v6', 'clickhouse.gobmp.parsed.l3vpn_v6', 'JSONAsString')
SETTINGS kafka_num_consumers = 1, kafka_thread_per_consumer = 0;

CREATE MATERIALIZED VIEW IF NOT EXISTS bmp.mv_gobmp_parsed_l3vpn_v4
TO bmp.gobmp_parsed_l3vpn
AS
SELECT
  _partition                                                                  AS kafka_partition,
  _offset                                                                     AS kafka_offset,
  now64(3)                                                                    AS ingested_at,
  'ipv4'                                                                       AS afi,
  JSONExtractString(payload, 'action')                                        AS action,
  JSONExtractString(payload, 'router_ip')                                     AS router_ip,
  JSONExtractString(payload, 'remote_bgp_id')                                 AS remote_bgp_id,
  JSONExtractString(payload, 'peer_ip')                                       AS peer_ip,
  toUInt32OrZero(JSONExtractRaw(payload, 'peer_asn'))                         AS peer_asn,
  JSONExtractString(payload, 'table_name')                                    AS table_name,
  JSONExtractString(payload, 'prefix')                                        AS prefix,
  toUInt8OrZero(JSONExtractRaw(payload, 'prefix_len'))                        AS prefix_len,
  JSONExtractString(payload, 'nexthop')                                       AS nexthop,
  JSONExtract(payload, 'base_attrs', 'ext_community_list', 'Array(String)')   AS ext_communities,
  JSONExtractString(payload, 'base_attrs', 'originator_id')                   AS originator_id,
  JSONExtract(payload, 'labels', 'Array(UInt32)')                             AS labels,
  JSONExtractString(payload, 'prefix_sid', 'srv6_l3_service', 'sub_tlvs', '1', 1, 'sid')
                                                                              AS srv6_locator_sid,
  srv6_full_sid(
    srv6_locator_sid,
    labels[1],
    JSONExtractUInt(payload, 'prefix_sid', 'srv6_l3_service', 'sub_tlvs', '1', 1, 'sub_sub_tlvs', '1', 1, 'transposition_offset'),
    JSONExtractUInt(payload, 'prefix_sid', 'srv6_l3_service', 'sub_tlvs', '1', 1, 'sub_sub_tlvs', '1', 1, 'transposition_length'))
                                                                              AS srv6_sid,
  toUInt16(JSONExtractUInt(payload, 'prefix_sid', 'srv6_l3_service', 'sub_tlvs', '1', 1, 'endpoint_behavior'))
                                                                              AS srv6_behavior,
  JSONExtractBool(payload, 'is_prepolicy')                                    AS is_prepolicy,
  JSONExtractBool(payload, 'is_adj_rib_in_post_policy')                       AS is_adj_rib_in_post_policy,
  JSONExtractBool(payload, 'is_loc_rib')                                      AS is_loc_rib,
  JSONExtractBool(payload, 'is_eor')                                          AS is_eor,
  parseDateTime64BestEffortOrZero(JSONExtractString(payload, 'timestamp'), 3) AS bmp_timestamp,
  payload                                                                     AS payload,
  JSONExtractString(payload, 'vpn_rd')                                        AS vpn_rd
FROM bmp.gobmp_parsed_l3vpn_v4_kafka;

CREATE MATERIALIZED VIEW IF NOT EXISTS bmp.mv_gobmp_parsed_l3vpn_v6
TO bmp.gobmp_parsed_l3vpn
AS
SELECT
  _partition                                                                  AS kafka_partition,
  _offset                                                                     AS kafka_offset,
  now64(3)                                                                    AS ingested_at,
  'ipv6'                                                                       AS afi,
  JSONExtractString(payload, 'action')                                        AS action,
  JSONExtractString(payload, 'router_ip')                                     AS router_ip,
  JSONExtractString(payload, 'remote_bgp_id')                                 AS remote_bgp_id,
  JSONExtractString(payload, 'peer_ip')                                       AS peer_ip,
  toUInt32OrZero(JSONExtractRaw(payload, 'peer_asn'))                         AS peer_asn,
  JSONExtractString(payload, 'table_name')                                    AS table_name,
  JSONExtractString(payload, 'prefix')                                        AS prefix,
  toUInt8OrZero(JSONExtractRaw(payload, 'prefix_len'))                        AS prefix_len,
  JSONExtractString(payload, 'nexthop')                                       AS nexthop,
  JSONExtract(payload, 'base_attrs', 'ext_community_list', 'Array(String)')   AS ext_communities,
  JSONExtractString(payload, 'base_attrs', 'originator_id')                   AS originator_id,
  JSONExtract(payload, 'labels', 'Array(UInt32)')                             AS labels,
  JSONExtractString(payload, 'prefix_sid', 'srv6_l3_service', 'sub_tlvs', '1', 1, 'sid')
                                                                              AS srv6_locator_sid,
  srv6_full_sid(
    srv6_locator_sid,
    labels[1],
    JSONExtractUInt(payload, 'prefix_sid', 'srv6_l3_service', 'sub_tlvs', '1', 1, 'sub_sub_tlvs', '1', 1, 'transposition_offset'),
    JSONExtractUInt(payload, 'prefix_sid', 'srv6_l3_service', 'sub_tlvs', '1', 1, 'sub_sub_tlvs', '1', 1, 'transposition_length'))
                                                                              AS srv6_sid,
  toUInt16(JSONExtractUInt(payload, 'prefix_sid', 'srv6_l3_service', 'sub_tlvs', '1', 1, 'endpoint_behavior'))
                                                                              AS srv6_behavior,
  JSONExtractBool(payload, 'is_prepolicy')                                    AS is_prepolicy,
  JSONExtractBool(payload, 'is_adj_rib_in_post_policy')                       AS is_adj_rib_in_post_policy,
  JSONExtractBool(payload, 'is_loc_rib')                                      AS is_loc_rib,
  JSONExtractBool(payload, 'is_eor')                                          AS is_eor,
  parseDateTime64BestEffortOrZero(JSONExtractString(payload, 'timestamp'), 3) AS bmp_timestamp,
  payload                                                                     AS payload,
  JSONExtractString(payload, 'vpn_rd')                                        AS vpn_rd
FROM bmp.gobmp_parsed_l3vpn_v6_kafka;

-- Current VPN RIB: one row per (speaker, stage, RD, prefix, source peer) whose
-- latest event is 'add'. stage: 'pre' / 'post' (rr14 Adj-RIB-In) or 'loc-rib'
-- (PE default-instance VPN table). origin_pe/vrf come from the RD via vrf_expect.
CREATE VIEW IF NOT EXISTS bmp.l3vpn_rib AS
SELECT
  r.*,
  ve.pe                                                          AS origin_pe,
  ve.vrf                                                         AS vrf,
  ve.rt                                                          AS expected_rt,
  ve.locator                                                     AS expected_locator
FROM
(
  SELECT
    bmp_name(router_ip)                                          AS speaker,
    multiIf(is_loc_rib, 'loc-rib', is_adj_rib_in_post_policy, 'post', 'pre')  AS stage,
    afi,
    vpn_rd,
    concat(prefix, '/', toString(prefix_len))                    AS prefix,
    bmp_name(peer_ip)                                            AS from_peer,
    argMax(nexthop,         kafka_offset)                        AS nexthop,
    argMax(ext_communities, kafka_offset)                        AS ext_communities,
    argMax(srv6_sid,        kafka_offset)                        AS srv6_sid,
    srv6_behavior_name(argMax(srv6_behavior, kafka_offset))      AS srv6_behavior,
    max(ingested_at)                                             AS last_seen
  FROM bmp.gobmp_parsed_l3vpn
  WHERE is_eor = false AND prefix != ''
  GROUP BY speaker, stage, afi, vpn_rd, prefix, prefix_len, from_peer
  HAVING argMax(action, kafka_offset) = 'add'
) AS r
LEFT JOIN bmp.vrf_expect AS ve ON ve.rd = r.vpn_rd;

-- One row per (origin PE, VRF) as seen at rr14 post-policy, checked against
-- the design: correct RT, a SID present, and the SID inside the PE's locator.
CREATE VIEW IF NOT EXISTS bmp.srv6_service_check AS
SELECT
  ve.pe                                                          AS pe,
  ve.vrf                                                         AS vrf,
  ve.rd                                                          AS rd,
  groupUniqArrayIf(r.srv6_sid, r.prefix != '')                   AS sids,
  any(r.srv6_behavior)                                           AS behavior,
  countIf(r.prefix != '')                                        AS prefixes,  -- LEFT JOIN miss = 0
  groupUniqArrayArray(r.ext_communities)                         AS rts_seen,
  has(rts_seen, ve.rt)                                           AS rt_ok,
  length(sids) = 1 AND sids[1] != ''                             AS one_sid_per_vrf,
  arrayAll(s -> s != '' AND isIPAddressInRange(s, ve.locator), sids) AS sid_in_locator
FROM bmp.vrf_expect AS ve
LEFT JOIN
(
  SELECT * FROM bmp.l3vpn_rib WHERE speaker = 'rr14' AND stage = 'post'
) AS r ON r.vpn_rd = ve.rd
GROUP BY pe, vrf, rd, ve.rt, ve.locator;

-- =============================================================================
-- UNICAST (gobmp.parsed.unicast_prefix_v4 + _v6 → one table)
-- PE/bdr13 VRF Loc-RIBs (table_name RED/BLUE/GREEN-INTERNET) and the (empty)
-- global Loc-RIB. DIA lives in GREEN-INTERNET, so nothing is in the global table.
-- =============================================================================

CREATE TABLE IF NOT EXISTS bmp.gobmp_parsed_unicast
(
  kafka_partition  UInt64,
  kafka_offset     UInt64,
  ingested_at      DateTime64(3) DEFAULT now64(3),
  afi              LowCardinality(String),  -- 'ipv4' | 'ipv6'
  action           LowCardinality(String),  -- 'add' | 'del'
  router_ip        String,                  -- BMP speaker; resolve with bmp_name()
  remote_bgp_id    String,                  -- per-peer header BGP-ID (speaker's own on loc-rib)
  peer_ip          String,                  -- neighbor the route came from; '0.0.0.0' on loc-rib
  peer_asn         UInt32,
  table_name       String,                  -- loc-rib only: 'global' | VRF name
  prefix           String,
  prefix_len       UInt8,
  nexthop          String,
  ext_communities  Array(String),           -- e.g. ['rt=65000:10']
  originator_id    String,                  -- set by rr14 when reflecting
  labels           Array(UInt32),           -- carries the transposed SID function
  srv6_locator_sid String,                  -- SID as carried in the Prefix-SID attribute
  srv6_sid         String,                  -- full SID after un-transposition
  srv6_behavior    UInt16,                  -- 64 = uDT46 (see srv6_behavior_name)
  is_prepolicy     Bool,                    -- not set by gobmp for route rows; use the next column
  is_adj_rib_in_post_policy Bool,           -- true = post-policy, false (and not loc-rib) = pre-policy
  is_loc_rib       Bool,
  is_eor           Bool,
  bmp_timestamp    DateTime64(3),
  payload          String
)
ENGINE = MergeTree
ORDER BY (router_ip, table_name, prefix, prefix_len, kafka_offset);

CREATE TABLE IF NOT EXISTS bmp.gobmp_parsed_unicast_prefix_v4_kafka (payload String)
ENGINE = Kafka('172.28.1.34:9093', 'gobmp.parsed.unicast_prefix_v4', 'clickhouse.gobmp.parsed.unicast_prefix_v4', 'JSONAsString')
SETTINGS kafka_num_consumers = 1, kafka_thread_per_consumer = 0;

CREATE TABLE IF NOT EXISTS bmp.gobmp_parsed_unicast_prefix_v6_kafka (payload String)
ENGINE = Kafka('172.28.1.34:9093', 'gobmp.parsed.unicast_prefix_v6', 'clickhouse.gobmp.parsed.unicast_prefix_v6', 'JSONAsString')
SETTINGS kafka_num_consumers = 1, kafka_thread_per_consumer = 0;

CREATE MATERIALIZED VIEW IF NOT EXISTS bmp.mv_gobmp_parsed_unicast_v4
TO bmp.gobmp_parsed_unicast
AS
SELECT
  _partition                                                                  AS kafka_partition,
  _offset                                                                     AS kafka_offset,
  now64(3)                                                                    AS ingested_at,
  'ipv4'                                                                       AS afi,
  JSONExtractString(payload, 'action')                                        AS action,
  JSONExtractString(payload, 'router_ip')                                     AS router_ip,
  JSONExtractString(payload, 'remote_bgp_id')                                 AS remote_bgp_id,
  JSONExtractString(payload, 'peer_ip')                                       AS peer_ip,
  toUInt32OrZero(JSONExtractRaw(payload, 'peer_asn'))                         AS peer_asn,
  JSONExtractString(payload, 'table_name')                                    AS table_name,
  JSONExtractString(payload, 'prefix')                                        AS prefix,
  toUInt8OrZero(JSONExtractRaw(payload, 'prefix_len'))                        AS prefix_len,
  JSONExtractString(payload, 'nexthop')                                       AS nexthop,
  JSONExtract(payload, 'base_attrs', 'ext_community_list', 'Array(String)')   AS ext_communities,
  JSONExtractString(payload, 'base_attrs', 'originator_id')                   AS originator_id,
  JSONExtract(payload, 'labels', 'Array(UInt32)')                             AS labels,
  JSONExtractString(payload, 'prefix_sid', 'srv6_l3_service', 'sub_tlvs', '1', 1, 'sid')
                                                                              AS srv6_locator_sid,
  srv6_full_sid(
    srv6_locator_sid,
    labels[1],
    JSONExtractUInt(payload, 'prefix_sid', 'srv6_l3_service', 'sub_tlvs', '1', 1, 'sub_sub_tlvs', '1', 1, 'transposition_offset'),
    JSONExtractUInt(payload, 'prefix_sid', 'srv6_l3_service', 'sub_tlvs', '1', 1, 'sub_sub_tlvs', '1', 1, 'transposition_length'))
                                                                              AS srv6_sid,
  toUInt16(JSONExtractUInt(payload, 'prefix_sid', 'srv6_l3_service', 'sub_tlvs', '1', 1, 'endpoint_behavior'))
                                                                              AS srv6_behavior,
  JSONExtractBool(payload, 'is_prepolicy')                                    AS is_prepolicy,
  JSONExtractBool(payload, 'is_adj_rib_in_post_policy')                       AS is_adj_rib_in_post_policy,
  JSONExtractBool(payload, 'is_loc_rib')                                      AS is_loc_rib,
  JSONExtractBool(payload, 'is_eor')                                          AS is_eor,
  parseDateTime64BestEffortOrZero(JSONExtractString(payload, 'timestamp'), 3) AS bmp_timestamp,
  payload                                                                     AS payload
FROM bmp.gobmp_parsed_unicast_prefix_v4_kafka;

CREATE MATERIALIZED VIEW IF NOT EXISTS bmp.mv_gobmp_parsed_unicast_v6
TO bmp.gobmp_parsed_unicast
AS
SELECT
  _partition                                                                  AS kafka_partition,
  _offset                                                                     AS kafka_offset,
  now64(3)                                                                    AS ingested_at,
  'ipv6'                                                                       AS afi,
  JSONExtractString(payload, 'action')                                        AS action,
  JSONExtractString(payload, 'router_ip')                                     AS router_ip,
  JSONExtractString(payload, 'remote_bgp_id')                                 AS remote_bgp_id,
  JSONExtractString(payload, 'peer_ip')                                       AS peer_ip,
  toUInt32OrZero(JSONExtractRaw(payload, 'peer_asn'))                         AS peer_asn,
  JSONExtractString(payload, 'table_name')                                    AS table_name,
  JSONExtractString(payload, 'prefix')                                        AS prefix,
  toUInt8OrZero(JSONExtractRaw(payload, 'prefix_len'))                        AS prefix_len,
  JSONExtractString(payload, 'nexthop')                                       AS nexthop,
  JSONExtract(payload, 'base_attrs', 'ext_community_list', 'Array(String)')   AS ext_communities,
  JSONExtractString(payload, 'base_attrs', 'originator_id')                   AS originator_id,
  JSONExtract(payload, 'labels', 'Array(UInt32)')                             AS labels,
  JSONExtractString(payload, 'prefix_sid', 'srv6_l3_service', 'sub_tlvs', '1', 1, 'sid')
                                                                              AS srv6_locator_sid,
  srv6_full_sid(
    srv6_locator_sid,
    labels[1],
    JSONExtractUInt(payload, 'prefix_sid', 'srv6_l3_service', 'sub_tlvs', '1', 1, 'sub_sub_tlvs', '1', 1, 'transposition_offset'),
    JSONExtractUInt(payload, 'prefix_sid', 'srv6_l3_service', 'sub_tlvs', '1', 1, 'sub_sub_tlvs', '1', 1, 'transposition_length'))
                                                                              AS srv6_sid,
  toUInt16(JSONExtractUInt(payload, 'prefix_sid', 'srv6_l3_service', 'sub_tlvs', '1', 1, 'endpoint_behavior'))
                                                                              AS srv6_behavior,
  JSONExtractBool(payload, 'is_prepolicy')                                    AS is_prepolicy,
  JSONExtractBool(payload, 'is_adj_rib_in_post_policy')                       AS is_adj_rib_in_post_policy,
  JSONExtractBool(payload, 'is_loc_rib')                                      AS is_loc_rib,
  JSONExtractBool(payload, 'is_eor')                                          AS is_eor,
  parseDateTime64BestEffortOrZero(JSONExtractString(payload, 'timestamp'), 3) AS bmp_timestamp,
  payload                                                                     AS payload
FROM bmp.gobmp_parsed_unicast_prefix_v6_kafka;

CREATE VIEW IF NOT EXISTS bmp.unicast_rib AS
SELECT
  bmp_name(router_ip)                                            AS speaker,
  multiIf(is_loc_rib, 'loc-rib', is_adj_rib_in_post_policy, 'post', 'pre')    AS stage,
  if(table_name = '', 'global', table_name)                      AS vrf,
  afi,
  concat(prefix, '/', toString(prefix_len))                      AS prefix,
  bmp_name(peer_ip)                                              AS from_peer,
  argMax(nexthop,         kafka_offset)                          AS nexthop,
  argMax(ext_communities, kafka_offset)                          AS ext_communities,
  argMax(srv6_sid,        kafka_offset)                          AS srv6_sid,
  max(ingested_at)                                               AS last_seen
FROM bmp.gobmp_parsed_unicast
WHERE is_eor = false AND prefix != ''
GROUP BY speaker, stage, vrf, afi, prefix, prefix_len, from_peer
HAVING argMax(action, kafka_offset) = 'add';

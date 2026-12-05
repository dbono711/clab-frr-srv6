# BGP VPN Route Export Validation

This document validates SRv6-based L3VPN route export and import from the perspective of `pe11` only.

The goal is to confirm two things from `pe11`:

1. `pe11` correctly exports its locally connected VRF routes toward the route reflector.
2. `pe11` correctly receives and installs remote VRF routes originated by `pe12`, including the SRv6 information needed to forward traffic to the remote PE.

The lab currently uses the **per-VRF** SRv6 VPN service model. Under each BGP VRF process, `sid vpn per-vrf export auto` allocates a single SRv6 VPN service SID per VRF, shared by both IPv4 and IPv6 address families for that VRF.

The examples below focus on validation from `pe11` for both VRFs:

## VRF Summary

### RED
- Local IPv4 on `pe11`: `10.10.1.0/30`
- Remote IPv4 learned on `pe11` from `pe12`: `10.10.2.0/30`
- Local IPv6 on `pe11`: `2001:c0de:10:1::/64`
- Remote IPv6 learned on `pe11` from `pe12`: `2001:c0de:10:2::/64`
- RD/RT context:
  - `pe11` RD `172.16.0.11:10`
  - `pe12` RD `172.16.0.12:10`
  - RT `65000:10`

### BLUE
- Local IPv4 on `pe11`: `10.10.1.4/30`
- Remote IPv4 learned on `pe11` from `pe12`: `10.10.2.4/30`
- Local IPv6 on `pe11`: `2001:c0de:10:3::/64`
- Remote IPv6 learned on `pe11` from `pe12`: `2001:c0de:10:4::/64`
- RD/RT context:
  - `pe11` RD `172.16.0.11:20`
  - `pe12` RD `172.16.0.12:20`
  - RT `65000:20`

JSON output is used only where the normal FRR CLI output does not expose the SRv6 details we need to validate.

## RED VRF Validation

### Local IPv4 client prefix on pe11: `10.10.1.0/30`

This section validates that the client-facing IPv4 prefix connected to `pe11` is present in VRF `RED`, imported into BGP, exported into the VPN table, and advertised by `pe11` toward the route reflector.

#### Step 1: Verify the route exists in the RED VRF routing table
```bash
show ip route vrf RED 10.10.1.0/30
```

**Look for:**
- A connected route for `10.10.1.0/30`
- The expected client-facing interface, such as `eth3.10`

This confirms the local client subnet is present in the VRF RIB before BGP export is considered.

#### Step 2: Verify the route is present in the RED VRF BGP table
```bash
show bgp vrf RED ipv4 unicast 10.10.1.0/30
```

**Look for:**
- Prefix `10.10.1.0/30`
- `Origin ?` / incomplete origin
- `Weight 32768`
- Best-path indicators showing the route is valid, local, and selected

This confirms `pe11` has redistributed the connected route into the VRF BGP address family.

#### Step 3: Verify the route is exported into the global VPNv4 table
```bash
show bgp ipv4 vpn rd 172.16.0.11:10 10.10.1.0/30
```

**Look for:**
- Route distinguisher `172.16.0.11:10`
- Route target `RT:65000:10`
- The route marked valid, local, and best
- SRv6 service information associated with the exported route

This confirms the VRF route has been exported into VPNv4 with the correct RD/RT context.

#### Step 4: Verify the SRv6 SID allocated on pe11 for the RED VRF service
```bash
show segment-routing srv6 sid
```

**Look for:**
- A dynamic SID for VRF `RED`
- Because this lab uses the per-VRF model, the same RED service SID is used for both IPv4 and IPv6 VPN service handling for that VRF

This confirms `pe11` has allocated the local SRv6 VPN service SID used for RED VRF route export.

#### Step 5: Verify pe11 is advertising the route toward the route reflector
```bash
show bgp ipv4 vpn neighbors 2001:face::14 advertised-routes 10.10.1.0/30
```

**Look for:**
- Prefix `10.10.1.0/30`
- `RT:65000:10`
- Originator or local origin attributes tied to `pe11`
- SRv6 service information attached to the advertisement

This is the final export proof from the `pe11` point of view: the local RED VRF IPv4 route is not just present locally, but is actually being advertised upstream.

### Remote IPv4 client prefix seen on PE11: `10.10.2.0/30`

This section validates that `pe11` receives the remote RED VRF IPv4 route from `pe12`, sees the SRv6 information carried with the VPN route, and installs the route into the RED VRF with the expected `seg6` forwarding information.

#### Step 1: Verify the remote route is present in the VPNv4 table on PE11
```bash
show bgp ipv4 vpn 10.10.2.0/30 json
```

**Look for:**
- Prefix `10.10.2.0/30`
- A valid and selected path
- The remote route distinguisher and RED route target
- The SRv6 field showing the remote service information from `pe12`
- Specifically, `pe11` should see:
  - `"remoteTransposedSid":"fcdd:dd00:112:e000::"`

JSON is required here because the standard FRR CLI output does not expose the `remoteTransposedSid` clearly enough for this validation.

This confirms that `pe11` learned the remote VPN route and that the BGP path includes the SRv6 service SID information advertised by `pe12`.

#### Step 2: Verify the remote route is installed in the RED VRF RIB/FIB on PE11
```bash
show ip route vrf RED 10.10.2.0/30 json
```

**Look for:**
- Prefix `10.10.2.0/30` installed in VRF `RED`
- BGP as the source of the installed route
- The SRv6 forwarding information in the route entry
- Specifically, a `seg6` structure similar to:
  - `"seg6":{"segs":"fcdd:dd00:112:e000::"}`

JSON is required here because the standard route display does not show the `seg6` encapsulation details needed to prove how traffic will be forwarded.

This confirms that `pe11` did not merely learn the remote route in BGP; it also installed the route with the expected SRv6 forwarding behavior toward the service endpoint advertised by `pe12`.

### Local IPv6 client prefix on PE11: `2001:c0de:10:1::/64`

This section validates that the locally connected IPv6 subnet in VRF `RED` is present on `pe11`, imported into BGP, exported into the VPN table, and advertised toward the route reflector.

#### Step 1: Verify the route exists in the RED VRF IPv6 routing table
```bash
show ipv6 route vrf RED 2001:c0de:10:1::/64
```

**Look for:**
- A connected route for `2001:c0de:10:1::/64`
- The expected client-facing interface for the RED VRF attachment

This confirms the local IPv6 client subnet is present in the VRF before BGP export.

#### Step 2: Verify the route is present in the RED VRF IPv6 BGP table
```bash
show bgp vrf RED ipv6 unicast 2001:c0de:10:1::/64
```

**Look for:**
- Prefix `2001:c0de:10:1::/64`
- A locally originated path, typically with incomplete origin and local best-path selection

This confirms `pe11` has redistributed the local IPv6 route into the VRF BGP table.

#### Step 3: Verify the route is exported into the global VPNv6 table
```bash
show bgp ipv6 vpn rd 172.16.0.11:10 2001:c0de:10:1::/64
```

**Look for:**
- Route distinguisher `172.16.0.11:10`
- Route target `RT:65000:10`
- The route marked valid, local, and best
- SRv6 service information associated with the VPNv6 export

This confirms the local IPv6 VRF route has been exported into the VPNv6 table with the expected VPN attributes.

#### Step 4: Verify PE11 is advertising the route toward the route reflector
```bash
show bgp ipv6 vpn neighbors 2001:face::14 advertised-routes 2001:c0de:10:1::/64
```

**Look for:**
- Prefix `2001:c0de:10:1::/64`
- `RT:65000:10`
- Originator or local origin attributes tied to `pe11`
- SRv6 service information attached to the advertisement

This confirms the local IPv6 RED VRF route is being exported by `pe11` toward the control plane.

### Remote IPv6 client prefix seen on PE11: `2001:c0de:10:2::/64`

This section validates that `pe11` receives the remote IPv6 RED VRF route from `pe12` and installs it with the expected SRv6 forwarding information.

#### Step 1: Verify the remote route is present in the VPNv6 table on PE11
```bash
show bgp ipv6 vpn 2001:c0de:10:2::/64 json
```

**Look for:**
- Prefix `2001:c0de:10:2::/64`
- A valid and selected path
- The remote route distinguisher and RED route target
- SRv6 service information carried with the remote advertisement
- The remote transposed SID associated with the route

Use JSON here if the normal FRR output does not expose the SRv6 service fields clearly enough.

This confirms that `pe11` learned the remote IPv6 VPN route with the SRv6 information required to reach the remote service.

#### Step 2: Verify the remote route is installed in the RED VRF IPv6 routing table on PE11
```bash
show ipv6 route vrf RED 2001:c0de:10:2::/64 json
```

**Look for:**
- Prefix `2001:c0de:10:2::/64` installed in VRF `RED`
- BGP as the source of the route
- `seg6` forwarding information identifying the SRv6 segment list used for forwarding

This confirms that `pe11` has installed the remote IPv6 route into the VRF with SRv6 forwarding behavior, not just learned it in BGP.

## BLUE VRF Validation

The BLUE VRF follows the same validation flow as RED, but uses a different client-facing subnet, RD, and RT.

### Local IPv4 client prefix on PE11: `10.10.1.4/30`

#### Step 1: Verify the route exists in the BLUE VRF routing table
```bash
show ip route vrf BLUE 10.10.1.4/30
```

**Look for:**
- A connected route for `10.10.1.4/30`
- The expected client-facing interface, such as `eth3.20`

#### Step 2: Verify the route is present in the BLUE VRF BGP table
```bash
show bgp vrf BLUE ipv4 unicast 10.10.1.4/30
```

**Look for:**
- Prefix `10.10.1.4/30`
- Local best-path selection

#### Step 3: Verify the route is exported into the global VPNv4 table
```bash
show bgp ipv4 vpn rd 172.16.0.11:20 10.10.1.4/30
```

**Look for:**
- Route distinguisher `172.16.0.11:20`
- Route target `RT:65000:20`
- Valid exported VPN path with SRv6 service information

#### Step 4: Verify the SRv6 SID allocated on PE11 for the BLUE VRF service
```bash
show segment-routing srv6 sid
```

**Look for:**
- A dynamic SID for VRF `BLUE`
- Because this lab uses the per-VRF model, the same BLUE service SID is used for both IPv4 and IPv6 VPN service handling for that VRF

#### Step 5: Verify PE11 is advertising the route toward the route reflector
```bash
show bgp ipv4 vpn neighbors 2001:face::14 advertised-routes 10.10.1.4/30
```

**Look for:**
- Prefix `10.10.1.4/30`
- `RT:65000:20`
- SRv6 service information attached to the advertisement

### Remote IPv4 client prefix seen on PE11: `10.10.2.4/30`

#### Step 1: Verify the remote route is present in the VPNv4 table on PE11
```bash
show bgp ipv4 vpn 10.10.2.4/30 json
```

**Look for:**
- Prefix `10.10.2.4/30`
- The remote route distinguisher and BLUE route target
- SRv6 service information for the route learned from `pe12`

#### Step 2: Verify the remote route is installed in the BLUE VRF RIB/FIB on PE11
```bash
show ip route vrf BLUE 10.10.2.4/30 json
```

**Look for:**
- Prefix `10.10.2.4/30` installed in VRF `BLUE`
- BGP as the source of the installed route
- `seg6` forwarding information in the route entry

### Local IPv6 client prefix on PE11: `2001:c0de:10:3::/64`

#### Step 1: Verify the route exists in the BLUE VRF IPv6 routing table
```bash
show ipv6 route vrf BLUE 2001:c0de:10:3::/64
```

**Look for:**
- A connected route for `2001:c0de:10:3::/64`
- The expected client-facing interface for the BLUE VRF attachment

#### Step 2: Verify the route is present in the BLUE VRF IPv6 BGP table
```bash
show bgp vrf BLUE ipv6 unicast 2001:c0de:10:3::/64
```

**Look for:**
- Prefix `2001:c0de:10:3::/64`
- A locally originated path selected as best

#### Step 3: Verify the route is exported into the global VPNv6 table
```bash
show bgp ipv6 vpn rd 172.16.0.11:20 2001:c0de:10:3::/64
```

**Look for:**
- Route distinguisher `172.16.0.11:20`
- Route target `RT:65000:20`
- Valid exported VPN path with SRv6 service information

#### Step 4: Verify PE11 is advertising the route toward the route reflector
```bash
show bgp ipv6 vpn neighbors 2001:face::14 advertised-routes 2001:c0de:10:3::/64
```

**Look for:**
- Prefix `2001:c0de:10:3::/64`
- `RT:65000:20`
- SRv6 service information attached to the advertisement

### Remote IPv6 client prefix seen on PE11: `2001:c0de:10:4::/64`

#### Step 1: Verify the remote route is present in the VPNv6 table on PE11
```bash
show bgp ipv6 vpn 2001:c0de:10:4::/64 json
```

**Look for:**
- Prefix `2001:c0de:10:4::/64`
- The remote route distinguisher and BLUE route target
- SRv6 service information carried with the remote advertisement

#### Step 2: Verify the remote route is installed in the BLUE VRF IPv6 routing table on PE11
```bash
show ipv6 route vrf BLUE 2001:c0de:10:4::/64 json
```

**Look for:**
- Prefix `2001:c0de:10:4::/64` installed in VRF `BLUE`
- BGP as the source of the route
- `seg6` forwarding information identifying the SRv6 segment list used for forwarding

# Validation Summary

From the `pe11` point of view, successful validation should show this flow for each VRF:

1. A local client prefix exists in the VRF routing table.
2. The local route is redistributed into the VRF BGP table.
3. The route is exported into the global VPN table with the correct RD/RT and SRv6 service information.
4. `pe11` advertises the local VPN route toward the route reflector.
5. `pe11` receives remote VPN routes from `pe12` with the expected SRv6 attributes.
6. `pe11` installs those remote routes into the matching VRF with `seg6` forwarding information pointing to the remote service SID.

For remote-route validation, the most important proof points on `pe11` are:

- The VPN route is present in BGP.
- The remote SRv6 service information is visible in the BGP entry.
- The route is installed in the correct VRF routing table.
- The installed route contains the expected `seg6` forwarding data.

# Off-box Validation via BMP

The same flow can be checked from outside the routers using the BMP data in ClickHouse (`make ch`; see [bmp/README.md](bmp/README.md)). This shows what `rr14` actually received and what each PE actually selected, without logging into either.

#### Step 1: The route as rr14 received it from pe11 (Adj-RIB-In pre and post policy)
```sql
SELECT stage, afi, vpn_rd, prefix, nexthop, srv6_sid, srv6_behavior, ext_communities
FROM bmp.l3vpn_rib
WHERE speaker = 'rr14' AND prefix = '10.10.1.0/30';
```

**Look for:**
- One `pre` row and one `post` row (nothing filtered by inbound policy)
- RD `172.16.0.11:10`, `rt=65000:10`, next-hop `2001:face::11`
- `srv6_sid` matching pe11's RED SID in `show segment-routing srv6 sid` (for example `fcdd:dd00:111:e000::`), with behavior `uDT46`

#### Step 2: The remote route imported into pe12's RED VRF
```sql
SELECT speaker, vrf, afi, prefix, nexthop
FROM bmp.unicast_rib
WHERE speaker = 'pe12' AND vrf = 'RED' AND stage = 'loc-rib';
```

**Look for:**
- `10.10.1.0/30` and `2001:c0de:10:1::/64` present in pe12's RED Loc-RIB (imported from pe11)

#### Step 3: Service-level design check
```sql
SELECT * FROM bmp.srv6_service_check;
```

**Look for:**
- Every PE/VRF row with `rt_ok`, `one_sid_per_vrf` and `sid_in_locator` all `1`, and `prefixes = 2` (IPv4 + IPv6 under one per-VRF SID)

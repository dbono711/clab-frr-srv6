#!/usr/bin/env python3
"""SRv6 TED report: analyse the BGP-LS feed collected by gobgp.

rr14 exports the IS-IS TED over BGP-LS (`mpls-te export` + `address-family
link-state`) to the gobgp collector. This tool reads that BGP-LS RIB and
answers three questions:

1. What does the TED contain? Nodes, links, prefixes and SRv6 SIDs (uN node
   SIDs from SRv6 SID NLRIs, uA End.X SIDs on links) as tables.
2. Does it match the lab? Every IS-IS adjacency from lab.yml + frr.conf
   (both directions), configured metrics and SRv6 locators are checked
   against what BGP-LS carries.
3. What did BGP-LS lose on the way, and who lost it? Every attribute is
   counted at three points: the IS-IS LSDB on the exporter (`show isis
   database detail json`), the exporter's own BGP-LS table (`show bgp
   link-state link-state json` - what FRR encoded) and gobgp (what a PCE
   would receive). A gap between the first two is an FRR export limitation;
   a gap between the last two is a gobgp decoding limitation (or an FRR
   wire-encoding bug - see README).

Ground truth comes from the repo itself: lab.yml for links, each node's
frr.conf for NET/system-id, interface addresses, `isis metric`, affinities and
the SRv6 locator.

Usage (from the repo root on the clab host):
    python3 scripts/ted_report.py                   # live: gobgp + rr14 LSDB
    python3 scripts/ted_report.py --dot ted.dot     # + Graphviz topology
    python3 scripts/ted_report.py --png ted.png     # + rendered PNG (needs `dot`)
    python3 scripts/ted_report.py --input ls.json --isis-input isis.json --frr-input frr-ls.json

Capture inputs for offline analysis with:
    docker exec clab-frr-srv6-gobgp /usr/local/bin/gobgp global rib -a ls -j > ls.json
    docker exec clab-frr-srv6-rr14 vtysh -c "show isis database detail json" > isis.json
    docker exec clab-frr-srv6-rr14 vtysh -c "show bgp link-state link-state json" > frr-ls.json
"""

import argparse
import base64
import ipaddress
import json
import re
import shutil
import subprocess
import sys
from dataclasses import dataclass, field
from pathlib import Path

LAB_NAME = "clab-frr-srv6"
GOBGP_CMD = ["/usr/local/bin/gobgp", "global", "rib", "-a", "ls", "-j"]
ISIS_CMD = ["vtysh", "-c", "show isis database detail json"]
FRR_LS_CMD = ["vtysh", "-c", "show bgp link-state link-state json"]

# IANA SRv6 Endpoint Behavior codepoints that FRR's uSID implementation uses.
BEHAVIORS = {1: "End", 5: "End.X", 43: "uN", 52: "uA", 62: "uDT6", 63: "uDT4", 64: "uDT46"}

NLRI_NODE, NLRI_LINK, NLRI_PREFIX4, NLRI_PREFIX6, NLRI_SRV6_SID = 1, 2, 3, 4, 6

RE_NODE = re.compile(r"NODE \{ AS:\d+ BGP-LS ID:\d+ (?P<sysid>[\d.]+) ")
RE_LINK = re.compile(
    r"LINK \{ LOCAL_NODE: (?P<local>[\d.]+) REMOTE_NODE: (?P<remote>[\d.]+) "
    r"LINK: (?P<laddr>[^ ]+)->(?P<raddr>[^ ]+) ")
RE_PREFIX = re.compile(r"PREFIXv[46] \{ LOCAL_NODE: (?P<sysid>[\d.]+) PREFIX: \[(?P<prefix>[^\]]+)\]")
RE_SRV6_SID = re.compile(r"IGP ROUTER ID: (?P<sysid>[\d.]+)\} SRv6_SID: \{SIDs: (?P<sids>[^}]+)\}")


# --------------------------------------------------------------------------- #
# Ground truth from the repo
# --------------------------------------------------------------------------- #

@dataclass
class IfaceCfg:
    name: str
    addr: str = ""            # IPv6 interface address (no prefix length)
    metric: int = 10          # FRR IS-IS default wide metric
    affinity: str = ""        # RED / BLUE / ''
    isis: bool = False


@dataclass
class NodeCfg:
    name: str
    sysid: str = ""
    locator: str = ""
    ifaces: dict = field(default_factory=dict)


def load_config(lab_dir: Path) -> tuple[dict, list]:
    """Return ({node: NodeCfg}, [(nodeA, ifA, nodeB, ifB)]) for FRR-to-FRR links."""
    nodes = {}
    for conf in sorted(lab_dir.glob("*/frr.conf")):
        node = NodeCfg(conf.parent.name)
        text = conf.read_text()
        if m := re.search(r"^ net \S+?\.(\d{4}\.\d{4}\.\d{4})\.00$", text, re.M):
            node.sysid = m.group(1)
        if m := re.search(r"^\s+locator \S+\n\s+prefix (\S+)", text, re.M):
            node.locator = str(ipaddress.ip_network(m.group(1)))
        for m in re.finditer(r"^interface (\S+)\n(.*?)^exit", text, re.M | re.S):
            body = m.group(2)
            ifc = IfaceCfg(m.group(1), isis="ipv6 router isis" in body)
            if a := re.search(r"ipv6 address (\S+)/\d+", body):
                ifc.addr = str(ipaddress.ip_address(a.group(1)))
            if a := re.search(r"isis metric (\d+)", body):
                ifc.metric = int(a.group(1))
            if a := re.search(r"^\s+affinity (\S+)", body, re.M):
                ifc.affinity = a.group(1)
            node.ifaces[ifc.name] = ifc
        nodes[node.name] = node
    links = []
    lab = (lab_dir / "lab.yml").read_text()
    for m in re.finditer(r'endpoints:\s*\["(\w+):(\w+)",\s*"(\w+):(\w+)"\]', lab):
        a, ia, b, ib = m.groups()
        if a in nodes and b in nodes:
            links.append((a, ia, b, ib))
    return nodes, links


def docker_json(container: str, cmd: list[str]) -> object:
    proc = subprocess.run(["docker", "exec", f"{LAB_NAME}-{container}", *cmd],
                          text=True, capture_output=True, check=False)
    if proc.returncode != 0:
        sys.exit(f"docker exec {container} failed: {proc.stderr.strip() or proc.stdout.strip()}")
    return json.loads(proc.stdout or "{}")


def ls_attr(path: dict) -> dict:
    """The BGP-LS attribute (path attribute type 29) of a gobgp path, or {}."""
    return next((a for a in path.get("attrs", []) if a.get("type") == 29), {})


@dataclass
class Ted:
    """BGP-LS content normalised to one schema, whichever speaker it came from.

    nodes:    sysid -> {name, area, te_rid, srv6_caps, sr_algo}
    links:    (sysid, local addr) -> {remote, raddr, metric, admin_group, bandwidth, endx_sid, endx_behavior}
    prefixes: sysid -> {prefix: {metric, srv6_locator}}
    sids:     sysid -> {sid: {behavior, structure}}
    """
    nodes: dict = field(default_factory=dict)
    links: dict = field(default_factory=dict)
    prefixes: dict = field(default_factory=dict)
    sids: dict = field(default_factory=dict)
    counts: dict = field(default_factory=dict)


def has_key(d: dict, *needles: str) -> bool:
    return any(n in k.lower() for k in d for n in needles)


def parse_gobgp(rib: dict) -> Ted:
    """gobgp `global rib -a ls -j`: NLRI descriptors only exist in the display string."""
    ted = Ted()
    for key, paths in rib.items():
        best = next((p for p in paths if p.get("best")), paths[0])
        ntype = best["nlri"].get("type")
        attr = ls_attr(best)
        ted.counts[ntype] = ted.counts.get(ntype, 0) + 1
        if ntype == NLRI_NODE and (m := RE_NODE.search(key)):
            a = attr.get("node", {})
            ted.nodes[m["sysid"]] = {
                "name": a.get("name"), "area": area_str(a.get("isis_area", "")) or None,
                "te_rid": a.get("local_router_id_ipv4"),
                "srv6_caps": has_key(a, "srv6"), "sr_algo": has_key(a, "algorithm")}
        elif ntype == NLRI_LINK and (m := RE_LINK.search(key)):
            a = attr.get("link", {})
            endx = a.get("srv6_end_x_sid", {})
            ted.links[(m["local"], str(ipaddress.ip_address(m["laddr"])))] = {
                "remote": m["remote"], "raddr": str(ipaddress.ip_address(m["raddr"])),
                "metric": a.get("igp_metric"), "admin_group": has_key(a, "admin"),
                "bandwidth": a.get("bandwidth"),
                "endx_sid": (endx.get("sids") or [None])[0], "endx_behavior": endx.get("endpoint_behavior")}
        elif ntype in (NLRI_PREFIX4, NLRI_PREFIX6) and (m := RE_PREFIX.search(key)):
            a = attr.get("prefix", {})
            ted.prefixes.setdefault(m["sysid"], {})[m["prefix"]] = {
                "metric": has_key(a, "metric"), "srv6_locator": has_key(a, "locator")}
        elif ntype == NLRI_SRV6_SID and (m := RE_SRV6_SID.search(key)):
            a = attr.get("srv6_sid", {})
            for sid in m["sids"].split():
                ted.sids.setdefault(m["sysid"], {})[sid] = {
                    "behavior": a.get("srv6_endpoint_behavior", {}).get("endpoint_behavior"),
                    "structure": bool(a.get("srv6_sid_structure"))}
    return ted


def parse_frr(doc: dict) -> Ted:
    """FRR `show bgp link-state link-state json` on the exporter (what bgpd encoded)."""
    ted = Ted()
    types = {"node": NLRI_NODE, "link": NLRI_LINK, "ipv4Prefix": NLRI_PREFIX4,
             "ipv6Prefix": NLRI_PREFIX6, "srv6Sid": NLRI_SRV6_SID}
    sysid = lambda d: d.get("igpRouterId", "").removesuffix(".00")  # noqa: E731
    for paths in doc.get("routes", {}).values():
        best = next((p for p in paths if p.get("bestpath")), paths[0])
        nlri, a = best["nlri"], best.get("linkStateAttrs", {})
        ntype = types.get(nlri.get("nlriType"), nlri.get("nlriType"))
        ted.counts[ntype] = ted.counts.get(ntype, 0) + 1
        local = sysid(nlri.get("localNodeDescriptors", {}))
        if ntype == NLRI_NODE:
            ted.nodes[local] = {"name": a.get("nodeName"), "area": a.get("isisAreaId"),
                                "te_rid": a.get("routerIdLocal"),
                                "srv6_caps": "srv6Capabilities" in a, "sr_algo": has_key(a, "algorithm")}
        elif ntype == NLRI_LINK:
            ld = nlri.get("linkDescriptors", {})
            laddr = ld.get("ipv6InterfaceAddress") or ld.get("ipv4InterfaceAddress", "")
            raddr = ld.get("ipv6NeighborAddress") or ld.get("ipv4NeighborAddress", "")
            endx = (a.get("srv6EndxSids") or [{}])[0]
            ted.links[(local, str(ipaddress.ip_address(laddr)))] = {
                "remote": sysid(nlri.get("remoteNodeDescriptors", {})), "raddr": raddr,
                "metric": a.get("igpMetric"), "admin_group": has_key(a, "admin"),
                "bandwidth": a.get("maxLinkBandwidth"), "endx_sid": endx.get("sid"),
                "endx_behavior": int(endx["behavior"], 16) if "behavior" in endx else None}
        elif ntype in (NLRI_PREFIX4, NLRI_PREFIX6):
            prefix = nlri.get("prefixDescriptors", {}).get("ipReachabilityInformation")
            ted.prefixes.setdefault(local, {})[prefix] = {
                "metric": "prefixMetric" in a, "srv6_locator": "srv6Locator" in a}
        elif ntype == NLRI_SRV6_SID:
            sid = nlri.get("srv6SidDescriptors", {}).get("srv6SidValue")
            beh = a.get("srv6EndpointBehavior", {}).get("behavior")
            ted.sids.setdefault(local, {})[sid] = {
                "behavior": int(beh, 16) if beh else None, "structure": "srv6SidStructure" in a}
    return ted


@dataclass
class Lsdb:
    nodes: dict = field(default_factory=dict)      # hostname -> lsp dict
    links: dict = field(default_factory=dict)      # (hostname, local addr) -> extReach entry


def parse_isis(doc: dict) -> Lsdb:
    lsdb = Lsdb()
    for area in doc.get("areas", []):
        for level in area.get("levels", []):
            for lsp in level.get("lsps", []):
                host = lsp.get("hostname") or lsp["lsp"]["id"].split(".")[0]
                if not lsp["lsp"]["id"].endswith(".00-00"):
                    continue  # fragments / pseudonodes: not used on p2p-only links
                lsdb.nodes[host] = lsp
                for reach in lsp.get("extReach", []):
                    if addr := reach.get("localIfaceIpv6"):
                        lsdb.links[(host, str(ipaddress.ip_address(addr)))] = reach
    return lsdb


def table(title: str, headers: list[str], rows: list[list]) -> None:
    print(f"\n## {title}\n")
    if not rows:
        print("(none)")
        return
    rows = [["" if c is None else str(c) for c in r] for r in rows]
    widths = [max(len(h), *(len(r[i]) for r in rows)) for i, h in enumerate(headers)]
    fmt = "  ".join(f"{{:<{w}}}" for w in widths)
    print(fmt.format(*headers))
    print(fmt.format(*("-" * w for w in widths)))
    for r in rows:
        print(fmt.format(*r))


def area_str(b64: str) -> str:
    try:
        raw = base64.b64decode(b64)
    except ValueError:
        return b64
    h = raw.hex()
    return f"{h[:2]}.{h[2:]}" if h else ""


def behavior(code) -> str:
    return BEHAVIORS.get(code, str(code)) if code is not None else ""


def report(cfg_nodes: dict, cfg_links: list, ted: Ted, lsdb: Lsdb | None, frr: Ted | None) -> tuple[int, dict]:
    by_sysid = {n.sysid: n.name for n in cfg_nodes.values() if n.sysid}
    by_sysid.update({s: a["name"] for s, a in ted.nodes.items() if a.get("name")})
    name = lambda sysid: by_sysid.get(sysid, sysid)  # noqa: E731
    problems = []

    print("# SRv6 TED report (BGP-LS via gobgp)")
    kinds = {NLRI_NODE: "node", NLRI_LINK: "link", NLRI_PREFIX4: "prefix-v4",
             NLRI_PREFIX6: "prefix-v6", NLRI_SRV6_SID: "srv6-sid"}
    for label, t in (("gobgp (collector)", ted), ("exporter BGP-LS table", frr)):
        if t:
            print(f"\nNLRIs @ {label}: " + ", ".join(f"{kinds.get(k, k)}={v}" for k, v in sorted(t.counts.items()))
                  + f"  (total {sum(t.counts.values())})")

    # ---- Nodes ----
    rows = []
    for sysid in sorted(set(ted.nodes) | set(ted.sids), key=name):
        a = ted.nodes.get(sysid, {})
        node_sids = ted.sids.get(sysid, {})
        n_links = sum(1 for (s, _) in ted.links if s == sysid)
        rows.append([name(sysid), sysid, a.get("te_rid") or "-", a.get("area") or "-",
                     ", ".join(node_sids) or "-",
                     ", ".join(behavior(v["behavior"]) for v in node_sids.values()) or "-",
                     n_links, "" if sysid in ted.nodes else "no node NLRI"])
    table("Nodes", ["node", "system-id", "TE router-id", "area", "node SID (uN)", "behavior", "links", "note"], rows)

    # ---- Links ----
    rows = []
    for (sysid, laddr), l in sorted(ted.links.items(), key=lambda kv: (name(kv[0][0]), kv[0][1])):
        rows.append([name(sysid), name(l["remote"]), f"{laddr} -> {l['raddr']}", l["metric"],
                     l["endx_sid"] or "-", behavior(l["endx_behavior"]),
                     f"{l['bandwidth'] / 125000:.0f} Mb/s" if l["bandwidth"] else "-"])
    table("Links (one row per direction)",
          ["local", "remote", "interface addrs", "IGP metric", "End.X SID (uA)", "behavior", "max BW"], rows)

    # ---- Prefixes ----
    rows = []
    for sysid in sorted(ted.prefixes, key=name):
        pfx = ted.prefixes[sysid]
        locs = [p for p in pfx if p.startswith("fcdd:")]
        loops = [p for p in pfx if p.startswith("2001:face:")]
        rows.append([name(sysid), ", ".join(loops) or "-", ", ".join(locs) or "-",
                     len(pfx) - len(locs) - len(loops)])
    table("Prefixes", ["node", "loopback", "SRv6 locator", "link subnets"], rows)

    # ---- Validation against lab.yml / frr.conf ----
    rows = []
    expected_dirs = set()
    for a, ia, b, ib in cfg_links:
        for (n, i), (rn, ri) in (((a, ia), (b, ib)), ((b, ib), (a, ia))):
            ifc, rifc = cfg_nodes[n].ifaces.get(i), cfg_nodes[rn].ifaces.get(ri)
            if not (ifc and ifc.isis and rifc and rifc.isis):
                continue
            key = (cfg_nodes[n].sysid, ifc.addr)
            expected_dirs.add(key)
            got = ted.links.get(key)
            lsp_link = lsdb.links.get((n, ifc.addr)) if lsdb else None
            lsdb_metric = lsp_link.get("metric") if lsp_link else None
            frr_metric = frr.links.get(key, {}).get("metric") if frr else None
            metric = got["metric"] if got else "-"
            if not got:
                status = "MISSING from BGP-LS"
                if lsdb and not lsp_link:
                    status += " (not in IS-IS TE either: no `link-params`?)"
            elif name(got["remote"]) != rn:
                status = f"WRONG remote ({name(got['remote'])})"
            elif metric != ifc.metric:
                status = f"METRIC {metric} != configured {ifc.metric}"
                if frr_metric == ifc.metric:
                    status += " (exporter table is correct: lost in BGP-LS encoding, see README)"
            elif cfg_nodes[n].locator and not got["endx_sid"]:
                status = "no End.X SID"
            elif cfg_nodes[n].locator and ipaddress.ip_address(got["endx_sid"]) not in ipaddress.ip_network(cfg_nodes[n].locator):
                status = f"End.X {got['endx_sid']} outside locator {cfg_nodes[n].locator}"
            else:
                status = "ok"
            if status != "ok":
                problems.append(f"link {n}:{i} -> {rn}: {status}")
            rows.append([f"{n}:{i}", f"{rn}:{ri}", ifc.affinity or "-", ifc.metric,
                         lsdb_metric if lsdb else "n/a", frr_metric if frr else "n/a", metric, status])
    table("Adjacency check (lab.yml + frr.conf vs BGP-LS, per direction)",
          ["local", "remote", "affinity", "config", "LSDB", "exporter", "gobgp", "status"], rows)
    for key in sorted(set(ted.links) - expected_dirs):
        problems.append(f"unexpected BGP-LS link {name(key[0])} {key[1]}")

    rows = []
    for n in sorted(cfg_nodes.values(), key=lambda n: n.name):
        node_sids = list(ted.sids.get(n.sysid, {}))
        prefixes = ted.prefixes.get(n.sysid, {})
        status = []
        if n.sysid not in ted.nodes:
            status.append("node NLRI missing")
        if n.locator:
            base = str(ipaddress.ip_network(n.locator).network_address)
            if base not in node_sids:
                status.append(f"uN {base} missing")
            if n.locator not in prefixes:
                status.append("locator prefix missing")
        elif node_sids:
            status.append("unexpected SRv6 SID")
        for st in status:
            problems.append(f"node {n.name}: {st}")
        rows.append([n.name, n.locator or "(none)", ", ".join(node_sids) or "-", "; ".join(status) or "ok"])
    table("SRv6 node check (frr.conf locator vs BGP-LS)", ["node", "locator", "BGP-LS uN SID", "status"], rows)

    # ---- Coverage matrix: LSDB -> exporter BGP-LS -> gobgp ----
    coverage = coverage_matrix(cfg_nodes, ted, lsdb, frr) if lsdb else []
    if coverage:
        table("Attribute coverage: IS-IS LSDB -> exporter BGP-LS table -> gobgp",
              ["attribute", "LSDB", "exporter", "gobgp", "verdict"], coverage)

    print("\n## Findings\n")
    for p in problems:
        print(f"- {p}")
    for attr, *_, verdict in coverage:
        if verdict != "OK" and verdict != "N/A":
            print(f"- {attr}: {verdict}")
    if not problems and all(c[-1] in ("OK", "N/A") for c in coverage):
        print("- none: BGP-LS TED matches the lab design and the IS-IS LSDB")
    return len(problems), by_sysid


def coverage_matrix(cfg_nodes: dict, ted: Ted, lsdb: Lsdb, frr: Ted | None) -> list[list]:
    """Count each TE/SRv6 attribute in the LSDB, the exporter's BGP-LS table and gobgp."""
    sys_by_host = {n.name: n.sysid for n in cfg_nodes.values()}
    lsps = lsdb.nodes
    rows = []

    def row(label, total, lsdb_fn, bgp_fn, value_fn=None):
        """lsdb_fn(host) -> bool; bgp_fn(ted, host) -> bool; value_fn(ted, host) -> comparable."""
        hosts = list(lsps) if total is None else total
        n = len(hosts)
        l = sum(1 for h in hosts if lsdb_fn(h))
        e = sum(1 for h in hosts if bgp_fn(frr, h)) if frr else None
        g = sum(1 for h in hosts if bgp_fn(ted, h))
        mism = 0
        if value_fn and frr:
            mism = sum(1 for h in hosts if bgp_fn(ted, h) and bgp_fn(frr, h) and value_fn(ted, h) != value_fn(frr, h))
        if l == 0 and not e and g == 0:
            verdict = "N/A"
        elif frr and e < l:
            verdict = "FRR: not exported" if e == 0 else f"FRR: partial export ({e}/{l})"
        elif g < (e if frr else l):
            verdict = "gobgp: not decoded" if g == 0 else f"lost in transit ({g}/{e if frr else l})"
        elif mism:
            verdict = f"value differs exporter vs gobgp ({mism})"
        else:
            verdict = "OK"
        rows.append([label, f"{l}/{n}", f"{e}/{n}" if frr else "n/a", f"{g}/{n}", verdict])

    node = lambda t, h: t.nodes.get(sys_by_host.get(h, ""), {})  # noqa: E731
    row("Node NLRI", None, lambda h: True, lambda t, h: bool(node(t, h)))
    row("Node: hostname", None, lambda h: bool(lsps[h].get("hostname")), lambda t, h: bool(node(t, h).get("name")))
    row("Node: IS-IS area", None, lambda h: bool(lsps[h].get("areaAddr")), lambda t, h: bool(node(t, h).get("area")),
        lambda t, h: node(t, h).get("area"))
    row("Node: TE router-id", None, lambda h: bool(lsps[h].get("teRouterId")), lambda t, h: bool(node(t, h).get("te_rid")))
    row("Node: SR algorithms", None, lambda h: bool(lsps[h].get("segmentRoutingAlgorithm")),
        lambda t, h: node(t, h).get("sr_algo", False))
    loc = {h: (l["srv6Locator"][0] if isinstance(l.get("srv6Locator"), list) else l.get("srv6Locator"))
           for h, l in lsps.items()}
    row("Node: SRv6 capabilities", None, lambda h: bool(loc[h]), lambda t, h: node(t, h).get("srv6_caps", False))

    def pfx(t, h):
        return t.prefixes.get(sys_by_host.get(h, ""), {}).get((loc[h] or {}).get("prefix"), {})
    row("Prefix: SRv6 locator prefix", None, lambda h: bool(loc[h]),
        lambda t, h: bool(loc[h]) and loc[h].get("prefix") in t.prefixes.get(sys_by_host.get(h, ""), {}))
    row("Prefix: SRv6 Locator TLV", None, lambda h: bool(loc[h]), lambda t, h: pfx(t, h).get("srv6_locator", False))

    def end_sid(h):
        return (loc[h] or {}).get("subtlvs", {}).get("srv6EndSid", {}).get("sidValue")
    sid = lambda t, h: t.sids.get(sys_by_host.get(h, ""), {}).get(end_sid(h))  # noqa: E731
    row("SRv6 SID NLRI (uN)", None, lambda h: bool(end_sid(h)), lambda t, h: sid(t, h) is not None)
    row("SRv6 SID: endpoint behavior", None, lambda h: bool(end_sid(h)),
        lambda t, h: sid(t, h) is not None and sid(t, h).get("behavior") is not None,
        lambda t, h: sid(t, h).get("behavior"))
    row("SRv6 SID: structure", None, lambda h: bool(end_sid(h)),
        lambda t, h: sid(t, h) is not None and sid(t, h).get("structure"))

    keys = list(lsdb.links)
    link = lambda t, k: t.links.get((sys_by_host.get(k[0], ""), k[1]))  # noqa: E731
    row("Link NLRI", keys, lambda k: True, lambda t, k: link(t, k) is not None)
    row("Link: IGP metric", keys, lambda k: "metric" in lsdb.links[k],
        lambda t, k: link(t, k) is not None and link(t, k)["metric"] is not None, lambda t, k: link(t, k)["metric"])
    row("Link: admin-group (affinity)", keys,
        lambda k: bool(lsdb.links[k].get("extendedAdminGroup") or lsdb.links[k].get("adminGroup")),
        lambda t, k: link(t, k) is not None and link(t, k)["admin_group"])
    row("Link: max bandwidth", keys, lambda k: "maxBandwithBytesSec" in lsdb.links[k],
        lambda t, k: link(t, k) is not None and bool(link(t, k)["bandwidth"]))
    row("Link: SRv6 End.X SID (uA)", keys, lambda k: bool(lsdb.links[k].get("srv6EndXSID")),
        lambda t, k: link(t, k) is not None and bool(link(t, k)["endx_sid"]), lambda t, k: link(t, k)["endx_sid"])

    pkeys = [(h, r["prefix"]) for h, l in lsps.items() for r in l.get("ipv6Reach", [])]
    pref = lambda t, k: t.prefixes.get(sys_by_host.get(k[0], ""), {}).get(k[1])  # noqa: E731
    row("Prefix NLRI", pkeys, lambda k: True, lambda t, k: pref(t, k) is not None)
    row("Prefix: IGP metric", pkeys, lambda k: True, lambda t, k: bool(pref(t, k)) and pref(t, k)["metric"])
    return rows


def write_dot(path: Path, cfg_nodes: dict, cfg_links: list, ted: Ted, by_sysid: dict) -> None:
    colors = {"RED": "red3", "BLUE": "blue3"}
    sid_of = {by_sysid.get(s, s): ", ".join(v) for s, v in ted.sids.items()}
    lines = ["graph ted {", '  layout=neato; overlap=false; splines=true; node [shape=box, style=rounded, fontname="Helvetica"];',
             '  edge [fontname="Helvetica", fontsize=9];']
    for n in sorted(cfg_nodes.values(), key=lambda n: n.name):
        seen = n.sysid in ted.nodes
        label = n.name + (f"\\n{sid_of[n.name]}" if n.name in sid_of else "")
        extra = "" if seen else ', style="rounded,dashed", color=gray'
        lines.append(f'  "{n.name}" [label="{label}"{extra}];')
    for a, ia, b, ib in cfg_links:
        fa, fb = cfg_nodes[a].ifaces.get(ia), cfg_nodes[b].ifaces.get(ib)
        if not (fa and fb and fa.isis and fb.isis):
            continue
        la = ted.links.get((cfg_nodes[a].sysid, fa.addr))
        lb = ted.links.get((cfg_nodes[b].sysid, fb.addr))
        ma = la["metric"] if la is not None else "-"
        mb = lb["metric"] if lb is not None else "-"
        style = "solid" if la is not None and lb is not None else "dashed"
        color = colors.get(fa.affinity or fb.affinity, "gray40")
        lines.append(f'  "{a}" -- "{b}" [label="{ma}/{mb}", style={style}, color={color}, penwidth=2];')
    lines.append("}")
    path.write_text("\n".join(lines) + "\n")
    print(f"\nwrote {path} (edge label = BGP-LS IGP metric a->b / b->a; dashed = missing from BGP-LS)")


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Analyse the SRv6 BGP-LS TED collected by gobgp")
    parser.add_argument("--input", type=Path, help="gobgp `global rib -a ls -j` JSON (default: live via docker)")
    parser.add_argument("--isis-input", type=Path, help="`show isis database detail json` (default: live from --exporter)")
    parser.add_argument("--frr-input", type=Path,
                        help="`show bgp link-state link-state json` from the exporter (default: live)")
    parser.add_argument("--no-isis", action="store_true", help="skip the LSDB / exporter comparison")
    parser.add_argument("--exporter", default="rr14", help="BGP-LS exporter to read the LSDB from (default: rr14)")
    parser.add_argument("--lab-dir", type=Path, default=Path(__file__).resolve().parent.parent)
    parser.add_argument("--dot", type=Path, help="write a Graphviz topology")
    parser.add_argument("--png", type=Path, help="render the topology to PNG (needs graphviz `dot`)")
    parser.add_argument("--strict", action="store_true", help="exit 1 if any lab-design check fails")
    return parser.parse_args()


def main() -> int:
    args = parse_args()
    cfg_nodes, cfg_links = load_config(args.lab_dir)
    rib = json.loads(args.input.read_text()) if args.input else docker_json("gobgp", GOBGP_CMD)
    if not rib:
        print("gobgp has no BGP-LS routes. Check `make gobgp-neighbor` and rr14 "
              "`show bgp link-state link-state` (see README: BGP-LS startup race).")
        return 1
    ted = parse_gobgp(rib)
    lsdb = frr = None
    if not args.no_isis:
        lsdb = parse_isis(json.loads(args.isis_input.read_text()) if args.isis_input
                          else docker_json(args.exporter, ISIS_CMD))
        if args.frr_input or not args.input:
            frr = parse_frr(json.loads(args.frr_input.read_text()) if args.frr_input
                            else docker_json(args.exporter, FRR_LS_CMD))
    failures, by_sysid = report(cfg_nodes, cfg_links, ted, lsdb, frr)

    dot_path = args.dot or (args.png.with_suffix(".dot") if args.png else None)
    if dot_path:
        write_dot(dot_path, cfg_nodes, cfg_links, ted, by_sysid)
    if args.png:
        if not shutil.which("dot"):
            print("graphviz `dot` not found; install graphviz or render the .dot elsewhere")
        else:
            subprocess.run(["dot", "-Tpng", str(dot_path), "-o", str(args.png)], check=True)
            print(f"wrote {args.png}")
    return 1 if args.strict and failures else 0


if __name__ == "__main__":
    sys.exit(main())

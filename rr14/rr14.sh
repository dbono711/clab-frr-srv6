#!/bin/bash

# create logs directory
mkdir -p /etc/frr/logs
chown -R frr:frr /etc/frr/logs
chmod 775 /etc/frr/logs

# delete default route
ip route del default

# BGP-LS startup race (FRR 10.7.1). Two things can go wrong at boot:
#   1. isisd's registration with zebra as the link-state *producer*
#      (`mpls-te export`) is lost, so bgpd's TED sync requests go nowhere and
#      the BGP-LS table stays empty forever. Re-activating the BGP neighbor
#      alone can never fix this.
#   2. bgpd's sync is answered while the TED is still converging, leaving a
#      partial table that later updates never repair.
# Fix: once the TED is stable, if BGP-LS doesn't match it, re-register isisd
# (toggle `mpls-te export`), then make bgpd re-register and re-request the
# sync (re-activate the gobgp neighbor; this resets that one session).
setsid nohup bash -c '
  prev=""; stable=0; last_kick=0; kicks=0
  for i in $(seq 1 90); do
    sleep 10
    vtysh -c "show bgp neighbor 172.28.1.33 json" | grep -q "\"bgpState\":\"Established\"" || continue
    ted=$(vtysh -c "show isis mpls-te database vertex" | grep -c "Vertex (")
    edges=$(vtysh -c "show isis mpls-te database edge" | grep -c "Edge (")
    table=$(vtysh -c "show bgp link-state link-state")
    ls=$(echo "$table" | grep -cE "^ +\*> +\[V\]")
    links=$(echo "$table" | grep -cE "^ +\*> +\[E\]")
    total=$(echo "$table" | grep -cE "^ +\*> ")
    sig="$ted/$edges/$total"
    if [ "$sig" = "$prev" ]; then stable=$((stable + 1)); else stable=0; fi
    prev=$sig
    echo "$(date) TED vertices=$ted edges=$edges | BGP-LS nodes=$ls links=$links total=$total | stable=$stable"
    [ "$edges" -gt 0 ] && [ "$stable" -ge 2 ] || continue
    if [ "$ls" -eq "$ted" ] && [ "$links" -eq "$edges" ]; then
      echo "$(date) BGP-LS export complete after $kicks re-sync(s)"; exit 0
    fi
    if [ "$kicks" -ge 3 ]; then
      echo "$(date) still incomplete after $kicks re-syncs, giving up (see README: BGP-LS startup race)"; exit 1
    fi
    now=$(date +%s)
    if [ $((now - last_kick)) -ge 60 ]; then
      kicks=$((kicks + 1))
      echo "$(date) export incomplete, re-sync $kicks/3: re-register isisd, then re-activate 172.28.1.33"
      vtysh -c "conf" -c "router isis 1" -c "no mpls-te export" -c "mpls-te export" -c "end"
      sleep 3
      vtysh -c "conf" -c "router bgp 65000" -c "address-family link-state link-state" \
            -c "no neighbor 172.28.1.33 activate" -c "neighbor 172.28.1.33 activate" -c "end"
      last_kick=$now; stable=0; prev=""
    fi
  done
  echo "$(date) timed out waiting for a stable TED"
' >/tmp/bgpls-kick.log 2>&1 &

#!/bin/bash

# create logs directory
mkdir -p /etc/frr/logs
chown -R frr:frr /etc/frr/logs
chmod 775 /etc/frr/logs

# delete default route
ip route del default

# Required for SRv6 dataplane (encap/decap in the IPv6 forward path); resets to 0 on every boot
sysctl -w net.ipv6.conf.all.forwarding=1
# seg6_enabled gates seg6/seg6local processing. Off by default on every boot
sysctl -w net.ipv6.conf.all.seg6_enabled=1
# End.DT4/End.DT46 decap SIDs are refused by the kernel ("Strict mode for VRF is
# disabled") unless net.vrf.strict_mode=1, which is 0 at boot. FRR starts before
# this script and installs each VRF's SID as soon as the VRF device appears, so
# this must run BEFORE any VRF is created; set at the end, it races zebra and a
# lost race leaves the SID uninstalled (Status: Failed) until FRR restarts.
sysctl -w net.vrf.strict_mode=1

# create SRv6 interface
ip link add sr0 type dummy
ip link set sr0 up

# create internet loopback interface
ip link add internet0 type dummy
ip link set internet0 up

# GREEN-INTERNET (DIA)
## Internet-in-a-VRF: the simulated Internet (internet0, 99.99.99.99/32) lives in
## the VRF so the per-VRF uDT46 SID can decapsulate into it
ip link add dev GREEN-INTERNET type vrf table 100
ip link set dev GREEN-INTERNET up
ip link set dev internet0 master GREEN-INTERNET

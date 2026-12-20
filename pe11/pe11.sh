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

# RED
## create VLAN interface for RED service
ip link add name eth3.10 link eth3 type vlan id 10
ip link set dev eth3.10 up

## create RED VRF and attach the VLAN interface to it
ip link add dev RED type vrf table 10
ip link set dev RED up
ip link set dev eth3.10 master RED

# BLUE
## create VLAN interface for BLUE service
ip link add name eth3.20 link eth3 type vlan id 20
ip link set dev eth3.20 up

## create BLUE VRF and attach the VLAN interface to it
ip link add dev BLUE type vrf table 20
ip link set dev BLUE up
ip link set dev eth3.20 master BLUE

# GREEN-INTERNET (DIA)
## Internet-in-a-VRF: c3's untagged port goes straight into the VRF. The global
## table can't host an SRv6 service in FRR 10.7.1 (see README "Internet (DIA) Service")
ip link add dev GREEN-INTERNET type vrf table 100
ip link set dev GREEN-INTERNET up
ip link set dev eth4 master GREEN-INTERNET

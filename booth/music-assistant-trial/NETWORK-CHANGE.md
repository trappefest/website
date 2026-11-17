# Approved bridged-network trial — applied and paired

Spotify library access works, and Soloist downloaded and started. Its pairing
service is visible inside the VM. The Mac-only discovery proxy resolves through
macOS DNS-SD, but the user still cannot see it in Spotify. That workaround has
been stopped and its temporary discovery entries removed.

## Applied configuration

The first restart revealed that Colima 0.10.3 treats network mode as fixed after
VM creation. The approved change therefore uses a separate `booth-ma-lan` VM,
retaining `booth-ma` for rollback. Its Docker context is `colima-booth-ma-lan`.
A consistent 109,189,120-byte backup (58 entries) of Music Assistant's stopped
volume is saved under ignored `.data/` with permissions 0600. It includes private
account state; do not upload or share that archive.

Run `bash start-lan.sh` to stop the original trial if running, create/start the
bridged VM, import the backup into its separate data volume, and start Music
Assistant. Its networking flags are:

```
--network-address --network-mode bridged --network-interface en0 --network-preferred-route
```

`en0` is this Mac's active Wi-Fi interface. The VM will request an address on the
same LAN as Spotify instead of depending on localhost forwarding for discovery.
This addresses the observed discovery boundary; successful Spotify pairing is
still to be verified.

The original Music Assistant data volume is retained; a copy is imported into the
bridged VM. The read-only music mount is preserved.
The original Booth service and default Docker context are untouched. This restart
ends any active pairing attempt; account setup can need another key entry if the
wizard had not finished saving it.

## Access and administrator changes

Colima's built-in bridged networking installs/runs its privileged `socket_vmnet`
helper under `/opt/colima` and installs sudoers permissions for managing that
helper. macOS administrator authorization may be required. Do not enter an
administrator password in this chat.

The VM becomes reachable from other devices on the local network. This includes
Music Assistant's password-protected web service, audio streams, and Spotify's
pairing endpoint. No router port forwarding or internet exposure is configured.
This is a broader local-network access boundary than the initial trial, so user
approval is required before applying it.

## Roll back

Run `bash network-mode.sh local` to stop `booth-ma-lan` and restart the retained
`booth-ma` trial VM. Its original database is preserved. Changes made in the LAN
trial after import are separate and do not sync back automatically. The initial
restart enabled a host-reachable vzNAT address on the original VM; it remains in
shared mode and does not join the Wi-Fi LAN. A copy
of the original Colima configuration is saved under ignored `.data/` before the
first change. Rolling the network back does not uninstall Colima's privileged
helper or its sudoers file; removing those is a separate administrative cleanup.

## References

- [Colima network configuration](https://colima.run/docs/configuration/)
- [Colima 0.10.3 helper installation](https://github.com/abiosoft/colima/blob/v0.10.3/daemon/process/vmnet/deps.go)
- [Colima 0.10.3 helper operation](https://github.com/abiosoft/colima/blob/v0.10.3/daemon/process/vmnet/vmnet.go)

## Verification after user startup

The user completed `start-lan.sh`. Colima reports bridged mode on `en0`, preferred
route enabled, and LAN address `192.168.0.249`. The container is running, its UI
returns HTTP 200, and it can reach the YouTube adapter through
`host.lima.internal:4323`. A temporary service advertised inside the VM resolved
on the Mac over physical interface 15 (Wi-Fi), rather than LocalOnly. The test
advertisement was automatically removed. The user completed Spotify Soloist pairing. Actual Spotify audio and mixed-queue
handovers have since passed; see `RESULTS.md` for scope and limitations.
`start.sh` now selects the active LAN profile; `stop.sh` stops both named trial VMs
without deleting data.

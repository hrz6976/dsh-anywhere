# EasyTier relay

`wss://web.dpsk.dev/_relay/easytier` uses the existing CloudFront relay origin on Lightsail instance `sg-2`. TLS ends at CloudFront. The existing gateway origin connection uses HTTP. Keep EasyTier encryption enabled and use a unique network secret. The relay sees network names and traffic metadata.

## Installation

1. Verify the [EasyTier 2.7.1 release](https://github.com/EasyTier/EasyTier/releases/tag/v2.7.1) archive before installing. The Linux x86-64 ZIP used here has SHA-256 `8dc4f8576c7a4978c1f000630014b75ec88d172f6cb10935e72092ddd5ec7a9a`. Install the extracted `easytier-core` under `/opt/dsh-easytier/` as root, mode 0755.
2. Create `/etc/dsh-easytier.env` once, root-owned and mode 0600. Give the relay its own random identity, independent of the clients. Install the unit from this directory.

```sh
sudo bash -ec '
  set -C
  umask 077
  {
    echo "ET_NETWORK_NAME=dsh-relay-$(openssl rand -hex 16)"
    echo "ET_NETWORK_SECRET=$(openssl rand -hex 32)"
  } > /etc/dsh-easytier.env'
sudo install -m 644 dsh-easytier.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now dsh-easytier
```

3. Verify that the WebSocket listener and management RPC bind only to `127.0.0.1` on ports 11011 and 15889 respectively. The service runs without a TUN interface, subnet routes or exit node. It accepts inbound sockets and cannot initiate outbound connections.
4. Install `upgrade.mjs` as `/opt/dsh-wisp/easytier-upgrade.mjs`. Import `upgradeEasyTier` in the gateway and insert this branch in its upgrade handler **after** the CloudFront secret check and URL parsing, before the Wisp path check.

```js
if (url.pathname === '/_relay/easytier' || url.pathname === '/_relay/easytier/') {
  upgradeEasyTier(req, socket, head, isAllowedOrigin)
  return
}
```

Check the gateway with `node/bin/node --check server.mjs` in `/opt/dsh-wisp`. Restart `dsh-wisp` when no active Wisp sessions would be interrupted. Browser requests use the gateway's origin list. Native clients may omit Origin. This is a public shared relay. The gateway caps concurrent EasyTier connections at 64. EasyTier's configured foreign relay limit is 524288 bytes/s. Monitor transfer costs separately.

## Verification and rollback

Run the live test from a built checkout. It uses two clean browser contexts with a temporary network and checks DHCP, both ping directions, TCP and UDP.

```sh
DSH_TEST_EASYTIER=1 npm test -- tests/easytier-relay.spec.ts --project=chrome
```

Check both services with `systemctl status dsh-easytier dsh-wisp`. To roll back the initial installation, remove the gateway branch and import, restart `dsh-wisp`, then run `sudo systemctl disable --now dsh-easytier`. The original gateway is backed up as `/opt/dsh-wisp/server.before-easytier.mjs`.

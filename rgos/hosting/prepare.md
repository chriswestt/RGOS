# Prepare one private worker offline

Copy [plan.example.json](plan.example.json) to a protected location outside the source checkout. The plan accepts exactly three fields. Never include credentials.

| Field | Example | Meaning |
| --- | --- | --- |
| `domain` | `rgos.example.org` | Exact lower-case private DNS name without a scheme, path, wildcard or port |
| `privateIp` | `100.100.1.2` | Private IPv4 address on the host, in RFC 1918 space or the 100.64.0.0/10 VPN range |
| `username` | `owner` | Linux service suffix for `rgos-owner`. Start with a lower-case letter and use up to 23 lower-case letters, digits or hyphens. Avoid a trailing hyphen and the reserved names board, engine, gateway, tasks and knowledge. |

Use Node 24 or newer from the `rgos/` directory. Choose a new directory outside the source tree with an existing, protected parent. The operator who will validate the directory must own it. For Linux installation, prepare it as root in a root-only location.

```sh
umask 077
node hosting/prepare.mjs --config /root/plan.json --output /root/rgos-private
bash hosting/install.sh /root/rgos-private owner
```

Preparation makes no network requests. It creates mode 0700 directories and three mode 0600 files.

- `workers/owner.env` contains the private HTTPS origin, loopback port 4401 and a fresh owner key.
- `access/owner` contains the same owner key for private sign-in. Protect it like a password.
- `sites.caddy` routes a single hostname to this worker.

The second command checks the owner, private permissions, matching key, gateway and worker settings. It leaves the host unchanged. Extra workers, obsolete settings, incomplete output and mismatched credentials fail validation. Keep the directory intact. Regenerating a kit creates a different owner key. For initial setup and optional private services see [hosting](README.md).

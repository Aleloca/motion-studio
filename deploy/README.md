# Deploying the Motion Studio server

The operator's kit. The guide, with the reasons, is [docs/self-hosting.md](../docs/self-hosting.md) ([italiano](../docs/self-hosting.it.md)).

| File | What it is |
|---|---|
| `compose.yaml` | The server behind a reverse proxy that already runs in Docker on the host (Caddy, nginx, Traefik). No published port: it joins the proxy's network. |
| `compose.standalone.yaml` | The server with its own Caddy on ports 80 and 443, for a host with no proxy. |
| `.env.example` | Every variable, with a comment each. Copy it to `.env`. |
| `docker/seccomp-bwrap.json` | The container's seccomp profile. Copy it next to the compose file. |
| `docker/apparmor-motion-studio-bwrap` | The container's AppArmor profile, loaded on the host by root. |
| `caddy/motion-studio.caddy` | The site block for an existing Caddy. |
| `caddy/Caddyfile.standalone` | The Caddyfile of `compose.standalone.yaml`. |
| `nginx/motion-studio.conf` | The same for nginx. |

## Which compose file

- **A reverse proxy already runs in Docker on the host** (it owns ports 80 and 443): `compose.yaml`. Set `PROXY_NETWORK` to the proxy's network and point the proxy at `motion-studio:4400` (the Caddy snippet or the nginx file).
- **Nothing listens on 80 and 443:** `compose.standalone.yaml`. Set `MS_PANEL_HOST` and `MS_PREVIEW_HOST` in `.env`; its Caddy gets the certificates. Add `-f compose.standalone.yaml` to every `docker compose` command below.

The server needs both hostnames, the app's and the preview's, on the same container, with `Host` passed unchanged. A proxy outside Docker (nginx on the host) would need a published port: add `ports: ["127.0.0.1:4400:4400"]` to the service and proxy to `127.0.0.1:4400`.

## Install

On the host, as root (Ubuntu 24.04 or later: the AppArmor profile needs AppArmor 4).

```bash
mkdir -p /opt/motion-studio && cd /opt/motion-studio
# From a checkout of the repository (or download the files):
cp <repo>/deploy/compose.yaml <repo>/deploy/README.md .
cp <repo>/deploy/docker/seccomp-bwrap.json .
cp <repo>/deploy/.env.example .env && chmod 600 .env

# The AppArmor profile, once (and kept in /etc/apparmor.d/, so it is loaded again at boot).
install -m 644 <repo>/deploy/docker/apparmor-motion-studio-bwrap /etc/apparmor.d/motion-studio-bwrap
apparmor_parser -r -W /etc/apparmor.d/motion-studio-bwrap
aa-status | grep motion-studio-bwrap
```

Without the loaded profile Docker refuses to start the container ("unable to apply apparmor profile").

### `.env`

Edit the non-secret values (`PLATFORM_ORIGIN`, `PREVIEW_ORIGIN`, `ADMIN_EMAIL`, `TZ`, `S3_ENDPOINT`, `S3_BUCKET`, `S3_REGION`). The secrets never go on a command line (`ps` shows it to every user) or in a shell history:

```bash
# SECRET_KEY, generated on the host straight into .env (printf is a shell builtin: no process sees the value).
(umask 077; { grep -v '^SECRET_KEY=' .env; printf 'SECRET_KEY=%s\n' "$(openssl rand -hex 32)"; } > .env.new) && mv .env.new .env

# The S3 keys, from a file on your computer, through ssh's stdin (the host's empty lines first removed):
ssh root@host "sed -i '/^S3_ACCESS_KEY=/d; /^S3_SECRET_KEY=/d' /opt/motion-studio/.env"
grep -E '^S3_(ACCESS|SECRET)_KEY=' my-secrets.env | ssh root@host 'cat >> /opt/motion-studio/.env'
```

Keep a copy of `SECRET_KEY` somewhere safe: the bucket's backups open only with it.

### `PROXY_NETWORK` and `PLATFORM_TRUST_PROXY`

`PROXY_NETWORK` is the Docker network of the reverse proxy (`docker network ls`; for a compose project called `stubwise` it is `stubwise_default`).

`PLATFORM_TRUST_PROXY` is that network's subnet. The server then reads the client's address from `X-Forwarded-For`, but only on a request that comes from inside the subnet. Without it, rate limits and the audit log see the proxy's address for every request.

```bash
docker network inspect stubwise_default -f '{{(index .IPAM.Config 0).Subnet}}'    # e.g. 172.18.0.0/16
subnet="$(docker network inspect stubwise_default -f '{{(index .IPAM.Config 0).Subnet}}')"
sed -i "s|^PLATFORM_TRUST_PROXY=.*|PLATFORM_TRUST_PROXY=$subnet|" .env
```

If the network has an IPv6 subnet as well, check that the first one printed is the IPv4 one (or list both, comma-separated). Every container on that network can set the address the audit records, so keep only trusted services on it.

With `compose.standalone.yaml` the network is the project's own, `motion-studio_default`: it exists after the first `up`. Set the value then and run `docker compose -f compose.standalone.yaml up -d` again.

Containers do not need the `/w/*` block of CONTRIBUTING.md: that path answers only loopback, and a proxy in another container (or behind a published port) never connects from the server container's loopback.

## Start

```bash
docker compose up -d
docker compose ps                                  # wait for "healthy"
docker compose logs motion-studio | grep 'First admin invite'
```

The invite link is for `ADMIN_EMAIL` only: open it, set the password, turn on 2FA. A lost link: start once with `ADMIN_INVITE_REISSUE=1` in `.env`, then remove the line.

## Update

```bash
cd /opt/motion-studio && docker compose pull && docker compose up -d
```

The `ms-data` volume (database, workspaces, Whisper models) stays. `MS_TAG` in `.env` pins a release (`0.2.0`, or `0.2` for its patches) instead of `latest`.

## Example: the shared Hetzner host (Stubwise's Caddy)

The first server runs on a host whose Caddy belongs to the Stubwise compose (project `stubwise`, container `stubwise-caddy-1`, network `stubwise_default`). That Caddyfile imports every `/opt/stubwise/caddy.d/*.caddy`. Other services run on that host: every step that touches Caddy is checked first, and Caddy is reloaded, never restarted.

```bash
# /opt/motion-studio as above, with PROXY_NETWORK=stubwise_default and its subnet in PLATFORM_TRUST_PROXY.
docker compose up -d && docker compose ps

cp <repo>/deploy/caddy/motion-studio.caddy /opt/stubwise/caddy.d/
docker exec stubwise-caddy-1 caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile \
  && docker exec stubwise-caddy-1 caddy reload --config /etc/caddy/Caddyfile --adapter caddyfile
```

If the validation fails, remove the snippet again: nothing was reloaded. `caddy/motion-studio.caddy` names this host's two hostnames, `motionstudio.thecove.it` and `preview.motionstudio.thecove.it`. A copy for another server takes the hosts of its own `PLATFORM_ORIGIN` and `PREVIEW_ORIGIN`.

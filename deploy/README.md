# Deploying the Motion Studio server

The operator's kit. The guide, with the reasons, is [docs/self-hosting.md](../docs/self-hosting.md) ([italiano](../docs/self-hosting.it.md)).

| File | What it is |
|---|---|
| `compose.yaml` | The server behind a reverse proxy that already runs in Docker on the host (Caddy, nginx, Traefik). No published port: it joins a dedicated network, `ms_proxy`, that only it and the proxy are on. |
| `compose.standalone.yaml` | The server with its own Caddy on ports 80 and 443, for a host with no proxy. |
| `.env.example` | Every variable, with a comment each. Copy it to `.env`. |
| `docker/seccomp-bwrap.json` | The container's seccomp profile. Copy it next to the compose file. |
| `docker/apparmor-motion-studio-bwrap` | The container's AppArmor profile, loaded on the host by root. |
| `caddy/motion-studio.caddy` | The site block for an existing Caddy. |
| `caddy/Caddyfile.standalone` | The Caddyfile of `compose.standalone.yaml`. |
| `nginx/motion-studio.conf` | The same for nginx. |
| `examples/stubwise-compose.override.yaml` | Keeps an existing Caddy on `ms_proxy` across its recreates (the shared-host example below). |

## Which compose file

- **A reverse proxy already runs in Docker on the host** (it owns ports 80 and 443): `compose.yaml`. Create the `ms_proxy` network, connect the proxy to it, and point the proxy at `motion-studio:4400` (the Caddy snippet or the nginx file).
- **Nothing listens on 80 and 443:** `compose.standalone.yaml`. Set `MS_PANEL_HOST` and `MS_PREVIEW_HOST` in `.env`; its Caddy gets the certificates. Copy it and its Caddyfile instead of `compose.yaml` (`cp <repo>/deploy/compose.standalone.yaml .`, then `mkdir -p caddy && cp <repo>/deploy/caddy/Caddyfile.standalone caddy/`), and add `-f compose.standalone.yaml` to every `docker compose` command below.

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
# It refuses when .env already has a key: never replace a key the server has used.
if grep -q '^SECRET_KEY=.' .env; then echo "SECRET_KEY already set: not replacing it" >&2; false
else (umask 077; { grep -v '^SECRET_KEY=' .env; printf 'SECRET_KEY=%s\n' "$(openssl rand -hex 32)"; } > .env.new) && mv .env.new .env
fi

# The S3 keys, from a file on your computer, through ssh's stdin (the host's empty lines first removed):
ssh root@host "sed -i '/^S3_ACCESS_KEY=/d; /^S3_SECRET_KEY=/d' /opt/motion-studio/.env"
grep -E '^S3_(ACCESS|SECRET)_KEY=' my-secrets.env | ssh root@host 'cat >> /opt/motion-studio/.env'
```

Keep a copy of `SECRET_KEY` somewhere safe: the bucket's backups open only with it. **Never change it on a server that has run:** with another key the server refuses its own bucket, and every backup in it (and every stored secret in the database) can no longer be read.

### `PROXY_NETWORK` and `PLATFORM_TRUST_PROXY`

`PROXY_NETWORK` (default `ms_proxy`) is a Docker network of its own, joined only by Motion Studio and the reverse proxy. Never put the server on the proxy's existing network: the other services on it (and their databases) would be one hop from the container the agents run in. Create it once and connect the proxy to it:

```bash
docker network create ms_proxy
docker network connect ms_proxy <proxy container>     # live, no restart; see the shared-host example to keep it
```

`PLATFORM_TRUST_PROXY` is that network's subnet. The server then reads the client's address from `X-Forwarded-For`, but only on a request that comes from inside the subnet. Without it, rate limits and the audit log see the proxy's address for every request.

```bash
docker network inspect ms_proxy -f '{{(index .IPAM.Config 0).Subnet}}'    # e.g. 172.20.0.0/16
subnet="$(docker network inspect ms_proxy -f '{{(index .IPAM.Config 0).Subnet}}')"
sed -i "s|^PLATFORM_TRUST_PROXY=.*|PLATFORM_TRUST_PROXY=$subnet|" .env
```

If the network has an IPv6 subnet as well, check that the first one printed is the IPv4 one (or list both, comma-separated). Every container on that network can set the address the audit records: on `ms_proxy` that is only the proxy, which writes the header itself (Caddy replaces a client's own `X-Forwarded-For` with the address the connection comes from).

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

The `ms-data` volume (database, workspaces, Whisper models) stays. `MS_TAG` in `.env` pins a release (`0.2.0`, or `0.2` for its patches) instead of `latest`; on a shared host, pin a version, so an update happens when you choose it.

When a release changes `compose.yaml`, `docker/seccomp-bwrap.json` or `docker/apparmor-motion-studio-bwrap` (its notes say so), copy them again before `up -d`, and reload the AppArmor profile:

```bash
cp <repo>/deploy/compose.yaml . && cp <repo>/deploy/docker/seccomp-bwrap.json .
install -m 644 <repo>/deploy/docker/apparmor-motion-studio-bwrap /etc/apparmor.d/motion-studio-bwrap
apparmor_parser -r -W /etc/apparmor.d/motion-studio-bwrap
docker compose pull && docker compose up -d
```

## Example: the shared Hetzner host (Stubwise's Caddy)

The first server runs on a host whose Caddy belongs to the Stubwise compose (project `stubwise` in `/opt/stubwise`, container `stubwise-caddy-1`). That Caddyfile imports every `/opt/stubwise/caddy.d/*.caddy`. Other services run on that host: every step that touches Caddy is checked first, and Caddy is reloaded, never restarted.

### The network

Motion Studio does not join `stubwise_default` (Stubwise's own services and databases are on it). It has `ms_proxy`, and Caddy joins that too:

```bash
docker network create ms_proxy                         # once
docker network connect ms_proxy stubwise-caddy-1       # live: Caddy keeps running
docker inspect stubwise-caddy-1 -f '{{range $n, $_ := .NetworkSettings.Networks}}{{$n}} {{end}}'   # stubwise_default ms_proxy
```

A live connection is lost when Compose recreates the Caddy container. To keep it, save [`examples/stubwise-compose.override.yaml`](examples/stubwise-compose.override.yaml) as `/opt/stubwise/docker-compose.override.yml` (that stack's file is `docker-compose.yml`) (check that the service is called `caddy`, keep every network it already has, and merge by hand if that file exists already). Compose reads an override next to `compose.yaml` (`docker-compose.override.yml` next to `docker-compose.yml`), unless the stack is started with `-f`. It applies at Caddy's next recreate; nothing restarts now. Check it without starting anything: `cd /opt/stubwise && docker compose config | grep -A3 'networks:'`.

`.env` as above, with `PROXY_NETWORK=ms_proxy` and `PLATFORM_TRUST_PROXY` set to `ms_proxy`'s subnet.

### Before the Caddy snippet: the bring-up checks, in order

1. **The AppArmor profile is loaded:** `aa-status | grep motion-studio-bwrap` prints it.
2. **The image can be pulled.** GHCR packages start private. Try an anonymous pull, with an empty Docker configuration so the host's own logins are not used:
   ```bash
   DOCKER_CONFIG="$(mktemp -d)" docker pull ghcr.io/aleloca/motion-studio:<MS_TAG>
   ```
   If it is refused, either make the package public (GitHub → the package → Package settings → Change visibility), or log the host in with a token that may only read packages, from a file and never on the command line: `docker login ghcr.io -u <github user> --password-stdin < ghcr-read-token`.
3. **The server starts healthy:** `docker compose up -d`, then `docker compose ps` shows `healthy`.
4. **The container runs under the profile:** `docker compose exec motion-studio cat /proc/1/attr/current` prints `motion-studio-bwrap (enforce)`.
5. **It stops cleanly within the grace period:** `docker compose restart`, then `docker compose logs --since 3m motion-studio` has no `Shutdown timed out` and the restart took well under 70 s. (`docker compose stop` and `docker compose ps -a` show `Exited (0)`; `137` would be a SIGKILL. Then `docker compose up -d` again.)
6. **The admin invite is in the logs:** `docker compose logs motion-studio | grep 'First admin invite'`.

### The Caddy snippet

```bash
# Both hostnames resolve to the host first (Caddy asks for their certificates as soon as it loads the snippet).
dig +short studio.example.com
dig +short preview.studio.example.com
# The snippet folder is the one Caddy imports: /opt/stubwise/caddy.d mounted at /etc/caddy/conf.d.
docker inspect stubwise-caddy-1 -f '{{range .Mounts}}{{.Source}} -> {{.Destination}}{{println}}{{end}}' | grep conf.d

cp <repo>/deploy/caddy/motion-studio.caddy /opt/stubwise/caddy.d/
docker exec stubwise-caddy-1 caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile \
  && docker exec stubwise-caddy-1 caddy reload --config /etc/caddy/Caddyfile --adapter caddyfile
```

If the validation fails, remove the snippet again: nothing was reloaded. `caddy/motion-studio.caddy` names two example hostnames, `studio.example.com` and `preview.studio.example.com`: put the hosts of your own `PLATFORM_ORIGIN` and `PREVIEW_ORIGIN`.

### After the snippet, once the admin exists

1. Open the invite link, set the password, turn on 2FA.
2. **Administration › Agents** reads "Isolation active". Add a Claude account (**Administration › Claude accounts**), create a workspace and a project, and run **one real agent turn**.
3. Run **one render** of a composition.
4. **Administration › Server audit log** shows your own address on the sign-in, not one of `ms_proxy`'s.

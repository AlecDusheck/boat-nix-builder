#!/bin/sh
# new sandboxes only; forks inherit the store and config
set -e
curl -sSfL https://nixos.org/nix/install | sh -s -- --daemon --yes
nix="/nix/var/nix/profiles/default/bin/nix --extra-experimental-features nix-command"
# fsync: a fork of a running sandbox's disk keeps every path its database lists
printf 'experimental-features = nix-command\nmin-free = 10G\nmax-free = 30G\nfsync-store-paths = true\n' | sudo tee -a /etc/nix/nix.conf >/dev/null
printf '%s\n' "$BUILDER_ENV" | sudo tee /etc/nix/builder.env >/dev/null
sudo chmod 600 /etc/nix/builder.env
eval "$SETUP"
[ -n "$CACHE_URL" ] || exit 0

# shared binary cache: substitute from it, upload every build to it
public=$(echo "$CACHE_KEY" | $nix key convert-secret-to-public)
echo "$CACHE_KEY" | sudo tee /etc/nix/cache.sec >/dev/null
sudo chmod 600 /etc/nix/cache.sec
if [ -n "$CACHE_TOKEN" ]; then
  echo "machine $(echo "$CACHE_URL" | cut -d/ -f3) login nix password $CACHE_TOKEN" | sudo tee /etc/nix/netrc >/dev/null
  sudo chmod 600 /etc/nix/netrc
  echo "netrc-file = /etc/nix/netrc" | sudo tee -a /etc/nix/nix.conf >/dev/null
fi
sudo tee /etc/nix/upload >/dev/null <<UPLOAD
#!/bin/sh
$nix copy --to '$CACHE_URL$(case "$CACHE_URL" in *\?*) echo '&' ;; *) echo '?' ;; esac)compression=zstd&secret-key=/etc/nix/cache.sec' \$OUT_PATHS ||
  { touch /etc/nix/uncached; echo "boat-nix-builder: not cached: \$OUT_PATHS" >&2; exit 1; }
UPLOAD
sudo chmod 700 /etc/nix/upload
sudo tee -a /etc/nix/nix.conf >/dev/null <<CONF
extra-substituters = $CACHE_URL
extra-trusted-public-keys = $public
narinfo-cache-negative-ttl = 0
post-build-hook = /etc/nix/upload
CONF

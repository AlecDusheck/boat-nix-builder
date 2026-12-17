# boat-nix-builder

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/AlecDusheck/boat-nix-builder)

Auto-scaling Nix remote builders on [boat.dev](https://boat.dev) sandboxes.
Each build runs on its own x86_64-linux sandbox.

## Setup

You need your SSH key. Any key without a passphrase works:

    sudo ssh-keygen -t ed25519 -N "" -f /etc/nix/boat-key
    sudo cat /etc/nix/boat-key.pub

A boat API key:

    boat api-key create nix-builder --ttl 365d --actions \
      sandbox.create,sandbox.read,sandbox.update,sandbox.stop,sandbox.resume,sandbox.fork,exec,ssh

Then, deploy with the button above. Or:

    git clone https://github.com/AlecDusheck/boat-nix-builder && cd boat-nix-builder
    nix develop -c pnpm install
    nix develop -c pnpm wrangler secret put BOAT_API_KEY
    nix develop -c pnpm wrangler secret put AUTHORIZED_KEYS
    nix develop -c pnpm wrangler r2 bucket create boat-nix-builder
    nix develop -c pnpm run deploy

The Worker's host key:

    curl https://boat-nix-builder.<account>.workers.dev

NixOS or nix-darwin:

    inputs.boat-nix-builder.url = "github:AlecDusheck/boat-nix-builder";

    imports = [ inputs.boat-nix-builder.nixosModules.default ];  # darwinModules on macOS
    services.boat-nix-builder = {
      enable = true;
      url = "https://boat-nix-builder.<account>.workers.dev";
      hostKey = "ssh-ed25519 AAAA...";
      sshKey = "/etc/nix/boat-key";
    };

Try it, with a build no cache holds (Nix never sends `--rebuild` to a remote builder):

    nix build -L --impure --expr '(builtins.getFlake "nixpkgs").legacyPackages.x86_64-linux.runCommand
      "boat-${toString builtins.currentTime}" {} "uname -a > $out"' && cat result

## Without the module

With [websocat](https://github.com/vi/websocat):

    # /etc/ssh/ssh_config.d/boat-nix-builder.conf
    Host boat-nix-builder
      ProxyCommand websocat --binary wss://boat-nix-builder.<account>.workers.dev

    # /etc/ssh/ssh_known_hosts
    boat-nix-builder ssh-ed25519 AAAA...

    # /etc/nix/nix.conf
    builders = ssh-ng://nix@boat-nix-builder x86_64-linux /etc/nix/boat-key 8 1 big-parallel
    builders-use-substitutes = true

`8` is the number of builds at once.

## Configuration

`wrangler.jsonc`, for sandboxes made after a change:

    TYPE         sandbox size: small, default, large, xlarge
    r2_buckets   the cache, for paths up to 100 MB compressed; remove it for none
    CACHE_URL    any Nix store instead, e.g. s3://bucket?endpoint=...
    SETUP        shell run at the end of each new sandbox's setup
    START        shell run each time a sandbox starts, for state lost on boot
    BUILDER_ENV  secret: KEY=value lines for Nix on the sandboxes, e.g. AWS_ACCESS_KEY_ID
    CACHE_KEY    secret: a Nix signing key to use instead of a generated one
    placement    runs the Worker near boat's machines

`/cache-key` prints the key the sandboxes sign with.

## License

MIT

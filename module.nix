{ config, lib, pkgs, ... }:
let
  cfg = config.services.boat-nix-builder;
in
{
  options.services.boat-nix-builder = {
    enable = lib.mkEnableOption "boat.dev sandboxes as x86_64-linux remote builders";
    url = lib.mkOption {
      type = lib.types.str;
      example = "https://boat-nix-builder.example.workers.dev";
      description = "The Worker's URL.";
    };
    hostKey = lib.mkOption {
      type = lib.types.str;
      example = "ssh-ed25519 AAAA...";
      description = "The Worker's SSH host key: `curl <url>`.";
    };
    sshKey = lib.mkOption {
      type = lib.types.str;
      description = "Private SSH key whose public half is in AUTHORIZED_KEYS.";
    };
    maxJobs = lib.mkOption {
      type = lib.types.ints.positive;
      default = 8;
      description = "Builds at once, each on its own sandbox.";
    };
  };

  config = lib.mkIf cfg.enable {
    nix.distributedBuilds = true;
    nix.settings.builders-use-substitutes = true;
    nix.buildMachines = [
      {
        hostName = "boat-nix-builder";
        protocol = "ssh-ng";
        sshUser = "nix";
        systems = [ "x86_64-linux" ];
        supportedFeatures = [ "big-parallel" ];
        inherit (cfg) sshKey maxJobs;
      }
    ];
    programs.ssh.knownHosts.boat-nix-builder.publicKey = cfg.hostKey;
    programs.ssh.extraConfig = ''
      Host boat-nix-builder
        ProxyCommand ${lib.getExe pkgs.websocat} --binary ${lib.replaceStrings [ "https://" ] [ "wss://" ] cfg.url}
    '';
  };
}

{
  description = "boat.dev sandboxes as on-demand Nix remote builders";

  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixpkgs-unstable";

  outputs =
    { self, nixpkgs }:
    let
      forAllSystems =
        f:
        nixpkgs.lib.genAttrs [ "x86_64-linux" "aarch64-linux" "x86_64-darwin" "aarch64-darwin" ] (
          system: f nixpkgs.legacyPackages.${system}
        );
    in
    {
      devShells = forAllSystems (pkgs: {
        default = pkgs.mkShell { packages = [ pkgs.nodejs pkgs.pnpm pkgs.websocat ]; };
      });

      nixosModules.default = ./module.nix;
      darwinModules.default = self.nixosModules.default;
    };
}

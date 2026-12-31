{ pkgs, ... }:
{
  packages = with pkgs; [
    bun
  ];

  git-hooks.hooks = {
    nixfmt.enable = true;
    statix.enable = true;

    check-yaml.enable = true;
    check-toml.enable = true;

    check-json = {
      enable = true;
      types = [ "file" ];
      files = "(\\.json$|^devenv\\.lock$)";
    };

    trim-trailing-whitespace.enable = true;
    end-of-file-fixer.enable = true;
    check-added-large-files = {
      enable = true;
      args = [ "--maxkb=500" ];
    };

    fmt = {
      enable = true;
      name = "bun fmt";
      entry = "bun fmt";
      language = "system";
      files = "\\.(ts|tsx|json|toml|ya?ml|md)$";
    };

    lint = {
      enable = true;
      name = "bun run lint";
      entry = "bun run lint";
      language = "system";
      files = "\\.(ts|tsx)$";
    };

    typecheck = {
      enable = true;
      name = "bunx tsc --noEmit";
      entry = "bunx tsc --noEmit";
      language = "system";
      files = "\\.(ts|tsx)$|^tsconfig\\.json$|^package\\.json$|^bun\\.lock$";
      pass_filenames = false;
    };

    test = {
      enable = true;
      name = "bun run test";
      entry = "bun run test";
      language = "system";
      files = "\\.(ts|tsx)$|^package\\.json$|^bun\\.lock$|^bunfig\\.toml$";
      pass_filenames = false;
    };
  };
}

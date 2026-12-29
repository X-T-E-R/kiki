import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { afterEach, test } from "node:test";

import {
  checkNixWorkspace,
  normalizeWorkspaceDir,
} from "./check-nix-workspace.mjs";

const fixtures = [];

afterEach(() => {
  for (const fixture of fixtures.splice(0)) {
    rmSync(fixture, { recursive: true, force: true });
  }
});

function writeFixture({ omitLeaf = false, stale = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), "kiki-nix-workspace-"));
  fixtures.push(root);

  writeFileSync(
    join(root, "pnpm-workspace.yaml"),
    "packages:\n  - packages/*\n  - apps/*\n",
  );

  const packages = [
    ["packages/core", "@example/core"],
    ["apps/cli", "@example/cli"],
    ["apps/leaf", "@example/leaf"],
  ];
  for (const [dir, name] of packages) {
    const packageDir = join(root, ...dir.split("/"));
    mkdirSync(packageDir, { recursive: true });
    writeFileSync(join(packageDir, "package.json"), JSON.stringify({ name }));
  }

  const selected = omitLeaf
    ? packages.filter(([, name]) => name !== "@example/leaf")
    : packages;
  const paths = selected.map(([dir]) => `        ./${dir}`).join("\n");
  const names = selected.map(([, name]) => `        "${name}"`).join("\n");
  writeFileSync(
    join(root, "flake.nix"),
    `workspacePaths = [\n${paths}${stale ? "\n        ./apps/stale" : ""}\n      ];\nworkspaceNames = [\n${names}${stale ? '\n        "@example/stale"' : ""}\n      ];\n`,
  );

  return root;
}

void test("normalizes Windows workspace paths for Nix comparisons", () => {
  assert.equal(normalizeWorkspaceDir(".\\apps\\leaf\\"), "apps/leaf");
});

void test("accepts an exact flake workspace projection", () => {
  const result = checkNixWorkspace(writeFixture());
  assert.equal(result.ok, true);
  assert.equal(result.packages.length, 3);
});

void test("rejects an omitted leaf workspace package", () => {
  const result = checkNixWorkspace(writeFixture({ omitLeaf: true }));
  assert.equal(result.ok, false);
  assert.deepEqual(result.missingNames, ["@example/leaf"]);
  assert.deepEqual(result.missingPaths, [
    { name: "@example/leaf", path: "./apps/leaf" },
  ]);
});

void test("rejects stale flake workspace entries", () => {
  const result = checkNixWorkspace(writeFixture({ stale: true }));
  assert.equal(result.ok, false);
  assert.deepEqual(result.extraNames, ["@example/stale"]);
  assert.deepEqual(result.extraPaths, ["./apps/stale"]);
});

function extractNativeCargoVendor(flake) {
  const start = flake.indexOf("nativeCargoVendor =");
  assert.ok(start >= 0, "expected nativeCargoVendor definition in flake.nix");
  const end = flake.indexOf("kiki = pkgs.stdenv.mkDerivation", start);
  assert.ok(end > start, "expected kiki derivation after nativeCargoVendor");
  const block = flake.slice(start, end);

  const lockBindings = new Map();
  for (const match of block.matchAll(
    /(\w+)\s*=\s*pkgs\.rustPlatform\.importCargoLock\s*\{\s*lockFile\s*=\s*\.\/([^;\s]+)\/Cargo\.lock;\s*\};/g,
  )) {
    lockBindings.set(match[1], match[2]);
  }

  const runMatch = block.match(/pkgs\.runCommand\s+"kiki-native-cargo-vendor"\s*\{\s*\}\s*''([\s\S]*?)''\s*;/);
  assert.ok(runMatch, "expected runCommand script body inside nativeCargoVendor");
  return { lockBindings, mergeScript: runMatch[1] };
}

function runNativeCargoVendorMerge(flake, mockVendorsByPkgDir) {
  const { lockBindings, mergeScript } = extractNativeCargoVendor(flake);
  const scratch = mkdtempSync(join(tmpdir(), "kiki-nix-vendor-merge-"));
  fixtures.push(scratch);
  const outDir = join(scratch, "out");
  const toPosix = (p) => p.replaceAll("\\", "/");

  const resolvedScript = mergeScript.replaceAll(/\$\{(\w+)\}/g, (_whole, name) => {
    const pkgDir = lockBindings.get(name);
    assert.ok(pkgDir, `unexpected Nix interpolation \${${name}} in nativeCargoVendor`);
    const vendorPath = mockVendorsByPkgDir.get(pkgDir);
    assert.ok(vendorPath, `no mock vendor directory provided for ${pkgDir}`);
    return toPosix(vendorPath);
  });

  const bash = process.platform === "win32" ? "C:\\Program Files\\Git\\usr\\bin\\bash.exe" : "bash";
  const result = spawnSync(bash, ["-euo", "pipefail", "-c", resolvedScript], {
    env: { ...process.env, out: toPosix(outDir) },
    encoding: "utf8",
  });
  assert.equal(result.error, undefined, result.error?.message);
  assert.equal(result.status, 0, `nativeCargoVendor script failed: ${result.stderr}`);
  return outDir;
}

void test("native Rust Nix vendor merge combines all three Cargo locks and configures offline Cargo home", () => {
  const flake = readFileSync(new URL("../flake.nix", import.meta.url), "utf8");
  const nativePackages = [
    "packages/auth-native",
    "packages/search-native",
    "packages/tantivy-native",
  ];
  const { lockBindings } = extractNativeCargoVendor(flake);
  for (const pkgDir of nativePackages) {
    assert.ok(
      [...lockBindings.values()].includes(pkgDir),
      `expected flake.nix to import ${pkgDir}/Cargo.lock`,
    );
  }

  const vendorFixtureRoot = mkdtempSync(join(tmpdir(), "kiki-nix-vendor-inputs-"));
  fixtures.push(vendorFixtureRoot);
  const makeMockVendor = (label, crates) => {
    const dir = join(vendorFixtureRoot, label);
    mkdirSync(join(dir, ".cargo"), { recursive: true });
    writeFileSync(join(dir, ".cargo", "config.toml"), "[source.crates-io]\nreplace-with = \"vendored-sources\"\n");
    writeFileSync(join(dir, "Cargo.lock"), `version = 4\n# ${label}\n`);
    for (const [crateKey, origin] of crates) {
      const crateDir = join(dir, crateKey);
      mkdirSync(crateDir, { recursive: true });
      writeFileSync(join(crateDir, ".cargo-checksum.json"), JSON.stringify({ files: {}, package: "0".repeat(64) }));
      writeFileSync(join(crateDir, "origin.txt"), origin);
    }
    return dir;
  };
  const mockVendors = new Map([
    [
      "packages/auth-native",
      makeMockVendor("auth", [
        ["auth-only-1.0.0", "auth"],
        ["shared-crate-1.0.0", "auth"],
        ["napi-build-2.6.0", "auth"],
      ]),
    ],
    [
      "packages/search-native",
      makeMockVendor("search", [
        ["search-only-1.0.0", "search"],
        ["shared-crate-1.0.0", "search"],
        ["napi-build-2.6.0", "search"],
      ]),
    ],
    [
      "packages/tantivy-native",
      makeMockVendor("tantivy", [
        ["tantivy-only-1.0.0", "tantivy"],
        ["shared-crate-1.0.0", "tantivy"],
        ["napi-build-2.8.0", "tantivy"],
      ]),
    ],
  ]);

  const mergedOut = runNativeCargoVendorMerge(flake, mockVendors);
  assert.equal(existsSync(join(mergedOut, ".cargo")), false);
  assert.equal(existsSync(join(mergedOut, "Cargo.lock")), false);
  for (const expectedCrate of [
    "auth-only-1.0.0",
    "search-only-1.0.0",
    "tantivy-only-1.0.0",
    "shared-crate-1.0.0",
    "napi-build-2.6.0",
    "napi-build-2.8.0",
  ]) {
    assert.equal(existsSync(join(mergedOut, expectedCrate, ".cargo-checksum.json")), true, expectedCrate);
  }
  assert.equal(readFileSync(join(mergedOut, "shared-crate-1.0.0", "origin.txt"), "utf8"), "auth");
  assert.equal(readFileSync(join(mergedOut, "napi-build-2.6.0", "origin.txt"), "utf8"), "auth");
  assert.equal(readFileSync(join(mergedOut, "napi-build-2.8.0", "origin.txt"), "utf8"), "tantivy");

  const mutatedFlake = flake.replace(" ${tantivyCargoDeps}", "");
  assert.notEqual(mutatedFlake, flake);
  const mutatedOut = runNativeCargoVendorMerge(mutatedFlake, mockVendors);
  assert.equal(existsSync(join(mutatedOut, "tantivy-only-1.0.0")), false);
  assert.equal(existsSync(join(mutatedOut, "napi-build-2.8.0")), false);

  for (const input of ["pkgs.cargo", "pkgs.rustc"]) {
    assert.ok(flake.includes(input));
  }
  const buildPhaseStart = flake.indexOf("buildPhase = ''");
  const buildPhaseEnd = flake.indexOf("installPhase = ''", buildPhaseStart);
  assert.ok(buildPhaseStart >= 0 && buildPhaseEnd > buildPhaseStart);
  const buildPhase = flake.slice(buildPhaseStart, buildPhaseEnd);
  assert.ok(buildPhase.includes('export CARGO_HOME="$TMPDIR/kiki-native-cargo-home"'));
  assert.ok(buildPhase.includes('export CARGO_TARGET_DIR="$TMPDIR/kiki-native-cargo-target"'));
  assert.ok(buildPhase.includes("export CARGO_NET_OFFLINE=true"));
  const printfMatch = buildPhase.match(/printf\s+'[^']+'\s*\\\s*\n\s*"\$\{nativeCargoVendor\}"\s*>\s*"\$CARGO_HOME\/config\.toml"/);
  assert.ok(printfMatch, "expected buildPhase to write $CARGO_HOME/config.toml from nativeCargoVendor");
  const configScratch = mkdtempSync(join(tmpdir(), "kiki-nix-cargo-config-"));
  fixtures.push(configScratch);
  const bash = process.platform === "win32" ? "C:\\Program Files\\Git\\usr\\bin\\bash.exe" : "bash";
  const configCmd = printfMatch[0].replace("${nativeCargoVendor}", mergedOut.replaceAll("\\", "/"));
  const configRun = spawnSync(bash, ["-euo", "pipefail", "-c", `mkdir -p "$CARGO_HOME"\n${configCmd}`], {
    env: { ...process.env, CARGO_HOME: join(configScratch, "cargo-home").replaceAll("\\", "/") },
    encoding: "utf8",
  });
  assert.equal(configRun.status, 0, configRun.stderr);
  const generatedConfig = readFileSync(join(configScratch, "cargo-home", "config.toml"), "utf8");
  assert.equal(
    generatedConfig,
    `[source.crates-io]\nreplace-with = "vendored-sources"\n\n[source.vendored-sources]\ndirectory = "${mergedOut.replaceAll("\\", "/")}"\n`,
  );

  const checksums = new Map();
  for (const pkgDir of nativePackages) {
    const lock = readFileSync(new URL(`../${pkgDir}/Cargo.lock`, import.meta.url), "utf8");
    const registryPackages = lock.split("[[package]]").filter((entry) => entry.includes("source ="));
    assert.ok(registryPackages.length > 0, pkgDir);
    for (const entry of registryPackages) {
      assert.match(entry, /source = "registry\+https:\/\/github\.com\/rust-lang\/crates\.io-index"/);
      const name = entry.match(/^name = "([^"]+)"/m)?.[1];
      const version = entry.match(/^version = "([^"]+)"/m)?.[1];
      const checksum = entry.match(/^checksum = "([0-9a-f]{64})"/m)?.[1];
      assert.ok(name && version && checksum, `${pkgDir}: missing package metadata`);
      const key = `${name}-${version}`;
      if (checksums.has(key)) {
        assert.equal(checksums.get(key), checksum, `checksum mismatch for ${key}`);
      } else {
        checksums.set(key, checksum);
      }
    }
  }
  assert.doesNotMatch(flake, /cargoHash|allowBuiltinFetchGit|outputHashes/);
});

void test("Node 24 Nix override keeps SQLite bundled with its matching headers", () => {
  const flake = readFileSync(new URL("../flake.nix", import.meta.url), "utf8");
  const overrideStart = flake.indexOf("packaged.overrideAttrs");
  const workspaceStart = flake.indexOf("workspacePaths = [");
  assert.ok(overrideStart >= 0 && workspaceStart > overrideStart);
  const override = flake.slice(overrideStart, workspaceStart);
  assert.match(override, /flag != "--shared-sqlite"/);
  assert.match(override, /hasPrefix "--shared-sqlite-libpath="/);
  assert.match(override, /input != pkgs\.sqlite/);
  assert.match(override, /getDev pkgs\.sqlite/);
  assert.doesNotMatch(override, /--without-sqlite/);
});

void test("Nix source includes the external harness manifest and every bundled adapter asset", async () => {
  const flake = readFileSync(new URL("../flake.nix", import.meta.url), "utf8");
  const sourceStart = flake.indexOf("src = lib.fileset.toSource");
  const sourceEnd = flake.indexOf("pnpmWorkspaces =", sourceStart);
  assert.ok(sourceStart >= 0 && sourceEnd > sourceStart);
  assert.match(flake.slice(sourceStart, sourceEnd), /\.\/scripts\/external-harness\s/);

  const { SOURCE_OWNED_ADAPTER_FILES } = await import("./external-harness/production-manifest.mjs");
  const { collectSourceOwnedAdapterAssets } = await import("../apps/kimi-code/scripts/native/external-harness-assets.mjs");
  const repoRoot = fileURLToPath(new URL("..", import.meta.url));
  for (const name of ["production-manifest.mjs", ...SOURCE_OWNED_ADAPTER_FILES]) {
    assert.ok(statSync(join(repoRoot, "scripts/external-harness", name)).size > 0, name);
  }
  const assets = await collectSourceOwnedAdapterAssets({
    appRoot: join(repoRoot, "apps/kimi-code"),
    repoRoot,
    target: "linux-x64",
  });
  assert.deepEqual(
    assets.runtimeFiles.map((file) => file.key),
    SOURCE_OWNED_ADAPTER_FILES.map((name) => `external-harness/${name}`),
  );
});

void test("Nix build compiles every plugin-sdk export before the GUI bundle", () => {
  const flake = readFileSync(new URL("../flake.nix", import.meta.url), "utf8");
  const buildStart = flake.indexOf("buildPhase = ''");
  const installStart = flake.indexOf("installPhase = ''");
  assert.ok(buildStart >= 0 && installStart > buildStart);
  const buildPhase = flake.slice(buildStart, installStart);
  const sdkBuild = buildPhase.indexOf("pnpm --filter=@kiki/plugin-sdk run build\n");
  const nativeBuild = buildPhase.indexOf("pnpm --filter=@kiki/cli run build:native:sea");
  assert.ok(sdkBuild >= 0 && nativeBuild > sdkBuild);
  assert.equal(buildPhase.indexOf("pnpm --filter=@kiki/plugin-sdk run build"), sdkBuild);
  assert.doesNotMatch(buildPhase, /rollupOptions|plugin-sdk\/dist/);

  const pkg = JSON.parse(
    readFileSync(new URL("../packages/plugin-sdk/package.json", import.meta.url), "utf8"),
  );
  assert.equal(pkg.scripts.build, "tsc -p tsconfig.build.json");
  assert.equal(pkg.scripts.prepare, "pnpm build");
  assert.equal(pkg.scripts.prepack, "pnpm build");

  const tsconfig = JSON.parse(
    readFileSync(new URL("../packages/plugin-sdk/tsconfig.build.json", import.meta.url), "utf8"),
  );
  assert.deepEqual(tsconfig.include, ["src"]);
  assert.equal(tsconfig.compilerOptions.rootDir, "src");
  assert.equal(tsconfig.compilerOptions.outDir, "dist");
  assert.equal(tsconfig.compilerOptions.module, "NodeNext");

  const emitted = [];
  for (const [key, value] of Object.entries(pkg.exports)) {
    assert.equal(typeof value, "object");
    const stem = key === "." ? "index" : key.slice(2);
    assert.equal(value.default, `./dist/${stem}.js`);
    assert.equal(value.types, `./dist/${stem}.d.ts`);
    assert.equal(
      existsSync(new URL(`../packages/plugin-sdk/src/${stem}.ts`, import.meta.url)),
      true,
      stem,
    );
    emitted.push(`${stem}.js`, `${stem}.d.ts`);
  }
  for (const name of ["media.js", "session-import.js", "media-download.js", "index.js"]) {
    assert.ok(emitted.includes(name));
  }

  const outDir = mkdtempSync(join(tmpdir(), "kiki-plugin-sdk-dist-"));
  fixtures.push(outDir);
  const compiled = spawnSync(
    process.execPath,
    [
      fileURLToPath(new URL("../node_modules/typescript/lib/tsc.js", import.meta.url)),
      "-p",
      fileURLToPath(new URL("../packages/plugin-sdk/tsconfig.build.json", import.meta.url)),
      "--outDir",
      outDir,
      "--rootDir",
      fileURLToPath(new URL("../packages/plugin-sdk/src", import.meta.url)),
    ],
    { encoding: "utf8" },
  );
  assert.equal(
    compiled.status,
    0,
    `${compiled.stdout}\n${compiled.stderr}`,
  );
  for (const name of emitted) {
    const file = join(outDir, name);
    assert.equal(existsSync(file), true, name);
    assert.ok(statSync(file).size > 0, name);
  }
  assert.equal(
    existsSync(join(outDir, "media.js")) &&
      readFileSync(join(outDir, "media.js"), "utf8").includes("mediaKindSchema"),
    true,
  );
  assert.equal(
    readFileSync(join(outDir, "session-import.js"), "utf8").includes("sessionSourceDefinitionSchema"),
    true,
  );
});

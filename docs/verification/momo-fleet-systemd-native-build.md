# MoMo Fleet systemd native build

`scripts/build-fleet-systemd-native.mjs` builds the installer, launcher and static diagnostic gate from
the sibling `native/fleet-systemd/` sources. It requires a real Linux arm64
Node process and three explicit arguments. Linux x64, macOS, missing arguments,
duplicate arguments and additional flags are refused.

Use an already installed local C++ compiler and Node 24 or later. The compiler
must be an executable regular file at a canonical, normalized absolute path;
compiler symlinks are refused. The output must be a normalized absolute path
that does not exist, beneath an existing canonical directory. The builder does
not download dependencies, install packages, discover a compiler or populate a
production native slot.

For example, inside an isolated Linux arm64 build fixture with a frozen copy of
the repository at `/work/MoMo-bot` and this already available compiler:

```sh
/usr/local/bin/node /work/MoMo-bot/scripts/build-fleet-systemd-native.mjs \
  --compiler /usr/bin/aarch64-linux-gnu-g++-12 \
  --output /work/fleet-systemd-output-unique \
  --architecture arm64 \
  > /work/fleet-systemd-output-unique.stdout \
  2> /work/fleet-systemd-output-unique.stderr
```

Retain the command, both streams and its exit status. A successful build emits
a final `built` JSON record to stdout. Each compiler invocation is preceded by
a `compile` record with its full argv, working directory, fixed environment,
compiler SHA-256 and byte count, and SHA-256 and byte count for the eight native inputs:
`install.cc`, `launcher.cc`, `diagnostic-gate.cc`, `manager.hh`,
`diagnostic-manager.hh`, `diagnostic-channel.hh`, `diagnostic-gate-owner.hh`, and
`diagnostic-wire.hh`. Compiler stdout and stderr remain on those
same streams. The environment is exactly `PATH` set to the compiler directory,
`LANG=C`, `LC_ALL=C`, and `HOME` and `TMPDIR` set to the new output directory.

All three commands use `-std=c++17 -O2 -Wall -Wextra -Werror`. The installer also
links `-ldl`. The gate is compiled first with `-static -fno-exceptions -fno-rtti`. Each command has a 60-second timeout. The builder hashes every
byte of the eight repository inputs and the explicit compiler, checks their
filesystem identity while reading, and rechecks them before and after compiler
execution. Changed input, compiler failure, unexpected output files or an
invalid ELF header prevents a successful publication. Failed output is retained
for inspection and cannot be reused for a retry.

Success leaves exactly these files in a read-only output directory:

```text
fleet-systemd-install
fleet-systemd-launch
fleet-diagnostic-gate
manifest.json
```

The executables are read-only and executable. Each must be a little-endian
ELF64 AArch64 executable or PIE with a bounded program-header table. The
gate must additionally be ET_EXEC with no PT_INTERP or PT_DYNAMIC segment. The
manifest has exactly `kind`, `version`, `architecture`, `sources`, and
`binaries`, matching `server/fleet-systemd/authority.ts`: kind
`momo.fleet-systemd-install`, version `1`, architecture `arm64`, eight named
source SHA-256 values and three named binary SHA-256 values. Compiler receipts
are outside this four-file directory.

## Isolated checks

Run the dedicated tests with:

```sh
node --test scripts/build-fleet-systemd-native.node-test.mjs
```

The filesystem and compiler tests require Linux arm64 and use disposable copies
of the builder, synthetic source files and an explicit fixture compiler. They
cover a fresh output, the authority manifest shape and digests, fixed argv and
environment, noncanonical paths, compiler symlinks, compiler failure, changed
source/header/compiler bytes, wrong ELF architecture, missing or dynamically linked gates, and extra output files.
Those synthetic outputs do not establish a real native build. On other hosts
only parameter and host-refusal checks run; the Linux cases are skipped.

The contained-startup [build 8 transcript](../../.superpowers/sdd/2026-11-23-momo-fleet-contained-startup/fix1/native-build-8.log) and [native manifest](../../.superpowers/sdd/2026-11-23-momo-fleet-contained-startup/fix1/native-manifest.json) record the eight-input compile and its three artifact hashes. To reuse this evidence, compare the builder, all eight source files, the architecture and exact toolchain, and verify the retained binaries against that manifest. This proves compilation of that snapshot; it does not install or authorize the binaries. Compiler helpers, system headers and libraries are supplied by the fixed image, not individually pinned by this script.

The [earlier two-binary qualification](../../.superpowers/sdd/2026-11-23-momo-fleet-systemd-native-build/independent-review.md) and its raw evidence remain historical; they do not cover the diagnostic gate.

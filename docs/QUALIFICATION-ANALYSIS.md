# Plugin qualification: an analysis

How plugin-qualify compares with the validators plugin developers and host maintainers already use, what it does
that they do not, where it falls short, and what would make it usable by more people. The explanation of the
qualifier itself is [QUALIFICATION.md](QUALIFICATION.md).

Written 2026-12-10 against plugin-qualify `devel` (c733748). Each statement about another tool is limited to what
its own README, documentation or source shows at the commit named; where we could not verify something, we say
so and make no claim.

| tool | read at |
| --- | --- |
| pluginval | Tracktion/pluginval `develop` 286684f720 (2026-10-15): `README.md`, `docs/`, `source/tests/BasicTests.cpp`, `source/tests/ExtremeTests.cpp`, `source/RTCheck.h` |
| clap-validator | free-audio/clap-validator `master` 1ca4c22f32 (2026-12-05): `README.md`, `CHANGELOG.md`, `src/tests/plugin_instance.rs`, `src/tests/plugin_instance/processing.rs` |
| lv2lint | `README.md` of gitlab.com/drobilla/lv2lint (0.2.0, the version Fedora's audinux COPR packages) |
| Carla's discovery | falkTX/Carla `main` 97a9e0740b (2026-03-19): `source/discovery/carla-discovery.cpp` |
| MOD | mod-audio/mod-plugin-builder `master` 8907871794 (2026-12-10): `README.md` ("Validating plugins (experimental)") and the `validate` script |

## What each one does

**pluginval** validates VST, VST3 and AU plugins (its README's list), in a GUI or headless, with a strictness level
from 1 to 10, and runs the validation in a separate process so a crash does not take the validator down. Its tests
include plugin info, state and state restoration, parameters and parameter fuzzing, automation, editor tests,
audio processing at each configured sample rate and block size with checks for NaN, infinity and subnormals in the
output, a larger-than-prepared block size, and "Allocations during process" (level 9), which counts allocations
on the audio thread through an allocator interceptor. At level 5 it also runs Apple's `auval` and Steinberg's VST3
validator on plugins of those formats. An optional real-time check (`RTCheck.h`, built with
`PLUGINVAL_ENABLE_RTCHECK`) wraps the process calls in an rtcheck real-time context, with mutex lock and unlock
explicitly excluded. Exit code 0 or 1, for CI. Reports are a text log.

**clap-validator** validates CLAP plugins. Its test list covers descriptor consistency, features, audio processing
(in-place, out-of-place, double precision, denormals), notes, sample rates from 1 kHz to 768 kHz including
fractional ones (the source creates one instance and processes at each rate in turn), block sizes from 1 to
16384, reset and reactivate, audio port layouts, parameter events and fuzzing (bounds, sample-accurate,
modulation), parameter conversions and defaults, state (invalid input and reproducibility), transport, scanning
(`RTLD_NOW`, scan time) and preset discovery. Tests run in separate processes by default. It has an experimental
fuzzer that prints a seed, and `clap-validator fuzz --reproduce <seed>` replays the sequence that crashed. We
found no test that counts allocations, locks or system calls on the audio thread in its test list.

**lv2lint** checks that an LV2 plugin and its UIs match their metadata and follow best practices, at three bars
(an acceptable plugin has no fails; a good one, no warnings, `-Ewarn`; a perfect one, no notes either,
`-Enote`). Optional checks test plugin URIs online and, with libelf, the shared object's symbol visibility and
link dependencies. It is meant for CI beside `sord_validate`. Its README does not describe running the plugin's
audio callback, so we make no claim about whether it does.

**Carla's discovery** (`carla-discovery`) runs in a process of its own per plugin binary and prints what a host
needs to list the plugin: name, maker, category, audio, MIDI and parameter counts, hints. With its init option,
for LADSPA it instantiates the plugin and runs one 512-frame block; for LV2 it opens the plugin's library twice;
for CLAP the "crash-free plugin test" block is a `TODO`. It flags a LADSPA plugin that does not declare hard
real-time capability. It is discovery, not qualification: it gives no verdict and no figures.

**MOD's plugin builder** offers an experimental `./validate <platform> <plugin-package>`: TTL syntax through
`sord_validate`, then, for x86_64 builds, each plugin listed by `lv2ls` is started once in `carla-bridge-native`
(with `CARLA_BRIDGE_TESTING=native`), optionally under valgrind (`VALGRIND=1`, `--leak-check=full`). We could not
find public documentation of other checks MOD runs before publishing a plugin, so we make no claim about them.

## Side by side

"Yes" means the tool's own docs or source show it; "no" means they show it is absent or we could not find it;
"partly" is explained in the text above. plugin-qualify's column is checked against its code in QUALIFICATION.md.

| | plugin-qualify | pluginval | clap-validator | lv2lint | Carla discovery | MOD validate |
| --- | --- | --- | --- | --- | --- | --- |
| formats | LV2, CLAP | VST, VST3, AU | CLAP | LV2 | LADSPA, DSSI, LV2, VST2, VST3, AU, CLAP, JSFX, SF2 | LV2 |
| runs the plugin's audio callback | yes, at every cell | yes | yes | not described | LADSPA only, one block | starts it once in a bridge (what that exercises is not documented) |
| process isolation per run | yes, whole process tree killed | yes | yes | not described | yes | one process per plugin |
| metadata / spec conformance | partly (descriptor schema, duplicate symbols, features) | partly (runs auval and the VST3 validator) | yes, broad | yes, its purpose | no | TTL syntax |
| parameters swept or fuzzed during processing | yes, every parameter across its range | yes (fuzz, level-gated) | yes (fuzz) | no | no | no |
| instruments played | yes, a fixed pattern plus held notes | a random note | random notes | no | no | no |
| allocations on the audio thread counted | yes | yes (level 9) | not found | no | no | no |
| locks and system calls on the audio thread counted | yes, with a backtrace per event | rtcheck option, mutexes excluded | not found | no | no | no |
| callee-saved register check | yes (LV2) | no | no | no | no | no |
| NaN / infinity in output | yes | yes, and subnormals | yes, and subnormals | no | no | no |
| state save and restore | **no** | yes | yes | no | no | no |
| reactivation at another rate, one instance | **not on devel** (PR 2 on the dev fork) | the source shows release/prepare across rates | yes | n/a | no | no |
| latency: declared against measured | yes, per cell | logs the declared figure | not found | no | no | no |
| CPU cost per rate and block size | yes, median and P95 | no | no | no | no | no |
| memory footprint, per instance | yes | no | no | no | no | under valgrind, leaks only |
| run under other real hosts (jalv, mod-host) | yes | no | no | no | no | carla-bridge only |
| a verdict per host, from a host description | yes | no, pass or fail | no, pass or fail | no, pass/warn/note | no | no |
| results bound to the binary's hash | yes (SHA-256 of every file loaded) | no | no | no | no | no |
| stored, shared records | yes (the store, a records package) | log file | text or JSON output | text output | cache | no |
| a reproducer | two commands (probe, then judge) | log; debug build | `fuzz --reproduce <seed>` | rerun | rerun | rerun |
| platforms | Linux (Fedora 45, Debian trixie, Raspberry Pi OS) | macOS, Windows, Linux | macOS builds offered; Windows named in its changelog | not checked | not checked | runtime part for x86_64 builds |

## What is unique to ours

1. **It measures, then judges, and keeps the two apart.** The probe output holds facts and no verdict; the verdict
   is a separate step against a host profile. Another host can judge the same measurement by its own rules
   (`--host-profile ./my-host.json`) without measuring again. None of the tools above has this split.
2. **Real-time safety is counted, not inferred, with the caller named.** Allocations, locks and blocking system
   calls inside the audio callback, under a full parameter sweep and a note sweep, each event traced to the
   library that made it (samplv1's 1533 locks traced to Qt's `QWaitCondition::wakeAll`). The audio thread is
   counted apart from the plugin's own threads.
3. **Cost and memory are figures, per sample rate and block size**, with the machine's profile (governor, idle
   states, pinning) recorded, so a figure from a laptop is never mistaken for one from a Pi.
4. **A verdict is a placement.** `suitable`, `conditional`, `unsuitable` become `in-process`, `isolated`,
   `refused` for plugin-hostd, so a plugin with a caution still runs, alone, instead of being dropped.
5. **Records name their bytes and their version.** Every record carries the SHA-256 of every file the host loads and
   the version the plugin states. A rebuilt plugin of the same version keeps its older record; a new version is
   unqualified until it is measured, alone. A change of our host ages no record: the plugin is qualified, not the host.
6. **It runs the plugin under other real hosts** (jalv, mod-host, our own isolated host) and can compare hosts on
   the same plugin with the same checks (`plugin-qualify compare`).
7. **It covers a whole machine and keeps covering it.** `plugin-qualify-sync` qualifies every installed plugin and
   again whenever one changes; a records package ships reference records for machines that have not measured.
8. **It finds defects other tools pass.** The callee-saved register guard found LSP's limiters corrupting d15 on a
   Raspberry Pi 5; the per-spec reactivation found LSP 1.2.26's crash at 192000 to 44100, which the instance-per-rate
   prober had passed 12 times out of 12.

## Limits and gaps (honest)

1. **A crash names its end, not yet the call it came in on.** Ruled 2026-12-10 that a crash is `unsuitable`, with
   its step; the judge (`src/probe-judge.ts`, `src/probe-crash.ts`) rates a crashed run `unsuitable` with the step
   and signal of the child's end and the first cell that crashed. The step the prober names before it dies (a
   reactivation from one rate to another) and the reproducer line wait for lane/crash-is-unsuitable (!5).
2. **Records do not yet carry everything needed to verify them.** Ruled 2026-12-10: step and parameters,
   backtrace, package build, host and probe versions, OS, architecture and backend, a one-line reproducer and the
   log, with the store refusing a record without them. Today: step and signal, tool versions, machine class and
   package; no backtrace field, no backend, no reproducer line; logs only beside `--out`.
3. **No state save and restore check.** pluginval and clap-validator both have one. A plugin that loses its state
   on reload passes qualification.
4. **Reactivation at another rate is not tested on devel.** The per-spec prober is an open PR; until it merges, a
   plugin that crashes when the desk changes rate can pass.
5. **The interposer sees only what passes through the C library's symbols**: `malloc` and friends,
   `pthread_mutex_lock` and `trylock`, `open`, `read`, `write`, `nanosleep`. It does not see `mmap`, condition
   variables, semaphores, raw `futex` or `syscall`, or calls inlined or statically linked into the plugin. A clean
   count is strong evidence, not proof.
6. **No soak on the per-machine pass, and no soak at all for CLAP.** The sync's records say
   `hosting.stability.unsoaked`; the 3-hour soak is a scheduled LV2 pass.
7. **Samplers are measured empty** (plugin-qualification#253): memory figures of samplers and sound-font players do not
   reflect a real library.
8. **Two formats, one operating system.** LV2 and CLAP on Linux. No VST3 (which Ardour and Carla host on Linux),
   no macOS or Windows.
9. **It is heavy to install and slow to run.** It needs plugin-hostd, omx-clap-host, lilv, Python, Node.js and,
   for comparisons, JACK, mod-host and jalv. The full grid takes about 65 hours for 1823 records on a Raspberry Pi 5
   (`--grid-hosts`, about 30 hours). The npm package alone has no probers.
10. **The words are ours.** Verdict reasons are codes from our contracts (`hosting.*`, `probe.*`); a reader outside
    the project needs the catalogs to read them. The user's bar (`qualified-only`, `warn-on-crashes`, `load-all`)
    is declared but not yet read by plugin-hostd or the console.

## What would make it usable by more people

- **One small CLI that needs nothing else.** A `plugin-qualify check <plugin>` that runs one plugin at one cell
  with the native prober and the interposer, prints a human report and exits 0/1/2, with no Node.js, no store and
  no plugin-hostd. The recut's C engine (`libplugin-qualification`) is the natural home. **Not built.**
- **Packages where plugin developers are.** Today: Fedora 45 and Debian trixie from our channel. Wanted: Arch,
  Ubuntu LTS, a static or AppImage build for CI images, and a container image published to a public registry
  (the `Containerfile` exists, the published image does not).
- **CI integration.** A ready GitHub Actions / Forgejo / GitLab job that builds a plugin and runs the check, failing
  on `unsuitable` and annotating the reasons, as pluginval documents for its CI use. **Not built.**
- **The reproducer in every record** (ruled, not built): one copy-paste command per failure, as clap-validator's
  `--reproduce <seed>`, so a developer can confirm a finding in one line.
- **A public results site.** A page per plugin and version: verdict per host, the deciding reason in words, the
  figures per cell, the reproducer, and the date and machine. The records already exist
  (plugin-qualification-db-base); openmixer.org's plugin pages read some of them. Wanted: searchable by plugin,
  vendor and package version, with a feed developers can watch.
- **Plain-language reasons.** Every reason code rendered as a sentence beside its figures, in the report and on
  the site (the catalogs exist for the codes; the report does not use them everywhere).
- **State round trip, VST3, and the interposer's blind spots**, from the gaps above, so that "suitable" means at
  least what pluginval and clap-validator mean, plus our real-time and cost figures.
- **Upstream reporting.** A finding filed upstream with its record and reproducer (as lsp-plugins#688 was), and the
  record updated when the fix ships, so the site shows "fixed in 1.2.37".

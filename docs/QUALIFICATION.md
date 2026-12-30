# Plugin qualification, explained

This page is for three kinds of reader:

- **plugin users**, who want to know why a plugin is offered, offered with a warning, or refused;
- **plugin developers**, who want to know what was found in their plugin and how to see it for themselves;
- **maintainers of other hosts** (Zynthian, MOD, Ardour, Carla and others), who want to know whether the
  measurements are useful to them and how to get them.

It explains what the qualifier checks, how each check works, what the verdicts mean, how to read a record, and
how to reproduce any verdict on your own machine. The full reference for every option is
[the guide](overview.md). How this compares with other validators, and what is still missing, is in
[the analysis](QUALIFICATION-ANALYSIS.md).

Everything here describes the code of plugin-qualify's `devel` branch as of 2026-12-10, with plugin-hostd 0.24
as the probe runner. Where something has been decided but is not built yet, the text says **not built yet**.

## The short version

A plugin is a piece of somebody else's code running inside the audio thread. If it allocates memory, takes a
lock, writes a log line or crashes while the audio is running, every channel drops out, not just the one it sits
on. The qualifier answers one question before that can happen: **can this exact plugin binary be hosted in a
real-time engine, and at what cost?**

It does so by **running the plugin**, not by reading what the plugin says about itself:

1. It loads the plugin in a separate, limited process, so that a crash or a hang takes only that process down.
2. It drives the plugin the way a mixer does: audio in, every parameter moved across its range, notes played
   if it is an instrument, at several sample rates and block sizes.
3. It watches what the plugin does inside its audio callback: allocations, locks and blocking system calls are
   counted, by an interposer loaded into the process.
4. It measures latency (declared and actual), CPU cost per sample and memory.
5. It writes everything down in a **record**, bound to the SHA-256 of the files it measured, and gives a
   **verdict** for each host it was asked about.

The verdict is one of four words: `suitable`, `conditional`, `unknown` or `unsuitable`. A host turns it into a
placement: share a process with other plugins, run alone in a process of its own, or do not load.

## The pieces

| piece | what it is | where it lives |
| --- | --- | --- |
| `plugin-qualify` | the command you run: finds plugins, drives the runs, judges them, writes records | this repository (`bin/plugin-qualify.mjs`, `src/`) |
| `plugin-qualify-sync` | keeps a record for every plugin installed on a machine, and measures again when a plugin's version is new or not known | this repository |
| `plugin-hostd-probe` | the **runner**: starts a prober in its own process group under limits (wall clock, CPU time, memory, tasks, files), real-time priority and locked memory, and writes the **probe output**, the facts of the run with no verdict in it | plugin-hostd (`man plugin-hostd-probe`) |
| `clap-qualify` | the **CLAP prober**: loads a `.clap` and runs each plugin in it headless | `native/clap-qualify.c` |
| `lv2_measure` | the **LV2 measurer**: loads an LV2 plugin through lilv and runs it | `native/lv2-measure.c` |
| `rt_interpose.so` | the **interposer**: counts allocations, locks and system calls inside the audio callback | `native/rt-interpose.c` |
| the judge | turns a probe output into verdicts, one per host profile | `src/probe-judge.ts`, `src/hosting-suitability.ts`, `src/rating.ts` |
| the qualification store | the SQLite database the records live in; plugin-hostd reads its verdicts from there | plugin-qualification-db (`plugin-qualification-db-write` writes it) |
| plugin-db | the pin digests (which bytes were measured) and the one reader every surface asks what a plugin's state is | plugin-db |

The measuring and judging engine is being moved into a library at plugin-hostd's level, so that plugin-hostd can
qualify a new plugin itself on first use and `plugin-qualify` becomes a thin loop over the installed plugins (the
qualification recut, ruled 2026-12-03). **Not built yet**: today the engine is this repository's TypeScript and
native tools, driven through plugin-hostd's runner.

## What it checks, step by step

A **cell** is one sample rate and one block size (quantum). The default grid is 16 cells: 44100, 48000, 96000
and 192000 Hz by 128, 256, 512 and 1024 frames. `--grid-hosts` measures only the cells the hosts being judged
actually run at, which is faster. A cell is never silently skipped: a cell whose run failed carries the run's
outcome in place of figures.

The runner records each **step** it reached and how it ended. The step words are fixed by plugin-hostd's probe
output schema: `hash`, `scan`, `instantiate`, `lifecycle`, `latency`, `cost`, `rt-safety`, `note-sweep`,
`soak`.

### 1. Load and scan

The plugin's files are hashed first (the `hash` step), then the plugin is scanned: for a CLAP, `clap-qualify
--json` (or `omx-clap-scan`) reads the factory and each descriptor; for an LV2, lilv reads the bundle. The scan
also writes a **descriptor**: what the plugin says about itself (ports, controls, latency port), checked against
omx-contract's descriptor schema. A descriptor holds no verdict. When a sync cannot write one, it says why and
counts it, and the next run writes it without measuring the plugin again.

**Why it matters.** A plugin whose metadata is wrong (two ports with one symbol, a binary that cannot be read)
cannot be addressed reliably by any host. Example: EQ10Q's `eq*qs` plugins name two output meters
`out_2_vu_ctl`; the scan refuses to describe them (`qualify.descriptor.duplicate-symbol`) rather than guess.

### 2. Instantiate, activate, process

The prober creates the plugin, activates it at the cell's rate and block size, and calls its audio callback
(`process()` for CLAP, `run()` for LV2) with audio on every input. The host it offers is a real one: for CLAP,
exactly the host extensions omx-clap's own host object offers and nothing more, so a plugin that needs more
fails here and not on stage; for LV2, the same feature list omx-clap's LV2 host builds (URID map, options, block
length bounds, a real worker, log, and so on; `lv2_measure --help` lists them).

**Why it matters.** A plugin that cannot instantiate headless, or that needs a host feature the host does not
give, will fail on every machine running that host. For CLAP, a `process()` that returns `CLAP_PROCESS_ERROR` is
`unsuitable` (`hosting.clap.process-error`); a plugin that cannot be run headless is `unsuitable`
(`hosting.clap.headless-failed`); an LV2 plugin that requires a feature the host does not provide is
`unsuitable` for that host (`hosting.features.missing`). Output that contains NaN or infinity is recorded
(`non-finite-output`).

### 3. Lifecycles

An LV2 plugin is instantiated and destroyed 30 times per cell (the `lifecycle` step). A CLAP plugin has no
repeated cycles: the runner records the prober's whole run as its `lifecycle` step, and on devel the prober makes
a fresh instance at each rate (see step 10).

**Why it matters.** A console creates and removes plugins all evening. A plugin that leaks or crashes on its
tenth teardown is found here, not during the show.

### 4. Parameter sweeps

While audio plays, **every parameter is swept across its declared range** through events (CLAP) or control
ports and `patch:Set` messages (LV2). The real-time count (step 6) and the cost (step 8) are both taken under
this sweep.

**Why it matters.** A compressor that allocates when its ratio crosses a threshold is clean at rest and
dangerous in use. A measurement taken without the sweep describes a plugin nobody touches; the LV2 measurer
reports an unswept count as unmeasured, never as clean.

### 5. Instruments are played

A plugin with a note input is also played, at every rate, under a count of its own (the `note-sweep` step): a
chord, the pitch bent and a controller moved within a block, pressure, the chord released, a burst of 32 note-ons
in one block and their note-offs, then all notes off, in the dialect its note input reads (CLAP's own, else
MIDI). For cost, an instrument holds notes down for the whole run: as many as the voice capacity it declares
(CLAP `voice-info`), else a count the caller gives (`--probe-notes`); an LV2 instrument holds 16 by default and is
also timed at 1, 8, 16, 32, 48 and 64 notes (the cost curve). An instrument gets one second of silence after
activation before its first note, because some build their sound on a thread of their own and ignore an earlier
note.

**Why it matters.** A synth is silent and cheap until a voice plays; what a note-on does inside the audio
callback is only seen by playing it. An allocation, lock or system call while it plays makes it `conditional`
(`hosting.rt-safety.violations-under-notes`); an instrument that could not be played under the interposer is
`unknown` (`hosting.rt-safety.notes-unmeasured`).

A sampler or drum machine with nothing loaded is silent by design. When an LV2 instrument declares a content
parameter (a `patch:writable` parameter whose range is `atom:Path`, as samplv1 and drumkv1 do), the isolated-host
run first gives it a short sample through that parameter. A sampler is not measured with
a real library loaded, so its memory figure is not that of a real one: Sfizz's record holds its default sine, 9.5 MB,
where a real SFZ takes 175 to 210 MB.

### 6. Real-time safety

This is the centre of the qualifier. The interposer (`rt_interpose.so`, preloaded into the measured process)
replaces these C library functions with counting versions:

- memory: `malloc`, `calloc`, `realloc`, `free`, `posix_memalign`, `aligned_alloc`;
- locks: `pthread_mutex_lock`, `pthread_mutex_trylock` (a try-lock never waits, so it is counted and reported
  but does not fail);
- blocking or filesystem system calls: `open`, `read`, `write`, `nanosleep`.

The counters are armed only around each call of the plugin's audio callback, so the host's own setup work is
never counted against the plugin. The first warm-up blocks are discarded, so a lazy table built on the first
block is not read as a per-block allocation. Each counted event keeps a short backtrace, so the record can say
which library made the call.

Only the audio thread decides. A call made by another thread while the callback runs (a plugin's own worker
thread) is counted apart, as `otherThreads`, and shown, never judged. A plugin that is clean but started threads
of its own (`ownThreads`, read from `/proc/self/task` before and after) is `conditional` under
`hosting.rt-safety.own-threads`: it may share a worker with others, but it is not run in the console's own
process. A CLAP plugin that calls a main-thread-only host function from inside `process()` is a thread violation
(`hosting.clap.thread-violation`, `conditional`).

For LV2, every call into the plugin also goes through a guard that checks the callee-saved registers. A plugin
that returns with one changed breaks the calling convention; on a Raspberry Pi 5 the LSP limiters' `run()` left
register d15 changed, which held the measurer's own sample rate. Such a plugin runs only in a worker of its own
(`hosting.stability.callee-saved-clobbered`, `conditional`).

**Real example.** samplv1 0.2 on a Raspberry Pi 5 (the record in `fixtures/records-rpi5/`): no allocations, no
system calls, but **1533 mutex locks** inside `run()` over 512 swept blocks, each traced to
`libQt6Core.so.6 QWaitCondition::wakeAll`. The verdict is `conditional`, `hosting.rt-safety.violations-in-run`:
it may run, but alone, in a process where a lock that waits costs one plugin an xrun and not the whole desk.

**Why it matters.** On a real-time thread, a `malloc` can take the allocator's lock or fault in a page, and a
mutex can wait on a thread of lower priority. Either is the audio of every channel dropping out. The count comes
from what the plugin actually did, including its libraries (Qt, JUCE, glibc), not from its source or its
documentation.

### 7. Latency

At each cell the prober reads the latency the plugin **declares** (CLAP `latency`, the LV2 latency port) and
**measures** the latency it actually has: where an impulse sent at frame 0 lands in the output (the first frame
at or above 1/1000 of the response's own peak), or for an instrument, where a struck note first sounds. A plugin
with no latency port is measured, never assumed to be 0. Across rates, the latency is classified as a fixed
number of frames, a fixed time, zero, or nonconforming. Each cell's record carries the figure in milliseconds
against a declared line of 5 ms (`src/judgement-line.ts`); over the line is information, not a refusal.

**Why it matters.** A host that compensates latency trusts the declared figure. A plugin that declares 0 and
delays by 64 frames puts its channel out of phase with every other channel. A figure that could not be taken is
named (`hosting.latency.unmeasured`, with the reason, e.g. `silent-output`), never filled in.

### 8. CPU cost

At each cell, every audio callback of a run of 512 blocks (after 64 warm-up blocks, the probe protocol's
numbers, `/usr/share/plugin-hostd/probe-protocol.json`) is timed with every parameter still at its default while noise plays
into every audio input:
it is what the plugin costs in steady play, never what it does when a control moves, which the sweep above
counts; an instrument holds its notes instead. Noise rather than a tone, because a tone excites a
narrow band: AmpVTS's rate-dependent failure showed under noise and hid under a 1 kHz sine. The figure is nanoseconds per sample: the median and the 95th
percentile, from which the share of one core a block takes is derived. Each host profile has a budget, for
example 5 % of a core at 96000/256 for the console's own process and 25 % at 48000/256 for a jalv-style
process per plugin. Cost is **reported beside the verdict, read at the host's own rate and block size**, and does
not change the real-time verdict (`hosting.cost.above-ceiling`, `hosting.cost.spiky-tail`); a cell the grid does
not hold reads `hosting.cost.unmeasured-at-rate-and-quantum`.

The probe output also records whether the machine met the protocol's profile (performance governor, no deep
idle states, pinned to a core); a figure from a machine that did not is marked as not a reference figure
(`meetsProtocol: false`).

**Why it matters.** A plugin that is safe but takes 40 % of a core at 64 frames cannot run ten times on a small
board. The figure is per cell because cost does not scale linearly with block size.

### 9. Memory

Each cell records how far the resident memory of a fresh process grew: after instantiate, after activate, at
rest after processing, with notes held, and what a second instance added. From these the record derives what the
first instance costs and what each further one costs. A host with a memory budget compares them
(`hosting.memory.above-ceiling` is `unsuitable` there; a missing figure is `hosting.memory.unmeasured`, `unknown`,
never read as fitting). The Raspberry Pi budgets are provisional and say so
(`hosting.memory.within-provisional-ceiling`, `conditional`).

Every run is also bounded in memory, by default half of the machine's RAM (`--memory-limit`). A run that
outgrows it ends as `probe.oom` (or `probe.memory-limit` under a cgroup); its cells carry the bound it ran under
and the plugin's record is still written.

**Why it matters.** A sampler that loads a 2 GB library can take all the memory of a 4 GB board, and then the
kernel kills something, maybe the console.

### 10. Reactivation at another rate

A CLAP host may deactivate a plugin and activate it again at a different sample rate; the CLAP specification
allows it, and a desk that changes rate does it.

`clap-qualify` takes **one instance through every rate**, a rate change being deactivate then activate. A crash there
ends the run with its signal, and the plugin is unsuitable (`probe.crashed`).

**Real example.** LSP plugins 1.2.26 (`sc_mb_dyna_processor_stereo`, x86_64, block 512): under this prober
it dies with `SIGSEGV` 3 runs out of 3 when reactivated from 192000 to 44100 and from 96000 to 48000; an
earlier prober, which made a new instance per rate, passed it 12 out of 12 and hid the crash. LSP 1.2.37 passes 12 out of 12 under both
(lsp-plugins/lsp-plugins#688).

LV2 has no such step: an LV2 plugin receives its sample rate when it is instantiated, so a rate change is always a
new instance.

### 11. Running alone and running grouped

A plugin the real-time step finds unsafe, or one that crashed or hung in the probe, also takes the **isolated
step**: on a private JACK server at the host's rate and block size, under a plugin-hostd of its own, it is added
alone, the worker list must show it alone, and a sine plays through it for a window. Only a plugin that was added,
stayed alive and gave finite output is placed `isolated`. One that is silent as installed (a sampler with no
sample, a convolver with no response) is placed too, and its step says `isolated.silent-output`. A
plugin that crashed or hung in the probe has to be heard: while a plugin hangs, its worker is alive and silent. A plugin refused
by an earlier pass is run all the same: the step replaces that verdict, it does not repeat it. The measured rating is another matter: a plugin rated
unsuitable (it crashed, or it is over budget) stays refused whatever the step saw. An LV2 instrument is played a held note
there; silence at or under −120 dBFS reads `unknown` (`omx-clap-host.silent-under-note`).

A CLAP plugin that offers the CLAP thread pool also takes the **pool step**: its pool tasks are counted under the
interposer, then it runs in a worker with the pool on and with it off, and the pool is granted only when the
tasks were clean, the output finite and not silent, there were no more xruns, and the DSP load really fell.

With `--host-profile mod-host` or `jalv`, the plugin is also run under that host (one admission per plugin). A
refusal, a crash or an unknown port type there makes it `unsuitable` **for that host**, with the host's own code
(`mod-host.resp-102`, `mod-host.signal-SIGABRT`, `jalv.unknown-port-type`).

### 12. Crash isolation

The runner never loads plugin code itself. It forks the prober into its own process group under limits applied
before `exec`, and when the deadline passes, on a cancel or when the child is done, it kills the **whole process
tree**, including a process the plugin started and orphaned. A plugin that crashes is a dead child, recorded with
the step it was in and the signal (`SIGSEGV`, `SIGABRT`, ...); the qualifier and every other plugin carry on.

### 13. Soak

A soak runs one instance continuously, with its controls swept slowly, and checks every one-second window for
finite output, a level that has not decayed, and memory that has not grown (past 10 MB per minute of audio over
the second half, provisional, it fails as a leak). The stability rules ask for a 3-hour soak and 1000 lifecycles
before stability reads as soaked. The per-machine qualification (`plugin-qualify-sync`) takes **no soak**, and
its record says so: `notMeasured` holds `hosting.stability.unsoaked`. A soak is a scheduled LV2 pass (`lv2_measure`
with `OMX_SOAK_SECONDS`); the CLAP prober has no continuous render yet (**not built yet**).

### Not checked

- **State save and restore.** The qualifier does not save a plugin's state and load it back. plugin-hostd's own
  tests round-trip presets and descriptors, but no qualification record says whether a plugin's state survives.
  **Not built yet.**
- **Graphical interfaces.** Everything runs headless. A plugin's UI is not opened.
- **Sound.** The qualifier checks that output is finite and not silent; it does not judge what the plugin sounds
  like.

## The verdicts

| verdict | meaning | what a host does with it |
| --- | --- | --- |
| `suitable` | every dimension was measured and passed | may run in a shared process with other plugins (plugin-hostd pin `in-process`) |
| `conditional` | it works, with a named caution: an allocation, lock or system call in the audio callback, threads of its own, a provisional memory budget, a latency that moves with a control | runs isolated, in a worker of its own (`isolated`), unless every caution is one that may share a worker (own threads) |
| `unknown` | something could not be measured | not qualified: no verdict word in the pin, and plugin-hostd treats it as never qualified |
| `unsuitable` | a measured failure: a feature the host does not give, a `CLAP_PROCESS_ERROR`, a crash attributed to the plugin, a host that refused or crashed on it, memory above the host's budget | refused (`refused`; plugin-hostd answers `-516` to its `add`) |

The worst dimension decides. Each verdict carries the **deciding** reason code and every reason with its
figures, so "why" always has an answer on a row, not in a log.

### Crashes

The owner ruled on 2026-12-10: **a plugin that crashes during qualification is `unsuitable`, recorded with the
step that crashed** (for example reactivation from 192000 to 44100), the signal and a way to reproduce it. It is
never `unknown`; `unknown` is only for runs that could not be measured at all (the environment, a timeout before
any step).

**Built: the verdict.** The judge (`judgeProbeOutput` in `src/probe-judge.ts`, the crash read by
`src/probe-crash.ts`) rates a run that ended `probe.crashed` `unsuitable`, measured, deciding `probe.crashed`, its
reason in the stability dimension naming the step and the signal of the child's end and the first cell that
crashed; the pin is `refused`, the sync's outcome `crashed`, and the exit code 1 (measured, not qualified). Not
built yet: the step the prober names before it dies and the reproducer line (lane/crash-is-unsuitable, !5). What
exists besides:

- the record keeps the step, the rate and block size and the signal of every child that did not end well
  (`probe.ends`), and the prober's stderr beside the record when `--out` is given;
- a quick check (plugin-hostd's first-use request) that ended `probe.crashed`, `probe.memory-limit` or
  `probe.timeout` is stored as a **no-figures** record, and plugin-hostd refuses those exact files (`-516`)
  until a later run takes figures;
- the older measurement path, which attributes a crash to the plugin's own binary from a sanitizer report, rates
  it `unsuitable` (`hosting.stability.crashed-attributed-plugin`).

### Tiers, placements and the user's bar

The console reads two tiers from each record: **in-process** (the verdict for the console's own process) and
**isolated** (the verdict for omx-clap-host, alone or under plugin-hostd). A plugin is offered on a tier when it
qualified there, and a `conditional` plugin is offered on the isolated tier and runs alone.

A refusal is advice, not a wall. Under plugin-hostd's default `pin_mode first-use`, `pin_accept <uri>` loads a
refused plugin anyway, alone in a worker of its own, and the choice is kept for those exact files. `pin_mode
strict` runs only what qualified; `require_pins 0` checks nothing.

The person's bar for what may load is three words declared in plugin-db: `qualified-only`, `warn-on-crashes`
(offer everything that is not refused, and ask only after a crash) and `load-all` (offer everything, refusals
included, with the way back). **Not built yet**: the words and their sentences exist in plugin-db; plugin-hostd and
the console do not read them yet (checked 2026-12-10).

## Reading a record

A record is JSON, schema `plugin-qualify.qualification-record/1`, one per plugin binary and offer. Abridged, from
`fixtures/records-rpi5/http___samplv1.sourceforge.net_lv2@0.2-c9cd8fb3102f.default.qualification.json`:

```json
{
  "schema": "plugin-qualify.qualification-record/1",
  "plugin": { "format": "lv2", "id": "http://samplv1.sourceforge.net/lv2" },
  "testedVersion": "0.2",
  "binary": { "path": "samplv1.so", "sha256": "c9cd8fb3…", "files": [ { "path": "manifest.ttl", "sha256": "ad06…" } ] },
  "package": null,
  "verdicts": [
    { "host": "openmixer-console", "measured": true, "rating": "unknown", "qualified": false,
      "hosting": "isolated", "arm": "declaration", "deciding": "hosting.memory.unmeasured",
      "reasons": [ { "dimension": "rtSafety", "rating": "conditional",
                     "code": "hosting.rt-safety.violations-in-run",
                     "params": { "allocations": 0, "syscalls": 0, "locks": 1533 } } ] }
  ],
  "tiers": { "offeredOn": [], "dimmed": "openmixer-console: hosting.memory.unmeasured; omx-clap-host: omx-clap-host.silent-under-note" },
  "measurements": { "grid": [ {
    "rate": 48000, "quantum": 256, "outcome": "probe.ok",
    "latency": { "declaredFrames": 0, "measuredFrames": 0 },
    "cost": { "median": 200.086, "percentile": { "p": 95, "value": 320.746 }, "blocks": 512, "warmupBlocks": 64 },
    "rtSafety": { "interposer": true, "swept": true, "allocations": 0, "locks": 1533, "syscalls": 0,
                  "events": ["mutex_lock libQt6Core.so.6 _ZN14QWaitCondition7wakeAllEv"] },
    "memory": { "firstInstanceKb": 22576, "perInstanceKb": 960 } } ] },
  "notMeasured": [ { "dimension": "stability", "code": "hosting.stability.unsoaked" } ],
  "tool": { "runner": "plugin-hostd-probe 0.19.1", "child": "lv2_measure", "interposer": "rt_interpose.so" },
  "measuredAt": "2026-11-08T23:26:59+00:00",
  "probe": { "file": "…default.probe.json", "sha256": "b0cf0069…", "outcome": "probe.ok", "complete": true,
             "machineClass": { "arch": "aarch64", "family": "arm", "coreBand": "3-4", "clockBand": "1.5-2.5GHz" },
             "meetsProtocol": false, "load": { "loadavg1": 0.47, "cores": 4 } }
}
```

Read it top to bottom:

- **What was measured**: `plugin`, `testedVersion`, and `binary` with the SHA-256 of every file the host loads.
  The files say which build was measured. A rebuilt plugin of the same version keeps this record; a new version is
  measured alone ([overview](overview.md), "The same version, rebuilt"). `testedVersion` is the version the plugin
  states, to the letter: a CLAP plugin's `version` in its descriptor, an LV2 plugin's `minorVersion.microVersion`. A
  plugin that states none has no `testedVersion`: it is not known, and nothing is guessed. `plugin-qualify` and `judge` read a CLAP plugin's from the installed file, and only
  while it holds the bytes that were measured. `package` names the distribution package that owned the binary (null when none did).
- **The verdicts**: one per host profile, with `rating`, `deciding` and every `reasons` entry with its
  `dimension`, `code` and figures (`params`). `arm` says whether the verdict follows a run under that host
  (`run`) or what the host's declaration makes of the probe output (`declaration`).
- **The tiers**: where the console offers it (`offeredOn`) and, when nowhere, why (`dimmed`). Here samplv1
  is offered nowhere: its memory was not measured at the console's own cell, and it stayed silent under a note
  with nothing loaded.
- **The figures**: `measurements.grid`, one entry per cell, with how the cell's run ended (`outcome`),
  latency, cost in nanoseconds per sample, the real-time counts with the traced events, and memory. A figure the
  run could not take is listed in `measurements.unmeasured` with the reason.
- **What was not measured**: `notMeasured`, here the soak.
- **Who measured, on what**: `tool` (runner, child, interposer and their versions), `measuredAt`, and `probe`:
  the probe output it judged (file name and SHA-256), the machine class, whether the machine met the protocol's
  profile, the load when it started, and `ends`, the step, signal or exit status of every child that did not end
  well.
- **What rules**: `rules` and `latencyLineMs` name the judgement rules and the latency line (absent on records
  older than those fields, as in this one).

The verdicts in the store are read by plugin-hostd through plugin-qualification-db: `in-process`, `isolated`,
`refused`, or nothing. The same data is shipped as a package of reference records
(`plugin-qualification-db-base`), so a machine that has not measured a plugin can still start from the reference.

**Not built yet** (ruled 2026-12-10): every record must also carry the step and parameters of any failure, the
backtrace, the plugin package's build, the host and probe versions, the OS, architecture and audio backend, a
**one-line reproducer**, and its log; the store will refuse a record without them. Today the record has the
step and signal, the tool versions, the machine class and the package, but no backtrace field, no backend, no
reproducer line, and the logs only beside a record written with `--out`.

## Reproducing a verdict yourself

Every verdict can be reproduced with two commands: run the probe, then judge its output. You need
`plugin-hostd` (it installs `plugin-hostd-probe`) and `plugin-qualify` (it installs `clap-qualify`,
`lv2_measure` and the interposer).

**1. Run the probe** at the cells the record names (`measurements.grid[].rate` and `quantum`):

```sh
# a CLAP plugin: the .clap file and the plugin's id
plugin-hostd-probe run --rates 48000,96000 --quantum 256 \
    --out plate.probe.json /usr/lib/clap/example-plate.clap org.example.plate

# an LV2 plugin, by URI
plugin-hostd-probe run --rates 48000 --quantum 256 \
    --out samplv1.probe.json lv2:http://samplv1.sourceforge.net/lv2
```

When nothing plays on the machine, add `--quiet-machine`: the plugin is then measured at real-time priority where the
machine allows it. Without that word the runner keeps it below the audio threads. `plugin-qualify` and
`plugin-qualify-sync` take the same word for their runs.

The probe output says which steps ran, how each ended (with the signal for a crash), what the runner granted
(real-time priority, locked memory, limits) and every figure. It contains no verdict.

**2. Judge it** against the host you care about:

```sh
plugin-qualify judge --host-profile omx-clap-host --host-class x86-64 plate.probe.json
```

`judge` prints the verdict and the deciding reason (`--format json` prints the records) and puts the record in
your user layer of the store. The same probe output judged by the same rules gives the same verdict: the judge
reads only the document. One difference to know: a verdict whose `arm` is `run` (a run under mod-host, jalv or
the isolated host) came from that run too, which `judge` does not repeat; `plugin-qualify <plugin>
--host-profile <host>` does the whole pass, runs included.

**A crash on reactivation**, as in the LSP 1.2.26 case, is reproduced by naming the two rates in the order that
crashed, once the per-spec prober is in your `clap-qualify` (**not built yet** on devel):

```sh
plugin-hostd-probe run --rates 192000,44100 --quantum 512 --out lsp.probe.json \
    /usr/lib/clap/lsp-plugins.clap <plugin id>
```

**To see the real-time events yourself**, without the runner:

```sh
LD_PRELOAD=/usr/libexec/plugin-qualify/rt_interpose.so \
    /usr/libexec/plugin-qualify/lv2_measure http://samplv1.sourceforge.net/lv2 48000 256
```

(the RPM's paths; the DEB installs the same tools in `/usr/lib/plugin-qualify/`, and a checkout builds them in
`native/build/`). `lv2_measure --help` lists the host
options, so you can run it with exactly the features a given host offers.

**A memory error**: the container image (`Containerfile`) carries an AddressSanitizer build of mod-host,
`mod-host-asan`; run it with just the failing plugin for the full sanitizer report. `make -C native asan` builds
`lv2_measure` under AddressSanitizer.

If your result differs from the record, compare the `probe` block first: machine class, `meetsProtocol`, the
runner and child versions, and the `package`. A figure from a different class of machine is a different figure,
not a contradiction.

## Running it on your own plugin

Install it (Fedora 45 and Debian trixie, including Raspberry Pi OS and Zynthian; see the [README](../README.md)),
then:

```sh
plugin-qualify ./my-fx.clap                        # every plugin in the file
plugin-qualify ./my-synth.lv2                      # every plugin in the bundle
plugin-qualify urn:example:my-plugin               # one plugin, by URI
plugin-qualify --format json --out ./q ./my-fx.clap  # the verdicts as JSON, and the records and probe outputs in ./q
plugin-qualify --host-profile jalv,mod-host,omx-clap-host ./my-synth.lv2  # one verdict per host
plugin-qualify --grid 48000/128,96000/256 ./my-fx.clap                    # exactly these cells
```

The exit code is `0` when every plugin qualified, `1` when some did not, `2` when something could not be
measured. That makes it usable in a build pipeline: a non-zero exit fails the job.

**If your host is not one of ours**, describe it in a host profile and judge against it. A profile says which LV2
features your host passes, whether it hosts CLAP, whether it feeds instruments, its cost budget at its rate and
block size, whether it compensates latency, and whether it runs plugins in-process, in a shared process or one
process each. Every field is required; a missing one is refused, never defaulted. The guide has a full example
([Choosing a host profile](overview.md#choosing-a-host-profile)):

```sh
plugin-qualify --host-profile ./my-host.json ./my-fx.lv2
```

The measurements describe the plugin and never the host; only the verdict depends on the profile. Two projects
can share the same measurements and differ only in the profile they judge them by.

**To compare hosts** on the same plugin (omx-clap-host, plugin-hostd, mod-host and jalv, each on one private JACK
server with the same checks: loads, instantiates, output, cycles, soak, real-time calls on the audio thread, CPU,
latency):

```sh
plugin-qualify compare urn:zamaudio:ZamComp
```

**To keep every plugin on a machine qualified**, `plugin-qualify-sync` measures every installed plugin, and again
each one whose version is new or not known, into the qualification store. A rebuild of the same version keeps its record.

## Where to go next

- [The guide](overview.md): every option, the measurement grid in detail, host profiles, the JSON document, the
  store, the sync, the records packages.
- [The analysis](QUALIFICATION-ANALYSIS.md): how this compares with pluginval, clap-validator, lv2lint, Carla's
  discovery and the MOD plugin builder's validation; what is unique; the honest limits.
- `man plugin-qualify`, `man plugin-qualify-sync`, `man plugin-hostd-probe`.

// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Pau Aliagas <linuxnow@gmail.com>
/*
 * lv2-measure — the facts `classifyPluginHosting` refuses to work without.
 *
 * The classifier fails closed: with no measurement every plugin reads `unknown` and
 * stays on the isolated host. That is the correct default and a useless one — it is
 * this program's whole job to replace it with numbers. It reports, per plugin:
 *
 *   features   required/optional LV2 features and CV ports, read from the bundle
 *   latency    at the run's rate, what the plugin reports and what an impulse (or, for an instrument, a note) measures
 *   cost       at the run's rate, nanoseconds per sample with every control swept and noise in
 *   rtSafety   allocations, locks and syscalls counted INSIDE run(), under a sweep; for a plugin
 *              with a MIDI input, the same counted apart while it is played (the note sweep)
 *   stability  instantiate/destroy lifecycles, and threads the plugin leaves behind
 *
 * WHY A REAL HOST. `lv2-host-probe.c` beside this one exists because a plugin's
 * host-facing half — the manifest lilv parses, the ports it binds, instantiate's
 * allocation — can be wrong with the DSP perfectly green. The same argument applies
 * to measurement: reading a plugin's source for mallocs would miss what its
 * dependencies do, and asking the plugin is not measuring it. So this loads the
 * plugin the way mod-host does, through lilv, and watches what it actually does.
 *
 * THE SWEEP IS PART OF THE METHOD, NOT A REFINEMENT. A compressor that allocates
 * when its ratio crosses a threshold is RT-safe at rest and dangerous in use. Every
 * control port is swept across its declared range during the measured window, so the
 * figure describes the plugin as an operator will drive it. rtSafety measured
 * without the sweep is reported as unswept and the classifier treats it as
 * unmeasured.
 *
 * AN INSTRUMENT IS PLAYED. A synth is quiet and clean until a voice plays, so a plugin whose atom
 * input takes midi:MidiEvent is also run through the note sweep, counted apart from the control
 * sweep: the CLAP prober's pattern (native/clap-qualify.c, note_block, in MIDI's dialect) of a
 * chord, the pitch bent and a controller moved across a block, pressure, the chord let go, a burst
 * of 32 note ons in one block and their offs, a note and all notes off, written into the MIDI
 * sequence each block. The record's rtSafety block carries it as `noteSweep`.
 *
 * THE HOST IS THE HOST THAT WILL RUN THE PLUGIN (plugin-qualify spec §2a): the options table
 * (sample rate, block lengths), a REAL worker (work() between blocks, answers
 * through work_response(), end_run()), patch:Set for patch:writable parameters (JUCE 8's only
 * parameters), a soak sweep bounded to sane ranges, and the record written to a private dup of
 * stdout so a plugin's own banner cannot tear it. The "host" object in the record says what the
 * host did, so a test can prove each injection landed.
 *
 * SOAK MODE IS A DIFFERENT PASS. Set `OMX_SOAK_SECONDS` and the program takes neither of the
 * passes above: one instance, run continuously for that many seconds, its controls swept
 * slowly across the same bounded ranges while every one-second window is checked for a
 * finite output, a level that has not decayed from where it started, and process RSS that
 * has not grown. The record carries a `soak` object in place of `rtSafety`/`stability`.
 *
 * WHAT IT LEAVES TO A SCHEDULE. The stability dimension's real question is a continuous run
 * across the whole catalog, at every rate, for as long as the operator's longest show — hours,
 * repeated on a schedule, never once here. Sizing and running that schedule, and folding its
 * output into one line per plugin, is outside this program (`sweep-jsonl.ts` reads the result).
 * A plugin this program measured without `OMX_SOAK_SECONDS` still reads `unknown` for stability
 * until a scheduled soak has measured it.
 *
 *   make -C native              (builds native/build/lv2_measure; the Makefile carries the line)
 *   LD_PRELOAD=$PWD/native/build/rt_interpose.so native/build/lv2_measure [flags] <uri> [rate] [block] [cycles] [repeats]
 *   native/build/lv2_measure --pin <uri>     the pin alone, nothing instantiated
 *   native/build/lv2_measure --help          the flags: the feature options (lv2-measure-options.h)
 *
 * The measurement line also carries the plugin's pin, `integrity` (lv2-measure-pin.h): the
 * SHA-256 of every file the host loads and the parameter-layout fingerprint, through
 * plugin-db's pin.h.
 *
 * THE STATE CHECK (state-restore.h): every control input and patch:writable parameter set away from its default,
 * the state:interface properties saved beside the ports, restored into a fresh instance at the run's rate (every
 * property saved again and compared, then a short render) and into one at another rate; the record carries it as
 * `stateRestore`. `--state-restore` takes the check alone, the reproducer the record carries.
 *
 * Emits one JSON object on stdout. Exit 0 measured, 2 could not instantiate, 3 no
 * such plugin — a host that cannot find a plugin and a host that found a broken one
 * are different failures and must not share an exit code.
 */
#define _GNU_SOURCE
#include <dlfcn.h>
#include <dirent.h>
#include <errno.h>
#include <math.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <unistd.h>

#include <plugin-hostd-protocol/surface.h>
#include <malloc.h>
#include <signal.h>
#include <sys/wait.h>

#include <lilv/lilv.h>
#include "rt-interpose.h"
#include "lv2-measure-options.h"
#include "lv2-measure-path.h"
#include "lv2-measure-pin.h"
#include "instantiated-mark.h"
#include "state-restore.h"
#include <omx-contract/check.h>
#include <omx-contract/json_write.h>
#include <omx-dsp/definitions.h> /* OMX_DECLARED_RATES */
#include <omx-dsp/units.h> /* omx_lin_to_db_d */
#include <lv2/atom/atom.h>

/*
 * THE HOST FEATURES WE PROVIDE ARE THE MEASUREMENT'S DEFINITION.
 *
 * A plugin measured under a host that offers more than ours does would earn a
 * verdict our RT thread cannot honour; measured under one that offers less, a
 * perfectly good plugin fails to instantiate and reads as broken. So the providers
 * are the ones the engine hosts LV2 through: omx-clap's feature provider
 * (<omx-clap/lv2_features.h>, host-backend-one-contract §3) — one URI table, the
 * options at the measured rate and block, a silent log — under the feature options of
 * lv2-measure-options.h, which a run's flags change and its record names. The worker's
 * schedule is each instance's own (below). Instantiating with NULL
 * features, which is what this program did first, made every LSP plugin segfault:
 * they require urid:map, and a host that does not map URIs is not a host.
 */
/*
 * THE MEASURING HOST IS THE HOST THAT WILL RUN THE PLUGIN
 * A figure is only as true as the host is faithful, so
 * this offers a plugin what a real host does:
 *
 *   options   the provider's table at the rate and block of each instance. An EMPTY
 *             table makes every JUCE-built LV2 refuse to instantiate.
 *   worker    worker:schedule QUEUES a job; the host runs the plugin's work() between blocks,
 *             off run(), delivers the answer through work_response() before the next block and
 *             calls end_run(). A schedule that accepts and drops measures an UNBUILT plugin
 *             (Hex Chain amp: 0.9 us/sample stubbed, 5.4 built).
 *   patch     patch:writable parameters are sent as patch:Set on the plugin's atom input and
 *             swept like control ports (JUCE 8 exposes parameters only this way).
 *
 * Everything below is allocated when an instance is opened; nothing allocates in the blocks
 * the interposer counts.
 */
#include <lv2/atom/forge.h>
#include <lv2/midi/midi.h>
#include <lv2/parameters/parameters.h>
#include <lv2/patch/patch.h>
#include <lv2/state/state.h>
#include <lv2/units/units.h>
#include <math.h>

/* The soak's control sweep is bounded to musically sane ranges. These defaults EQUAL
 * SOAK_SWEEP_DB / SOAK_SWEEP_RATIO in src/qualify-declarations.ts (a conformance test reads
 * both); the qualify tool passes the declared values in the environment (OMX_SWEEP_DB /
 * OMX_SWEEP_RATIO) so a moved declaration moves this. */
#define SWEEP_DB_DEFAULT 12
#define SWEEP_RATIO_DEFAULT 4

#define MAX_PARAMS 1024
#define ATOM_CAP 8192
#define PATCH_CAP 65536
#define PATCH_SETS_PER_BLOCK 256
#define MAX_JOBS 64
#define MAX_JOB_BYTES 8192

enum { PK_NONE, PK_AUDIO, PK_CONTROL_IN, PK_CONTROL_OUT, PK_ATOM_IN, PK_ATOM_OUT };

struct param {
  LV2_URID key, type;
  double lo, hi, def;
};

struct host {
  LilvWorld *world;
  const LilvPlugin *plugin;
  uint32_t n_ports, n_audio_in, n_audio_out, n_cv, n_control_in;
  uint8_t *pk;   /* PK_* per port */
  uint8_t *is_db; /* units:db per port */
  uint8_t *is_int, *is_toggled; /* lv2:integer, lv2:toggled per port: what a sweep may send it */
  uint8_t *is_in; /* input port, per port */
  float *mins, *maxes, *defs;
  struct param params[MAX_PARAMS];
  int n_params;
  int patch_port; /* the atom input that takes patch:Set, or -1 */
  int midi_port;  /* the atom input that takes midi:MidiEvent, or -1 */
  /* played with notes, not an impulse: a MIDI input and no audio input, or a MIDI input and the class
   * lv2:InstrumentPlugin (an instrument with an audio input, Surge XT's), as the CLAP prober reads its instrument feature */
  int instrument;
  int latency_port; /* the control output that reports the plugin's latency (lv2:designation lv2:latency, or the older lv2:reportsLatency), or -1 */
  LV2_URID_Map map; /* the provider's one URI table, for the forge */
  LV2_URID u_float, u_int, u_bool, u_long, u_double;
  LV2_URID u_chunk, u_sequence, u_patch_set, u_patch_prop, u_patch_val, u_midi;
  double sweep_db, sweep_ratio;
  LV2_Atom_Forge forge;
  /* What the host did, reported so a measurement can prove the injection landed. */
  long worker_jobs, worker_responses, worker_dropped, patch_sets, note_events;
  int worker_interface;
  /* The feature options every instance is built under, the plugin's lv2:requiredFeature list
   * (NULL-terminated), and the first of them a strict host refused it for. */
  const struct lv2_measure_options *opts;
  const char **required;
  const char *refused;
};

struct job {
  uint32_t size;
  uint8_t data[MAX_JOB_BYTES];
};

struct rig {
  struct host *h;
  LilvInstance *inst;
  uint32_t block;
  size_t audio_slots;
  float *audio, *controls;
  uint8_t **atoms;
  LV2_Worker_Schedule sched;
  struct omx_lv2_feature_block feature_block;
  const LV2_Worker_Interface *wk;
  LV2_Handle handle;
  struct job jobs[MAX_JOBS], resp[MAX_JOBS];
  int jh, jt, rh, rt;
  double pvals[MAX_PARAMS];
  int patch_live, pcursor;
  /* the note sweep's block this block plays, or -1 for none */
  int note_block;
  /* the latency and cost passes' own note: 0 none, 1 one key struck, 2 that key let go, 3 `held` keys struck, 4 the
   * `held` keys let go and struck again (note-restrike.h) */
  int probe_note;
  uint32_t held;
};

static LV2_Worker_Status schedule_work(LV2_Worker_Schedule_Handle handle, uint32_t size, const void *data) {
  struct rig *r = handle;
  int next = (r->jt + 1) % MAX_JOBS;
  if (next == r->jh || size > MAX_JOB_BYTES) return LV2_WORKER_ERR_NO_SPACE;
  r->jobs[r->jt].size = size;
  memcpy(r->jobs[r->jt].data, data, size);
  r->jt = next;
  return LV2_WORKER_SUCCESS;
}

static LV2_Worker_Status worker_respond(LV2_Worker_Respond_Handle handle, uint32_t size, const void *data) {
  struct rig *r = handle;
  int next = (r->rt + 1) % MAX_JOBS;
  if (next == r->rh || size > MAX_JOB_BYTES) return LV2_WORKER_ERR_NO_SPACE;
  r->resp[r->rt].size = size;
  memcpy(r->resp[r->rt].data, data, size);
  r->rt = next;
  return LV2_WORKER_SUCCESS;
}

static double env_or(const char *name, double fallback) {
  const char *v = getenv(name);
  const double x = v ? atof(v) : 0.0;
  return x > 0.0 ? x : fallback;
}

static LV2_URID host_map(LV2_URID_Map_Handle handle, const char *uri) {
  (void)handle;
  return omx_lv2_urid_map(uri);
}

static LV2_URID map_node(struct host *h, const LilvNode *n) {
  return n && lilv_node_is_uri(n) ? h->map.map(NULL, lilv_node_as_uri(n)) : 0;
}

/* Everything about the plugin that does not depend on an instance: port kinds, ranges, units
 * and the patch:writable parameters. */
static int host_open(struct host *h, LilvWorld *world, const LilvPlugin *plugin) {
  memset(h, 0, sizeof *h);
  h->world = world;
  h->plugin = plugin;
  h->map = (LV2_URID_Map){NULL, host_map};
  h->u_float = omx_lv2_urid_map(LV2_ATOM__Float);
  h->u_int = omx_lv2_urid_map(LV2_ATOM__Int);
  h->u_bool = omx_lv2_urid_map(LV2_ATOM__Bool);
  h->u_long = omx_lv2_urid_map(LV2_ATOM__Long);
  h->u_double = omx_lv2_urid_map(LV2_ATOM__Double);
  h->u_chunk = omx_lv2_urid_map(LV2_ATOM__Chunk);
  h->u_sequence = omx_lv2_urid_map(LV2_ATOM__Sequence);
  h->u_patch_set = omx_lv2_urid_map(LV2_PATCH__Set);
  h->u_patch_prop = omx_lv2_urid_map(LV2_PATCH__property);
  h->u_patch_val = omx_lv2_urid_map(LV2_PATCH__value);
  h->u_midi = omx_lv2_urid_map(LV2_MIDI__MidiEvent);
  h->sweep_db = env_or("OMX_SWEEP_DB", SWEEP_DB_DEFAULT);
  h->sweep_ratio = env_or("OMX_SWEEP_RATIO", SWEEP_RATIO_DEFAULT);
  h->patch_port = -1;
  h->midi_port = -1;
  h->latency_port = lilv_plugin_has_latency(plugin) ? (int)lilv_plugin_get_latency_port_index(plugin) : -1;
  lv2_atom_forge_init(&h->forge, &h->map);

  LilvNode *audio_class = lilv_new_uri(world, LV2_CORE__AudioPort);
  LilvNode *control_class = lilv_new_uri(world, LV2_CORE__ControlPort);
  LilvNode *input_class = lilv_new_uri(world, LV2_CORE__InputPort);
  LilvNode *output_class = lilv_new_uri(world, LV2_CORE__OutputPort);
  LilvNode *cv_class = lilv_new_uri(world, LV2_CORE__CVPort);
  LilvNode *atom_class = lilv_new_uri(world, LV2_ATOM__AtomPort);
  LilvNode *unit_pred = lilv_new_uri(world, LV2_UNITS__unit);
  LilvNode *db_unit = lilv_new_uri(world, LV2_UNITS__db);
  LilvNode *integer_prop = lilv_new_uri(world, LV2_CORE__integer);
  LilvNode *toggled_prop = lilv_new_uri(world, LV2_CORE__toggled);
  LilvNode *patch_msg = lilv_new_uri(world, LV2_PATCH__Message);
  LilvNode *midi_event = lilv_new_uri(world, LV2_MIDI__MidiEvent);

  h->n_ports = lilv_plugin_get_num_ports(plugin);
  h->pk = calloc(h->n_ports, 1);
  h->is_db = calloc(h->n_ports, 1);
  h->is_int = calloc(h->n_ports, 1);
  h->is_toggled = calloc(h->n_ports, 1);
  h->is_in = calloc(h->n_ports, 1);
  h->mins = calloc(h->n_ports, sizeof(float));
  h->maxes = calloc(h->n_ports, sizeof(float));
  h->defs = calloc(h->n_ports, sizeof(float));
  lilv_plugin_get_port_ranges_float(plugin, h->mins, h->maxes, h->defs);
  for (uint32_t i = 0; i < h->n_ports; i++) {
    const LilvPort *port = lilv_plugin_get_port_by_index(plugin, i);
    const int in = lilv_port_is_a(plugin, port, input_class);
    const int out = lilv_port_is_a(plugin, port, output_class);
    h->is_in[i] = (uint8_t)in;
    if (lilv_port_is_a(plugin, port, cv_class)) {
      h->n_cv++;
      h->pk[i] = PK_AUDIO;
    } else if (lilv_port_is_a(plugin, port, audio_class)) {
      if (in) h->n_audio_in++;
      else if (out) h->n_audio_out++;
      h->pk[i] = PK_AUDIO;
    } else if (lilv_port_is_a(plugin, port, control_class)) {
      h->pk[i] = in ? PK_CONTROL_IN : PK_CONTROL_OUT;
      if (in) h->n_control_in++;
      h->is_int[i] = (uint8_t)lilv_port_has_property(plugin, port, integer_prop);
      h->is_toggled[i] = (uint8_t)lilv_port_has_property(plugin, port, toggled_prop);
      LilvNodes *u = lilv_port_get_value(plugin, port, unit_pred);
      if (u) {
        LILV_FOREACH (nodes, ui, u)
          if (lilv_node_equals(lilv_nodes_get(u, ui), db_unit)) h->is_db[i] = 1;
        lilv_nodes_free(u);
      }
    } else {
      h->pk[i] = in ? PK_ATOM_IN : PK_ATOM_OUT;
      if (in && h->patch_port < 0 && lilv_port_is_a(plugin, port, atom_class) &&
          lilv_port_supports_event(plugin, port, patch_msg))
        h->patch_port = (int)i;
      if (in && h->midi_port < 0 && lilv_port_is_a(plugin, port, atom_class) &&
          lilv_port_supports_event(plugin, port, midi_event))
        h->midi_port = (int)i;
    }
  }

  /* patch:writable parameters: JUCE 8 declares them ONLY here. */
  LilvNode *writable = lilv_new_uri(world, LV2_PATCH__writable);
  LilvNode *range_p = lilv_new_uri(world, "http://www.w3.org/2000/01/rdf-schema#range");
  LilvNode *min_p = lilv_new_uri(world, LV2_CORE__minimum);
  LilvNode *max_p = lilv_new_uri(world, LV2_CORE__maximum);
  LilvNode *def_p = lilv_new_uri(world, LV2_CORE__default);
  LilvNodes *ws = lilv_plugin_get_value(plugin, writable);
  if (ws) {
    LILV_FOREACH (nodes, wi, ws) {
      const LilvNode *prop = lilv_nodes_get(ws, wi);
      if (!lilv_node_is_uri(prop) || h->n_params >= MAX_PARAMS) continue;
      LilvNode *range = lilv_world_get(world, prop, range_p, NULL);
      const LV2_URID type = map_node(h, range);
      lilv_node_free(range);
      if (type != h->u_float && type != h->u_int && type != h->u_bool && type != h->u_long &&
          type != h->u_double)
        continue; /* strings and paths cannot be swept */
      LilvNode *mn = lilv_world_get(world, prop, min_p, NULL);
      LilvNode *mx = lilv_world_get(world, prop, max_p, NULL);
      LilvNode *df = lilv_world_get(world, prop, def_p, NULL);
      struct param *p = &h->params[h->n_params];
      p->key = map_node(h, prop);
      p->type = type;
      p->lo = type == h->u_bool ? 0.0 : (mn ? (double)lilv_node_as_float(mn) : 0.0);
      p->hi = type == h->u_bool ? 1.0 : (mx ? (double)lilv_node_as_float(mx) : 0.0);
      p->def = df ? (double)lilv_node_as_float(df) : p->lo;
      if (type == h->u_bool || (mn && mx)) h->n_params++;
      lilv_node_free(mn);
      lilv_node_free(mx);
      lilv_node_free(df);
    }
    lilv_nodes_free(ws);
  }
  lilv_node_free(writable);
  lilv_node_free(range_p);
  lilv_node_free(min_p);
  lilv_node_free(max_p);
  lilv_node_free(def_p);
  lilv_node_free(patch_msg);
  lilv_node_free(midi_event);
  lilv_node_free(db_unit);
  lilv_node_free(integer_prop);
  lilv_node_free(toggled_prop);
  lilv_node_free(unit_pred);
  lilv_node_free(atom_class);
  lilv_node_free(cv_class);
  lilv_node_free(output_class);
  lilv_node_free(input_class);
  lilv_node_free(control_class);
  LilvNode *instrument_class = lilv_new_uri(world, LV2_CORE__InstrumentPlugin);
  LilvNode *rdf_type = lilv_new_uri(world, LILV_NS_RDF "type");
  h->instrument = h->midi_port >= 0 &&
                  (h->n_audio_in == 0 || lilv_world_ask(world, lilv_plugin_get_uri(plugin), rdf_type, instrument_class));
  lilv_node_free(rdf_type);
  lilv_node_free(instrument_class);
  lilv_node_free(audio_class);
  return 0;
}

static void host_close(struct host *h) {
  free(h->pk);
  free(h->is_db);
  free(h->is_int);
  free(h->is_toggled);
  free(h->is_in);
  free(h->mins);
  free(h->maxes);
  free(h->defs);
}

static uint32_t atom_cap(const struct host *h, uint32_t port) {
  return (int)port == h->patch_port ? PATCH_CAP : ATOM_CAP;
}

static void atom_reset(const struct host *h, uint8_t *buf, uint32_t port) {
  LV2_Atom_Sequence *s = (LV2_Atom_Sequence *)buf;
  if (h->pk[port] == PK_ATOM_IN) {
    s->atom.size = (uint32_t)sizeof(LV2_Atom_Sequence_Body);
    s->atom.type = h->u_sequence;
    s->body.unit = 0;
    s->body.pad = 0;
  } else {
    /* An output sequence advertises its capacity as a chunk, afresh every block. */
    s->atom.size = atom_cap(h, port) - (uint32_t)sizeof(LV2_Atom);
    s->atom.type = h->u_chunk;
  }
}

/* the provider's archive carries the guarded plugin call (omx-clap 0.26.2): its own copy's names */
#define OMX_ABI_LV2
#include <omx-clap/abi_guard.h>

/* Every call into the plugin goes through the guard: a plugin that returns with a callee-saved register changed (the
 * LSP limiters' run() on a Raspberry Pi 5 left d15 changed, which held this program's sample rate) changes nothing of
 * this program's, and the first such call is recorded, its registers, function and run block, for the record's abi
 * field. The plugin then runs only in a worker of its own (hosting.stability.callee-saved-clobbered). */
static struct omx_abi_guard g_abi;

static void m_run(LilvInstance *in, uint32_t frames) {
  OMX_ABI_VCALL(&g_abi, "run", lilv_instance_get_descriptor(in)->run, lilv_instance_get_handle(in), frames);
  g_abi.block++;
}
static void m_activate(LilvInstance *in) {
  if (lilv_instance_get_descriptor(in)->activate)
    OMX_ABI_VCALL(&g_abi, "activate", lilv_instance_get_descriptor(in)->activate, lilv_instance_get_handle(in));
}
static void m_deactivate(LilvInstance *in) {
  if (lilv_instance_get_descriptor(in)->deactivate)
    OMX_ABI_VCALL(&g_abi, "deactivate", lilv_instance_get_descriptor(in)->deactivate, lilv_instance_get_handle(in));
}
static void m_connect(LilvInstance *in, uint32_t port, void *data) {
  OMX_ABI_VCALL(&g_abi, "connect_port", lilv_instance_get_descriptor(in)->connect_port, lilv_instance_get_handle(in), port,
                data);
}
static const void *m_extension_data(LilvInstance *in, const char *uri) {
  const LV2_Descriptor *d = lilv_instance_get_descriptor(in);
  return d->extension_data ? OMX_ABI_CALL(&g_abi, "extension_data", d->extension_data, uri) : NULL;
}
/* lilv's own instantiate and free call the plugin's: the whole of each goes through the guard */
static LilvInstance *m_instantiate(const LilvPlugin *p, double rate, const LV2_Feature *const *features) {
  return (LilvInstance *)(uintptr_t)omx_abi_gd(&g_abi, "instantiate", (const void *)lilv_plugin_instantiate, OMX_ABI_A(p),
                                               OMX_ABI_A(features), 0, 0, rate);
}
static void m_free(LilvInstance *in) {
  OMX_ABI_VCALL(&g_abi, "cleanup", lilv_instance_free, in);
}

/* Open one instance the way a real host does: the provider's feature block under the run's
 * feature options, at this instance's rate and block, with its own worker schedule. A strict
 * host refuses a plugin requiring a feature it does not offer before instantiating it.
 * Every port is connected to a buffer of the type it expects before anything activates it, as every host does:
 * swh's IIR filters and LSP's plugins read their ports at activate, and crashed activated unconnected. */
static struct rig *rig_open(struct host *h, double rate, uint32_t block) {
  struct rig *r = calloc(1, sizeof *r);
  if (r == NULL) return NULL;
  r->h = h;
  r->block = block;
  r->sched = (LV2_Worker_Schedule){r, schedule_work};
  const struct omx_lv2_feature_options *fo = &h->opts->feature;
  if (fo->strict && omx_lv2_features_admit(fo, h->required, &h->refused) != 0) {
    free(r);
    return NULL;
  }
  const LV2_Feature *const *features =
      omx_lv2_features_build(&r->feature_block, fo, rate, block, block, &r->sched);
  r->inst = features ? m_instantiate(h->plugin, rate, features) : NULL;
  if (r->inst == NULL) {
    free(r);
    return NULL;
  }
  probe_mark_instantiated(); /* the first instance only; no counted window is open before it (rt_reset follows) */
  r->handle = lilv_instance_get_handle(r->inst);
  r->wk = m_extension_data(r->inst, LV2_WORKER__interface);
  if (r->wk != NULL) h->worker_interface = 1;
  for (int i = 0; i < h->n_params; i++) r->pvals[i] = h->params[i].def;
  r->note_block = -1;
  r->audio_slots = (size_t)h->n_audio_in + h->n_audio_out + h->n_cv + 2;
  r->audio = calloc(r->audio_slots * block, sizeof(float));
  r->controls = calloc(h->n_ports, sizeof(float));
  r->atoms = calloc(h->n_ports, sizeof(void *));
  uint32_t ai = 0, ao = 0;
  for (uint32_t i = 0; i < h->n_ports; i++) {
    if (h->pk[i] == PK_AUDIO) {
      const int is_in = h->is_in[i];
      size_t slot = is_in ? ai++ : (h->n_audio_in + h->n_cv + ao++);
      if (slot >= r->audio_slots) slot = r->audio_slots - 1;
      m_connect(r->inst, i, r->audio + slot * block);
    } else if (h->pk[i] == PK_CONTROL_IN || h->pk[i] == PK_CONTROL_OUT) {
      r->controls[i] = isnan(h->defs[i]) ? 0.0f : h->defs[i];
      m_connect(r->inst, i, r->controls + i);
    } else {
      r->atoms[i] = calloc(1, atom_cap(h, i));
      atom_reset(h, r->atoms[i], i);
      m_connect(r->inst, i, r->atoms[i]);
    }
  }
  return r;
}

static void rig_close(struct rig *r) {
  if (r == NULL) return;
  if (r->atoms) for (uint32_t i = 0; i < r->h->n_ports; i++) free(r->atoms[i]);
  free(r->atoms);
  free(r->audio);
  free(r->controls);
  free(r);
}

static float *rig_in(struct rig *r, uint32_t k) { return r->audio + (size_t)k * r->block; }
static const float *rig_out(struct rig *r) {
  return r->audio + (size_t)(r->h->n_audio_in + r->h->n_cv) * r->block;
}

/* The range a sweep covers for one control. `bounded` clamps it to musically sane limits: a
 * `units:db` control to +-sweep_db of its default, a strictly-positive default with a
 * non-negative range to default/ratio .. default*ratio. Anything else keeps its whole range. */
static int sweep_range(const struct host *h, double mn, double mx, double def, int is_db, int bounded,
                       double *lo, double *hi) {
  if (isnan(mn) || isnan(mx) || mx <= mn) return 0;
  *lo = mn;
  *hi = mx;
  if (bounded && !isnan(def)) {
    if (is_db) {
      *lo = fmax(mn, def - h->sweep_db);
      *hi = fmin(mx, def + h->sweep_db);
    } else if (def > 0.0 && mn >= 0.0) {
      *lo = fmax(mn, def / h->sweep_ratio);
      *hi = fmin(mx, def * h->sweep_ratio);
    }
  }
  return *hi > *lo;
}

/* Move every control input, and every patch:writable parameter, to position t (0..1) of its
 * range, sending each only a value it declares: an lv2:toggled port its two ends, an lv2:integer port the nearest
 * integer inside its range. A real host sends nothing between, and a plugin may do anything with it: ZamVerb
 * reloads and resamples its impulse response for each value its integer room port takes, and a float sweep made that
 * almost every block (plugin-qualification#29). Returns how many it moved. */
static int rig_sweep(struct rig *r, float t, int bounded) {
  struct host *h = r->h;
  int moved = 0;
  double lo, hi;
  for (uint32_t i = 0; i < h->n_ports; i++) {
    if (h->pk[i] != PK_CONTROL_IN) continue;
    if (!sweep_range(h, h->mins[i], h->maxes[i], h->defs[i], h->is_db[i], bounded, &lo, &hi)) continue;
    double v = lo + (hi - lo) * t;
    if (h->is_toggled[i]) {
      v = t > 0.5f ? hi : lo;
    } else if (h->is_int[i]) {
      const double ilo = ceil(lo), ihi = floor(hi);
      if (ihi < ilo) continue;
      v = fmin(ihi, fmax(ilo, floor(v + 0.5)));
    }
    r->controls[i] = (float)v;
    moved++;
  }
  for (int k = 0; k < h->n_params; k++) {
    const struct param *p = &h->params[k];
    if (!sweep_range(h, p->lo, p->hi, p->def, 0, bounded, &lo, &hi)) continue;
    double v = lo + (hi - lo) * t;
    if (p->type == h->u_int || p->type == h->u_long) v = floor(v + 0.5);
    if (p->type == h->u_bool) v = t > 0.5 ? 1.0 : 0.0;
    r->pvals[k] = v;
    r->patch_live = 1;
    moved++;
  }
  return moved;
}

/* patch:Set for the next PATCH_SETS_PER_BLOCK writable parameters, at frame 0, into the open sequence */
static void forge_patch(struct rig *r) {
  struct host *h = r->h;
  LV2_Atom_Forge *f = &h->forge;
  const int n = h->n_params;
  const int count = n < PATCH_SETS_PER_BLOCK ? n : PATCH_SETS_PER_BLOCK;
  for (int k = 0; k < count; k++) {
    const int i = (r->pcursor + k) % n;
    const struct param *p = &h->params[i];
    LV2_Atom_Forge_Frame of;
    lv2_atom_forge_frame_time(f, 0);
    lv2_atom_forge_object(f, &of, 0, h->u_patch_set);
    lv2_atom_forge_key(f, h->u_patch_prop);
    lv2_atom_forge_urid(f, p->key);
    lv2_atom_forge_key(f, h->u_patch_val);
    if (p->type == h->u_float) lv2_atom_forge_float(f, (float)r->pvals[i]);
    else if (p->type == h->u_int) lv2_atom_forge_int(f, (int32_t)r->pvals[i]);
    else if (p->type == h->u_bool) lv2_atom_forge_bool(f, r->pvals[i] > 0.5);
    else if (p->type == h->u_long) lv2_atom_forge_long(f, (int64_t)r->pvals[i]);
    else lv2_atom_forge_double(f, r->pvals[i]);
    lv2_atom_forge_pop(f, &of);
    h->patch_sets++;
  }
  r->pcursor = (r->pcursor + count) % n;
}

/* ---- the note sweep: the CLAP prober's pattern (clap-qualify.c note_block), in MIDI's dialect ---- */

#define NOTE_CYCLE 8u
#define NOTE_BURST 32u
static const uint8_t CHORD[] = { 60, 64, 67 };
#define CHORD_SIZE (sizeof CHORD / sizeof CHORD[0])

static void forge_midi(struct rig *r, uint32_t time, uint8_t status, uint8_t a, uint8_t b) {
  struct host *h = r->h;
  const uint8_t msg[3] = { status, a, b };
  lv2_atom_forge_frame_time(&h->forge, time);
  lv2_atom_forge_atom(&h->forge, sizeof msg, h->u_midi);
  lv2_atom_forge_write(&h->forge, msg, sizeof msg);
  h->note_events++;
}

static uint8_t velocity(double v) { return (uint8_t)(v * 127.0 + 0.5); }

/* the MIDI events of block b of the note sweep, by b's place in the cycle, in time order */
static void forge_note_block(struct rig *r, uint32_t b, uint32_t frames) {
  const uint32_t step = frames / 8u ? frames / 8u : 1u;
  switch (b % NOTE_CYCLE) {
  case 0:
    for (uint32_t k = 0; k < CHORD_SIZE; k++) forge_midi(r, 0, 0x90, CHORD[k], velocity(0.8));
    break;
  case 1:
    for (uint32_t t = 0; t < 8u; t++) {
      const unsigned v = (unsigned)(((double)t / 4.0 - 1.0 + 1.0) * 8191.5);
      forge_midi(r, t * step, 0xE0, (uint8_t)(v & 0x7f), (uint8_t)(v >> 7 & 0x7f));
      forge_midi(r, t * step, 0xB0, 1, (uint8_t)(t * 16u));
    }
    break;
  case 2:
    for (uint32_t t = 0; t < 8u; t++) forge_midi(r, t * step, 0xD0, velocity((double)t / 7.0), 0);
    break;
  case 3:
    for (uint32_t k = 0; k < CHORD_SIZE; k++) forge_midi(r, 0, 0x80, CHORD[k], 0);
    break;
  case 4:
  case 5:
    for (uint32_t k = 0; k < NOTE_BURST; k++)
      forge_midi(r, k * frames / NOTE_BURST, b % NOTE_CYCLE == 4 ? 0x90 : 0x80, (uint8_t)(36 + k),
                 velocity(0.25 + 0.5 * (double)k / NOTE_BURST));
    break;
  case 6:
    forge_midi(r, 0, 0x90, 72, 127);
    forge_midi(r, frames / 2u, 0xB0, 123, 0);
    break;
  default:
    break; /* the release tails */
  }
}

/* the latency pass's note (A4, as the CLAP prober plays it), and the cost pass's held keys spread across a piano */
#define PROBE_NOTE_KEY 69
#define PIANO_LOW_KEY 21
#define PIANO_HIGH_KEY 108
#define PIANO_KEYS 88u
#define MIDI_KEYS 128u

static uint8_t held_key(uint32_t i, uint32_t n) {
  if (n <= 1) return PROBE_NOTE_KEY;
  const uint32_t low = n <= PIANO_KEYS ? PIANO_LOW_KEY : 0, high = n <= PIANO_KEYS ? PIANO_HIGH_KEY : MIDI_KEYS - 1;
  return (uint8_t)(low + i * (high - low) / (n - 1));
}

static void forge_probe_or_note_block(struct rig *r) {
  switch (r->probe_note) {
  case 1: forge_midi(r, 0, 0x90, PROBE_NOTE_KEY, 127); break;
  case 2: forge_midi(r, 0, 0x80, PROBE_NOTE_KEY, 0); break;
  case 3:
    for (uint32_t k = 0; k < r->held; k++) forge_midi(r, 0, 0x90, held_key(k, r->held), 127);
    break;
  case 4:
    for (uint32_t k = 0; k < r->held; k++) {
      forge_midi(r, 0, 0x80, held_key(k, r->held), 0);
      forge_midi(r, 0, 0x90, held_key(k, r->held), 127);
    }
    break;
  default: forge_note_block(r, (uint32_t)r->note_block, r->block); break;
  }
}

/* One atom input's sequence for this block: patch:Set when it takes them and the sweep moved one, then the note
 * sweep's events when it takes MIDI and the block plays one (the patch events at frame 0 come first). */
static void forge_port(struct rig *r, int port) {
  struct host *h = r->h;
  const int patch = port == h->patch_port && r->patch_live && h->n_params > 0;
  const int notes = port == h->midi_port && (r->note_block >= 0 || r->probe_note != 0);
  if (!patch && !notes) return;
  LV2_Atom_Forge *f = &h->forge;
  lv2_atom_forge_set_buffer(f, r->atoms[port], atom_cap(h, (uint32_t)port));
  LV2_Atom_Forge_Frame seq;
  lv2_atom_forge_sequence_head(f, &seq, 0);
  if (patch) forge_patch(r);
  if (notes) forge_probe_or_note_block(r);
  lv2_atom_forge_pop(f, &seq);
}

/* Before a block: every atom port is a fresh, valid sequence; patch:Set and the note sweep's MIDI go in. */
static void rig_prepare(struct rig *r) {
  struct host *h = r->h;
  for (uint32_t i = 0; i < h->n_ports; i++)
    if (r->atoms[i] != NULL) atom_reset(h, r->atoms[i], i);
  if (h->patch_port >= 0) forge_port(r, h->patch_port);
  if (h->midi_port >= 0 && h->midi_port != h->patch_port) forge_port(r, h->midi_port);
}

/* After a block, between blocks and OFF run(): the plugin's work(), then its answers through
 * work_response(), then end_run() — the cycle is complete once every answer is delivered (the
 * LV2 worker's order). All before the next block. */
static void rig_after(struct rig *r) {
  struct host *h = r->h;
  while (r->jh != r->jt) {
    const struct job *j = &r->jobs[r->jh];
    r->jh = (r->jh + 1) % MAX_JOBS;
    if (r->wk != NULL && r->wk->work != NULL) {
      OMX_ABI_VCALL(&g_abi, "work", r->wk->work, r->handle, worker_respond, r, j->size, j->data);
      h->worker_jobs++;
    } else {
      h->worker_dropped++;
    }
  }
  while (r->rh != r->rt) {
    const struct job *j = &r->resp[r->rh];
    r->rh = (r->rh + 1) % MAX_JOBS;
    if (r->wk != NULL && r->wk->work_response != NULL) {
      OMX_ABI_VCALL(&g_abi, "work_response", r->wk->work_response, r->handle, j->size, j->data);
      h->worker_responses++;
    }
  }
  if (r->wk != NULL && r->wk->end_run != NULL) OMX_ABI_VCALL(&g_abi, "end_run", r->wk->end_run, r->handle);
}
/* LV2_CORE__CVPort comes from lv2/core/lv2.h via lilv.h. */

/* The interposer's control surface, resolved at start-up. All NULL when the library
 * was not preloaded, which is reported as no-interposer rather than as zero counts. */
static void (*rt_begin)(void);
static void (*rt_end)(void);
static void (*rt_reset)(void);
static void (*rt_counts)(uint64_t *, uint64_t *, uint64_t *);
/* D20: the other threads' counts while the audio thread was armed, absent from an interposer before them */
static void (*rt_other_counts)(uint64_t *, uint64_t *, uint64_t *);
static int (*rt_present)(void);
static int (*rt_events)(struct omx_rt_event *, int);

static void resolve_interposer(void) {
  rt_begin = dlsym(RTLD_DEFAULT, "omx_rt_begin");
  rt_end = dlsym(RTLD_DEFAULT, "omx_rt_end");
  rt_reset = dlsym(RTLD_DEFAULT, "omx_rt_reset");
  rt_counts = dlsym(RTLD_DEFAULT, "omx_rt_counts");
  rt_other_counts = dlsym(RTLD_DEFAULT, "omx_rt_other_counts");
  rt_present = dlsym(RTLD_DEFAULT, "omx_rt_present");
  rt_events = dlsym(RTLD_DEFAULT, "omx_rt_events");
}

/* Threads in this process, from /proc/self/task. The spec's `threadsAfterInstantiate`
 * is a measured fact, not a guess from the plugin's class. */
static int count_threads(void) {
  DIR *d = opendir("/proc/self/task");
  if (d == NULL) return -1;
  int n = 0;
  for (struct dirent *e = readdir(d); e != NULL; e = readdir(d)) {
    if (e->d_name[0] != '.') n++;
  }
  closedir(d);
  return n;
}

/* A plugin that leaks shows in the resident set long before it crashes. */
#include "rss-kb.h"
#include "timing-sched.h"
#include "note-onset.h"
#include "note-restrike.h"

static const char *rt_kind_name(int k) {
  switch (k) {
  case OMX_RT_MALLOC: return "malloc"; case OMX_RT_CALLOC: return "calloc";
  case OMX_RT_REALLOC: return "realloc"; case OMX_RT_FREE: return "free";
  case OMX_RT_MUTEX_LOCK: return "mutex_lock"; case OMX_RT_MUTEX_TRYLOCK: return "mutex_trylock";
  case OMX_RT_OPEN: return "open"; case OMX_RT_NANOSLEEP: return "nanosleep";
  case OMX_RT_WRITE: return "write"; case OMX_RT_READ: return "read";
  default: return "?";
  }
}

/* The frame that OWNS an event: the first one not inside the interposer, libc, the
 * unwinder or this host. That is the plugin (or a library it calls), which is the fact a
 * decision needs — "one lock" becomes "one lock from lsp-plugins.so". */
static void rt_owner(const struct omx_rt_event *e, const char **module, const char **symbol) {
  *module = "?"; *symbol = "?";
  for (int i = 0; i < e->depth; i++) {
    Dl_info info;
    if (!dladdr(e->frames[i], &info) || !info.dli_fname) continue;
    const char *base = strrchr(info.dli_fname, '/');
    base = base ? base + 1 : info.dli_fname;
    if (strstr(base, "rt_interpose") || strstr(base, "libc.so") || strstr(base, "libgcc") ||
        strstr(base, "libpthread") || strstr(base, "lv2_measure") || strstr(base, "ld-linux"))
      continue;
    *module = base;
    *symbol = info.dli_sname ? info.dli_sname : "?";
    return;
  }
}

/* a JSON string literal (NULL as ""), spelled by omx-contract's one writer (<omx-contract/json_write.h>) */
static void json_str(FILE *out, const char *s) {
  omx_json_write_string(out, s ? s : "");
}

/* `--pin <uri>`: the plugin's pin alone, read from the world without instantiating it — a re-vet of
 * the bytes, and the line the console's pin_set is built from. Exit 0, or 3 when there is no such plugin. */
static int pin_only(const char *uri) {
  LilvWorld *world = lilv_world_new();
  lilv_world_load_all(world);
  LilvNode *uri_node = lilv_new_uri(world, uri);
  const LilvPlugin *plugin = lilv_plugins_get_by_uri(lilv_world_get_all_plugins(world), uri_node);
  printf("{\"uri\":");
  json_str(stdout, uri);
  printf(",\"found\":%s", plugin ? "true" : "false");
  if (plugin) omx_lv2_pin_print(stdout, world, plugin);
  printf("}\n");
  lilv_node_free(uri_node);
  lilv_world_free(world);
  return plugin ? 0 : 3;
}

/* Where the JSON goes. A plugin may print on stdout while it instantiates (Guitarix:
 * "using block size: 0", "convolver disabled"); with the same buffer that tore this program's
 * own JSON line in two. fd 1 is therefore moved to stderr and the record goes to a private
 * dup of the original stdout. */
static FILE *jout;

/* The facts about what the host did, so a measurement can prove the injection landed. */
/* The first events, attributed. Deduplicated by (kind, module, symbol) so a plugin that mallocs 600 000 times
 * reports one line, and one that does three different things reports three. */
static void emit_rt_events(const struct omx_rt_event *seen, int n_seen) {
  const char *dk[OMX_RT_EV_MAX], *dm[OMX_RT_EV_MAX], *ds[OMX_RT_EV_MAX];
  int nd = 0;
  for (int i = 0; i < n_seen; i++) {
    const char *mod, *sym;
    rt_owner(&seen[i], &mod, &sym);
    const char *kind = rt_kind_name(seen[i].kind);
    int dup = 0;
    for (int j = 0; j < nd; j++)
      if (!strcmp(dk[j], kind) && !strcmp(dm[j], mod) && !strcmp(ds[j], sym)) { dup = 1; break; }
    if (dup) continue;
    dk[nd] = kind; dm[nd] = mod; ds[nd] = sym;
    fprintf(jout, "%s{\"kind\":\"%s\",\"module\":", nd ? "," : "", kind);
    json_str(jout, mod);
    fprintf(jout, ",\"symbol\":");
    json_str(jout, sym);
    fprintf(jout, "}");
    nd++;
  }
}

static void emit_host_facts(const struct host *h) {
  fprintf(jout, ",\"host\":{\"options\":true,\"workerInterface\":%s,\"workerJobs\":%ld,"
                "\"workerResponses\":%ld,\"workerDropped\":%ld,\"patchParams\":%d,"
                "\"patchPort\":%s,\"patchSets\":%ld,\"sweepDb\":%g,\"sweepRatio\":%g}",
          h->worker_interface ? "true" : "false", h->worker_jobs, h->worker_responses,
          h->worker_dropped, h->n_params, h->patch_port >= 0 ? "true" : "false", h->patch_sets,
          h->sweep_db, h->sweep_ratio);
}

/* The required feature a strict host refused the plugin for, when that is why nothing instantiated. */
static void emit_refusal(const struct host *h) {
  if (h->refused == NULL) return;
  fprintf(jout, ",\"refusedFeature\":");
  json_str(jout, h->refused);
}

static void fill_input(struct rig *r, unsigned *rng, int noise, uint32_t block, double rate, long frame0) {
  for (uint32_t i = 0; i < r->h->n_audio_in; i++) {
    float *in = rig_in(r, i);
    for (uint32_t f = 0; f < block; f++) {
      if (noise) {
        *rng = *rng * 1103515245u + 12345u;
        in[f] = 0.1f * ((float)((*rng >> 16) & 0x7fff) / 16384.0f - 1.0f);
      } else {
        in[f] = 0.1f * sinf(2.0f * (float)M_PI * 1000.0f * (float)(frame0 + f) / (float)rate);
      }
    }
  }
}

/* The run's feature options, and the buffer --log capture appends to. */
static struct lv2_measure_options g_opts;
static char *g_capture;

/* --log route: each line on stderr, which is where fd 1 went too, never into the record. */
static void log_to_stderr(void *ctx, const char *type, const char *line) {
  (void)ctx;
  const char *kind = type ? strrchr(type, '#') : NULL;
  const size_t len = strlen(line);
  fprintf(stderr, "lv2-measure: log %s: %.*s\n", kind ? kind + 1 : "?", (int)(len && line[len - 1] == '\n' ? len - 1 : len),
          line);
}

/* The record's featureOptions, beside whatever the log captured. */
static void emit_feature_options(void) {
  struct omx_abi_clobber c;

  lv2_measure_options_print(jout, &g_opts, g_capture);
  /* the first call that returned with a callee-saved register changed, or none */
  if (!omx_abi_guard_first(&g_abi, &c)) {
    fprintf(jout, ",\"abi\":{\"clobbered\":false}");
    return;
  }
  fprintf(jout, ",\"abi\":{\"clobbered\":true,\"mask\":%u,\"registers\":[", c.mask);
  for (unsigned bit = 0, first = 1; omx_abi_reg_name(bit); bit++)
    if (c.mask & (1u << bit)) {
      fprintf(jout, "%s\"%s\"", first ? "" : ",", omx_abi_reg_name(bit));
      first = 0;
    }
  fprintf(jout, "],\"call\":\"%s\",\"block\":%llu,\"calls\":%llu}", c.call, (unsigned long long)c.block,
          (unsigned long long)atomic_load(&g_abi.calls));
}

/* What main holds once the host is open, released on every way out, after the instances are gone. */
static void release(struct host *h, LilvNodes *required, LilvNodes *optional, LilvNode *uri_node, LilvWorld *world) {
  free(h->required);
  host_close(h);
  free(h);
  free(g_capture);
  lilv_nodes_free(required);
  lilv_nodes_free(optional);
  lilv_node_free(uri_node);
  lilv_world_free(world);
}

/* ---- latency and cost, per rate -----------------------------------------------------------------
 *
 * The CLAP prober's definitions (native/clap-qualify.c measure_rate and cost_rate), in LV2's host, so a
 * record holds the same two figures whichever format the plugin is:
 *
 *   latency  declaredFrames: what the plugin reports itself, read from its latency port (lv2:designation
 *            lv2:latency, or the older lv2:reportsLatency) after a block has run; 0 when it has no such port, said by
 *            declaredFrom. measuredFrames: an impulse of 1.0 at frame 0 of every audio input at the control
 *            defaults, the response kept as the loudest output at each frame up to the declared figure plus
 *            LATENCY_TAIL, and the arrival read as the first frame at or above LATENCY_ONSET_OF_PEAK of the
 *            response's own peak. An instrument (no audio input, a MIDI input) is played A4 at velocity 127
 *            at frame 0 instead and let go at the end (`from: note`), and its onset is the first frame above
 *            LATENCY_SILENCE (note-onset.h): never its attack. A response that never leaves silence
 *            has no measured figure: it says why, never a guessed 0.
 *   cost     every control swept across its range, noise on every audio input, each run() timed alone: the
 *            warm-up head dropped, nanoseconds per sample, the median and the 95th percentile. An instrument
 *            holds OMX_PROBE_NOTES keys down; given none it is not timed and says why (the CLAP prober's
 *            --probe-notes).
 *
 * Both are taken at the run's rate (the positional argument) and its block, the rate and block of the grid point the
 * rt-safety counts are, so a point of the record holds the three together.
 */
#define LATENCY_TAIL 8192u
#define LATENCY_SILENCE 1e-6f
#define LATENCY_ONSET_OF_PEAK 1e-3f
#define LATENCY_DECLARED_MAX (1u << 20)
/* An instrument gets NOTE_SETTLE_S of silence after activate before its first note: one that builds its sound on a
 * thread of its own (Yoshimi) ignores a note sent sooner. The Pi bench waited 3 s after add before it played
 * (plugin-hostd docs/zynthian, pianoteq.py). After the note it is read for NOTE_TAIL_S, or LATENCY_TAIL frames when
 * that is longer: 8192 frames are 43 ms at 192 kHz, shorter than many an attack. */
#define NOTE_SETTLE_S 1.0
/* and its held notes are struck again every NOTE_RESTRIKE_S of a cost run (note-restrike.h), so a decaying patch is
 * timed while its voices sound (#26) */
#define NOTE_TAIL_S 0.5
#define COST_WARMUP_BLOCKS 64u
#define COST_BLOCKS 512u
#define COST_PERCENTILE 95.0

struct latency_at {
  const char *unmeasured; /* NULL when measured: a word of the contract's unmeasured reasons */
  const char *detail;
  uint32_t declared, measured;
  int declared_from_port, by_note;
};

struct cost_at {
  const char *unmeasured; /* NULL when measured */
  const char *detail;
  double median, p95, min, max, warmup_median;
  uint32_t blocks, held;
  struct timing_sched sched; /* read on the timing thread, as the blocks were timed */
};

static int64_t now_ns(void) {
  struct timespec t;
  clock_gettime(CLOCK_MONOTONIC_RAW, &t);
  return (int64_t)t.tv_sec * 1000000000 + t.tv_nsec;
}

static int by_value(const void *a, const void *b) {
  const double x = *(const double *)a, y = *(const double *)b;
  return x < y ? -1 : x > y;
}

/* the linear-interpolated percentile of n sorted values (numpy's default, the CLAP prober's) */
static double percentile_sorted(const double *v, uint32_t n, double pct) {
  if (n == 1) return v[0];
  const double pos = (double)(n - 1) * pct / 100.0;
  const uint32_t low = (uint32_t)pos, high = low + 1 < n ? low + 1 : n - 1;
  return v[low] + (v[high] - v[low]) * (pos - (double)low);
}

static void zero_inputs(struct rig *r) {
  for (uint32_t k = 0; k < r->h->n_audio_in; k++) memset(rig_in(r, k), 0, r->block * sizeof(float));
}

/* NOTE_SETTLE_S of silent blocks, no note: the instrument finishes building its sound before it is played */
static void settle_blocks(struct rig *r, double rate, uint32_t block) {
  const uint32_t n = (uint32_t)ceil(rate * NOTE_SETTLE_S / (double)block);
  for (uint32_t b = 0; b < n; b++) {
    zero_inputs(r);
    r->probe_note = 0;
    rig_prepare(r);
    m_run(r->inst, block);
    rig_after(r);
  }
}

static void measure_latency(struct host *H, double rate, uint32_t block, struct latency_at *L) {
  memset(L, 0, sizeof *L);
  L->declared_from_port = H->latency_port >= 0;
  L->by_note = H->instrument;
  if (H->n_audio_out == 0) {
    L->unmeasured = "no-audio-out", L->detail = "the plugin has no audio output to read a response from";
    return;
  }
  if (H->n_audio_in == 0 && !L->by_note) {
    L->unmeasured = "no-audio-in", L->detail = "no audio input to put an impulse in and no MIDI input to play";
    return;
  }
  struct rig *r = rig_open(H, rate, block);
  const uint32_t note_tail = (uint32_t)(rate * NOTE_TAIL_S);
  const uint32_t tail = L->by_note && note_tail > LATENCY_TAIL ? note_tail : LATENCY_TAIL;
  const size_t cap = (size_t)LATENCY_DECLARED_MAX + tail + block;
  float *mag = r ? calloc(cap, sizeof *mag) : NULL;
  if (r == NULL || mag == NULL) {
    L->unmeasured = r == NULL ? "refused-instantiation" : "probe-error";
    L->detail = r == NULL ? "the plugin would not instantiate for the latency run" : "out of memory for the response";
    free(mag);
    if (r != NULL) m_free(r->inst);
    rig_close(r);
    return;
  }
  m_activate(r->inst);
  uint32_t horizon = tail;
  if (L->by_note) settle_blocks(r, rate, block);
  int nonfinite = 0;
  for (uint32_t base = 0; base < horizon && !L->unmeasured; base += block) {
    zero_inputs(r);
    if (base == 0 && !L->by_note)
      for (uint32_t k = 0; k < H->n_audio_in; k++) rig_in(r, k)[0] = 1.0f;
    r->probe_note = L->by_note ? (base == 0 ? 1 : (base + block >= horizon ? 2 : 0)) : 0;
    rig_prepare(r);
    m_run(r->inst, block);
    rig_after(r);
    if (H->latency_port >= 0) {
      /* the port is written by run(): its value is read after the block, and moves the horizon with it */
      const float v = r->controls[H->latency_port];
      if (!isfinite(v) || v < 0.0f || v > (float)LATENCY_DECLARED_MAX) {
        L->unmeasured = "probe-error", L->detail = "the latency port reports a value that is no frame count";
        break;
      }
      L->declared = (uint32_t)(v + 0.5f);
      horizon = L->declared + tail;
    }
    const float *o = rig_out(r);
    for (uint32_t i = 0; i < block && base + i < cap; i++)
      for (uint32_t c = 0; c < H->n_audio_out; c++) {
        const float x = o[(size_t)c * block + i];
        if (!isfinite(x)) {
          nonfinite = 1;
          continue;
        }
        if (fabsf(x) > mag[base + i]) mag[base + i] = fabsf(x);
      }
    if (nonfinite) L->unmeasured = "non-finite-output", L->detail = "the response held a NaN or an infinity";
  }
  if (!L->unmeasured) {
    uint32_t seen_at = UINT32_MAX;
    if (L->by_note) {
      /* the note's first sample above the floor (note-onset.h): the patch's attack is not the plugin's latency */
      seen_at = note_onset_at(mag, horizon, LATENCY_SILENCE);
    } else {
      float peak = 0.0f;
      for (uint32_t i = 0; i < horizon; i++)
        if (mag[i] > peak) peak = mag[i];
      const float floor = peak * LATENCY_ONSET_OF_PEAK > LATENCY_SILENCE ? peak * LATENCY_ONSET_OF_PEAK : LATENCY_SILENCE;
      for (uint32_t i = 0; i < horizon && peak > LATENCY_SILENCE; i++)
        if (mag[i] >= floor) {
          seen_at = i;
          break;
        }
    }
    if (seen_at == UINT32_MAX) {
      L->unmeasured = "silent-output";
      L->detail = L->by_note ? "the note never sounded within the declared latency and the tail" : "the impulse never came out within the declared latency and the tail";
    } else {
      L->measured = seen_at;
    }
  }
  m_deactivate(r->inst);
  m_free(r->inst);
  rig_close(r);
  free(mag);
}

/* The cost against the notes held (OMX_PROBE_NOTES_CURVE, a list of counts), the rate's voiceCurve that plugin-hostd's
 * runner carries into probe output 1.4: the instrument is timed once per count, the way the Pi measurements read Surge
 * XT at 1, 8, 16, 32, 48 and 64 notes (openmixer.org/notes/instruments-on-a-pi-5), so a voice limit shows as the count
 * past which the cost stops growing. An entry the instrument could not be timed at carries its reason and no figures. */
#define NOTE_CURVE_MAX 16
struct note_curve {
  uint32_t n;
  struct cost_at at[NOTE_CURVE_MAX];
};

/* measure_cost's count of notes when set: the curve's, in place of OMX_PROBE_NOTES */
static long cost_held_override;

/** What the plugin costs in steady play: every control stays at its default while the blocks are timed. A plugin may
 * rebuild its state when a control moves (a reverb its delay lines, an equaliser its filters), and a control moved in
 * every block timed that rebuild and not the playing (plugin-hostd#193); what a move does to the audio thread is the
 * real-time sweep's to say.
 * PRE: H names a plugin that can be instantiated at rate; block is positive; C is not NULL.
 * POST: *C holds the figures of the timed blocks, or its unmeasured and detail say why there is none. */
static void measure_cost(struct host *H, double rate, uint32_t block, struct cost_at *C) {
  OMXC_PRE(H && C && rate > 0 && block > 0);
  memset(C, 0, sizeof *C);
  const int instrument = H->instrument;
  if (instrument) {
    const char *n = getenv("OMX_PROBE_NOTES");
    const long held = cost_held_override > 0 ? cost_held_override : n ? atol(n) : 0;
    if (held <= 0) {
      C->unmeasured = "voices-unknown", C->detail = "an instrument with no probe count (OMX_PROBE_NOTES) to hold: no note was held down";
      return;
    }
    C->held = held > (long)MIDI_KEYS ? MIDI_KEYS : (uint32_t)held;
  }
  struct rig *r = rig_open(H, rate, block);
  const uint32_t total = COST_WARMUP_BLOCKS + COST_BLOCKS;
  double *ns = r ? calloc(total, sizeof *ns) : NULL;
  if (r == NULL || ns == NULL) {
    C->unmeasured = r == NULL ? "refused-instantiation" : "probe-error";
    C->detail = r == NULL ? "the plugin would not instantiate for the cost run" : "out of memory for the block times";
    free(ns);
    if (r != NULL) m_free(r->inst);
    rig_close(r);
    return;
  }
  m_activate(r->inst);
  if (instrument) settle_blocks(r, rate, block);
  C->sched = timing_sched_read();
  unsigned seed = 0x636f73u;
  int sounded = 0;
  for (uint32_t b = 0; b < total; b++) {
    /* an instrument's audio inputs get silence: it is timed playing its notes, and what it puts out is its notes,
     * never noise passed through from an input (Surge XT's LV2 has inputs) */
    if (instrument)
      zero_inputs(r);
    else
      for (uint32_t k = 0; k < H->n_audio_in; k++) {
        float *in = rig_in(r, k);
        for (uint32_t i = 0; i < block; i++) {
          seed = seed * 1664525u + 1013904223u;
          in[i] = ((float)(seed >> 8) / 16777216.0f - 0.5f) * 0.5f;
        }
      }
    r->probe_note = !instrument ? 0 : b == 0 ? 3 : note_restrike_due(b, rate, block) ? 4 : 0;
    r->held = C->held;
    rig_prepare(r);
    const int64_t t0 = now_ns();
    m_run(r->inst, block);
    ns[b] = (double)(now_ns() - t0) / (double)block;
    rig_after(r);
    if (instrument && !sounded) {
      const float *o = rig_out(r);
      for (size_t i = 0; i < (size_t)H->n_audio_out * block && !sounded; i++) sounded = fabsf(o[i]) > LATENCY_SILENCE;
    }
  }
  m_deactivate(r->inst);
  m_free(r->inst);
  rig_close(r);
  double *warm = ns, *timed = ns + COST_WARMUP_BLOCKS;
  qsort(warm, COST_WARMUP_BLOCKS, sizeof *warm, by_value);
  qsort(timed, COST_BLOCKS, sizeof *timed, by_value);
  C->warmup_median = percentile_sorted(warm, COST_WARMUP_BLOCKS, 50.0);
  C->median = percentile_sorted(timed, COST_BLOCKS, 50.0);
  C->p95 = percentile_sorted(timed, COST_BLOCKS, COST_PERCENTILE);
  C->min = timed[0];
  C->max = timed[COST_BLOCKS - 1];
  C->blocks = COST_BLOCKS;
  free(ns);
  OMXC_POST(C->min <= C->median && C->median <= C->p95 && C->p95 <= C->max);
  /* an instrument whose held notes never made a sound, from the strike on, was not timed playing: that is no cost under
   * notes (one that sounded and died away, a drum or a decaying patch, was played and is timed) */
  if (instrument && H->n_audio_out > 0 && !sounded)
    C->unmeasured = "silent-output", C->detail = "the held notes never sounded";
}

/* the latency map, in the shape the CLAP prober's line has: per rate, what the plugin reports and what was measured */
static void emit_latency(double rate, const struct latency_at *L) {
  fprintf(jout, ",\"latency\":{\"%.0f\":{\"declaredFrames\":%u,\"declaredFrom\":\"%s\"", rate, L->declared, L->declared_from_port ? "port" : "none");
  if (!L->unmeasured) fprintf(jout, ",\"measuredFrames\":%u", L->measured);
  if (L->by_note) fprintf(jout, ",\"from\":\"note\"");
  if (L->unmeasured) {
    fprintf(jout, ",\"unmeasuredReason\":");
    json_str(jout, L->unmeasured);
    fprintf(jout, ",\"unmeasuredDetail\":");
    json_str(jout, L->detail);
  }
  fprintf(jout, "}}");
}

/* one instance's footprint at the rate: what the resident set grew by at each step of its life, in KB, and a second
 * instance's own part. `got` marks each figure taken; `unmeasured` says why one that should be there is not. */
enum { FP_INSTANTIATE = 1, FP_ACTIVATE = 2, FP_REST = 4, FP_NOTES = 8, FP_SECOND = 16 };
struct footprint {
  unsigned got;
  long instantiate, activate, rest, notes, second;
  unsigned held; /* the notes struck for `notes` */
  char unmeasured[32];
  char detail[96];
};

static long grew(long from) {
  const long now = rss_kb();
  return now < 0 || from < 0 || now < from ? 0 : now - from;
}

static void footprint_blocks(struct rig *r, uint32_t block, unsigned *seed, int strike, uint32_t held) {
  for (uint32_t b = 0; b < FOOTPRINT_BLOCKS; b++) {
    for (uint32_t k = 0; k < r->h->n_audio_in; k++) {
      float *in = rig_in(r, k);
      for (uint32_t i = 0; i < block; i++) {
        *seed = *seed * 1664525u + 1013904223u;
        in[i] = ((float)(*seed >> 8) / 16777216.0f - 0.5f) * 0.5f;
      }
    }
    r->probe_note = strike && b == 0 ? 3 : 0;
    r->held = held;
    rig_prepare(r);
    m_run(r->inst, block);
    rig_after(r);
  }
}

/* One instance through its life, with the readings as it goes, then a second beside it. A figure a step could not reach
 * stays out. */
static void footprint_measure(struct host *H, double rate, uint32_t block, struct footprint *fp) {
  unsigned seed = 0x6d656du;
  malloc_trim(0);
  const long base = rss_kb();
  if (base < 0) {
    snprintf(fp->unmeasured, sizeof fp->unmeasured, "probe-error");
    snprintf(fp->detail, sizeof fp->detail, "the resident set could not be read");
    return;
  }
  struct rig *r = rig_open(H, rate, block);
  if (r == NULL) {
    snprintf(fp->unmeasured, sizeof fp->unmeasured, "refused-instantiation");
    snprintf(fp->detail, sizeof fp->detail, "the plugin would not instantiate for the footprint");
    return;
  }
  fp->instantiate = grew(base), fp->got |= FP_INSTANTIATE;
  m_activate(r->inst);
  fp->activate = grew(base), fp->got |= FP_ACTIVATE;
  footprint_blocks(r, block, &seed, 0, 0);
  fp->rest = grew(base), fp->got |= FP_REST;
  if (H->instrument) {
    const char *n = getenv("OMX_PROBE_NOTES");
    const long held = n ? atol(n) : 0;
    if (held > 0) {
      footprint_blocks(r, block, &seed, 1, held > (long)MIDI_KEYS ? MIDI_KEYS : (uint32_t)held);
      fp->held = held > (long)MIDI_KEYS ? MIDI_KEYS : (uint32_t)held;
      fp->notes = grew(base), fp->got |= FP_NOTES;
    } else {
      snprintf(fp->unmeasured, sizeof fp->unmeasured, "voices-unknown");
      snprintf(fp->detail, sizeof fp->detail, "no probe count (OMX_PROBE_NOTES) of notes to hold");
    }
  }
  const long before = rss_kb();
  struct rig *q = rig_open(H, rate, block);
  if (q != NULL) {
    m_activate(q->inst);
    footprint_blocks(q, block, &seed, 0, 0);
    fp->second = grew(before), fp->got |= FP_SECOND;
  }
}

/* the footprint, from a child of its own: the measure starts from a process no earlier instance grew, and a plugin that
 * dies here costs the rate its figure and nothing else */
static void footprint_rate(struct host *H, double rate, uint32_t block, struct footprint *fp) {
  int fds[2];
  memset(fp, 0, sizeof *fp);
  fflush(NULL);
  if (pipe(fds) != 0) {
    snprintf(fp->unmeasured, sizeof fp->unmeasured, "probe-error");
    snprintf(fp->detail, sizeof fp->detail, "no pipe for the footprint");
    return;
  }
  const pid_t child = fork();
  if (child == 0) {
    struct footprint got;
    close(fds[0]);
    alarm(FOOTPRINT_TIMEOUT_S);
    memset(&got, 0, sizeof got);
    footprint_measure(H, rate, block, &got);
    const ssize_t wrote = write(fds[1], &got, sizeof got);
    _exit(wrote == (ssize_t)sizeof got ? 0 : 1);
  }
  close(fds[1]);
  int status = 0;
  const ssize_t got = child > 0 ? read(fds[0], fp, sizeof *fp) : -1;
  close(fds[0]);
  if (child > 0) waitpid(child, &status, 0);
  if (got != (ssize_t)sizeof *fp) {
    memset(fp, 0, sizeof *fp);
    snprintf(fp->unmeasured, sizeof fp->unmeasured, child > 0 && WIFSIGNALED(status) ? "probe-crashed" : "probe-error");
    snprintf(fp->detail, sizeof fp->detail, "the footprint's child gave no figure (status %d)", status);
  }
}

/* the cost object, in the shape the CLAP prober's line has */
static void emit_cost(double rate, const struct cost_at *C, uint32_t block, int instrument, const struct footprint *fp,
                      const struct note_curve *curve) {
  fprintf(jout, ",\"cost\":{\"stimulus\":\"%s\",\"blockFrames\":%u,\"warmupBlocks\":%u,\"percentile\":%.0f,\"perRate\":{\"%.0f\":{",
          instrument ? "notes-held" : "noise", block, COST_WARMUP_BLOCKS, COST_PERCENTILE, rate);
  if (C->unmeasured) {
    fprintf(jout, "\"unmeasuredReason\":");
    json_str(jout, C->unmeasured);
    fprintf(jout, ",\"unmeasuredDetail\":");
    json_str(jout, C->detail);
  } else {
    fprintf(jout, "\"nsPerSampleMedian\":%.6g,\"nsPerSampleP95\":%.6g,\"nsPerSampleMin\":%.6g,\"nsPerSampleMax\":%.6g,"
                  "\"warmupNsPerSampleMedian\":%.6g,\"blocks\":%u",
            C->median, C->p95, C->min, C->max, C->warmup_median, C->blocks);
    if (C->sched.policy) fprintf(jout, ",\"scheduling\":{\"policy\":\"%s\",\"priority\":%d}", C->sched.policy, C->sched.priority);
  }
  if (instrument && C->held) fprintf(jout, ",\"voices\":{\"held\":%u,\"basis\":\"probe\"}", C->held);
  if (curve && curve->n) {
    fprintf(jout, ",\"voiceCurve\":[");
    for (uint32_t i = 0; i < curve->n; i++) {
      const struct cost_at *k = &curve->at[i];
      fprintf(jout, "%s{\"held\":%u", i ? "," : "", k->held);
      if (k->unmeasured) {
        fprintf(jout, ",\"unmeasuredReason\":");
        json_str(jout, k->unmeasured);
      } else {
        fprintf(jout, ",\"nsPerSampleMedian\":%.6g,\"nsPerSampleP95\":%.6g", k->median, k->p95);
      }
      fprintf(jout, "}");
    }
    fprintf(jout, "]");
  }
  fprintf(jout, ",\"memory\":{");
  const char *sep = "";
  if (fp->got & FP_INSTANTIATE) fprintf(jout, "%s\"afterInstantiateKb\":%ld", sep, fp->instantiate), sep = ",";
  if (fp->got & FP_ACTIVATE) fprintf(jout, "%s\"afterActivateKb\":%ld", sep, fp->activate), sep = ",";
  if (fp->got & FP_REST) fprintf(jout, "%s\"atRestKb\":%ld", sep, fp->rest), sep = ",";
  if (fp->got & FP_NOTES) fprintf(jout, "%s\"notesHeldKb\":%ld,\"notesHeld\":%u,\"basis\":\"probe\"", sep, fp->notes, fp->held), sep = ",";
  if (fp->got & FP_SECOND) fprintf(jout, "%s\"secondInstanceKb\":%ld", sep, fp->second), sep = ",";
  if (fp->unmeasured[0]) {
    fprintf(jout, "%s\"unmeasuredReason\":", sep);
    json_str(jout, fp->unmeasured);
    if (fp->detail[0]) {
      fprintf(jout, ",\"unmeasuredDetail\":");
      json_str(jout, fp->detail);
    }
  }
  fprintf(jout, "}}}}");
}

/* ---- a pass in a child of its own (plugin-qualification#28) ----
 * A plugin may keep what an instance took after the instance is gone: Surge XT's LV2 with its content loaded keeps
 * hundreds of MB, so one process making the instances of every pass grew past a 4 GB Pi in 9 s. Every pass that makes
 * an instance runs in a forked child, which hands its figures back over a pipe and takes the plugin's memory with it
 * when it ends. Under the run's bound (a data limit, and the interposer told to end a process whose allocation is
 * refused, OMX_RT_OOM_EXIT_STATUS) a child that reaches it ends that pass alone: the record carries memory-bound for
 * it and the run goes on. A child that dies any other way takes this process with it, by the same signal or exit
 * status, as a pass in this process always did. */
/* the reason a memory-bound pass carries is a word of the qualification domain (plugin-hostd's contract.d/qualification, item
 * QUALIFICATION_MEASUREMENT_UNMEASURED_REASONS). C only writes it into the record and never switches on it, so the domain
 * marks no item for a codes header and this file spells the word; src/contract-vocabulary-conformance.test.ts holds it to
 * the document's. */
#define MEMORY_BOUND_REASON "memory-bound"

enum pass_end { PASS_DONE, PASS_MEMORY_BOUND, PASS_CRASHED };

/* the signal the last pass that ended PASS_CRASHED died of */
static int g_pass_signal;

/* "worker crashed (SIG...)", the prober's sentence for a death (probe-json.ts reads it as probe-crashed) */
static const char *crash_detail(int sig) {
  switch (sig) {
  case SIGSEGV: return "worker crashed (SIGSEGV)";
  case SIGABRT: return "worker crashed (SIGABRT)";
  case SIGBUS: return "worker crashed (SIGBUS)";
  case SIGFPE: return "worker crashed (SIGFPE)";
  case SIGILL: return "worker crashed (SIGILL)";
  case SIGKILL: return "worker crashed (SIGKILL)";
  default: return "worker crashed (a signal)";
  }
}

/* the write end of the running pass's pipe, in its child; -1 in this process */
static int g_pass_fd = -1;

/* What the pass has so far, handed back before it goes on: a pass ended at the bound keeps what it sent last. */
static void pass_progress(const void *ctx, size_t size) {
  if (g_pass_fd < 0) return;
  const char *p = ctx;
  for (size_t done = 0; done < size;) {
    const ssize_t n = write(g_pass_fd, p + done, size - done);
    if (n <= 0) return;
    done += (size_t)n;
  }
}

/* What a pass changes beyond its own context, carried back from its child to the run (carry_out, carry_in below). */
static void carry_out(int fd);
static void carry_in(int fd);

/* A pass in a child of its own. A death by a signal ends the run with that signal (the passes the verdict rests on:
 * a plugin that crashes there crashed) unless survive is set: then the pass ends PASS_CRASHED, g_pass_signal names
 * the signal, and the run goes on (the latency and cost passes, after the verdict's, #28). */
static enum pass_end pass_in_child(void (*fn)(void *), void *ctx, size_t size, int survive) {
  int fds[2], carry[2];
  fflush(NULL);
  void *got = malloc(size);
  if (got == NULL || pipe(fds) != 0) { /* no child to be had: the pass in this process, as before */
    free(got);
    fn(ctx);
    return PASS_DONE;
  }
  if (pipe(carry) != 0) {
    close(fds[0]);
    close(fds[1]);
    free(got);
    fn(ctx);
    return PASS_DONE;
  }
  const pid_t child = fork();
  if (child < 0) {
    close(fds[0]);
    close(fds[1]);
    close(carry[0]);
    close(carry[1]);
    free(got);
    fn(ctx);
    return PASS_DONE;
  }
  if (child == 0) {
    close(fds[0]);
    close(carry[0]);
    g_pass_fd = fds[1];
    fn(ctx);
    pass_progress(ctx, size);
    carry_out(carry[1]);
    fflush(NULL);
    _exit(0);
  }
  close(fds[1]);
  close(carry[1]);
  size_t have = 0;
  for (;;) { /* every whole context the child sent, the last one kept */
    const ssize_t n = read(fds[0], (char *)got + have, size - have);
    if (n <= 0) break;
    have += (size_t)n;
    if (have == size) memcpy(ctx, got, size), have = 0;
  }
  close(fds[0]);
  free(got);
  carry_in(carry[0]);
  close(carry[0]);
  int status = 0;
  while (waitpid(child, &status, 0) < 0 && errno == EINTR) {
  }
  if (WIFEXITED(status) && WEXITSTATUS(status) == 0) return PASS_DONE;
  if (WIFEXITED(status) && WEXITSTATUS(status) == OMX_RT_OOM_EXIT_STATUS) return PASS_MEMORY_BOUND;
  if (survive && WIFSIGNALED(status)) {
    g_pass_signal = WTERMSIG(status);
    return PASS_CRASHED;
  }
  fflush(NULL);
  if (WIFSIGNALED(status)) {
    signal(WTERMSIG(status), SIG_DFL);
    raise(WTERMSIG(status));
  }
  _exit(WIFEXITED(status) ? WEXITSTATUS(status) : 1);
}

static enum pass_end in_child(void (*fn)(void *), void *ctx, size_t size) { return pass_in_child(fn, ctx, size, 0); }

/* what every pass reads of the run */
static struct {
  struct host *H;
  double rate;
  uint32_t block;
  int use_noise, warmup_blocks, measured_blocks;
  uint32_t n_audio_out;
} g_run;

/* What a pass changes beyond its own context: the host's worker and patch counters, the feature a strict host refused
 * it for (a pointer into the required list made before the fork, so the same in the parent), and the ABI guard's
 * record of a clobber. Without it a pass in a child measures and the run forgets: no worker jobs, no refusal named, no
 * clobber named (#28). */
struct pass_carry {
  long worker_jobs, worker_responses, worker_dropped, patch_sets, note_events;
  int worker_interface;
  const char *refused;
  struct omx_abi_guard abi;
};

static void carry_out(int fd) {
  struct pass_carry c;
  memset(&c, 0, sizeof c);
  const struct host *h = g_run.H;
  if (h != NULL) {
    c.worker_jobs = h->worker_jobs, c.worker_responses = h->worker_responses, c.worker_dropped = h->worker_dropped;
    c.patch_sets = h->patch_sets, c.note_events = h->note_events, c.worker_interface = h->worker_interface;
    c.refused = h->refused;
  }
  memcpy(&c.abi, &g_abi, sizeof c.abi);
  const char *p = (const char *)&c;
  for (size_t done = 0; done < sizeof c;) {
    const ssize_t n = write(fd, p + done, sizeof c - done);
    if (n <= 0) return;
    done += (size_t)n;
  }
}

static void carry_in(int fd) {
  struct pass_carry c;
  size_t have = 0;
  while (have < sizeof c) {
    const ssize_t n = read(fd, (char *)&c + have, sizeof c - have);
    if (n <= 0) return; /* the child died before it said: what it changed is gone with it */
    have += (size_t)n;
  }
  struct host *h = g_run.H;
  if (h != NULL) {
    h->worker_jobs = c.worker_jobs, h->worker_responses = c.worker_responses, h->worker_dropped = c.worker_dropped;
    h->patch_sets = c.patch_sets, h->note_events = c.note_events, h->worker_interface = c.worker_interface;
    h->refused = c.refused;
  }
  memcpy(&g_abi, &c.abi, sizeof g_abi);
}

/* lifecycle: instantiate and destroy, counting what does not come back; the counts sent after every cycle */
struct lifecycle_pass {
  int cycles, instantiated, failed, threads_before, threads_after_first, threads_after;
};

static void lifecycle_pass(void *v) {
  struct lifecycle_pass *L = v;
  L->threads_before = count_threads();
  L->threads_after_first = -1;
  for (int c = 0; c < L->cycles; c++) {
    struct rig *ci = rig_open(g_run.H, g_run.rate, g_run.block);
    if (ci == NULL) {
      L->failed++;
    } else {
      m_activate(ci->inst);
      if (c == 0) L->threads_after_first = count_threads();
      m_deactivate(ci->inst);
      m_free(ci->inst);
      rig_close(ci);
      L->instantiated++;
    }
    L->threads_after = count_threads();
    pass_progress(L, sizeof *L);
  }
  L->threads_after = count_threads();
}

/* one repeat of the rt-safety pass */
struct rt_pass {
  unsigned rng;
  int want_events, swept, n_seen;
  uint64_t allocs, locks, syscalls;
  uint64_t other_allocs, other_locks, other_syscalls;
  struct omx_rt_event seen[OMX_RT_EV_MAX];
};

static void rt_pass(void *v) {
  struct rt_pass *R = v;
  struct rig *inst = rig_open(g_run.H, g_run.rate, g_run.block);
  if (inst == NULL) return;
  /* Every port gets the buffer type it actually expects (rig_open). An atom port handed a float* is a segfault, not a
   * measurement — LSP's equalisers carry two of them beside 196 control ports, which is how this was found.
   * A -20 dBFS tone, so the plugin has real signal rather than silence: a gate or an expander given silence never
   * leaves its quiet branch and would measure as RT-clean while its loud path allocates. */
  fill_input(inst, &R->rng, g_run.use_noise, g_run.block, g_run.rate, 0);
  m_activate(inst->inst);
  for (int b = 0; b < g_run.warmup_blocks; b++) {
    rig_prepare(inst);
    m_run(inst->inst, g_run.block);
    rig_after(inst);
  }
  if (rt_reset) rt_reset();
  for (int b = 0; b < g_run.measured_blocks; b++) {
    /* Sweep every control input, and every patch:writable parameter, across its FULL declared range as the blocks go
     * by: this judges what allocates when a control crosses a threshold, not level, so it is not bounded like the
     * soak. */
    const float t = (float)b / (float)g_run.measured_blocks;
    if (rig_sweep(inst, t, 0) > 0) R->swept = 1;
    rig_prepare(inst);
    if (rt_begin) rt_begin();
    m_run(inst->inst, g_run.block);
    if (rt_end) rt_end();
    rig_after(inst);
  }
  if (rt_counts) rt_counts(&R->allocs, &R->locks, &R->syscalls);
  if (rt_other_counts) rt_other_counts(&R->other_allocs, &R->other_locks, &R->other_syscalls);
  if (rt_events && R->want_events) R->n_seen = rt_events(R->seen, OMX_RT_EV_MAX);
  m_deactivate(inst->inst);
  m_free(inst->inst);
  rig_close(inst);
}

/* the note sweep: a plugin with a MIDI input, played, counted apart */
struct note_pass {
  unsigned rng;
  int played, nonfinite, n_seen;
  long events;
  uint64_t allocs, locks, syscalls;
  struct omx_rt_event seen[OMX_RT_EV_MAX];
};

static void note_pass(void *v) {
  struct note_pass *N = v;
  struct rig *ni = rig_open(g_run.H, g_run.rate, g_run.block);
  if (ni == NULL) return;
  fill_input(ni, &N->rng, g_run.use_noise, g_run.block, g_run.rate, 0);
  m_activate(ni->inst);
  for (int b = 0; b < g_run.warmup_blocks; b++) {
    rig_prepare(ni);
    m_run(ni->inst, g_run.block);
    rig_after(ni);
  }
  const long before = g_run.H->note_events;
  if (rt_reset) rt_reset();
  for (int b = 0; b < g_run.measured_blocks; b++) {
    ni->note_block = b;
    rig_prepare(ni);
    if (rt_begin) rt_begin();
    m_run(ni->inst, g_run.block);
    if (rt_end) rt_end();
    rig_after(ni);
    if (g_run.n_audio_out > 0) {
      const float *o = rig_out(ni);
      for (uint32_t f = 0; f < g_run.block; f++)
        if (!isfinite(o[f])) N->nonfinite = 1;
    }
  }
  N->events = g_run.H->note_events - before;
  if (rt_counts) rt_counts(&N->allocs, &N->locks, &N->syscalls);
  if (rt_events) N->n_seen = rt_events(N->seen, OMX_RT_EV_MAX);
  N->played = 1;
  m_deactivate(ni->inst);
  m_free(ni->inst);
  rig_close(ni);
}

/* rate support at one rate: instantiate and RUN, the output finite and its level read */
struct rate_pass {
  double rate;
  unsigned rng;
  int ok, nonfinite;
  double rms_out;
};

static void rate_pass(void *v) {
  struct rate_pass *P = v;
  const uint32_t block = g_run.block;
  P->rms_out = -1.0;
  struct rig *pr = rig_open(g_run.H, P->rate, block);
  if (pr == NULL) return;
  m_activate(pr->inst);
  double sum = 0.0;
  const char *pb = getenv("OMX_PROBE_BLOCKS");
  const int probe_blocks = pb ? atoi(pb) : 96;
  const int probe_settle = probe_blocks / 3;
  for (int b2 = 0; b2 < probe_blocks; b2++) {
    fill_input(pr, &P->rng, g_run.use_noise, block, P->rate, (long)b2 * block);
    rig_prepare(pr);
    m_run(pr->inst, block);
    rig_after(pr);
    if (b2 >= probe_settle && g_run.n_audio_out > 0) {
      const float *o = rig_out(pr);
      for (uint32_t f = 0; f < block; f++) {
        const float x = o[f];
        if (!isfinite(x)) P->nonfinite = 1;
        else sum += (double)x * (double)x;
      }
    }
  }
  P->rms_out = g_run.n_audio_out ? sqrt(sum / ((double)(probe_blocks - probe_settle) * block)) : -1.0;
  P->ok = 1;
  m_deactivate(pr->inst);
  m_free(pr->inst);
  rig_close(pr);
}

/* latency, and cost (at the curve's count when held > 0), each in a child of its own */
struct latency_pass {
  struct latency_at at;
};

static void latency_pass(void *v) {
  measure_latency(g_run.H, g_run.rate, g_run.block, &((struct latency_pass *)v)->at);
}

struct cost_pass {
  long held;
  struct cost_at at;
};

/** The cost, in the child of its own.
 * PRE: v is a struct cost_pass, not NULL, and this is the child the pass was started in. POST: its `at` holds measure_cost's
 * figures or its word why there are none, at `held` notes when held is above 0. */
static void cost_pass(void *v) {
  OMXC_PRE(v);
  struct cost_pass *C = v;
  if (C->held > 0) cost_held_override = C->held;
  measure_cost(g_run.H, g_run.rate, g_run.block, &C->at);
  cost_held_override = 0;
  OMXC_POST(C->at.unmeasured || C->at.blocks > 0);
}

static void latency_in_child(struct latency_at *L) {
  struct latency_pass p;
  memset(&p, 0, sizeof p);
  const enum pass_end end = pass_in_child(latency_pass, &p, sizeof p, 1);
  if (end == PASS_MEMORY_BOUND) {
    memset(&p, 0, sizeof p);
    p.at.unmeasured = MEMORY_BOUND_REASON;
    p.at.detail = "the latency run took the plugin past the run's memory bound";
  } else if (end == PASS_CRASHED) {
    memset(&p, 0, sizeof p);
    p.at.unmeasured = "probe-crashed";
    p.at.detail = crash_detail(g_pass_signal);
  }
  *L = p.at;
}

static void cost_in_child(long held, struct cost_at *C) {
  struct cost_pass p;
  memset(&p, 0, sizeof p);
  p.held = held;
  const enum pass_end end = pass_in_child(cost_pass, &p, sizeof p, 1);
  if (end == PASS_MEMORY_BOUND) {
    memset(&p.at, 0, sizeof p.at);
    p.at.unmeasured = MEMORY_BOUND_REASON;
    p.at.detail = "the cost run took the plugin past the run's memory bound";
  } else if (end == PASS_CRASHED) {
    memset(&p.at, 0, sizeof p.at);
    p.at.unmeasured = "probe-crashed";
    p.at.detail = crash_detail(g_pass_signal);
  }
  if (end != PASS_DONE && held > 0) p.at.held = (uint32_t)held; /* the curve's count, kept for its unmeasured point */
  *C = p.at;
}

/* ---- the state check (state-restore.h) ----
 * An LV2 plugin's state is its control inputs, which the host keeps and restores, and the properties it stores through
 * state:interface (its patch:writable parameters among them). The check sets every control input and every
 * patch:writable parameter away from its default, saves the properties beside the ports, restores both into a fresh
 * instance, and saves that instance again: every property must come back as it was saved. A plugin with no
 * state:interface and no patch:writable parameter keeps nothing beyond its ports, and has nothing to check. */

struct state_prop {
  LV2_URID key, type;
  uint32_t flags;
  size_t size;
  void *value;
};

struct state_props {
  struct state_prop *p;
  uint32_t n, cap;
  size_t bytes;
  int cut; /* the plugin stored past STATE_BLOB_MAX */
};

/**
 * LV2_State_Store_Function: keeps a copy of one property, in the place of an earlier one of the same key.
 * PRE: `handle` is a state_props, and `value` is given unless `size` is 0.
 * POST: the properties kept fit their room and STATE_BLOB_MAX.
 */
static LV2_State_Status state_store(LV2_State_Handle handle, uint32_t key, const void *value, size_t size, uint32_t type, uint32_t flags) {
  OMXC_PRE(handle && (value || size == 0));
  struct state_props *s = handle;
  if (s->bytes + size > STATE_BLOB_MAX) {
    s->cut = 1;
    return LV2_STATE_ERR_NO_SPACE;
  }
  struct state_prop *to = NULL;
  for (uint32_t i = 0; i < s->n && !to; i++)
    if (s->p[i].key == key) to = &s->p[i], s->bytes -= to->size, free(to->value);
  if (!to) {
    if (s->n == s->cap) {
      const uint32_t cap = s->cap ? s->cap * 2 : 16;
      struct state_prop *grown = realloc(s->p, cap * sizeof *grown);
      if (!grown) return LV2_STATE_ERR_NO_SPACE;
      s->p = grown, s->cap = cap;
    }
    to = &s->p[s->n++];
  }
  to->key = key, to->type = type, to->flags = flags, to->size = size;
  to->value = malloc(size ? size : 1);
  if (!to->value) return LV2_STATE_ERR_NO_SPACE;
  memcpy(to->value, value, size);
  s->bytes += size;
  OMXC_POST(s->n <= s->cap && s->bytes <= STATE_BLOB_MAX);
  return LV2_STATE_SUCCESS;
}

/**
 * LV2_State_Retrieve_Function: the property stored under `key`.
 * PRE: `handle` is a state_props, and `size`, `type` and `flags` are given.
 * POST: none: NULL is the answer for a key that was never stored.
 */
static const void *state_retrieve(LV2_State_Handle handle, uint32_t key, size_t *size, uint32_t *type, uint32_t *flags) {
  OMXC_PRE(handle && size && type && flags);
  const struct state_props *s = handle;
  for (uint32_t i = 0; i < s->n; i++)
    if (s->p[i].key == key) {
      *size = s->p[i].size, *type = s->p[i].type, *flags = s->p[i].flags;
      return s->p[i].value;
    }
  return NULL;
}

/**
 * A property's value as a number, when its type is one; 0 when it is not.
 * PRE: `h`, `p` and `v` are given.
 * POST: none: `v` is written only when the answer is 1.
 */
static int state_prop_number(const struct host *h, const struct state_prop *p, double *v) {
  OMXC_PRE(h && p && v);
  if (p->type == h->u_float && p->size == sizeof(float)) return *v = *(const float *)p->value, 1;
  if (p->type == h->u_double && p->size == sizeof(double)) return *v = *(const double *)p->value, 1;
  if (p->type == h->u_int && p->size == sizeof(int32_t)) return *v = *(const int32_t *)p->value, 1;
  if (p->type == h->u_long && p->size == sizeof(int64_t)) return *v = (double)*(const int64_t *)p->value, 1;
  if (p->type == h->u_bool && p->size == sizeof(int32_t)) return *v = *(const int32_t *)p->value, 1;
  return 0;
}

/**
 * What the plugin stores through state:interface, into `out`; the plugin's status, LV2_STATE_SUCCESS when it has
 * none.
 * PRE: `r` and `out` are given.
 * POST: none: the status is the plugin's own.
 */
static LV2_State_Status state_save_props(struct rig *r, struct state_props *out) {
  OMXC_PRE(r && out);
  const LV2_State_Interface *si = m_extension_data(r->inst, LV2_STATE__interface);
  const LV2_Feature map = { LV2_URID__map, &r->h->map };
  const LV2_Feature *const features[] = { &map, NULL };
  return si && si->save ? si->save(r->handle, state_store, out, LV2_STATE_IS_POD | LV2_STATE_IS_PORTABLE, features) : LV2_STATE_SUCCESS;
}

/**
 * What the plugin takes back through state:interface; its status, LV2_STATE_SUCCESS when it has none.
 * PRE: `r` and `from` are given.
 * POST: none: the status is the plugin's own.
 */
static LV2_State_Status state_restore_props(struct rig *r, struct state_props *from) {
  OMXC_PRE(r && from);
  const LV2_State_Interface *si = m_extension_data(r->inst, LV2_STATE__interface);
  const LV2_Feature map = { LV2_URID__map, &r->h->map };
  const LV2_Feature *const features[] = { &map, NULL };
  return si && si->restore ? si->restore(r->handle, state_retrieve, from, LV2_STATE_IS_POD | LV2_STATE_IS_PORTABLE, features) : LV2_STATE_SUCCESS;
}

/**
 * Frees every property kept.
 * PRE: `s` is given.
 * POST: `s` holds nothing and can be filled again.
 */
static void state_props_free(struct state_props *s) {
  OMXC_PRE(s);
  for (uint32_t i = 0; i < s->n; i++) free(s->p[i].value);
  free(s->p);
  memset(s, 0, sizeof *s);
  OMXC_POST(s->n == 0 && s->p == NULL && s->bytes == 0);
}

/**
 * The instance saved again after the restore: every property saved first must be there, of the same type and value.
 * PRE: `r`, `saved`, `stage` and `s` are given.
 * POST: 1 only when every property saved was compared.
 */
static int state_props_compare(struct rig *r, const struct state_props *saved, const char *stage, double rate, struct state_restore *s) {
  OMXC_PRE(r && saved && stage && s);
  struct state_props again = { 0 };
  state_stage(s, stage, rate);
  const LV2_State_Status st = state_save_props(r, &again);
  for (uint32_t i = 0; i < saved->n; i++) {
    const struct state_prop *a = &saved->p[i], *b = NULL;
    for (uint32_t k = 0; k < again.n && !b; k++)
      if (again.p[k].key == a->key) b = &again.p[k];
    if (st == LV2_STATE_SUCCESS && b && b->type == a->type && b->size == a->size && !memcmp(a->value, b->value, a->size)) continue;
    const char *name = omx_lv2_urid_unmap(a->key);
    s->outcome = STATE_LOST;
    snprintf(s->param, sizeof s->param, "%s", name ? name : "an unmapped key");
    double va = 0.0, vb = 0.0;
    if (b && state_prop_number(r->h, a, &va) && state_prop_number(r->h, b, &vb)) s->has_values = 1, s->saved = va, s->restored = vb;
    if (st != LV2_STATE_SUCCESS)
      snprintf(s->detail, sizeof s->detail, "state:interface save returned %d after the restore", (int)st);
    else if (!b)
      snprintf(s->detail, sizeof s->detail, "%.100s was saved, and is not saved again after the restore", s->param);
    else if (s->has_values)
      snprintf(s->detail, sizeof s->detail, "%.100s did not come back at %.20s: saved %.9g, restored %.9g", s->param, stage, va, vb);
    else
      snprintf(s->detail, sizeof s->detail, "%.100s did not come back at %.20s: its bytes differ", s->param, stage);
    state_props_free(&again);
    return 0;
  }
  s->properties = saved->n;
  state_props_free(&again);
  OMXC_POST(s->properties == saved->n);
  return 1;
}

/**
 * Activated, every patch:Set it is to get delivered on silence, then the fixed render: STATE_RENDER_BLOCKS blocks of
 * seeded noise on every audio input, every audio output kept in `out`; the samples kept.
 * PRE: `r` and `out` are given.
 * POST: no more than `cap` samples are kept.
 */
static size_t state_render(struct rig *r, float *out, size_t cap) {
  OMXC_PRE(r && out);
  const struct host *h = r->h;
  const uint32_t settle = (uint32_t)(h->n_params / PATCH_SETS_PER_BLOCK) + 1u;
  size_t kept = 0;
  unsigned rng = 0x737461u;
  m_activate(r->inst);
  for (uint32_t b = 0; b < settle; b++) {
    zero_inputs(r);
    rig_prepare(r);
    m_run(r->inst, r->block);
    rig_after(r);
  }
  for (uint32_t b = 0; b < STATE_RENDER_BLOCKS; b++) {
    fill_input(r, &rng, 1, r->block, 0.0, 0);
    rig_prepare(r);
    m_run(r->inst, r->block);
    rig_after(r);
    const float *o = rig_out(r);
    for (size_t i = 0; i < (size_t)h->n_audio_out * r->block && kept < cap; i++) out[kept++] = o[i];
  }
  m_deactivate(r->inst);
  OMXC_POST(kept <= cap);
  return kept;
}

/**
 * The largest distance between two renders of `n` samples; infinite when a sample of either is not finite.
 * PRE: both renders are given unless `n` is 0.
 * POST: never below 0.
 */
static double state_max_diff(const float *a, const float *b, size_t n) {
  OMXC_PRE((a && b) || n == 0);
  double worst = 0.0;
  for (size_t i = 0; i < n; i++) {
    const double d = isfinite(a[i]) && isfinite(b[i]) ? fabs((double)a[i] - (double)b[i]) : INFINITY;
    if (d > worst) worst = d;
  }
  OMXC_POST(worst >= 0.0);
  return worst;
}

/**
 * Frees an instance of the check and its rig.
 * PRE: none: NULL is nothing to close.
 * POST: none: `r` is freed.
 */
static void state_close(struct rig *r) {
  if (r == NULL) return;
  m_free(r->inst);
  rig_close(r);
}

/**
 * A fresh instance at `rate` restored: the control inputs set by the host, the properties by the plugin; NULL, the
 * check failed at its stage, when the plugin refused.
 * PRE: `controls`, `saved` and `s` are given, `rate` is above 0 and the run holds its host.
 * POST: an instance is returned only while the check has lost nothing.
 */
static struct rig *state_restored(double rate, const float *controls, struct state_props *saved, struct state_restore *s) {
  OMXC_PRE(controls && saved && s && rate > 0 && g_run.H);
  struct host *H = g_run.H;
  struct rig *r = rig_open(H, rate, g_run.block);
  if (r == NULL) {
    s->outcome = STATE_LOST;
    snprintf(s->detail, sizeof s->detail, "the plugin did not instantiate again at %.0f Hz for the restore", rate);
    return NULL;
  }
  for (uint32_t i = 0; i < H->n_ports; i++)
    if (H->pk[i] == PK_CONTROL_IN) r->controls[i] = controls[i];
  const LV2_State_Status st = state_restore_props(r, saved);
  if (st != LV2_STATE_SUCCESS) {
    s->outcome = STATE_LOST;
    snprintf(s->detail, sizeof s->detail, "state:interface restore returned %d on the state the plugin saved", (int)st);
    state_close(r);
    return NULL;
  }
  OMXC_POST(s->outcome != STATE_LOST);
  return r;
}

/**
 * The check itself, in the child (state_restore_in_child): `s` holds the rates and the reproducer on entry.
 * PRE: `s` holds a rate and the run holds its host.
 * POST: a check that reached its last stage is ok or lost.
 */
static void state_check(void *ctx, struct state_restore *s) {
  OMXC_PRE(s && s->rate > 0 && g_run.H);
  (void)ctx;
  struct host *H = g_run.H;
  const size_t cap = (size_t)STATE_RENDER_BLOCKS * g_run.block * (H->n_audio_out ? H->n_audio_out : 1);
  float *render_a = calloc(cap, sizeof(float)), *render_b = calloc(cap, sizeof(float)), *render_c = calloc(cap, sizeof(float));
  float *controls = calloc(H->n_ports ? H->n_ports : 1, sizeof(float));
  struct state_props saved = { 0 };

  state_stage(s, "set", s->rate);
  struct rig *a = rig_open(H, s->rate, g_run.block);
  if (a == NULL || !render_a || !render_b || !render_c || !controls) {
    s->outcome = STATE_NOT_ATTEMPTED;
    snprintf(s->detail, sizeof s->detail, a ? "no memory for the renders" : "the plugin did not instantiate");
    return;
  }
  if (m_extension_data(a->inst, LV2_STATE__interface) == NULL && H->n_params == 0) {
    s->outcome = STATE_NOT_ATTEMPTED;
    snprintf(s->detail, sizeof s->detail, "no state:interface and no patch:writable parameter: its state is its control inputs, which the host restores");
    state_close(a);
    return;
  }
  /* every control input and every patch:writable parameter away from its default */
  for (uint32_t i = 0; i < H->n_ports; i++)
    if (H->pk[i] == PK_CONTROL_IN && !isnan(H->mins[i]) && !isnan(H->maxes[i]) && H->maxes[i] > H->mins[i]) {
      a->controls[i] = (float)state_away(H->mins[i], H->maxes[i], isnan(H->defs[i]) ? H->mins[i] : H->defs[i], H->is_int[i] || H->is_toggled[i]);
      s->params++;
    }
  for (int k = 0; k < H->n_params; k++) {
    const struct param *p = &H->params[k];
    a->pvals[k] = state_away(p->lo, p->hi, p->def, p->type == H->u_int || p->type == H->u_long || p->type == H->u_bool);
  }
  a->patch_live = H->n_params > 0;
  for (uint32_t i = 0; i < H->n_ports; i++) controls[i] = a->controls[i];
  /* the saved instance's render (its patch:Set delivered first), then its state */
  const size_t kept_a = state_render(a, render_a, cap);
  state_stage(s, "save", s->rate);
  const LV2_State_Status st = state_save_props(a, &saved);
  state_close(a);
  if (st != LV2_STATE_SUCCESS) {
    s->outcome = STATE_LOST;
    snprintf(s->detail, sizeof s->detail, saved.cut ? "the plugin stored a state larger than %u bytes" : "state:interface save returned %d",
             saved.cut ? (unsigned)STATE_BLOB_MAX : (unsigned)st);
    return;
  }

  /* a fresh instance at the same rate: every property, then the render */
  state_stage(s, "restore", s->rate);
  struct rig *b = state_restored(s->rate, controls, &saved, s);
  if (b == NULL || !state_props_compare(b, &saved, "params", s->rate, s)) {
    state_close(b);
    return;
  }
  state_stage(s, "render", s->rate);
  const size_t kept_b = state_render(b, render_b, cap);
  state_close(b);
  /* the render is compared only where a second restored instance renders the same as the first */
  struct state_restore scratch = *s;
  struct rig *c = state_restored(s->rate, controls, &saved, &scratch);
  const size_t kept_c = c ? state_render(c, render_c, cap) : 0;
  state_close(c);
  if (kept_a && kept_a == kept_b && kept_b == kept_c) {
    const double noise = state_max_diff(render_b, render_c, kept_b);
    s->render_max_diff = state_max_diff(render_a, render_b, kept_a);
    if (noise > STATE_RENDER_TOLERANCE) {
      s->render = STATE_RENDER_NONDETERMINISTIC, s->render_max_diff = noise;
    } else if (s->render_max_diff > STATE_RENDER_TOLERANCE) {
      s->render = STATE_RENDER_DIFFERS;
      s->outcome = STATE_LOST;
      snprintf(s->detail, sizeof s->detail, "every property came back, the render did not: %.9g apart at most", s->render_max_diff);
      return;
    } else {
      s->render = STATE_RENDER_SAME;
    }
  }

  /* a fresh instance at another rate: restored, activated there, every property saved again */
  state_stage(s, "restore-at-rate", s->other_rate);
  struct rig *d = state_restored(s->other_rate, controls, &saved, s);
  if (d == NULL) return;
  m_activate(d->inst);
  const int same = state_props_compare(d, &saved, "params-at-rate", s->other_rate, s);
  m_deactivate(d->inst);
  state_close(d);
  if (same) {
    s->outcome = STATE_OK;
    s->stage[0] = 0, s->stage_rate = 0;
  }
  state_props_free(&saved);
  OMXC_POST(s->outcome == STATE_OK || s->outcome == STATE_LOST);
}

/**
 * The check of the run's plugin at the run's rate and block, from a child of its own; the reproducer is this
 * program's own invocation of it, under the LV2_PATH it read.
 * PRE: `uri` and `s` are given and the run has its rate.
 * POST: the outcome is one of enum state_outcome.
 */
static void state_restore_run(const char *uri, struct state_restore *s) {
  OMXC_PRE(uri && s && g_run.rate > 0);
  memset(s, 0, sizeof *s);
  s->rate = g_run.rate;
  s->other_rate = state_other_rate(s->rate, NULL, 0);
  const char *path = getenv("LV2_PATH");
  snprintf(s->reproducer, sizeof s->reproducer, "%s%s%slv2_measure --state-restore %s %.0f %u", path ? "LV2_PATH=" : "", path ? path : "",
           path ? " " : "", uri, s->rate, g_run.block);
  s->outcome = STATE_NOT_ATTEMPTED;
  state_restore_in_child(state_check, NULL, s);
  OMXC_POST(s->outcome >= STATE_NOT_ATTEMPTED && s->outcome <= STATE_TIMEOUT);
}

/**
 * One JSON string to the output stream (state_restore_emit's writer).
 * PRE: `s` is given.
 * POST: none: the stream's errors are read at main's flush.
 */
static void jout_string(const char *s) {
  OMXC_PRE(s);
  json_str(jout, s);
}

/**
 * Prints how the program is called.
 * PRE: `out` and `self` are given.
 * POST: none.
 */
static void usage(FILE *out, const char *self) {
  OMXC_PRE(out && self);
  fprintf(out,
          "usage: %s [flags] <plugin-uri> [rate] [block] [cycles] [repeats]\n"
          "       %s --pin <plugin-uri>\n"
          "       %s --state-restore <plugin-uri> [rate] [block]   (the state check alone: one {\"uri\",\"stateRestore\"} line,\n"
          "          exit 1 when the state did not come back)\n"
          "       %s --help\n\n%s",
          self, self, self, self, LV2_MEASURE_OPTIONS_HELP);
}

/**
 * The measurer: `--pin` names one plugin's files; otherwise one plugin is measured at the run's rate and block and its
 * document is written to the output stream.
 *
 * PRE: the command line as C gives it, `argc` at least 1 and `argv[argc]` NULL.
 * POST: 0 only once the whole document is written and flushed with the stream in no error; 1 for a command line or
 * options it refuses (said on standard error), and `--pin`'s own status for a pin run.
 */
int main(int argc, char **argv) {
  OMXC_PRE(argc >= 1 && argv != NULL && argv[argc] == NULL);
  /* A Qt plugin aborts at instantiate when it finds no display (synthv1, samplv1, padthv1, drumkv1). The console's hosts
   * on a Zynthian run under its X server; this measurer runs without one, so a display-less run names Qt's offscreen
   * platform, which instantiates as the X server does. A display or a platform already named is left as it is. */
  if (getenv("DISPLAY") == NULL && getenv("WAYLAND_DISPLAY") == NULL) setenv("QT_QPA_PLATFORM", PHD_HEADLESS_QT_PLATFORM, 0);
  /* lilv refuses a relative LV2_PATH segment and the world it leaves is a null dereference: resolve them first. */
  if (lv2_path_resolve_env() != 0) {
    fprintf(stderr, "lv2-measure: cannot resolve LV2_PATH against the working directory: %s\n", strerror(errno));
    return 1;
  }
  /* The flags anywhere on the line, the positionals in their order. */
  const char *pos[5] = {NULL};
  int npos = 0, pin = 0, state_only = 0;
  lv2_measure_options_init(&g_opts);
  for (int i = 1; i < argc;) {
    const char *why = NULL;
    if (!strcmp(argv[i], "--help")) {
      usage(stdout, argv[0]);
      return 0;
    }
    if (!strcmp(argv[i], "--pin")) {
      pin = 1;
      i++;
      continue;
    }
    if (!strcmp(argv[i], "--state-restore")) {
      state_only = 1;
      i++;
      continue;
    }
    const int taken = lv2_measure_option_parse(&g_opts, argc, argv, &i, &why);
    if (taken < 0) {
      fprintf(stderr, "lv2-measure: %s: %s\n", argv[i], why);
      return 1;
    }
    if (taken > 0) continue;
    if (!strncmp(argv[i], "--", 2) || npos == 5) {
      fprintf(stderr, "lv2-measure: unexpected argument: %s\n", argv[i]);
      usage(stderr, argv[0]);
      return 1;
    }
    pos[npos++] = argv[i++];
  }
  if (npos < 1 || (pin && npos != 1)) {
    usage(stderr, argv[0]);
    return 1;
  }
  if (pin) return pin_only(pos[0]);
  const char *uri = pos[0];
  const double rate = pos[1] ? atof(pos[1]) : 192000.0;
  const uint32_t block = pos[2] ? (uint32_t)atoi(pos[2]) : 512;
  const int cycles = pos[3] ? atoi(pos[3]) : 20;
  /* RT safety is measured REPEATS times and reported as the worst case. A single
   * sample is not a measurement here: LSP's gate swings between 0 and 74 allocations
   * across identical runs, so one clean run would have licensed it onto the RT
   * thread. The max is what an operator actually risks. */
  const int repeats = pos[4] ? atoi(pos[4]) : 3;

  /* The options the provider is handed, refused here rather than as a plugin that would not
   * instantiate: what the provider checks, and block lengths whose minimum passes the maximum. */
  if (g_opts.feature.log.mode == OMX_LV2_LOG_ROUTE) g_opts.feature.log.sink = log_to_stderr;
  if (g_opts.feature.log.mode == OMX_LV2_LOG_CAPTURE) {
    g_capture = calloc(1, g_opts.capture_bytes);
    g_opts.feature.log.capture = g_capture;
    g_opts.feature.log.capture_size = g_capture ? g_opts.capture_bytes : 0;
  }
  {
    const struct omx_lv2_feature_options *fo = &g_opts.feature;
    const uint32_t lo = fo->block.min ? fo->block.min : block, hi = fo->block.max ? fo->block.max : block;
    if (omx_lv2_feature_options_check(fo) != 0 || lo > hi) {
      fprintf(stderr, "lv2-measure: the feature options do not hold together (block lengths %u..%u)\n", lo, hi);
      free(g_capture);
      return 1;
    }
  }

  fflush(stdout);
  {
    const int fd = dup(1);
    if (fd >= 0 && dup2(2, 1) >= 0) jout = fdopen(fd, "w");
    if (jout == NULL) jout = stdout;
  }
  const int warmup_blocks = 64, measured_blocks = 512;

  /* A tone excites a narrow band; noise excites everything. AmpVTS's rate-dependent
   * death showed under noise and hid under a 1 kHz sine, so the stimulus is a knob
   * and the sweep runs the one that reproduces known failures. */
  const int use_noise = getenv("OMX_STIM") && strcmp(getenv("OMX_STIM"), "noise") == 0;
  unsigned rng = 12345u;

  resolve_interposer();

  LilvWorld *world = lilv_world_new();
  lilv_world_load_all(world);
  const LilvPlugins *plugins = lilv_world_get_all_plugins(world);
  LilvNode *uri_node = lilv_new_uri(world, uri);
  const LilvPlugin *plugin = lilv_plugins_get_by_uri(plugins, uri_node);
  if (plugin == NULL) {
    fprintf(stderr, "lv2-measure: no such plugin: %s\n", uri);
    fprintf(jout, "{\"uri\":");
    json_str(jout, uri);
    fprintf(jout, ",\"found\":false}\n");
    lilv_node_free(uri_node);
    lilv_world_free(world);
    free(g_capture);
    return 3;
  }

  /* ---- features, straight from the bundle ---- */
  LilvNodes *required = lilv_plugin_get_required_features(plugin);
  LilvNodes *optional = lilv_plugin_get_optional_features(plugin);

  /* ---- ports and parameters: classify, and find what the sweep will drive ---- */
  struct host *hp = calloc(1, sizeof *hp);
  host_open(hp, world, plugin);
  struct host *H = hp;
  H->opts = &g_opts;
  {
    size_t n = 0, k = 0;
    LILV_FOREACH (nodes, i, required) n++;
    H->required = calloc(n + 1, sizeof *H->required);
    LILV_FOREACH (nodes, i, required) if (H->required) H->required[k++] = lilv_node_as_uri(lilv_nodes_get(required, i));
  }
  const uint32_t n_audio_in = H->n_audio_in, n_audio_out = H->n_audio_out;
  const uint32_t n_cv = H->n_cv, n_control_in = H->n_control_in;

  /* ---- SOAK MODE ----------------------------------------------------------
   * The stability dimension's real question is not "does it start" but "does it
   * still work in the third hour". AmpVTS dies two seconds into a 96 kHz render;
   * a leak shows only as RSS climbing over many minutes. So this runs one instance
   * continuously, sweeps every control slowly across its range, and watches three
   * things per one-second window: the output stays finite, it does not fall away
   * from the level it started at, and the process does not grow.
   *
   * The sweep is BOUNDED to musically sane ranges (sweep_range): a startup blast the
   * sweep itself drives is not the plugin's.
   *
   * It short-circuits the rest of the program: a soak is a long measurement of one
   * thing, not an addendum to the quick ones.
   */
  /* the footprint comes first and from a child of its own: no instance before it has grown this process */
  struct footprint footprint;
  const char *soak_env = getenv("OMX_SOAK_SECONDS");
  if (soak_env != NULL && atoi(soak_env) > 0) {
    const double soak_s = atof(soak_env);
    struct rig *si = rig_open(H, rate, block);
    if (si == NULL) {
      fprintf(jout, "{\"uri\":");
      json_str(jout, uri);
      fprintf(jout, ",\"soak\":{\"instantiated\":false}");
      emit_refusal(H);
      emit_feature_options();
      fprintf(jout, "}\n");
      release(H, required, optional, uri_node, world);
      return 2;
    }
    m_activate(si->inst);

    const long total_blocks = (long)(soak_s * rate / block);
    const long win_blocks = (long)(rate / block); /* ~1 s */
    long b = 0, windows = 0, nonfinite_windows = 0, silent_windows = 0;
    double first_rms = -1.0, last_rms = -1.0, min_rms = 1e30, max_rms = 0.0;
    long rss_start = rss_kb(), rss_max = rss_start, rss_warm = -1, rss_mid = -1;
    double warm_s = 0.0, mid_s = 0.0;
    double win_sum = 0.0;
    long win_n = 0;
    for (b = 0; b < total_blocks; b++) {
      const float t = (float)(b % 4096) / 4096.0f; /* slow, repeating parameter sweep */
      rig_sweep(si, t, 1);
      fill_input(si, &rng, 1, block, rate, 0);
      rig_prepare(si);
      m_run(si->inst, block);
      rig_after(si);
      if (n_audio_out > 0) {
        const float *o = rig_out(si);
        int win_nonfinite = 0;
        for (uint32_t f = 0; f < block; f++) {
          const float v = o[f];
          if (!isfinite(v)) win_nonfinite = 1;
          else win_sum += (double)v * (double)v;
        }
        win_n += block;
        if (win_nonfinite) nonfinite_windows++;
      }
      if ((b + 1) % win_blocks == 0) {
        const double rms = win_n ? sqrt(win_sum / (double)win_n) : 0.0;
        if (first_rms < 0 && windows >= 2) first_rms = rms; /* skip settling */
        last_rms = rms;
        if (rms < min_rms) min_rms = rms;
        if (rms > max_rms) max_rms = rms;
        /* Dead relative to what this plugin was doing at the start: a ratio. */
        if (first_rms > 0 && rms > 0 && omx_lin_to_db_d(rms / first_rms, 0.0) < -40.0) silent_windows++;
        else if (first_rms > 0 && rms == 0.0) silent_windows++;
        const long r = rss_kb();
        if (r > rss_max) rss_max = r;
        /* raw readings for the growth a judge reads: past the same settling the first level skips, and halfway from
         * there to the end, so that growth which stopped is told from growth still climbing */
        const double at_s = (double)(b + 1) * block / rate;
        if (rss_warm < 0 && windows >= 1) rss_warm = r, warm_s = at_s;
        if (rss_mid < 0 && rss_warm >= 0 && at_s >= (warm_s + soak_s) / 2.0 && at_s > warm_s) rss_mid = r, mid_s = at_s;
        windows++;
        win_sum = 0.0;
        win_n = 0;
      }
    }
    m_deactivate(si->inst);
    m_free(si->inst);
    fprintf(jout, "{\"uri\":");
    json_str(jout, uri);
    fprintf(jout, ",\"soak\":{\"instantiated\":true,\"seconds\":%.0f,\"rate\":%.0f,\"block\":%u"
           ",\"windows\":%ld,\"nonFiniteWindows\":%ld,\"silentWindows\":%ld"
           ",\"firstRmsDbfs\":%.2f,\"lastRmsDbfs\":%.2f,\"minRmsDbfs\":%.2f,\"maxRmsDbfs\":%.2f"
           ",\"rssStartKb\":%ld,\"rssMaxKb\":%ld,\"rssGrowthKb\":%ld",
           soak_s, rate, block, windows, nonfinite_windows, silent_windows,
           first_rms > 0 ? omx_lin_to_db_d(first_rms, 0.0) : -999.0,
           last_rms > 0 ? omx_lin_to_db_d(last_rms, 0.0) : -999.0,
           min_rms < 1e29 && min_rms > 0 ? omx_lin_to_db_d(min_rms, 0.0) : -999.0,
           max_rms > 0 ? omx_lin_to_db_d(max_rms, 0.0) : -999.0,
           rss_start, rss_max, rss_max - rss_start);
    if (rss_warm >= 0) fprintf(jout, ",\"rssAfterWarmupKb\":%ld,\"warmupSeconds\":%.3f", rss_warm, warm_s);
    if (rss_mid >= 0) fprintf(jout, ",\"rssMidKb\":%ld,\"midSeconds\":%.3f", rss_mid, mid_s);
    fprintf(jout, "}");
    emit_host_facts(H);
    emit_feature_options();
    fprintf(jout, "}\n");
    rig_close(si);
    release(H, required, optional, uri_node, world);
    return 0;
  }

  footprint_rate(H, rate, block, &footprint);

  /* OMX_PROBE_MEMORY_ONLY: the footprint is all this run takes: no lifecycles, no sweep, no latency, no cost. A plugin
   * that would not instantiate reads as it does below; one whose footprint child died keeps the line, with the reason. */
  if (getenv("OMX_PROBE_MEMORY_ONLY")) {
    const int refused = footprint.got == 0 && !strcmp(footprint.unmeasured, "refused-instantiation");
    struct cost_at none;
    memset(&none, 0, sizeof none);
    none.unmeasured = "not-attempted";
    none.detail = "a memory-only run takes the footprint alone";
    fprintf(jout, "{\"uri\":");
    json_str(jout, uri);
    fprintf(jout, ",\"found\":true,\"instantiated\":%s", refused ? "false" : "true");
    if (!refused) emit_cost(rate, &none, block, H->instrument, &footprint, NULL);
    emit_feature_options();
    fprintf(jout, "}\n");
    fflush(jout);
    release(H, required, optional, uri_node, world);
    return refused ? 2 : 0;
  }

  /* every pass in a child of its own from here (plugin-qualification#28) */
  g_run.H = H, g_run.rate = rate, g_run.block = block, g_run.use_noise = use_noise;
  g_run.warmup_blocks = warmup_blocks, g_run.measured_blocks = measured_blocks, g_run.n_audio_out = n_audio_out;

  /* --state-restore: the check alone, the reproducer a record carries */
  if (state_only) {
    struct state_restore check;
    state_restore_run(uri, &check);
    fprintf(jout, "{\"uri\":");
    json_str(jout, uri);
    fprintf(jout, ",\"stateRestore\":");
    state_restore_emit(jout, &check, jout_string);
    fprintf(jout, "}\n");
    fflush(jout);
    release(H, required, optional, uri_node, world);
    return check.outcome == STATE_OK || check.outcome == STATE_NOT_ATTEMPTED ? 0 : 1;
  }

  /* ---- lifecycle: instantiate and destroy, counting what does not come back ---- */
  struct lifecycle_pass life;
  memset(&life, 0, sizeof life);
  life.cycles = cycles;
  const int life_bound = in_child(lifecycle_pass, &life, sizeof life) == PASS_MEMORY_BOUND;
  const int instantiated = life.instantiated, failed = life.failed;
  const int threads_before = life.threads_before, threads_after_first = life.threads_after_first;
  const int threads_after = life.threads_after;

  if (instantiated == 0 && !life_bound) {
    fprintf(jout, "{\"uri\":");
    json_str(jout, uri);
    fprintf(jout, ",\"found\":true,\"instantiated\":false,\"cyclesAttempted\":%d", cycles);
    emit_refusal(H);
    emit_feature_options();
    fprintf(jout, "}\n");
    release(H, required, optional, uri_node, world);
    return 2;
  }

  /* ---- rt-safety: repeated, worst-case, each repeat in a child of its own ---- */
  uint64_t allocs = 0, locks = 0, syscalls = 0;
  uint64_t allocs_min = UINT64_MAX, locks_min = UINT64_MAX, syscalls_min = UINT64_MAX;
  uint64_t other_allocs = 0, other_locks = 0, other_syscalls = 0;
  int swept = 0, rt_bound = 0;
  struct omx_rt_event seen[OMX_RT_EV_MAX];
  int n_seen = 0;
  for (int rep = 0; rep < repeats && !rt_bound; rep++) {
    static struct rt_pass R;
    memset(&R, 0, sizeof R);
    R.rng = rng, R.want_events = n_seen == 0;
    if (in_child(rt_pass, &R, sizeof R) == PASS_MEMORY_BOUND) {
      rt_bound = 1;
      break;
    }
    rng = R.rng;
    if (R.swept) swept = 1;
    if (R.want_events && R.n_seen > 0) memcpy(seen, R.seen, sizeof seen[0] * (size_t)R.n_seen), n_seen = R.n_seen;
    if (R.allocs > allocs) allocs = R.allocs;
    if (R.locks > locks) locks = R.locks;
    if (R.syscalls > syscalls) syscalls = R.syscalls;
    if (R.allocs < allocs_min) allocs_min = R.allocs;
    if (R.locks < locks_min) locks_min = R.locks;
    if (R.syscalls < syscalls_min) syscalls_min = R.syscalls;
    if (R.other_allocs > other_allocs) other_allocs = R.other_allocs;
    if (R.other_locks > other_locks) other_locks = R.other_locks;
    if (R.other_syscalls > other_syscalls) other_syscalls = R.other_syscalls;
  }
  if (allocs_min == UINT64_MAX) allocs_min = 0;
  if (locks_min == UINT64_MAX) locks_min = 0;
  if (syscalls_min == UINT64_MAX) syscalls_min = 0;

  /* ---- the note sweep: a plugin with a MIDI input, played, counted apart ---- */
  static struct note_pass ns;
  memset(&ns, 0, sizeof ns);
  int ns_bound = 0;
  if (H->midi_port >= 0) {
    ns.rng = rng;
    ns_bound = in_child(note_pass, &ns, sizeof ns) == PASS_MEMORY_BOUND;
    if (ns_bound) memset(&ns, 0, sizeof ns);
    else rng = ns.rng;
  }

  /* A plugin with no sweepable control was still measured; saying it was swept would
   * be a lie the classifier would act on. Report what happened. */
  const int sweep_applicable = n_control_in > 0 || H->n_params > 0;

  fprintf(jout, "{\"uri\":");
  json_str(jout, uri);
  fprintf(jout, ",\"found\":true,\"instantiated\":true");
  fprintf(jout, ",\"rate\":%.0f,\"block\":%u", rate, block);
  fprintf(jout, ",\"audioInputs\":%u,\"audioOutputs\":%u,\"cvPorts\":%u,\"controlInputs\":%u",
         n_audio_in, n_audio_out, n_cv, n_control_in);
  /* the pin (plugin-qualify spec §11): the files this world loaded the plugin from, and its layout */
  omx_lv2_pin_print(jout, world, plugin);

  fprintf(jout, ",\"requiredFeatures\":[");
  int first = 1;
  LILV_FOREACH (nodes, i, required) {
    const LilvNode *n = lilv_nodes_get(required, i);
    if (!first) fprintf(jout, ",");
    json_str(jout, lilv_node_as_string(n));
    first = 0;
  }
  fprintf(jout, "],\"optionalFeatures\":[");
  first = 1;
  LILV_FOREACH (nodes, i, optional) {
    const LilvNode *n = lilv_nodes_get(optional, i);
    if (!first) fprintf(jout, ",");
    json_str(jout, lilv_node_as_string(n));
    first = 0;
  }
  fprintf(jout, "]");

  fprintf(jout, ",\"lifecycle\":{\"cycles\":%d,\"instantiated\":%d,\"failed\":%d", cycles, instantiated, failed);
  if (life_bound) fprintf(jout, ",\"unmeasuredReason\":\"" MEMORY_BOUND_REASON "\",\"unmeasuredDetail\":\"the lifecycles took the plugin past the run's memory bound after %d of %d\"", instantiated + failed, cycles);
  fprintf(jout, "}");
  fprintf(jout, ",\"threads\":{\"before\":%d,\"afterFirstInstantiate\":%d,\"afterAllFreed\":%d,\"leaked\":%d}",
         threads_before, threads_after_first, threads_after,
         threads_after > threads_before ? threads_after - threads_before : 0);
  if (rt_bound) {
    /* no count stands for a pass the bound ended: none of them is a zero */
    fprintf(jout, ",\"rtSafety\":{\"interposer\":%s,\"blocks\":%d,\"repeats\":%d,\"sweepApplicable\":%s,"
            "\"unmeasuredReason\":\"" MEMORY_BOUND_REASON "\",\"unmeasuredDetail\":\"the rt-safety run took the plugin past the run's memory bound\"",
            (rt_present && rt_present()) ? "true" : "false", measured_blocks, repeats, sweep_applicable ? "true" : "false");
  } else {
    fprintf(jout, ",\"rtSafety\":{\"interposer\":%s,\"blocks\":%d,\"repeats\":%d,\"swept\":%s,"
           "\"sweepApplicable\":%s,\"allocationsInRun\":%llu,\"allocationsMin\":%llu,"
           "\"variable\":%s,\"locksInRun\":%llu,\"locksMin\":%llu,"
           "\"syscallsInRun\":%llu,\"syscallsMin\":%llu,\"events\":[",
           (rt_present && rt_present()) ? "true" : "false",
           measured_blocks, repeats, swept ? "true" : "false", sweep_applicable ? "true" : "false",
           (unsigned long long)allocs, (unsigned long long)allocs_min,
           (allocs != allocs_min || locks != locks_min || syscalls != syscalls_min) ? "true" : "false",
           (unsigned long long)locks, (unsigned long long)locks_min,
           (unsigned long long)syscalls, (unsigned long long)syscalls_min);
    emit_rt_events(seen, n_seen);
    fprintf(jout, "]");
    /* D20: the threads the plugin started (after the first instantiate, less before), and what other threads did while
     * the audio thread was armed, the most any repeat saw: a figure, never the verdict */
    if (threads_before >= 0 && threads_after_first >= 0) /* a count /proc could not give is unknown, never none */
      fprintf(jout, ",\"ownThreads\":%d", threads_after_first > threads_before ? threads_after_first - threads_before : 0);
    if (rt_other_counts)
      fprintf(jout, ",\"otherThreads\":{\"allocationsInRun\":%llu,\"locksInRun\":%llu,\"syscallsInRun\":%llu}",
              (unsigned long long)other_allocs, (unsigned long long)other_locks, (unsigned long long)other_syscalls);
  }
  /* the note sweep: not applicable without a MIDI input, its counts only under the interposer */
  if (ns_bound) {
    fprintf(jout, ",\"noteSweep\":{\"applicable\":true,\"dialect\":\"midi\",\"unmeasuredReason\":\"" MEMORY_BOUND_REASON "\","
            "\"unmeasuredDetail\":\"the note sweep took the plugin past the run's memory bound\"}");
  } else if (!ns.played) {
    fprintf(jout, ",\"noteSweep\":{\"applicable\":false}");
  } else {
    const int counted = rt_present && rt_present();
    fprintf(jout, ",\"noteSweep\":{\"applicable\":true,\"dialect\":\"midi\",\"blocks\":%d,\"blockFrames\":%u,"
            "\"noteEvents\":%ld,\"processErrors\":0,\"nonFinite\":%s,\"interposer\":%s",
            measured_blocks, block, ns.events, ns.nonfinite ? "true" : "false", counted ? "true" : "false");
    if (counted) {
      fprintf(jout, ",\"allocationsInRun\":%llu,\"locksInRun\":%llu,\"syscallsInRun\":%llu,\"events\":[",
              (unsigned long long)ns.allocs, (unsigned long long)ns.locks, (unsigned long long)ns.syscalls);
      emit_rt_events(ns.seen, ns.n_seen);
      fprintf(jout, "]");
    }
    fprintf(jout, "}");
  }
  fprintf(jout, "}");

  /* ---- rate support: instantiate and RUN at each rate the console can boot at ----
   * Instantiating is not enough. AmpVTS instantiates happily at 96 kHz and then
   * outputs digital silence, which is why this runs blocks and checks the output is
   * finite and non-silent for a plugin that was given signal. A plugin that dies or
   * goes quiet at a rate must not be offered at that rate. The rates are the declared ones
   * (OMX_DECLARED_RATES, <omx-dsp/definitions.h>: omx-dsp's STANDARD_SAMPLE_RATES). The probe
   * runs through the same host as everything else — options, worker — so a plugin whose sound
   * depends on its worker is measured built. */
  fprintf(jout, ",\"rates\":{");
  for (size_t ri = 0; ri < OMX_DECLARED_RATE_COUNT; ri++) {
    const double r = OMX_DECLARED_RATES[ri];
    struct rate_pass P;
    memset(&P, 0, sizeof P);
    P.rate = r, P.rng = rng, P.rms_out = -1.0;
    if (in_child(rate_pass, &P, sizeof P) == PASS_MEMORY_BOUND) {
      fprintf(jout, "%s\"%.0f\":{\"instantiated\":false,\"unmeasuredReason\":\"" MEMORY_BOUND_REASON "\"}", ri ? "," : "", r);
      continue;
    }
    rng = P.rng;
    const int ok = P.ok, nonfinite = P.nonfinite;
    const double rms_out = P.rms_out;
    fprintf(jout, "%s\"%.0f\":{\"instantiated\":%s,\"nonFinite\":%s,"
           "\"rms\":%.9g,\"rmsDbfs\":%.2f}",
           ri ? "," : "", r, ok ? "true" : "false",
           nonfinite ? "true" : "false", rms_out,
           rms_out > 0 ? omx_lin_to_db_d(rms_out, 0.0) : -999.0);
  }
  fprintf(jout, "}");

  /* ---- latency and cost at the run's rate and block (see the passes above) ---- */
  {
    struct latency_at lat;
    struct cost_at cost;
    latency_in_child(&lat);
    cost_in_child(0, &cost);
    static struct note_curve curve;
    curve.n = 0;
    const char *list = getenv("OMX_PROBE_NOTES_CURVE");
    if (list && H->instrument) {
      for (const char *p = list; *p && curve.n < NOTE_CURVE_MAX;) {
        char *end;
        const long held = strtol(p, &end, 10);
        if (end == p) break;
        if (held > 0) {
          cost_in_child(held, &curve.at[curve.n++]);
        }
        p = *end == ',' ? end + 1 : end;
      }
    }
    emit_latency(rate, &lat);
    emit_cost(rate, &cost, block, H->instrument, &footprint, &curve);
  }
  {
    /* the state check, after every measurement, in a child of its own */
    struct state_restore check;
    state_restore_run(uri, &check);
    fprintf(jout, ",\"stateRestore\":");
    state_restore_emit(jout, &check, jout_string);
  }
  emit_host_facts(H);
  emit_feature_options();
  fprintf(jout, "}\n");
  const int flushed = fflush(jout);
  OMXC_POST(flushed == 0 && !ferror(jout));

  release(H, required, optional, uri_node, world);
  return 0;
}

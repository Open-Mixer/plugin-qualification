// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Pau Aliagas <linuxnow@gmail.com>
/*
 * The state check's fixture plugin: a stereo gain whose three parameters all reach the sound, saved and restored
 * through clap.state.
 *
 *   gain   0..2, default 1
 *   mode   stepped 0..3, default 0: the gain is scaled by 1 + mode / 4
 *   tilt   -1..1, default 0: a DC offset of tilt / 100 on every output sample
 *
 * Built four ways:
 *   state.clap                  restores every parameter: the check passes
 *   state-drops-param.clap      -DFIXTURE_DROPS_PARAM: load reads the state and keeps tilt at its default, the
 *                               defect the check exists for
 *   state-rate-loss.clap        -DFIXTURE_RATE_LOSS: a state restored and then activated at a rate other than the one
 *                               it was saved at loses gain, the defect only the restore at another rate shows
 *   state-noise.clap            -DFIXTURE_NOISE: restores faithfully and adds its own noise, so a render is never the
 *                               same twice and the check compares none
 *   state-crash.clap            -DFIXTURE_CRASH_ON_LOAD: aborts in load, a crash the check names by its stage
 */
#include <assert.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include <clap/clap.h>

enum { GAIN_ID = 11u, MODE_ID = 12u, TILT_ID = 13u };

struct state {
  clap_plugin_t plugin;
  double gain, mode, tilt;
  double rate; /* the rate it was last activated at */
  double saved_rate; /* the rate the state was saved at, 0 when none was loaded */
  uint32_t noise;
};

static const char *const features[] = { CLAP_PLUGIN_FEATURE_AUDIO_EFFECT, NULL };

/* each build its own id: a scan of the fixtures names every plugin once */
#if defined(FIXTURE_DROPS_PARAM)
#define FIXTURE_ID "state-drops-param"
#elif defined(FIXTURE_RATE_LOSS)
#define FIXTURE_ID "state-rate-loss"
#elif defined(FIXTURE_NOISE)
#define FIXTURE_ID "state-noise"
#elif defined(FIXTURE_CRASH_ON_LOAD)
#define FIXTURE_ID "state-crash"
#else
#define FIXTURE_ID "state"
#endif

static const clap_plugin_descriptor_t descriptor = {
  .clap_version = CLAP_VERSION_INIT,
  .id = "org.freemixer.plugin-qualify.fixture." FIXTURE_ID,
  .name = FIXTURE_ID,
  .vendor = "plugin-qualify",
  .url = "",
  .manual_url = "",
  .support_url = "",
  .version = "1",
  .description = "plugin-qualify fixture",
  .features = features,
};

/**
 * The instance behind a clap_plugin.
 * PRE: `p` is an instance of this file.
 * POST: none.
 */
static struct state *of(const clap_plugin_t *p) {
  assert(p && p->plugin_data);
  return (struct state *)p->plugin_data;
}

/**
 * clap_plugin.init: every parameter at its default.
 * PRE: `p` is an instance of this file (checked by `of`).
 * POST: the gain is its default.
 */
static bool p_init(const clap_plugin_t *p) {
  assert(p);
  struct state *s = of(p);
  s->gain = 1.0, s->mode = 0.0, s->tilt = 0.0, s->noise = 1u;
  assert(s->gain == 1.0);
  return true;
}

/**
 * clap_plugin.destroy.
 * PRE: `p` is an instance of this file (checked by `of`).
 * POST: none: `p` is freed.
 */
static void p_destroy(const clap_plugin_t *p) {
  assert(p);
  free(of(p));
}

/**
 * clap_plugin.activate.
 * PRE: `p` is an instance of this file and `rate` is above 0.
 * POST: the rate is kept.
 */
static bool p_activate(const clap_plugin_t *p, double rate, uint32_t min, uint32_t max) {
  assert(p && rate > 0);
  (void)min; (void)max;
#ifdef FIXTURE_RATE_LOSS
  if (of(p)->saved_rate != 0.0 && of(p)->saved_rate != rate) of(p)->gain = 1.0;
#endif
  of(p)->rate = rate;
  assert(of(p)->rate == rate);
  return true;
}

/**
 * clap_plugin.deactivate: nothing to do.
 * PRE: none.
 * POST: none.
 */
static void p_deactivate(const clap_plugin_t *p) {
  (void)p;
}

/**
 * clap_plugin.start_processing: nothing to do.
 * PRE: none.
 * POST: none: always true.
 */
static bool p_start(const clap_plugin_t *p) {
  (void)p;
  return true;
}

/**
 * clap_plugin.stop_processing: nothing to do.
 * PRE: none.
 * POST: none.
 */
static void p_stop(const clap_plugin_t *p) {
  (void)p;
}

/**
 * clap_plugin.reset: nothing to do.
 * PRE: none.
 * POST: none.
 */
static void p_reset(const clap_plugin_t *p) {
  (void)p;
}

/**
 * Takes the parameter values of an event list.
 * PRE: `s` is given; `in` may be NULL.
 * POST: none: a parameter with no event keeps its value.
 */
static void apply(struct state *s, const clap_input_events_t *in) {
  assert(s);
  const uint32_t n = in ? in->size(in) : 0;
  for (uint32_t i = 0; i < n; i++) {
    const clap_event_header_t *h = in->get(in, i);
    if (h->space_id != CLAP_CORE_EVENT_SPACE_ID || h->type != CLAP_EVENT_PARAM_VALUE) continue;
    const clap_event_param_value_t *e = (const clap_event_param_value_t *)h;
    if (e->param_id == GAIN_ID) s->gain = e->value;
    else if (e->param_id == MODE_ID) s->mode = e->value;
    else if (e->param_id == TILT_ID) s->tilt = e->value;
  }
}

/**
 * clap_plugin.process.
 * PRE: one input and one output port are given.
 * POST: none.
 */
static clap_process_status p_process(const clap_plugin_t *p, const clap_process_t *proc) {
  assert(p && proc && proc->audio_inputs_count >= 1 && proc->audio_outputs_count >= 1);
  struct state *s = of(p);
  apply(s, proc->in_events);
  const clap_audio_buffer_t *in = &proc->audio_inputs[0];
  const clap_audio_buffer_t *out = &proc->audio_outputs[0];
  const float k = (float)(s->gain * (1.0 + s->mode / 4.0)), dc = (float)(s->tilt / 100.0);
  for (uint32_t c = 0; c < out->channel_count && c < in->channel_count; c++)
    for (uint32_t i = 0; i < proc->frames_count; i++) {
      float noise = 0.0f;
#ifdef FIXTURE_NOISE
      s->noise = s->noise * 1103515245u + (uint32_t)rand();
      noise = (float)(s->noise >> 8) / 16777216.0f * 0.01f;
#endif
      out->data32[c][i] = in->data32[c][i] * k + dc + noise;
    }
  return CLAP_PROCESS_CONTINUE;
}

/**
 * clap.audio-ports count.
 * PRE: none.
 * POST: none: always 1.
 */
static uint32_t ports_count(const clap_plugin_t *p, bool is_input) {
  (void)p;
  (void)is_input;
  return 1;
}

/**
 * clap.audio-ports get: one stereo port each way.
 * PRE: `info` is given.
 * POST: none: false for a port that is not there.
 */
static bool ports_get(const clap_plugin_t *p, uint32_t index, bool is_input, clap_audio_port_info_t *info) {
  assert(info);
  (void)p;
  if (index != 0) return false;
  memset(info, 0, sizeof *info);
  strcpy(info->name, is_input ? "in" : "out");
  info->flags = CLAP_AUDIO_PORT_IS_MAIN;
  info->channel_count = 2;
  info->port_type = CLAP_PORT_STEREO;
  info->in_place_pair = CLAP_INVALID_ID;
  return true;
}
static const clap_plugin_audio_ports_t audio_ports = { ports_count, ports_get };

/**
 * clap.params count.
 * PRE: none.
 * POST: none: always 3.
 */
static uint32_t params_count(const clap_plugin_t *p) {
  (void)p;
  return 3;
}

/**
 * clap.params get_info.
 * PRE: `info` is given.
 * POST: none: false for a parameter that is not there.
 */
static bool params_info(const clap_plugin_t *p, uint32_t index, clap_param_info_t *info) {
  assert(info);
  (void)p;
  memset(info, 0, sizeof *info);
  info->flags = CLAP_PARAM_IS_AUTOMATABLE;
  if (index == 0) info->id = GAIN_ID, strcpy(info->name, "gain"), info->min_value = 0.0, info->max_value = 2.0, info->default_value = 1.0;
  else if (index == 1) info->id = MODE_ID, strcpy(info->name, "mode"), info->min_value = 0.0, info->max_value = 3.0, info->flags |= CLAP_PARAM_IS_STEPPED;
  else if (index == 2) info->id = TILT_ID, strcpy(info->name, "tilt"), info->min_value = -1.0, info->max_value = 1.0;
  else return false;
  return true;
}

/**
 * clap.params get_value.
 * PRE: `value` is given.
 * POST: none: false for a parameter that is not there.
 */
static bool params_value(const clap_plugin_t *p, clap_id id, double *value) {
  assert(value);
  const struct state *s = of(p);
  if (id == GAIN_ID) *value = s->gain;
  else if (id == MODE_ID) *value = s->mode;
  else if (id == TILT_ID) *value = s->tilt;
  else return false;
  return true;
}

/**
 * clap.params value_to_text.
 * PRE: `out` has room.
 * POST: none.
 */
static bool params_to_text(const clap_plugin_t *p, clap_id id, double value, char *out, uint32_t size) {
  assert(out && size > 0);
  (void)p; (void)id;
  snprintf(out, size, "%g", value);
  return true;
}

/**
 * clap.params text_to_value.
 * PRE: `text` and `value` are given.
 * POST: none.
 */
static bool params_from_text(const clap_plugin_t *p, clap_id id, const char *text, double *value) {
  assert(text && value);
  (void)p; (void)id;
  *value = strtod(text, NULL);
  return true;
}

/**
 * clap.params flush.
 * PRE: `p` is an instance of this file (checked by `of`).
 * POST: none.
 */
static void params_flush(const clap_plugin_t *p, const clap_input_events_t *in, const clap_output_events_t *out) {
  assert(p);
  (void)out;
  apply(of(p), in);
}
static const clap_plugin_params_t params = { params_count, params_info, params_value, params_to_text, params_from_text, params_flush };

/**
 * The state: the three values and the rate it was saved at, as doubles.
 * PRE: `stream` is given.
 * POST: none: false when the host took fewer bytes.
 */
static bool state_save(const clap_plugin_t *p, const clap_ostream_t *stream) {
  assert(stream);
  const struct state *s = of(p);
  const double v[4] = { s->gain, s->mode, s->tilt, s->rate };
  return stream->write(stream, v, sizeof v) == (int64_t)sizeof v;
}

/**
 * Reads them back, less what the build is made to lose.
 * PRE: `stream` is given.
 * POST: the rate of the save is kept.
 */
static bool state_load(const clap_plugin_t *p, const clap_istream_t *stream) {
  assert(stream);
  struct state *s = of(p);
  double v[4];
#ifdef FIXTURE_CRASH_ON_LOAD
  abort();
#endif
  if (stream->read(stream, v, sizeof v) != (int64_t)sizeof v) return false;
  s->gain = v[0], s->mode = v[1];
#ifndef FIXTURE_DROPS_PARAM
  s->tilt = v[2];
#endif
  s->saved_rate = v[3];
  assert(s->saved_rate == v[3]);
  return true;
}
static const clap_plugin_state_t state_ext = { state_save, state_load };

/**
 * clap_plugin.get_extension.
 * PRE: `id` is given.
 * POST: none: NULL for an extension not offered.
 */
static const void *p_ext(const clap_plugin_t *p, const char *id) {
  assert(id);
  (void)p;
  if (!strcmp(id, CLAP_EXT_AUDIO_PORTS)) return &audio_ports;
  if (!strcmp(id, CLAP_EXT_PARAMS)) return &params;
  if (!strcmp(id, CLAP_EXT_STATE)) return &state_ext;
  return NULL;
}

/**
 * clap_plugin.on_main_thread: nothing to do.
 * PRE: none.
 * POST: none.
 */
static void p_on_main(const clap_plugin_t *p) {
  (void)p;
}

/**
 * clap_plugin_factory.create_plugin.
 * PRE: `id` is given.
 * POST: the plugin carries its own instance.
 */
static const clap_plugin_t *create(const clap_plugin_factory_t *f, const clap_host_t *host, const char *id) {
  assert(id);
  (void)f; (void)host;
  if (strcmp(id, descriptor.id)) return NULL;
  struct state *s = calloc(1, sizeof *s);
  if (!s) return NULL;
  s->plugin = (clap_plugin_t){ &descriptor, s, p_init, p_destroy, p_activate, p_deactivate, p_start, p_stop, p_reset, p_process, p_ext, p_on_main };
  assert(s->plugin.plugin_data == s);
  return &s->plugin;
}

/**
 * clap_plugin_factory.get_plugin_count.
 * PRE: none.
 * POST: none: always 1.
 */
static uint32_t count(const clap_plugin_factory_t *f) {
  (void)f;
  return 1;
}

/**
 * clap_plugin_factory.get_plugin_descriptor.
 * PRE: none.
 * POST: none: NULL past the one plugin.
 */
static const clap_plugin_descriptor_t *desc(const clap_plugin_factory_t *f, uint32_t i) {
  (void)f;
  return i == 0 ? &descriptor : NULL;
}
static const clap_plugin_factory_t factory = { count, desc, create };

/**
 * clap_entry.init: nothing to do.
 * PRE: none.
 * POST: none: always true.
 */
static bool entry_init(const char *path) {
  (void)path;
  return true;
}

/**
 * clap_entry.deinit: nothing to do.
 * PRE: none.
 * POST: none.
 */
static void entry_deinit(void) {
}

/**
 * clap_entry.get_factory.
 * PRE: `id` is given.
 * POST: none: NULL for another factory.
 */
static const void *entry_factory(const char *id) {
  assert(id);
  return !strcmp(id, CLAP_PLUGIN_FACTORY_ID) ? &factory : NULL;
}

CLAP_EXPORT const clap_plugin_entry_t clap_entry = { CLAP_VERSION_INIT, entry_init, entry_deinit, entry_factory };

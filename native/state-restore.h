/* SPDX-License-Identifier: GPL-3.0-or-later */
/* Copyright (C) 2026 Pau Aliagas <linuxnow@gmail.com> */
/*
 * The state check both measurers take (clap-qualify, lv2_measure): what pluginval and clap-validator call state
 * save and restore. One instance has every parameter moved away from its default and its state saved; a fresh
 * instance restores that state at the same rate and every parameter is compared, then a short render of each is
 * compared (only where a second restored instance renders the same as the first: a plugin with its own noise or a
 * free-running LFO has no render to compare, and the record says so); a fresh instance at another rate restores
 * the same state and every parameter is compared again. A failure names its stage, the parameter, the two values
 * and a one-line reproducer.
 *
 * The check runs in a child of its own: a plugin that dies restoring its state is named by the stage it died in
 * (the child writes the stage it is in to memory the parent still reads after the death), and the measurement
 * beside it is not touched. The words of the line are the probe domain's step `state-restore` and its outcomes
 * (`probe.state-lost`), which plugin-hostd's probe writes from it.
 *
 * The declarations below are the check's every number; neither measurer holds its own.
 */
#ifndef OMX_NATIVE_STATE_RESTORE_H
#define OMX_NATIVE_STATE_RESTORE_H

#include <limits.h>
#include <math.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include <sys/mman.h>
#include <sys/wait.h>
#include <unistd.h>

#include <omx-contract/check.h>
#include <omx-dsp/definitions.h> /* OMX_DECLARED_RATES */

/* How many blocks of the run's block length each render of the check takes. */
#define STATE_RENDER_BLOCKS 16u
/* How far a restored parameter may sit from the saved one, as a fraction of the parameter's range (a plugin that
 * keeps its values as text or as single-precision floats rounds them). */
#define STATE_PARAM_TOLERANCE 1e-5
/* How far a restored instance's render may sit from the saved instance's, per sample (absolute). */
#define STATE_RENDER_TOLERANCE 1e-5
/* The largest state the check keeps, in bytes: a plugin that writes more is not refused, its save is cut and named. */
#define STATE_BLOB_MAX (64u << 20)
/* How long the check's child may take, in seconds, before it is killed and the step is probe.timeout. */
#define STATE_TIMEOUT_S 60
/* Where in its range a parameter is set before the save: the first of these that is away from its default. */
static const double STATE_AWAY_FRACTIONS[] = { 0.37, 0.71, 0.13 };

/* how the check ended */
enum state_outcome { STATE_NOT_ATTEMPTED, STATE_OK, STATE_LOST, STATE_CRASHED, STATE_TIMEOUT };
static const char *const STATE_OUTCOME_WORD[] = { "not-attempted", "ok", "lost", "crashed", "timeout" };

/* what the render comparison found */
enum state_render { STATE_RENDER_NONE, STATE_RENDER_SAME, STATE_RENDER_DIFFERS, STATE_RENDER_NONDETERMINISTIC };
static const char *const STATE_RENDER_WORD[] = { "not-compared", "same", "differs", "nondeterministic" };

struct state_restore {
  int outcome; /* enum state_outcome */
  char stage[24]; /* the stage reached: set, save, restore, params, render, restore-at-rate, params-at-rate */
  double rate; /* the rate the state was saved at */
  double other_rate; /* the rate of the second restore */
  double stage_rate; /* the rate of the stage named */
  uint32_t params; /* parameters compared at the same rate */
  uint32_t properties; /* stored properties compared (LV2) */
  char param[128]; /* the parameter or property that did not come back */
  int has_values;
  double saved, restored;
  int render; /* enum state_render */
  double render_max_diff;
  int signal;
  char detail[192];
  char reproducer[PATH_MAX + 256];
};

/**
 * The stage the check is in, and the rate it runs at.
 * PRE: `s` is given and `stage` fits its field.
 * POST: `s` names the stage.
 */
static inline void state_stage(struct state_restore *s, const char *stage, double rate) {
  OMXC_PRE(s && stage && strlen(stage) < sizeof s->stage);
  snprintf(s->stage, sizeof s->stage, "%s", stage);
  s->stage_rate = rate;
  OMXC_POST(strcmp(s->stage, stage) == 0);
}

/**
 * The rate of the second restore: the next of `rates` that is not `rate`, else the first declared rate that is not.
 * PRE: `rate` is above 0, and `rates` holds `n` rates.
 * POST: none: `rate` itself is the answer when no other rate is known.
 */
static inline double state_other_rate(double rate, const double *rates, uint32_t n) {
  OMXC_PRE(rate > 0 && (rates || n == 0));
  for (uint32_t k = 0; k < n; k++)
    if (rates[k] != rate) return rates[k];
  for (uint32_t k = 0; k < OMX_DECLARED_RATE_COUNT; k++)
    if ((double)OMX_DECLARED_RATES[k] != rate) return (double)OMX_DECLARED_RATES[k];
  return rate;
}

/**
 * Where a parameter of range [mn, mx] and default `def` is set before the save: away from its default, on a whole
 * value when it is stepped; `def` itself when the range holds no other value.
 * PRE: none: a plugin's own range is taken as it declares it.
 * POST: none: `def` is the answer when the range holds no other value.
 */
static inline double state_away(double mn, double mx, double def, int stepped) {
  const double span = mx - mn;
  for (size_t k = 0; k < sizeof STATE_AWAY_FRACTIONS / sizeof STATE_AWAY_FRACTIONS[0]; k++) {
    double v = mn + span * STATE_AWAY_FRACTIONS[k];
    if (stepped) v = floor(v + 0.5);
    if (fabs(v - def) > STATE_PARAM_TOLERANCE * (span > 0 ? span : 1.0)) return v;
  }
  if (stepped && span >= 1.0) return def + 1.0 <= mx ? def + 1.0 : def - 1.0;
  return def;
}

/**
 * Whether a restored value is the saved one, within the tolerance of the parameter's range.
 * PRE: none: a value that is not a number is never the saved one.
 * POST: none.
 */
static inline int state_same(double saved, double restored, double span) {
  return fabs(saved - restored) <= STATE_PARAM_TOLERANCE * (span > 0 ? span : 1.0);
}

/**
 * Runs `fn` in a child of its own; the child writes into memory both share, so a death leaves the stage it reached.
 * PRE: `fn` and `out` are given.
 * POST: the outcome is one of enum state_outcome.
 */
static inline void state_restore_in_child(void (*fn)(void *, struct state_restore *), void *ctx, struct state_restore *out) {
  OMXC_PRE(fn && out);
  struct state_restore *shared = mmap(NULL, sizeof *shared, PROT_READ | PROT_WRITE, MAP_SHARED | MAP_ANONYMOUS, -1, 0);
  if (shared == MAP_FAILED) {
    out->outcome = STATE_NOT_ATTEMPTED;
    snprintf(out->detail, sizeof out->detail, "no shared memory for the state check");
    return;
  }
  *shared = *out;
  fflush(NULL);
  const pid_t child = fork();
  if (child == 0) {
    alarm(STATE_TIMEOUT_S);
    fn(ctx, shared);
    _exit(0);
  }
  int status = 0;
  if (child > 0) waitpid(child, &status, 0);
  *out = *shared;
  munmap(shared, sizeof *shared);
  if (child < 0) {
    out->outcome = STATE_NOT_ATTEMPTED;
    snprintf(out->detail, sizeof out->detail, "the state check's child could not be started");
  } else if (WIFSIGNALED(status) && WTERMSIG(status) == SIGALRM) {
    out->outcome = STATE_TIMEOUT;
    snprintf(out->detail, sizeof out->detail, "the plugin did not finish the %s stage within %d s", out->stage, STATE_TIMEOUT_S);
  } else if (WIFSIGNALED(status)) {
    out->outcome = STATE_CRASHED;
    out->signal = WTERMSIG(status);
    snprintf(out->detail, sizeof out->detail, "the plugin died of signal %d in the %s stage", out->signal, out->stage);
  } else if (WIFEXITED(status) && WEXITSTATUS(status) != 0 && out->outcome == STATE_OK) {
    out->outcome = STATE_NOT_ATTEMPTED;
    snprintf(out->detail, sizeof out->detail, "the state check's child ended with status %d", WEXITSTATUS(status));
  }
  OMXC_POST(out->outcome >= STATE_NOT_ATTEMPTED && out->outcome <= STATE_TIMEOUT);
}

/**
 * The check as one JSON object, its strings spelled by the measurer's own writer `str`.
 * PRE: every pointer is given, and the outcome and the render are words of their enums.
 * POST: none: the stream's errors are its owner's to read.
 */
static inline void state_restore_emit(FILE *out, const struct state_restore *s, void (*str)(const char *)) {
  OMXC_PRE(out && s && str && s->outcome >= STATE_NOT_ATTEMPTED && s->outcome <= STATE_TIMEOUT &&
           s->render >= STATE_RENDER_NONE && s->render <= STATE_RENDER_NONDETERMINISTIC);
  char sig[16];
  fprintf(out, "{\"outcome\":\"%s\"", STATE_OUTCOME_WORD[s->outcome]);
  if (s->stage[0]) {
    fprintf(out, ",\"stage\":");
    str(s->stage);
  }
  if (s->rate > 0) fprintf(out, ",\"rate\":%.0f", s->rate);
  if (s->other_rate > 0) fprintf(out, ",\"otherRate\":%.0f", s->other_rate);
  if (s->stage_rate > 0) fprintf(out, ",\"stageRate\":%.0f", s->stage_rate);
  fprintf(out, ",\"params\":%u,\"properties\":%u,\"render\":\"%s\"", s->params, s->properties, STATE_RENDER_WORD[s->render]);
  if (s->render == STATE_RENDER_SAME || s->render == STATE_RENDER_DIFFERS || s->render == STATE_RENDER_NONDETERMINISTIC)
    fprintf(out, ",\"renderMaxDiff\":%.9g", s->render_max_diff);
  if (s->param[0]) {
    fprintf(out, ",\"param\":");
    str(s->param);
  }
  if (s->has_values) fprintf(out, ",\"saved\":%.17g,\"restored\":%.17g", s->saved, s->restored);
  if (s->signal) {
    snprintf(sig, sizeof sig, "%s", sigabbrev_np(s->signal) ? sigabbrev_np(s->signal) : "");
    fprintf(out, ",\"signal\":");
    char named[20];
    snprintf(named, sizeof named, "SIG%s", sig);
    str(named);
  }
  if (s->detail[0]) {
    fprintf(out, ",\"detail\":");
    str(s->detail);
  }
  if (s->reproducer[0]) {
    fprintf(out, ",\"reproducer\":");
    str(s->reproducer);
  }
  fprintf(out, "}");
}

#endif

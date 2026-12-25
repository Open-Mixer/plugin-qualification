// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Pau Aliagas <linuxnow@gmail.com>
/*
 * The LV2 state check's fixture plugins (src/lv2-state-restore.test.ts): a gain whose level is a control port and
 * whose trim is a patch:writable Float, saved and restored through state:interface.
 *
 *   lv2-state        restores trim: the check passes
 *   lv2-state-drops  restore leaves trim at its default: the defect the check exists for
 *
 * out = in * level + trim / 100
 */
#include <assert.h>
#include <stdlib.h>
#include <string.h>

#include <lv2/atom/atom.h>
#include <lv2/atom/util.h>
#include <lv2/core/lv2.h>
#include <lv2/patch/patch.h>
#include <lv2/state/state.h>
#include <lv2/urid/urid.h>

#define NS "urn:plugin-qualify:fixture:"
#define TRIM NS "lv2-state#trim"

typedef struct {
    int drops;
    const LV2_Atom_Sequence *ctl;
    const float *level, *in;
    float *out;
    float trim;
    LV2_URID patch_Set, patch_property, patch_value, atom_Float, p_trim;
} F;

/**
 * LV2 instantiate; NULL when the host maps no URID or there is no memory.
 * PRE: `d` is one of this file's descriptors.
 * POST: the trim's key is mapped.
 */
static LV2_Handle instantiate(const LV2_Descriptor *d, double rate, const char *path, const LV2_Feature *const *features)
{
    assert(d && d->URI);
    (void)rate;
    (void)path;
    const LV2_URID_Map *map = NULL;
    for (int i = 0; features && features[i]; i++)
        if (!strcmp(features[i]->URI, LV2_URID__map)) map = features[i]->data;
    if (!map) return NULL;
    F *f = calloc(1, sizeof(F));
    f->drops = strstr(d->URI, "drops") != NULL;
    f->patch_Set = map->map(map->handle, LV2_PATCH__Set);
    f->patch_property = map->map(map->handle, LV2_PATCH__property);
    f->patch_value = map->map(map->handle, LV2_PATCH__value);
    f->atom_Float = map->map(map->handle, LV2_ATOM__Float);
    f->p_trim = map->map(map->handle, TRIM);
    assert(f->p_trim != 0);
    return f;
}

/**
 * LV2 connect_port.
 * PRE: `h` is an instance and `port` one of its four.
 * POST: none.
 */
static void connect_port(LV2_Handle h, uint32_t port, void *data)
{
    assert(h && port < 4);
    F *f = h;
    if (port == 0) f->ctl = data;
    else if (port == 1) f->level = data;
    else if (port == 2) f->in = data;
    else f->out = data;
}

/**
 * LV2 run: the patch:Set of the block, then its samples.
 * PRE: `h` is an instance with every port connected.
 * POST: none.
 */
static void run(LV2_Handle h, uint32_t n)
{
    assert(h && ((F *)h)->ctl && ((F *)h)->level && ((F *)h)->in && ((F *)h)->out);
    F *f = h;
    LV2_ATOM_SEQUENCE_FOREACH(f->ctl, ev) {
        const LV2_Atom_Object *o = (const LV2_Atom_Object *)&ev->body;
        if (ev->body.type != 0 && o->body.otype == f->patch_Set) {
            const LV2_Atom *prop = NULL, *val = NULL;
            lv2_atom_object_get(o, f->patch_property, &prop, f->patch_value, &val, 0);
            if (prop && val && ((const LV2_Atom_URID *)prop)->body == f->p_trim && val->type == f->atom_Float)
                f->trim = ((const LV2_Atom_Float *)val)->body;
        }
    }
    for (uint32_t i = 0; i < n; i++) f->out[i] = f->in[i] * *f->level + f->trim / 100.0f;
}

/**
 * LV2 cleanup.
 * PRE: none: free takes NULL.
 * POST: none: `h` is freed.
 */
static void cleanup(LV2_Handle h) {
    free(h);
}

/**
 * State:interface save: the trim.
 * PRE: `h` is an instance and `store` is given.
 * POST: none: the status is the host's.
 */
static LV2_State_Status save(LV2_Handle h, LV2_State_Store_Function store, LV2_State_Handle sh, uint32_t flags,
                             const LV2_Feature *const *features)
{
    assert(h && store);
    (void)flags;
    (void)features;
    F *f = h;
    return store(sh, f->p_trim, &f->trim, sizeof f->trim, f->atom_Float, LV2_STATE_IS_POD | LV2_STATE_IS_PORTABLE);
}

/**
 * State:interface restore: the trim, which the drops build leaves at its default.
 * PRE: `h` is an instance and `retrieve` is given.
 * POST: none: a state without the trim leaves it as it is.
 */
static LV2_State_Status restore(LV2_Handle h, LV2_State_Retrieve_Function retrieve, LV2_State_Handle sh, uint32_t flags,
                                const LV2_Feature *const *features)
{
    assert(h && retrieve);
    (void)flags;
    (void)features;
    F *f = h;
    size_t size = 0;
    uint32_t type = 0, vflags = 0;
    const void *v = retrieve(sh, f->p_trim, &size, &type, &vflags);
    if (v && size == sizeof(float) && type == f->atom_Float && !f->drops) f->trim = *(const float *)v;
    return LV2_STATE_SUCCESS;
}

static const LV2_State_Interface state_iface = {save, restore};

/**
 * LV2 extension_data.
 * PRE: `uri` is given.
 * POST: none: NULL for an interface not offered.
 */
static const void *extension_data(const char *uri) {
    assert(uri);
    return !strcmp(uri, LV2_STATE__interface) ? &state_iface : NULL;
}

#define D(u) {NS u, instantiate, connect_port, NULL, run, NULL, cleanup, extension_data}
static const LV2_Descriptor descs[] = {D("lv2-state"), D("lv2-state-drops")};

/**
 * The descriptors of this file.
 * PRE: none.
 * POST: none: NULL past the last.
 */
LV2_SYMBOL_EXPORT const LV2_Descriptor *lv2_descriptor(uint32_t i)
{
    return i < sizeof descs / sizeof descs[0] ? &descs[i] : NULL;
}

# SPDX-License-Identifier: GPL-3.0-or-later
# Copyright (C) 2026 Pau Aliagas <linuxnow@gmail.com>
"""A control port's default and bounds as the plugin sees them: values at a sample rate, never fractions of one.

The rules are the host's that runs the plugin (omx-clap, lv2_instance_control_range and its port_range), so what a record
says of a control and what the running plugin starts at agree."""

LV2_SAMPLE_RATE = "http://lv2plug.in/ns/lv2core#sampleRate"


def _number(v):
    """Whether `v` is a number or None, what a port's default and each of its bounds is.

    PRE: none.
    POST: none."""
    return v is None or (isinstance(v, (int, float)) and not isinstance(v, bool))


def held(value, minimum, maximum):
    """`value` inside the bounds; a bound that is None is no limit.

    PRE: `value` is a number, each bound a number or None.
    POST: a number not above the maximum, and not below the minimum where the two bounds are in order."""
    if value is None or not all(_number(v) for v in (value, minimum, maximum)):
        raise TypeError(f"held: a number and its bounds, not {value!r}, {minimum!r}, {maximum!r}")
    out = value if minimum is None else max(value, minimum)
    out = out if maximum is None else min(out, maximum)
    if maximum is not None and out > maximum:
        raise AssertionError(f"held: {value!r} became {out!r}, above {maximum!r}")
    return out


def values_at_rate(default, minimum, maximum, rate):
    """The default and bounds of a port with lv2:sampleRate as values at `rate`, None where none is stated.

    LV2 multiplies the bounds of such a port by the sample rate and says nothing of the default, and plugins state it in
    two ways: one inside the bounds is a fraction like them (swh's Butterworth filters: 0.1126 of 0.0001 to 0.45), one
    outside them is the value itself (blop's oscillators: 440 beside a maximum of 0.5).

    PRE: each is a number or None, and `rate` a number above 0.
    POST: `(default, minimum, maximum)`, None exactly where None was given; the default inside the bounds."""
    if not all(_number(v) for v in (default, minimum, maximum)) or not isinstance(rate, (int, float)) or rate <= 0:
        raise TypeError(f"values_at_rate: a default and two bounds at a rate, not {default!r}, {minimum!r}, {maximum!r}, {rate!r}")
    low, high = (None if v is None else v * rate for v in (minimum, maximum))
    start = default
    if default is not None:
        fraction = held(default, minimum, maximum) == default
        start = held(default * rate if fraction else default, low, high)
    if [v is None for v in (start, low, high)] != [v is None for v in (default, minimum, maximum)]:
        raise AssertionError(f"values_at_rate: {default!r}, {minimum!r}, {maximum!r} became {start!r}, {low!r}, {high!r}")
    return start, low, high


def start_value(default, minimum, maximum):
    """The value an input control starts at: its default, else 0 held inside its bounds.

    PRE: each is a number or None.
    POST: a number, the default where there is one."""
    if not all(_number(v) for v in (default, minimum, maximum)):
        raise TypeError(f"start_value: numbers or None, not {default!r}, {minimum!r}, {maximum!r}")
    start = held(0.0, minimum, maximum) if default is None else default
    if start is None or (default is not None and start != default):
        raise AssertionError(f"start_value: {default!r}, {minimum!r}, {maximum!r} start at {start!r}")
    return start

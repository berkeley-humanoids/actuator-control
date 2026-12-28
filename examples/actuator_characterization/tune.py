"""Find the current-loop gains that keep the position loop quiet up to the highest natural frequency.

The script does not save the new gains in the motor. It restores the stored gains at the end.
"""

import argparse
import json
import math
import time
from dataclasses import asdict
from pathlib import Path

import matplotlib.pyplot as plt
import numpy as np
from collect import POSITION_RANGE
from drives import (
    DAMIAO,
    NAME,
    ROBSTRIDE,
    CurrentBandwidth,
    CurrentGains,
    drive_of,
    open_bus,
    prepare,
    read_current_gains,
    write_current_gains,
)
from rig import LOADS, MOTORS, mounted_load, position_gains
from scipy.optimize import least_squares
from scope import LOOP_PERIOD, SCOPE_TICKS, Scope

from actuator_control import Bus, RobstrideBus

# Current loop
MIN_FILTER = 0.1  # the factory value
BANDWIDTHS = (50, 100, 200, 300, 400, 500, 650, 800, 1000)  # Hz
FIT_BANDWIDTH = 130  # Hz, fast enough to show the inductance and slow enough for a wrong first guess
TYPICAL_TIME_CONSTANT = 0.25e-3  # s, inductance over resistance, only for the first guess
FILTER_RATIO = 3  # filter bandwidth over current-loop bandwidth
CURRENT_STEP = (0.3, 0.9)  # of the rated current
CURRENT_LIMIT = 2.4  # of the rated current, stops the motor
MAX_OVERSHOOT = 0.15
MAX_NOISE_RATIO = 1.5  # Q-axis noise over the noise at the lowest bandwidth
MAX_SHAFT_MOTION = 0.02  # rad, D-axis current makes no torque

# Position loop
MARGIN_FREQUENCIES = (40, 50, 60, 70, 80)  # Hz, natural frequencies that show how far away the ringing is
CANDIDATES = 4  # fastest current gains to try with the position loop
# The strength of the motor in rig.py scales every torque below.
PULSES = (0.5, -0.5, 1.5, -1.5, 3.0, -3.0)  # N*m, small pulses alone do not trigger the ringing
PULSE_TIME = 0.02  # s
PULSE_PERIOD = 0.5  # s
MAX_PULSE_SPEED = 6.0  # rad/s, smaller pulses keep a light load below it
# Torque deviation in N*m that counts as ringing, in a window after each pulse
RINGING = (((0.1, 0.2), 0.8), ((0.2, 0.3), 0.15))
# Limits that stop the motor during the pulse. A quiet loop can ring at up to 2.8 N*m for a moment, but it decays.
RIPPLE_SAMPLES = 12  # about 13 ms, three periods of the ringing
STRONG_RIPPLE = 3.5  # N*m, from 36 ms after the start of the pulse
STEADY_RIPPLE = 1.2  # N*m, from 65 ms if it does not decay, and from 90 ms in any case
NOISE_FACTOR = 3  # The steady limit is at least this many times the noise before the pulses.
MAX_POSITION = 0.8  # rad, from the start pose
MAX_TEMPERATURE = 55.0  # deg C


def design_gains(bandwidth: float, resistance: float, inductance: float) -> CurrentGains:
    """Cancel the winding pole, which leaves the bandwidth as the only choice."""
    filter_gain = 1 - np.exp(-2 * np.pi * FILTER_RATIO * bandwidth * LOOP_PERIOD)
    return CurrentGains(
        kp=round(2 * np.pi * bandwidth * inductance, 4),
        ki=round(resistance * LOOP_PERIOD / inductance, 4),
        filter=round(max(float(filter_gain), MIN_FILTER), 3),
    )


def simulate_step(gains: CurrentGains, resistance: float, inductance: float, ticks: int) -> np.ndarray:
    """Current after a unit step of the target, one value per loop period."""
    decay = np.exp(-resistance * LOOP_PERIOD / inductance)
    current = filtered = integral = voltage = next_voltage = 0.0
    response = np.empty(ticks)
    for i in range(ticks):
        response[i] = current
        filtered += gains.filter * (current - filtered)
        integral += gains.kp * gains.ki * (1 - filtered)
        # The PWM applies a new voltage one period later.
        voltage, next_voltage = next_voltage, integral + gains.kp * (1 - filtered)
        current = decay * current + (1 - decay) / resistance * voltage
    return response


def step_responses(record: dict[str, np.ndarray], span: float) -> list[tuple[np.ndarray, np.ndarray]]:
    """Return (loop periods since the step, share of the step) for each change between two nonzero targets."""
    tick, target = record["tick"], record["cmdId"]
    changes = np.flatnonzero(np.diff(target)) + 1
    responses = []
    for start, end in zip(changes, [*changes[1:], len(tick)]):
        before, after = target[start - 1], target[start]
        if before != 0 and after != 0:
            samples = slice(start, min(end, start + int(span / LOOP_PERIOD / SCOPE_TICKS)))
            responses.append((tick[samples] - tick[start], (record["id"][samples] - before) / (after - before)))
    return responses


def align(ticks: np.ndarray, current: np.ndarray, model: np.ndarray) -> int:
    """Return the loop periods between the step and the first sample that shows it, by the best match to the model."""
    return min(range(SCOPE_TICKS + 1), key=lambda shift: np.sum((model[ticks + shift] - current) ** 2))


def fit_winding(record: dict[str, np.ndarray], gains: CurrentGains, span: float) -> tuple[float, float]:
    """Return the resistance in ohm and the inductance in henry."""
    responses = step_responses(record, span)

    def residuals(x: np.ndarray) -> np.ndarray:
        model = simulate_step(gains, x[0], x[1] * 1e-3, int(span / LOOP_PERIOD) + 4 * SCOPE_TICKS)
        return np.concatenate([model[t + align(t, current, model)] - current for t, current in responses])

    fits = [
        least_squares(residuals, (1.0, guess), bounds=((0.05, 0.02), (10, 10)), diff_step=0.02)
        for guess in (0.2, 0.5, 1.0)
    ]
    resistance, inductance = min(fits, key=lambda fit: fit.cost).x
    return float(resistance), float(inductance * 1e-3)


def current_targets(rated_current: float, hold: float, steps: int) -> list[tuple[float, float]]:
    """Steps between two currents, then a rest at zero that shows the noise."""
    low, high = (share * rated_current for share in CURRENT_STEP)
    rng = np.random.default_rng(0)
    targets = [(high if i % 2 else low, hold * rng.uniform(1.0, 1.4)) for i in range(steps)]
    return [((low + high) / 2, 0.3), *targets, ((low + high) / 2, 0.3), (0.0, 0.3)]


def average_step(
    record: dict[str, np.ndarray], gains: CurrentGains, resistance: float, inductance: float
) -> tuple[np.ndarray, np.ndarray]:
    """Return (seconds since the step, median share of the step).

    The scope samples each step at different times, so many steps together show more detail than one.
    """
    model = simulate_step(gains, resistance, inductance, 700)
    responses = step_responses(record, 0.03)
    ticks = np.concatenate([t + align(t, current, model) for t, current in responses])
    current = np.concatenate([current for _, current in responses])
    bins = [ticks // 2 == i for i in range(ticks.max() // 2)]
    filled = [i for i, samples in enumerate(bins) if samples.sum() >= 5]
    times = np.array([(2 * i + 0.5) * LOOP_PERIOD for i in filled])
    return times, np.array([np.median(current[bins[i]]) for i in filled])


def tune_current_loop(
    scope: Scope, bus: RobstrideBus, folder: Path
) -> tuple[dict[str, float], list[dict[str, object]]]:
    """Fit the winding, then raise the bandwidth until the step overshoots or the noise rises."""
    parameters = scope.list_parameters()
    if missing := {"id", "cmdId", "iq", "rated_i"} - parameters.keys():
        raise RuntimeError(f"this firmware has no {', '.join(sorted(missing))}")
    rated_current = scope.read(parameters["rated_i"])
    scope.select_signals(parameters)

    def play(name: str, gains: CurrentGains, hold: float, steps: int) -> dict[str, np.ndarray]:
        write_current_gains(bus, ROBSTRIDE, gains)
        position = bus.get_state(NAME).position
        record = scope.record(current_targets(rated_current, hold, steps), CURRENT_LIMIT * rated_current)
        bus.disable(NAME)  # returns the new position
        motion = abs(bus.get_state(NAME).position - position)
        np.savez(folder / f"current_{name}.npz", **record, **asdict(gains), shaft_motion=motion)
        if not record["tripped"]:
            if np.mean(np.diff(record["tick"]) != SCOPE_TICKS) > 0.01:
                raise RuntimeError("the computer lost scope samples, close other programs that use the CAN bus")
            loop_period = record["elapsed"] / record["tick"][-1]
            if abs(loop_period / LOOP_PERIOD - 1) > 0.02:
                raise RuntimeError(f"the current loop runs every {loop_period * 1e6:.1f} us, not 50 us")
        if motion > MAX_SHAFT_MOTION:
            raise RuntimeError(f"the shaft moved {motion:.3f} rad, so the electrical angle of the motor may be wrong")
        return record

    # Slow stored gains show the resistance but not the inductance.
    gains = read_current_gains(bus, ROBSTRIDE)
    record = play("stored", gains, 0.15, 8)
    if record["tripped"]:
        raise RuntimeError("the current exceeded its limit at the gains stored in the motor")
    resistance, _ = fit_winding(record, gains, 0.15)
    inductance = resistance * TYPICAL_TIME_CONSTANT
    for name in ("winding_guess", "winding"):
        gains = design_gains(FIT_BANDWIDTH, resistance, inductance)
        record = play(name, gains, 0.03, 40)
        if record["tripped"]:
            raise RuntimeError("the current exceeded its limit during the winding fit")
        resistance, inductance = fit_winding(record, gains, 0.02)
        print(f"Winding: {resistance:.2f} ohm, {inductance * 1e3:.2f} mH")

    results: list[dict[str, object]] = []
    for bandwidth in BANDWIDTHS:
        gains = design_gains(bandwidth, resistance, inductance)
        record = play(f"{bandwidth}hz", gains, 0.03, 40)
        if record["tripped"]:
            print(f"{bandwidth:5d} Hz  current limit exceeded")
            break
        times, current = average_step(record, gains, resistance, inductance)
        result = {
            "bandwidth": bandwidth,
            "gains": gains,
            "rise_time_ms": float(1e3 * times[np.argmax(current >= 0.9)]) if current.max() >= 0.9 else float("nan"),
            "overshoot": float(max(current.max() - 1, 0.0)),
            "noise": float(np.std(record["iq"])),
        }
        noise_ratio = result["noise"] / (results[0]["noise"] if results else result["noise"])
        passed = result["overshoot"] <= MAX_OVERSHOOT and noise_ratio <= MAX_NOISE_RATIO
        print(
            f"{bandwidth:5d} Hz  kp {gains.kp:.3f} ki {gains.ki:.4f} filter {gains.filter:.2f}"
            f"  90 % in {result['rise_time_ms']:.1f} ms  overshoot {result['overshoot']:.0%}"
            f"  noise x{noise_ratio:.2f}  {'ok' if passed else 'too fast'}",
            flush=True,
        )
        if not passed:
            break
        results.append(result)
    return {"resistance": resistance, "inductance": inductance}, results


def ripple(torques: np.ndarray) -> float:
    """Deviation from a parabola, which leaves out the slow swing of a heavy arm."""
    x = np.linspace(-1, 1, len(torques))
    return float(np.std(torques - np.polyval(np.polyfit(x, torques, 2), x)))


def must_stop(torques: np.ndarray, phase: float, noise: float) -> bool:
    """Judge the last samples of a pulse.

    `phase` is the time since the pulse started, in seconds. `noise` is the ripple before the first pulse, in N*m.
    """
    earlier, latest = (ripple(part) for part in np.split(torques[-2 * RIPPLE_SAMPLES :], 2))
    if phase > 0.036 and latest > STRONG_RIPPLE:
        return True
    decays = latest < 0.9 * earlier
    return latest > max(STEADY_RIPPLE, NOISE_FACTOR * noise) and (phase > 0.09 or (phase > 0.065 and not decays))


def pulse_test(bus: Bus, motor: str, kp: float, kd: float, inertia: float) -> tuple[bool, dict[str, np.ndarray]]:
    """Hold the pose, apply torque pulses, and return whether the motor stayed quiet."""
    bus.disable(NAME)
    time.sleep(0.6)
    start_position = bus.get_state(NAME).position
    if abs(start_position) + MAX_POSITION > POSITION_RANGE:
        raise RuntimeError(f"start position {start_position:.1f} rad is too far from zero, turn the shaft back by hand")
    strength, max_speed = MOTORS[motor].strength, MOTORS[motor].max_speed
    pulses = strength * np.array(PULSES)
    speed = max(pulses) * (1 - math.exp(-kd * PULSE_TIME / inertia)) / kd
    pulses *= min(1.0, MAX_PULSE_SPEED / speed)
    rng = np.random.default_rng(1)
    rows: list[tuple[float, ...]] = []
    quiet, missed, judged = True, 0, 0
    noise = math.inf  # until the first pulse, only strong ringing stops the test
    next_command = 0.0
    bus.enable(NAME)
    start = time.perf_counter()
    try:
        while quiet and judged < len(pulses):
            now = time.perf_counter() - start
            if now < next_command:
                continue
            # Ringing near a multiple of a fixed sampling rate would be invisible.
            next_command = now + rng.uniform(0.0009, 0.0013)
            pulse, phase = divmod(now - PULSE_PERIOD, PULSE_PERIOD)
            torque = pulses[int(pulse)] if 0 <= pulse < len(pulses) and phase < PULSE_TIME else 0.0
            replies = bus.rx_counter
            bus.write_mit_control(NAME, position=start_position, kp=kp, kd=kd, torque=torque)
            deadline = time.perf_counter() + 0.003
            while bus.rx_counter == replies and time.perf_counter() < deadline:
                pass
            if bus.rx_counter == replies:
                missed += 1
                if missed > 8:
                    raise RuntimeError("the motor stopped replying")
                continue
            missed = 0
            # The bus counts a reply just before it stores the new state.
            time.sleep(60e-6)
            state = bus.get_state(NAME)
            position = state.position - start_position
            rows.append((time.perf_counter() - start, position, state.velocity, state.torque, torque))
            if state.faults:
                raise RuntimeError(f"motor fault: {state.faults}")
            if state.temperature > MAX_TEMPERATURE:
                raise RuntimeError(f"the motor is at {state.temperature:.0f} deg C, let it cool down")
            if abs(position) > MAX_POSITION or abs(state.velocity) > max_speed:
                quiet = False
            if pulse >= 0 and math.isinf(noise):
                times, _, _, torques, _ = np.array(rows).T
                noise = ripple(torques[(times > PULSE_PERIOD - 0.15) & (times < PULSE_PERIOD - 0.05)])
            # Strong ringing stops the test at once. Weak ringing shows after the pulse.
            latest = np.array([row[3] for row in rows[-2 * RIPPLE_SAMPLES :]]) / strength
            if len(latest) == 2 * RIPPLE_SAMPLES and must_stop(latest, phase, noise / strength):
                quiet = False
            if pulse > judged:
                times, _, _, torques, _ = np.array(rows).T
                elapsed = times - (judged + 1) * PULSE_PERIOD
                for (begin, end), limit in RINGING:
                    # A noisy motor exceeds the lower limit without ringing.
                    quiet &= ripple(torques[(elapsed > begin) & (elapsed < end)]) <= max(strength * limit, 2 * noise)
                judged += 1
    finally:
        bus.disable(NAME)
    return quiet, dict(zip(("time", "position", "velocity", "torque", "pulse"), np.array(rows).T))


def position_ladder(
    bus: Bus, gains: CurrentGains | CurrentBandwidth, motor: str, load: str, folder: Path, name: str, highest: int
) -> dict:
    """Raise the natural frequency of kp and kd until the motor rings or the highest value in Hz is quiet."""
    write_current_gains(bus, drive_of(motor), gains)
    inertia = MOTORS[motor].gain_armature + mounted_load(motor, load).inertia
    result = {"quiet": 0, "rings": None}
    required = MOTORS[motor].required_frequencies
    for frequency in (*required, *MARGIN_FREQUENCIES):
        kp, kd = position_gains(motor, frequency)
        out_of_range = kp > MOTORS[motor].max_kp or (kd == MOTORS[motor].max_kd and frequency not in required)
        if frequency > highest or out_of_range:
            break
        quiet, record = pulse_test(bus, motor, kp, kd, inertia)
        np.savez(folder / f"position_{name}_{frequency}hz.npz", **record, kp=kp, kd=kd, current_gains=asdict(gains))
        print(f"    {frequency} Hz  kp {kp:.1f} kd {kd:.2f}  {'quiet' if quiet else 'RINGS'}", flush=True)
        if not quiet:
            result["rings"] = frequency
            break
        result["quiet"] = frequency
    return result


def choose(tested: list[dict], motor: str) -> dict | None:
    """Return the gains that stay quiet to the highest natural frequency. On a tie, the fastest current loop wins."""
    passed = [result for result in tested if result["quiet"] >= max(MOTORS[motor].required_frequencies)]
    return max(passed, key=lambda result: (result["quiet"], result["bandwidth"]), default=None)


def tune_position_loop(bus: Bus, results: list[dict], motor: str, load: str, folder: Path) -> tuple:
    """Return every tested result and the chosen one."""
    tested = []
    for result in results[: -CANDIDATES - 1 : -1]:
        print(f"Position loop with the {result['bandwidth']} Hz current loop")
        name = f"{result['bandwidth']}hz"
        ladder = position_ladder(bus, result["gains"], motor, load, folder, name, max(MARGIN_FREQUENCIES))
        tested.append(result | ladder)
    # A repeat of the quiet values must confirm the choice. If one rings, it counts, and the choice is made again.
    confirmed = set()
    while (choice := choose(tested, motor)) and choice["bandwidth"] not in confirmed:
        print(f"Repeat with the {choice['bandwidth']} Hz current loop")
        name = f"{choice['bandwidth']}hz_repeat"
        repeat = position_ladder(bus, choice["gains"], motor, load, folder, name, choice["quiet"])
        confirmed.add(choice["bandwidth"])
        if repeat["quiet"] < choice["quiet"]:
            choice.update(repeat)
    return tested, choice


def plot(
    folder: Path, winding: dict, results: list[dict], tested: list[dict], choice: dict | None, required: int
) -> None:
    figure, (steps, ladder) = plt.subplots(1, 2, figsize=(11, 4))
    colors = plt.cm.Blues(np.linspace(0.35, 1.0, len(results)))
    for result, color in zip(results, colors):
        with np.load(folder / f"current_{result['bandwidth']}hz.npz") as record:
            times, current = average_step(record, result["gains"], **winding)
        steps.plot(times * 1e3, current, color=color, label=f"{result['bandwidth']} Hz")
    steps.axhline(1, color="0.8", zorder=0)
    steps.set(xlabel="time after the step [ms]", ylabel="D-axis current / target", title="Current loop", xlim=(0, 5))
    steps.legend(title="bandwidth")
    for result in tested:
        color = "C0" if result is choice else "0.6"
        ladder.plot(result["bandwidth"], result["quiet"], "o", color=color)
        if result is choice:
            ladder.annotate("chosen", (result["bandwidth"], result["quiet"]), (6, 6), textcoords="offset points")
        if result["rings"]:
            ladder.plot(result["bandwidth"], result["rings"], "x", color=color)
    ladder.axhline(required, color="0.8", zorder=0)
    ladder.set(
        xlabel="current-loop bandwidth [Hz]", ylabel="natural frequency [Hz]", title="Position loop: o quiet, x rings"
    )
    ladder.set_ylim(0)
    figure.tight_layout()
    figure.savefig(folder / "tune.png", dpi=150)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--channel", default="can0")
    parser.add_argument("--id", type=int, required=True, help="motor CAN id")
    parser.add_argument("--motor", choices=MOTORS, required=True)
    parser.add_argument("--load", choices=[name for name in LOADS if name != "none"], required=True)
    parser.add_argument("--check", type=Path, help="tune.json whose quiet natural frequencies to repeat on this load")
    parser.add_argument("--output", type=Path, help="output folder (default: data/MOTOR_tuning/LOAD)")
    args = parser.parse_args()
    folder = args.output or Path("data") / f"{args.motor}_tuning" / args.load
    if folder.exists():
        parser.error(f"{folder} already exists")
    folder.mkdir(parents=True)

    drive = drive_of(args.motor)
    bus = open_bus(args.channel, args.id, args.motor)
    bus.connect()
    scope = Scope(args.channel, args.id) if drive is ROBSTRIDE else None
    stored_gains = None
    try:
        settings = prepare(bus, drive)
        stored_gains = read_current_gains(bus, drive)
        print(f"Stored gains: {stored_gains}")
        input("Hang the arm with the heavy side down and clear its full circle. Press Enter to start. ")

        report = {"motor": args.motor, "load": args.load, "stored_gains": asdict(stored_gains)}
        if args.check:
            chosen = json.loads(args.check.read_text())["chosen"]
            gains = drive.gains(**chosen["gains"])
            ladder = position_ladder(bus, gains, args.motor, args.load, folder, "check", chosen["quiet"])
            results = tested = [chosen | {"gains": gains} | ladder]
            choice = choose(tested, args.motor)
        elif drive is DAMIAO:
            # The firmware sets the current loop from the winding it measured, so only the position loop is open.
            report["winding"] = {name: settings[name] for name in ("resistance", "inductance")}
            results = [{"bandwidth": stored_gains.bandwidth, "gains": stored_gains}]
            tested, choice = tune_position_loop(bus, results, args.motor, args.load, folder)
        else:
            report["winding"], results = tune_current_loop(scope, bus, folder)
            tested, choice = tune_position_loop(bus, results, args.motor, args.load, folder)
    finally:
        try:
            if stored_gains:
                write_current_gains(bus, drive, stored_gains)
                print("The stored gains are back in the motor")
        finally:
            if scope:
                scope.close()
            bus.disconnect(disable_torque=True)

    def to_json(result: dict) -> dict:
        return result | {"gains": asdict(result["gains"])}

    report |= {
        "current_loop": [to_json(result) for result in results],
        "position_loop": [to_json(result) for result in tested],
        "chosen": to_json(choice) if choice else None,
    }
    (folder / "tune.json").write_text(json.dumps(report, indent=2) + "\n")
    required = max(MOTORS[args.motor].required_frequencies)
    if not args.check and drive is ROBSTRIDE:
        plot(folder, report["winding"], results, tested, choice, required)
    if not choice:
        raise SystemExit(f"No current gains stay quiet up to {required} Hz")
    print(f"\nChosen: {choice['gains']}")
    print(f"Quiet up to {choice['quiet']} Hz natural frequency, rings at {choice['rings'] or 'no tested value'}")
    print(f"Saved {folder / 'tune.json'}")

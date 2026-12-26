"""Excite an RS02 on the load rig and record its response."""

import argparse
import math
import time
from pathlib import Path

import numpy as np
from rig import COMMAND_FREQUENCY, KD, KP, LOADS, POLICY_FREQUENCY

from actuator_control import Actuator, RobstrideBus, RobstrideParameterType

NAME = "rs02"
REPEATS = 2  # The difference between repeats is the repeatability of the rig.

CAN_TIMEOUT = 2000  # 100 ms, in counts of 50 us. RS02 firmware 0.2.3.9 ignores it.
MAX_POSITION = 1.0  # rad, from the start pose
POSITION_RANGE = 4 * math.pi  # rad, the motor counts turns, and commands beyond this are clipped
MAX_VELOCITY = 10.0  # rad/s
MAX_TEMPERATURE = 70.0  # deg C
MAX_MISSED_REPLIES = 10

SETTINGS = {
    "mode": RobstrideParameterType.MODE,
    "torque_limit": RobstrideParameterType.TORQUE_LIMIT,
    "current_limit": RobstrideParameterType.CURRENT_LIMIT,
    "current_kp": RobstrideParameterType.CURRENT_KP,
    "current_ki": RobstrideParameterType.CURRENT_KI,
    "current_filter_gain": RobstrideParameterType.CURRENT_FILTER_GAIN,
    "bus_voltage": RobstrideParameterType.VBUS,
    "can_timeout": RobstrideParameterType.CAN_TIMEOUT,
}


def multisine(rng: np.random.Generator, max_frequency: float) -> np.ndarray:
    """16 s of broadband motion, then 4 s of slow motion that is dominated by friction."""
    times = np.arange(0, 16, 1 / POLICY_FREQUENCY)
    frequencies = np.geomspace(0.2, max_frequency, 10)[:, None]
    phases = rng.uniform(0, 2 * np.pi, (10, 1))
    fast = (np.sin(2 * np.pi * frequencies * times + phases) / frequencies**0.4).sum(axis=0)
    fast *= 0.6 / np.abs(fast).max()
    fast *= np.clip(np.minimum(times, times[-1] - times) / 0.5, 0, 1)
    slow = 0.3 * np.sin(2 * np.pi * 0.5 * np.arange(0, 4, 1 / POLICY_FREQUENCY))
    return np.concatenate([fast, slow])


def steps(rng: np.random.Generator) -> np.ndarray:
    """20 s of random targets, each held for 0.1 s to 0.6 s."""
    targets = np.repeat(rng.uniform(-0.2, 0.2, 200), rng.integers(5, 31, 200))[: 20 * POLICY_FREQUENCY]
    targets[-POLICY_FREQUENCY // 2 :] = 0
    return targets


def torque_pulses(rng: np.random.Generator) -> np.ndarray:
    """20 s of torque that alternates between +0.4 N*m and -0.4 N*m every 10 ms to 60 ms."""
    pulses = np.repeat(0.4 * (-1.0) ** np.arange(2000), rng.integers(2, 13, 2000))[: 20 * COMMAND_FREQUENCY]
    pulses[-COMMAND_FREQUENCY // 2 :] = 0
    return pulses


def track(
    bus: RobstrideBus, targets: np.ndarray, torques: np.ndarray, kp: float, kd: float, start_position: float
) -> dict[str, np.ndarray]:
    """Send targets relative to the start pose. Samples without a reply are NaN."""
    log = {
        key: np.full(len(targets), np.nan)
        for key in ("send_time", "receive_time", "position", "velocity", "torque", "temperature")
    }
    missed = 0
    start = time.perf_counter()
    for i, (target, torque) in enumerate(zip(targets, torques)):
        time.sleep(max(0.0, start + i / COMMAND_FREQUENCY - time.perf_counter()))
        replies = bus.rx_counter
        log["send_time"][i] = time.perf_counter() - start
        bus.write_mit_control(NAME, position=start_position + target, kp=kp, kd=kd, torque=torque)
        deadline = time.perf_counter() + 0.8 / COMMAND_FREQUENCY
        while bus.rx_counter == replies and time.perf_counter() < deadline:
            pass
        receive_time = time.perf_counter() - start

        if bus.rx_counter == replies:
            missed += 1
            if missed > MAX_MISSED_REPLIES:
                raise RuntimeError("the motor stopped replying")
            continue
        missed = 0

        # The bus counts a reply just before it stores the new state.
        time.sleep(100e-6)
        state = bus.get_state(NAME)
        position = state.position - start_position
        if state.faults:
            raise RuntimeError(f"motor fault: {state.faults}")
        if abs(position) > MAX_POSITION or abs(state.velocity) > MAX_VELOCITY or state.temperature > MAX_TEMPERATURE:
            raise RuntimeError(
                f"limit exceeded: {position:.2f} rad, {state.velocity:.1f} rad/s, {state.temperature:.0f} deg C"
            )
        log["receive_time"][i] = receive_time
        log["position"][i] = position
        log["velocity"][i] = state.velocity
        log["torque"][i] = state.torque
        log["temperature"][i] = state.temperature
    return log


def stop(bus: RobstrideBus) -> None:
    """Damp the arm for 1 s, then disable the motor."""
    try:
        for _ in range(COMMAND_FREQUENCY):
            bus.write_mit_control(NAME, position=0.0, kp=0.0, kd=KD)
            time.sleep(1 / COMMAND_FREQUENCY)
    finally:
        bus.disable(NAME)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--channel", default="can0")
    parser.add_argument("--id", type=int, required=True, help="motor CAN id")
    parser.add_argument("--load", choices=LOADS, required=True, help="grams on the left-right arm tips")
    parser.add_argument("--signal", choices=("multisine", "steps", "torque"), default="multisine")
    parser.add_argument("--seed", type=int, default=0)
    parser.add_argument("--output", type=Path, default=Path("data"), help="output folder")
    args = parser.parse_args()

    path = args.output / f"{args.load}_{args.signal}_{args.seed}.npz"
    if path.exists():
        parser.error(f"{path} already exists")
    path.parent.mkdir(parents=True, exist_ok=True)

    rng = np.random.default_rng(args.seed)
    if args.signal == "torque":
        # Weak gains only keep the arm near the start pose, so the response shows the delay directly.
        kp, kd = 2.0, 0.05
        torques = np.tile(torque_pulses(rng), REPEATS)
        targets = np.zeros(len(torques))
    else:
        kp, kd = KP, KD
        signal = multisine(rng, LOADS[args.load].max_frequency) if args.signal == "multisine" else steps(rng)
        targets = np.tile(np.repeat(signal, COMMAND_FREQUENCY // POLICY_FREQUENCY), REPEATS)
        torques = np.zeros(len(targets))

    bus = RobstrideBus(args.channel, {NAME: Actuator(id=args.id, model="rs-02")})
    bus.connect()
    try:
        bus.disable(NAME)
        bus.write(NAME, RobstrideParameterType.CAN_TIMEOUT, CAN_TIMEOUT)
        settings = {name: bus.read(NAME, parameter) for name, parameter in SETTINGS.items()}
        for name, value in settings.items():
            print(f"{name:20s} {value:g}")
        if settings["can_timeout"] != CAN_TIMEOUT or settings["mode"] != 0:
            raise RuntimeError("the motor must accept the CAN timeout and be in MIT mode (0)")

        print(f"\nLoad {args.load}, {len(targets) / COMMAND_FREQUENCY:.0f} s, up to {MAX_POSITION} rad from the start pose.")
        input("If the arm is mounted, hang it with the heavy side down and clear its full circle. Press Enter to start. ")
        bus.disable(NAME)
        start_position = bus.get_position(NAME)
        if abs(start_position) + MAX_POSITION > POSITION_RANGE:
            raise RuntimeError(f"start position {start_position:.1f} rad is too far from zero, turn the shaft back by hand")
        try:
            bus.enable(NAME)
            log = track(bus, targets, torques, kp, kd, start_position)
        finally:
            stop(bus)
    finally:
        # Disable again: an interrupt or a send error can cut stop() short.
        bus.disconnect(disable_torque=True)

    np.savez(
        path,
        load=args.load,
        kp=kp,
        kd=kd,
        repeats=REPEATS,
        start_position=start_position,
        target=targets,
        target_torque=torques,
        **log,
        **{f"motor_{name}": value for name, value in settings.items()},
    )
    latency_ms = 1000 * (log["receive_time"] - log["send_time"])
    period_ms = 1000 * np.diff(log["send_time"])
    print(f"Saved {path}")
    print(f"missed replies  {np.isnan(latency_ms).sum()} of {len(latency_ms)}")
    print(f"round trip      median {np.nanmedian(latency_ms):.2f} ms, max {np.nanmax(latency_ms):.2f} ms")
    print(f"command period  min {period_ms.min():.2f} ms, max {period_ms.max():.2f} ms")
    print(f"peak velocity   {np.nanmax(np.abs(log['velocity'])):.1f} rad/s")
    print(f"peak torque     {np.nanmax(np.abs(log['torque'])):.1f} N*m")
    print(f"temperature     max {np.nanmax(log['temperature']):.0f} deg C")

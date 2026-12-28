"""Measure the torque scale (delivered / commanded torque) with a slow swing of an off-center load.

Friction changes sign with the direction of motion, and gravity does not. The commanded torque that follows the angle
therefore holds the known gravity torque of the load.
"""

import argparse
import time
from pathlib import Path

import numpy as np
from collect import MAX_POSITION, POSITION_RANGE, stop, track
from drives import NAME, drive_of, open_bus, prepare
from rig import COMMAND_FREQUENCY, GRAVITY, LOADS, MOTORS, mounted_load

AMPLITUDE = 0.9  # rad
SPEED = 0.35  # rad/s
CYCLES = 3
SETTLING_TIME = 0.5  # s, left out after each change of direction


def swing_targets() -> np.ndarray:
    """Triangle wave that starts and ends at zero."""
    times = np.arange(0, CYCLES * 4 * AMPLITUDE / SPEED, 1 / COMMAND_FREQUENCY)
    return AMPLITUDE * 2 / np.pi * np.arcsin(np.sin(np.pi / 2 * SPEED / AMPLITUDE * times))


def fit_gravity(position: np.ndarray, direction: np.ndarray, torque: np.ndarray) -> tuple[float, float]:
    """Return the amplitudes of the gravity torque and the friction in the commanded torque, in N*m."""
    columns = np.stack([np.sin(position), np.cos(position), direction, np.ones(len(position))], axis=1)
    sine, cosine, friction, _ = np.linalg.lstsq(columns, torque, rcond=None)[0]
    return float(np.hypot(sine, cosine)), float(friction)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--channel", default="can0")
    parser.add_argument("--id", type=int, required=True, help="motor CAN id")
    parser.add_argument("--motor", choices=MOTORS, required=True)
    parser.add_argument("--load", choices=[name for name, load in LOADS.items() if load.center_of_mass], required=True)
    parser.add_argument("--output", type=Path, help="output file (default: data/MOTOR/LOAD_swing.npz)")
    args = parser.parse_args()
    motor = MOTORS[args.motor]
    path = args.output or Path("data") / args.motor / f"{args.load}_swing.npz"
    if path.exists():
        parser.error(f"{path} already exists")
    path.parent.mkdir(parents=True, exist_ok=True)

    targets = swing_targets()
    bus = open_bus(args.channel, args.id, args.motor)
    bus.connect()
    try:
        prepare(bus, drive_of(args.motor))
        start_position = bus.get_state(NAME).position
        if abs(start_position) + MAX_POSITION > POSITION_RANGE:
            raise RuntimeError(
                f"start position {start_position:.1f} rad is too far from zero, turn the shaft back by hand"
            )
        print(f"Load {args.load}, {len(targets) / COMMAND_FREQUENCY:.0f} s, up to {AMPLITUDE} rad from the start pose.")
        input("Hang the arm with the heavy side down and clear its full circle. Press Enter to start. ")
        time.sleep(0.5)
        try:
            bus.enable(NAME)
            log = track(bus, targets, np.zeros(len(targets)), motor.kp, motor.kd, start_position, motor.max_speed)
        finally:
            stop(bus, motor.kd)
    finally:
        bus.disconnect(disable_torque=True)
    np.savez(
        path,
        motor=args.motor,
        load=args.load,
        kp=motor.kp,
        kd=motor.kd,
        start_position=start_position,
        target=targets,
        **log,
    )

    load = mounted_load(args.motor, args.load)
    gravity_torque = GRAVITY * load.mass * abs(load.center_of_mass)
    torque = motor.kp * (targets - log["position"]) - motor.kd * log["velocity"]
    direction = np.sign(np.gradient(targets))
    settling = int(SETTLING_TIME * COMMAND_FREQUENCY)
    changes = [0, *np.flatnonzero(np.diff(direction))]
    settled = ~np.isnan(torque)
    for change in changes:
        settled[change : change + settling] = False

    amplitude, friction = fit_gravity(log["position"][settled], direction[settled], torque[settled])
    cycles = np.arange(len(targets)) * CYCLES // len(targets)
    scales = []
    for i in range(CYCLES):
        samples = settled & (cycles == i)
        scales.append(gravity_torque / fit_gravity(log["position"][samples], direction[samples], torque[samples])[0])
    scale = gravity_torque / amplitude
    print(f"missed replies  {np.isnan(torque).sum()} of {len(torque)}")
    print(f"gravity torque  {gravity_torque:.3f} N*m from the weights, {amplitude:.3f} N*m commanded")
    print(f"torque scale    {scale:.3f}, each cycle {', '.join(f'{value:.3f}' for value in scales)}")
    print(f"friction        {scale * friction:.3f} N*m delivered at {SPEED} rad/s")
    print(f"Saved {path}")

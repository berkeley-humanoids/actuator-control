import argparse
import time
from pathlib import Path

import numpy as np
import tqdm
from loop_rate_limiters import RateLimiter

from actuator_control import Actuator, ERobBus

CHANNEL = "can0"
ACTUATOR = "actuator"


def run_test(bus, signal, hardware_config, rate):
    """Tracks the signal once. The test stand applies `brake_torque` itself; it is only logged."""
    kp, kd = hardware_config["joint_kp"], hardware_config["joint_kd"]
    times, targets, positions, velocities = np.zeros((4, len(signal)), dtype=np.float32)
    start = time.perf_counter()
    for i in tqdm.trange(len(signal)):
        bus.write_mit_control(ACTUATOR, float(signal[i]), kp, kd)
        state = bus.get_state(ACTUATOR)
        times[i], targets[i] = time.perf_counter() - start, signal[i]
        positions[i], velocities[i] = state.position, state.velocity
        rate.sleep()
    bus.write_mit_control(ACTUATOR, 0.0, kp, kd)
    return {
        "hardware_config": hardware_config,
        "kp": kp,
        "kd": kd,
        "brake_torque": hardware_config["brake_torque"],
        "times": times,
        "target_positions": targets,
        "measured_positions": positions,
        "measured_velocities": velocities,
    }


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--signal", type=Path, default=Path("./data/test_signal.npz"))
    parser.add_argument("--output", "-o", type=Path, default=Path("./data/characterization_data.npz"))
    args = parser.parse_args()

    with np.load(args.signal, allow_pickle=True) as test_signal:
        signal = test_signal["signal"]
        policy_frequency = int(test_signal["policy_frequency"])
        sampling_frequency = int(test_signal["sampling_frequency"])
        hardware_configs = list(test_signal["hardware_configs"])
        signal_configs = list(test_signal["signal_configs"])

    bus = ERobBus(CHANNEL, {ACTUATOR: Actuator(id=15, model="eRob70")})
    bus.connect()
    results = []
    try:
        bus.enable(ACTUATOR)
        bus.write_mit_control(ACTUATOR, 0.0, kp=0.0, kd=1.0)
        print(f"{len(hardware_configs)} hardware configs, {len(signal)} samples at {sampling_frequency} Hz each")
        print("Press Ctrl+C to stop early.")
        rate = RateLimiter(frequency=sampling_frequency)
        for hardware_config in hardware_configs:
            print(f"\nkp={hardware_config['joint_kp']}, kd={hardware_config['joint_kd']}, "
                  f"brake_torque={hardware_config['brake_torque']} Nm")
            results.append(run_test(bus, signal, hardware_config, rate))
    except KeyboardInterrupt:
        print("Stopped early.")
    finally:
        bus.disconnect()

    args.output.parent.mkdir(parents=True, exist_ok=True)
    np.savez(
        args.output,
        policy_frequency=policy_frequency,
        sampling_frequency=sampling_frequency,
        hardware_configs=hardware_configs,
        signal_configs=signal_configs,
        results=np.array(results, dtype=object),
    )
    print(f"Saved {len(results)} of {len(hardware_configs)} tests to {args.output}")

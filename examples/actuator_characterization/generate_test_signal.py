import argparse
from pathlib import Path

import matplotlib.pyplot as plt
import numpy as np

FREQUENCIES = [0.25, 0.5, 1.0, 2.0, 5.0]
AMPLITUDES = [0.3142, 0.7854, 1.5708, 3.1416]

EROB = {
    "seed": 42,
    "policy_frequency": 50,
    "sampling_frequency": 50,
    "rest_duration": 1.0,
    "hardware_configs": [
        {"brake_torque": 0.0, "joint_kp": 10.0, "joint_kd": 1.0},
        {"brake_torque": 10.0, "joint_kp": 20.0, "joint_kd": 2.0},
    ],
    "signal_configs": [
        {"signal": "sine", "duration": 8.0, "frequencies": FREQUENCIES, "amplitudes": AMPLITUDES},
        {"signal": "square", "duration": 8.0, "frequencies": FREQUENCIES, "amplitudes": AMPLITUDES},
        {
            "signal": "chirp",
            "duration": 16.0,
            "start_frequency": 1.0,
            "end_frequency": 25.0,
            "amplitudes": [0.7854, 3.1416],
        },
        {"signal": "gaussian", "duration": 300.0, "amplitude": 3.1416, "min_step_size": 1, "max_step_size": 20},
    ],
}

SANITY_CHECK = EROB | {
    "signal_configs": [
        {"signal": "sine", "duration": 8.0, "frequencies": [0.25, 2.0, 5.0], "amplitudes": [0.3142]},
        {"signal": "square", "duration": 8.0, "frequencies": [0.25, 2.0, 5.0], "amplitudes": [0.3142]},
        {"signal": "chirp", "duration": 16.0, "start_frequency": 1.0, "end_frequency": 25.0, "amplitudes": [0.3142]},
        {"signal": "gaussian", "duration": 10.0, "amplitude": 0.3142, "min_step_size": 1, "max_step_size": 20},
    ],
}

CONFIGS = {"ERobCfg": EROB, "SanityCheckCfg": SANITY_CHECK}


def gaussian_steps(length, amplitude, min_step_size, max_step_size):
    signal = np.zeros(length)
    start = 0
    while start < length:
        step_size = np.random.randint(min_step_size, max_step_size)
        signal[start:start + step_size] = amplitude * np.clip(np.random.normal(0, amplitude / 2), -1, 1)
        start += step_size
    return signal


def generate(config):
    """Concatenates every test segment, each followed by a rest at zero, at the sampling rate."""
    np.random.seed(config["seed"])
    repeat = config["sampling_frequency"] // config["policy_frequency"]
    rest = np.zeros(int(config["rest_duration"] * config["sampling_frequency"]))
    blocks = []
    for test in config["signal_configs"]:
        t = np.linspace(0, test["duration"], int(config["policy_frequency"] * test["duration"]), endpoint=False)
        match test["signal"]:
            case "sine" | "square":
                shape = np.sin if test["signal"] == "sine" else lambda x: np.sign(np.sin(x))
                segments = [a * shape(2 * np.pi * f * t) for f in test["frequencies"] for a in test["amplitudes"]]
            case "chirp":
                sweep_rate = (test["end_frequency"] - test["start_frequency"]) / (t[-1] - t[0])
                phase = 2 * np.pi * (test["start_frequency"] * t + 0.5 * sweep_rate * t**2)
                segments = [a * np.sin(phase) for a in test["amplitudes"]]
            case "gaussian":
                segments = [gaussian_steps(len(t), test["amplitude"], test["min_step_size"], test["max_step_size"])]
        for segment in segments:
            blocks += [np.repeat(segment, repeat), rest]
    signal = np.concatenate(blocks)
    times = np.arange(len(signal), dtype=np.float32) * (1.0 / config["sampling_frequency"])
    steps = np.arange(0, len(signal), repeat, dtype=np.int64)
    return times.astype(np.float32), signal.astype(np.float32), steps, signal[steps].astype(np.float32)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--config", default="ERobCfg", choices=CONFIGS)
    parser.add_argument("--output", "-o", type=Path, default=Path("./data/test_signal.npz"))
    parser.add_argument("--show", action="store_true", help="show the signal")
    parser.add_argument("--save-plot", action="store_true", help="save the plot next to the output")
    args = parser.parse_args()

    config = CONFIGS[args.config]
    if config["sampling_frequency"] % config["policy_frequency"]:
        raise ValueError("sampling_frequency must be a multiple of policy_frequency")
    times, signal, steps, commands = generate(config)

    args.output.parent.mkdir(parents=True, exist_ok=True)
    np.savez(
        args.output,
        policy_frequency=config["policy_frequency"],
        sampling_frequency=config["sampling_frequency"],
        rest_duration=config["rest_duration"],
        hardware_configs=config["hardware_configs"],
        signal_configs=config["signal_configs"],
        times=times,
        signal=signal,
        steps=steps,
        commands=commands,
    )
    print(f"Saved {len(signal)} samples ({len(signal) / config['sampling_frequency']:.2f} s) to {args.output}")
    for hardware_config in config["hardware_configs"]:
        print(f"  hardware: {hardware_config}")
    for signal_config in config["signal_configs"]:
        print(f"  signal: {signal_config}")

    if args.show or args.save_plot:
        fig, ax = plt.subplots(figsize=(10, 4))
        ax.plot(times, signal, label="signal", color="tab:blue")
        repeat = config["sampling_frequency"] // config["policy_frequency"]
        command = np.repeat(commands, repeat)[:len(signal)]
        ax.plot(times, command, label="command", color="k", linestyle="--", drawstyle="steps-pre")
        ax.set(xlabel="Time (s)", ylabel="Position (rad)", title="Test signal")
        ax.legend()
        ax.grid(True)
        fig.tight_layout()
        if args.save_plot:
            fig.savefig(args.output.with_suffix(".png"), dpi=150)
            print(f"Saved plot to {args.output.with_suffix('.png')}")
        if args.show:
            plt.show()

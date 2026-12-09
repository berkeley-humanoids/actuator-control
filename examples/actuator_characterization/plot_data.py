import argparse
from pathlib import Path

import matplotlib.pyplot as plt
import numpy as np

if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="Plot characterization test results.")
    parser.add_argument("data", type=Path, nargs="?", default=Path("./data/characterization_data.npz"))
    parser.add_argument("--output", "-o", type=Path, help="save the figure to this path")
    parser.add_argument("--no-show", action="store_true", help="do not open a window")
    parser.add_argument("--dpi", type=int, default=150)
    parser.add_argument("--config", type=int, help="plot only the result with this index")
    args = parser.parse_args()

    with np.load(args.data, allow_pickle=True) as data:
        results = list(enumerate(np.atleast_1d(data["results"])))
    if args.config is not None:
        results = [results[args.config]]

    fig, (tracking, velocity, error) = plt.subplots(3, 1, sharex=True, figsize=(10, 8))
    for color, (index, result) in zip(plt.cm.tab10.colors, results):
        label = f"config {index} (brake={result['brake_torque']} Nm)"
        times, target = result["times"], result["target_positions"]
        tracking.plot(times, target, color=color, linewidth=0.8, alpha=0.7)
        tracking.plot(times, result["measured_positions"], color=color, linewidth=0.6, linestyle="--", label=label)
        velocity.plot(times, result["measured_velocities"], color=color, linewidth=0.8, label=label)
        error.plot(times, result["measured_positions"] - target, color=color, linewidth=0.8, label=label)
    error.axhline(0, color="k", linewidth=0.5, linestyle="--")
    tracking.set(ylabel="Position (rad)", title="Tracking: $q_{cmd}$ (solid) vs $\\theta_{out}$ (dashed)")
    velocity.set(ylabel="Velocity (rad/s)", title="Measured velocity $\\omega_{out}$")
    error.set(xlabel="Time (s)", ylabel="Error (rad)", title="Position error $\\theta_{out} - q_{cmd}$")
    for ax in (tracking, velocity, error):
        ax.legend(loc="upper right")
        ax.grid(True)
    fig.tight_layout()

    if args.output:
        args.output.parent.mkdir(parents=True, exist_ok=True)
        fig.savefig(args.output, dpi=args.dpi)
        print(f"Saved plot to {args.output}")
    if not args.no_show:
        plt.show()

"""Fit a MuJoCo actuator model to motor recordings and check it on held-out recordings."""

import argparse
import json
import math
from pathlib import Path

import matplotlib.pyplot as plt
import mujoco
import numpy as np
from mujoco import sysid
from rig import COMMAND_FREQUENCY, GRAVITY, MOTORS, Motor, mounted_load

# The fitted armature depends on the integrator, timestep and delay. "physical" approximates the
# continuous motor loop. "training" matches MuJoCo's position actuator as mjlab steps it.
SIMULATIONS = {
    "physical": {
        "timestep": 0.001,
        "integrator": "Euler",
        "friction": 'solreffriction="0.004 1" solimpfriction="0.99 0.999 0.001"',
    },
    "training": {"timestep": 0.005, "integrator": "implicitfast", "friction": ""},
}
TRAINING_DELAY_STEPS = (0, 1, 2)

PARAMETERS = ("armature", "frictionloss", "damping", "torque_scale", "delay")


def parameter_bounds(motor: Motor) -> dict[str, tuple[float, float, float]]:
    """Return the start value, lower bound and upper bound of each parameter."""
    return {
        "armature": (motor.armature, 0.0001, max(0.04, 3 * motor.armature)),  # kg*m^2
        "frictionloss": (0.1, 0.0, motor.max_friction),  # N*m
        "damping": (0.01, 0.0, 0.3 * motor.max_friction),  # N*m*s/rad
        "torque_scale": (1.0, 0.5, 1.5),  # delivered / commanded torque
        "delay": (0.005, 0.0, 0.012),  # s, command sent to response received
    }


def load_run(path: Path) -> dict:
    with np.load(path) as data:
        run = dict(data)
    valid = ~np.isnan(run["position"])
    run["receive_time"] = run["receive_time"][valid]
    run["position"] = run["position"][valid]
    run["command"] = np.stack([run["target"], run["target_torque"]], axis=1)
    run["motor"] = str(run["motor"])
    run["load"] = mounted_load(run["motor"], str(run["load"]))
    run["name"] = path.stem
    return run


def build_spec(run: dict, simulation: str, params: sysid.ParameterDict) -> mujoco.MjSpec:
    """Joint position is relative to the start pose, as in the recording."""
    load = run["load"]
    settings = SIMULATIONS[simulation]
    value = {name: params[name].value[0] for name in (*PARAMETERS, "gravity_angle")}
    kp, kd, limit = value["torque_scale"] * np.array([run["kp"], run["kd"], MOTORS[run["motor"]].torque_limit])
    inertia = load.inertia - load.mass * load.center_of_mass**2
    # Every run starts with the heavy side hanging down, whichever end of the arm carries it.
    tilt = math.remainder(run["start_position"] - value["gravity_angle"], math.pi)
    return mujoco.MjSpec.from_string(f"""
    <mujoco>
      <option timestep="{settings["timestep"]}" integrator="{settings["integrator"]}"
              gravity="{GRAVITY * np.sin(tilt)} 0 {-GRAVITY * np.cos(tilt)}"/>
      <worldbody>
        <body>
          <inertial pos="0 0 {-load.center_of_mass}" mass="{load.mass}" diaginertia="{inertia} {inertia} {inertia}"/>
          <joint name="motor" axis="0 1 0" armature="{value["armature"]}" damping="{value["damping"]}"
                 frictionloss="{value["frictionloss"]}" {settings["friction"]}/>
        </body>
      </worldbody>
      <actuator>
        <position name="motor" joint="motor" kp="{kp}" kv="{kd}" forcerange="{-limit} {limit}"/>
        <motor name="feedforward" joint="motor" gear="{value["torque_scale"]}"/>
      </actuator>
      <sensor>
        <jointpos joint="motor"/>
      </sensor>
    </mujoco>""")


def build_residual(run: dict, simulation: str, params: sysid.ParameterDict):
    spec = build_spec(run, simulation, params)
    model = spec.compile()
    control = sysid.TimeSeries.from_control_names(run["send_time"], run["command"], model)
    # Compare joint state, not the sensor: rollouts stamp sensor values one timestep late.
    measured = sysid.TimeSeries.from_names(
        run["receive_time"], run["position"][:, None], model, names=[("motor", sysid.SignalType.MjStateQPos)]
    )
    initial_state = sysid.create_initial_state(model, np.zeros(1), np.zeros(1))
    sequence = sysid.ModelSequences(run["name"], spec, run["name"], initial_state, control, measured)

    # The slope of the integral over a timestep is the mean command in that step. The residual is then a
    # smooth function of the delay.
    edges = np.append(run["send_time"], run["send_time"][-1] + 1 / COMMAND_FREQUENCY)
    integral = np.vstack([np.zeros(2), np.cumsum(run["command"] * np.diff(edges)[:, None], axis=0)])

    def rollout(models, datas, control_signal, initial_states, param_dicts, **mappings):
        delayed = []
        for signal, values in zip(control_signal, param_dicts):
            step = signal.times[1] - signal.times[0]
            times = np.append(signal.times, signal.times[-1] + step) - values["delay"].value[0]
            command = np.stack([np.diff(np.interp(times, edges, column)) / step for column in integral.T], axis=1)
            delayed.append(sysid.TimeSeries(signal.times, command, signal.signal_mapping))
        return sysid.sysid_rollout(models, datas, delayed, initial_states, **mappings)

    return sysid.build_residual_fn(
        models_sequences=[sequence],
        build_model=lambda values, _: build_spec(run, simulation, values).compile(),
        custom_rollout=rollout,
    )


def fit(runs: list[dict], simulation: str, params: sysid.ParameterDict):
    """Return the fitted parameters, their 95 % confidence half-widths, and the cost."""
    residuals = [build_residual(run, simulation, params) for run in runs]

    def residual(x, values, **overrides):
        parts = [part(x, values, **overrides) for part in residuals]
        return tuple([item for part in parts for item in part[i]] for i in range(3))

    low, high = params.get_bounds()
    fitted, result = sysid.optimize(
        params, residual, optimizer="scipy_parallel_fd", verbose=False, x_scale=high - low, ftol=1e-4
    )
    _, intervals = sysid.calculate_intervals(residual(result.x, fitted)[0], result.jac)
    return fitted, intervals, result.cost


def predict(run: dict, simulation: str, params: sysid.ParameterDict) -> np.ndarray:
    """Simulated position at the receive times."""
    _, predicted, _ = build_residual(run, simulation, params)(params.as_vector(), params)
    return np.interp(run["receive_time"], predicted[0][0].times, predicted[0][0].data[:, 0])


def rms_mrad(error: np.ndarray) -> float:
    return 1000 * float(np.sqrt(np.mean(error**2)))


def repeatability(run: dict) -> np.ndarray:
    """Position difference between the first repeat and the second.

    Skips the first second, because only the first repeat starts from rest.
    """
    period = len(run["target"]) / int(run["repeats"]) / COMMAND_FREQUENCY
    first = (run["receive_time"] > 1) & (run["receive_time"] < period)
    times = run["receive_time"][first]
    return np.interp(times + period, run["receive_time"], run["position"]) - run["position"][first]


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("train", type=Path, nargs="+", help="recordings to fit")
    parser.add_argument("--test", type=Path, nargs="+", required=True, help="held-out recordings")
    parser.add_argument(
        "--output", type=Path, help="output path without suffix (default: fit next to the first recording)"
    )
    args = parser.parse_args()
    output = args.output or args.train[0].parent / "fit"

    train = [load_run(path) for path in args.train]
    test = [load_run(path) for path in args.test]

    motors = {run["motor"] for run in train + test}
    if len(motors) > 1:
        parser.error(f"the recordings are from different motors: {', '.join(sorted(motors))}")
    gains = ("motor_current_kp", "motor_current_ki", "motor_current_bandwidth")
    if len({tuple(float(run[name]) for name in gains if name in run) for run in train + test}) > 1:
        parser.error("the recordings use different current gains, so fit each set separately")

    initial = sysid.ParameterDict()
    for name, (start, low, high) in parameter_bounds(MOTORS[train[0]["motor"]]).items():
        initial.add(sysid.Parameter(name, start, low, high))
    # Motor position at which the arm hangs straight down. Friction lets the arm rest off-center.
    hanging = [float(run["start_position"]) for run in train if run["load"].center_of_mass]
    angle = hanging[0] if hanging else 0.0
    initial.add(sysid.Parameter("gravity_angle", angle, angle - 0.5, angle + 0.5, frozen=not hanging))

    results = {}
    predictions = {}
    for simulation, settings in SIMULATIONS.items():
        print(f"\n{simulation}: {settings['integrator']}, {1000 * settings['timestep']:g} ms")
        if simulation == "physical":
            fitted, intervals, _ = fit(train, simulation, initial)
        else:
            # Training delays the target by whole steps and uses the deployed gains unscaled.
            fits = []
            for steps in TRAINING_DELAY_STEPS:
                params = initial.copy()
                params["delay"].value[0] = steps * settings["timestep"]
                params["delay"].frozen = True
                params["torque_scale"].frozen = True
                fits.append(fit(train, simulation, params))
                print(f"  delay {steps} steps: armature {fits[-1][0]['armature'].value[0]:.5f}, cost {fits[-1][2]:.3e}")
            fitted, intervals, _ = min(fits, key=lambda candidate: candidate[2])
        intervals = iter(intervals)
        for name, parameter in fitted.parameters.items():
            interval = "(fixed)" if parameter.frozen else f"+- {next(intervals):.5f}"
            print(f"  {name:14s} {parameter.value[0]:9.5f} {interval}")
        results[simulation] = {name: float(p.value[0]) for name, p in fitted.parameters.items()}
        predictions[f"start values, {simulation}"] = [predict(run, simulation, initial) for run in test]
        predictions[f"fitted, {simulation}"] = [predict(run, simulation, fitted) for run in test]

    figure, axes = plt.subplots(2, len(test), figsize=(8 * len(test), 6), sharex=True, squeeze=False)
    results["test_position_rms_mrad"] = {}
    for i, run in enumerate(test):
        times, position = run["receive_time"], run["position"]
        target = run["target"][np.searchsorted(run["send_time"], times, side="right") - 1]
        errors = {"repeatability": repeatability(run), "target tracking": target - position}
        errors |= {label: prediction[i] - position for label, prediction in predictions.items()}
        results["test_position_rms_mrad"][run["name"]] = {label: rms_mrad(error) for label, error in errors.items()}
        print(f"\n{run['name']}: position error RMS")
        for label, error in errors.items():
            print(f"  {label:24s} {rms_mrad(error):7.2f} mrad")

        axes[0, i].plot(times, target, color="0.7", label="target")
        axes[0, i].plot(times, position, color="k", label="measured")
        for label, prediction in predictions.items():
            if label.startswith("fitted"):
                axes[0, i].plot(times, prediction[i], "--", label=label)
                axes[1, i].plot(times, 1000 * errors[label], label=label)
        axes[0, i].set(title=run["name"], ylabel="position [rad]")
        axes[1, i].set(xlabel="time [s]", ylabel="simulated - measured [mrad]", xlim=(0, 10))
        axes[0, i].legend(loc="upper right")
        axes[1, i].legend(loc="upper right")

    output.parent.mkdir(parents=True, exist_ok=True)
    output.with_suffix(".json").write_text(json.dumps(results, indent=2) + "\n")
    figure.tight_layout()
    figure.savefig(output.with_suffix(".png"), dpi=150)
    print(f"\nSaved {output}.json and {output}.png")

# Actuator characterization

Identify the parameters of a RobStride RS02 on a load rig, and check the resulting MuJoCo model on
motion that the fit did not use.

The motor runs its own PD loop, as on the robot. The scripts send position targets at 200 Hz, hold
each one for a 50 Hz policy step, and use the gains in `rig.py` (`KP = 16.6`, `KD = 1.06`).

| File | Purpose |
|---|---|
| `rig.py` | Gains, rates, and the mass and inertia of each load |
| `collect.py` | Moves the motor and records its response |
| `fit.py` | Fits the simulation and reports the held-out error |

## Install

```bash
uv sync --extra examples
```

`fit.py` needs Python 3.11 or later.

## Prepare the rig

1. Clamp the motor with its axis horizontal. The loaded arm sweeps a circle of 170 mm radius.
2. Weigh the arm, a D-ring screw, and the weights. Put the masses in `rig.py`.
3. Do not turn the arm on the motor flange, move the motor, or set a new motor zero between runs.
   All runs share one fitted gravity direction.
4. Start the CAN interface:

   ```bash
   sudo ip link set can0 up type can bitrate 1000000
   ```

## Collect

To check the setup before you mount the arm, run the bare motor with `--load none`. This run alone
cannot separate `torque_scale` from `armature` and `frictionloss`.

Load names give the grams on the two arm tips. Let the heavier side hang straight down before each
run. Start with the empty arm:

```bash
cd examples/actuator_characterization
uv run python collect.py --id 1 --load 0-0
uv run python collect.py --id 1 --load 400-0
uv run python collect.py --id 1 --load 200-200
uv run python collect.py --id 1 --load 0-0 --signal torque
uv run python collect.py --id 1 --load 200-200 --signal torque
```

The `torque` signal sends torque pulses of 0.4 N*m with weak gains. Position tracking alone cannot
separate `delay` from `armature` well, because at these gains both look like extra inertia. Use these
runs to see how soon the motor reacts. Do not fit them: small torque errors add up to position drift,
which makes the held-out error worse.

Then record the held-out runs, with a new load and new signals:

```bash
uv run python collect.py --id 1 --load 400-200 --seed 1
uv run python collect.py --id 1 --load 400-200 --signal steps
uv run python collect.py --id 1 --load 200-200 --signal steps
```

Each run takes 40 s: a 20 s signal, played twice. The files go to `data/`.

> [!WARNING]
> The arm moves when you press Enter. Clear its full circle and keep the motor power switch in reach.

The script damps the arm and disables the motor if you press Ctrl+C, if the motor reports a fault or
stops replying, or if the motion exceeds 1 rad, 10 rad/s, or 70 deg C. It also sets the motor's CAN
timeout to 100 ms, but RS02 firmware 0.2.3.9 accepts this setting without acting on it. If the script
or the computer fails, turn off the motor power.

The printed command period must stay close to 5 ms. If it does not, close other programs and repeat the
run.

Compare the printed motor settings with those of a motor on the robot. Torque and current limits stay
in the motor after a power cycle.

## Fit

```bash
uv run python fit.py data/{0-0,200-200,400-0}_multisine_0.npz --test data/200-200_steps_0.npz data/400-200_*.npz
```

The script fits two simulations and writes `data/fit.json` and `data/fit.png`:

- **physical** (Euler, 1 ms) approximates the continuous PD loop in the motor.
- **training** (Euler, 5 ms) matches a simulator that computes the PD torque once per step and holds it,
  as mjlab's `DcMotorActuator` does. It fits each delay in `TRAINING_DELAY_STEPS` and keeps the best one.

> [!IMPORTANT]
> The training values belong to one actuator model, timestep, and pair of gains. For MuJoCo's `position`
> actuator with `implicitfast`, change the integrator in `SIMULATIONS` and fit again. Use `armature` and
> `delay` from the same fit.

`armature` is an effective value at these gains, not the rotor inertia: a lag in the motor's torque looks
like extra inertia. If your training code computes `kp`, `kd`, or the action scale from the armature, keep
them at the deployed values.

| Parameter | Use in training |
|---|---|
| `armature`, `frictionloss`, `damping` | Joint attributes |
| `torque_scale` | None. The training fit keeps it at 1, so the gains stay the deployed ones |
| `delay` | Delay of the position target, a whole number of timesteps |
| `gravity_angle` | None. Motor position at which the arm hangs straight down |

`delay` runs from sending a command to receiving the response, on this bus. Measure it again on the
robot, where more motors share the bus.

### Read the result

The report gives the position error of each held-out run:

- `repeatability`: difference between the two repeats. This is the noise floor of the rig.
- `target tracking`: target minus measured position. This is the controller error, not the model error.
- `start values`: error of the current robot model.
- `fitted`: error of the identified model. A wrong model can come close at one set of gains, because a
  longer delay hides a missing armature.

The confidence intervals cover noise only, not effects that the model lacks. Judge the model by the
held-out error.

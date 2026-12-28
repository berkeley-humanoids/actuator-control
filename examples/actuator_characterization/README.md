# Actuator characterization

Identify the parameters of a motor on a load rig, and check the resulting MuJoCo model on motion that the fit
did not use. The scripts support the RobStride RS00, RS02, RS05 and RS06, and the Damiao J4340P and J6248P. The
text describes the RobStride motors. For the differences, see [Damiao motors](#damiao-motors).

The motor runs its own PD loop, as on the robot. The scripts send position targets at 200 Hz and hold
each one for a 50 Hz policy step.

| File | Purpose |
|---|---|
| `rig.py` | Motors, gains, rates, and the mass and inertia of each load |
| `drives.py` | Settings and current-loop gains of each motor vendor |
| `tune.py` | Finds the current-loop gains, and the position gains that stay quiet with them |
| `scope.py` | Records the current loop with the oscilloscope in the motor firmware |
| `collect.py` | Plays all test signals on one load and records the response |
| `swing.py` | Measures the torque scale with a slow swing of an off-center load |
| `fit.py` | Fits the simulation and reports the held-out error |

## Procedure

Do the steps in this order. Each step uses the result of the step before it, and a later change to the
current gains makes every recording after step 2 invalid.

| Step | Do | Load | Continue when |
|---|---|---|---|
| 1. Set up | Update the firmware, back up and write the settings, check the current-sensor zeros | none | The settings survive a power cycle |
| 2. Tune | Run `tune.py`. It tunes the current loop, then tests the position loop with those gains | `0-0`, then `--check` on `200-200` | Quiet at 10, 20 and 30 Hz on both loads |
| 3. Record | Run `collect.py` with the tuned gains at two natural frequencies | `0-0`, `200-200`, `400-0`, and `400-200` held out | No missed replies, no faults |
| 4. Fit | Run `fit.py`. It fits one parameter set for all loads and both natural frequencies | none | The held-out error is far below the tracking error |
| 5. Confirm | Repeat steps 2 to 4 on a second motor, then play a new signal on the robot | all, then the robot | The same parameters predict both |

**Natural frequency.** The training code sets `kp = I * w^2` and `kd = 2 * zeta * I * w` with `zeta = 2`.
`I` is `gain_armature` in `rig.py`, and `w` is the natural frequency in rad/s. In step 3, use the natural
frequency of the robot and one other. A model that fits only one of them hides an error in the delay or
the armature.

**Two armatures.** `gain_armature` sets `kp` and `kd`. The fitted `armature` describes the simulated
joint. Do not copy the fitted value into `gain_armature`. A lag in the motor looks like extra armature,
so the copy raises `kp` and `kd` on a motor that is already slow. For example, 0.010 instead of 0.002 on
the RS00 multiplies both by five, and `kd` exceeds the motor limit at 20 Hz.

**When to record again.** The simulation uses the `kp` and `kd` of each recording, so a new `armature`
alone needs a new fit, not new recordings. Go back to step 2 if you change the current gains. If you
change `gain_armature` or the natural frequency, run `tune.py --check` and record again.

**Load order.** Finish `tune.py` and `collect.py` on one load before you change the weights. The empty arm
shows the armature best, because its inertia is only about 0.0005 kg*m^2. The inertia of `200-200` is
0.010 kg*m^2.

## Install

```bash
uv sync --extra examples
```

`fit.py` needs Python 3.11 or later.

## Set up the motor

1. Update the firmware. Then save a copy of all settings.
2. Set the CAN ID.
3. Set `zero_sta` to 1, `canTimeout` to 2000 (100 ms) and `iq_test` to 1. Keep `damper` at 0.
4. Save the settings and turn the motor power off and on. Keep the shaft still for 3 s after power-on,
   because the motor measures its current-sensor zeros.
5. Read the settings back.
6. Compare the zeros in use with the idle sensor values. A difference above 2 counts causes a torque error
   that turns with the rotor. The error is about 0.12 N*m per count on the RS06, five times as much as on the
   RS00.

## Prepare the rig

1. Clamp the motor with its axis horizontal. The loaded arm sweeps a circle of 170 mm radius.
2. Weigh the arm, a D-ring screw, and the weights. Put the masses in `rig.py`. Each motor has its own arm
   and its own `arm_mass`.
3. Do not turn the arm on the motor flange, move the motor, or set a new motor zero between runs.
   All runs share one fitted gravity direction.
4. Compare the current-sensor zeros again before each load. If the difference is above 2 counts, turn the
   motor power off and on and keep the arm still. The zeros drift while the motor runs, and a wrong zero
   makes the fitted friction too high.
5. Start the CAN interface:

   ```bash
   sudo ip link set can0 up type can bitrate 1000000
   ```

## Tune

```bash
cd examples/actuator_characterization
uv run python tune.py --id 1 --motor rs-05 --load 0-0
uv run python tune.py --id 1 --motor rs-05 --load 200-200 --check data/rs-05_tuning/0-0/tune.json
```

`tune.py` needs one confirmation and takes 2 to 4 minutes. It does this:

1. It steps the D-axis current, which makes no torque, and fits the winding resistance `R` and inductance
   `L`.
2. It raises the current-loop bandwidth `f` from 50 Hz. One number sets all gains:
   `cur_kp = 2 * pi * f * L`, `cur_ki = R * T / L` and `cur_filt_gain = 1 - exp(-2 * pi * 3 * f * T)`, where
   `T` is the 50 us loop period. It stops when the current overshoots by more than 15 % or the noise grows
   by more than half.
3. With each of the four fastest current loops, it holds the arm at natural frequencies from 10 Hz up and
   applies short torque pulses of up to 3 N*m, until the motor rings.
4. It chooses the current loop that stays quiet to the highest natural frequency, and repeats the quiet
   values. If one of them rings, the lower result counts.

In step 3, the motor rings once with each current loop, because this shows the limit. If the ringing is
strong, the script disables the motor 40 ms to 90 ms after the start of the pulse. It also stops a motor that
rings before the first pulse. `--check` only repeats the quiet values, so it does not ring unless the new load
changes the limit.

The results go to `data/MOTOR_tuning/LOAD/` as `tune.json` and `tune.png`. The script restores the stored
gains at the end and never saves the new ones in the motor.

> [!IMPORTANT]
> A high `kd` can make the motor ring with the tuned gains, even with `kp` at 0. On our bench, the RS00 rang
> at `kd` 3.5, the RS05 at 1.5 and the RS06 at 20. Before you save the new gains on a robot motor, lower every
> `kd` on the robot to a tested value. Include the damping at start-up and shutdown.

RobStride does not document the D-axis messages and the oscilloscope. They work with the firmware
0.0.3.36 of the RS00, 0.2.3.36 of the RS02, 0.5.0.17 of the RS05 and 0.6.0.18 of the RS06. `tune.py` stops
with a message if the motor does not have them.

> [!WARNING]
> The motor does not limit the D-axis current. `tune.py` stops the motor above 2.4 times the rated current.
> If the script or the computer fails, the CAN timeout stops the motor after 100 ms.

## Collect

`collect.py` plays all test signals on one load, one after the other, after a single confirmation:

| Signal | Motion | Shows |
|---|---|---|
| `multisine` | Broadband position targets, then slow motion | Armature, friction and gravity |
| `steps` | Random position steps | Held-out check |
| `torque` | Torque pulses of 0.4 N*m with weak gains | How soon and how fast the motor reacts |

Each signal takes 40 s: a 20 s signal, played twice. With two natural frequencies, one load takes about
4 minutes. The files go to `data/MOTOR/`. The script skips signals that are already recorded, so run the
same command again after an interruption. To record only some signals, add for example
`--signal steps torque`.

To check the setup before you mount the arm, run the bare motor with `--load none`. This load alone
cannot separate `torque_scale` from `armature` and `frictionloss`.

Load names give the grams on the two arm tips. Let the heavier side hang straight down before you start.
Start with the empty arm, then change the weights:

```bash
TUNED="--id 1 --motor rs-05 --current-gains data/rs-05_tuning/0-0/tune.json --natural-frequency 10 20 --output data/rs-05_tuned"
uv run python collect.py $TUNED --load 0-0
uv run python collect.py $TUNED --load 200-200
uv run python collect.py $TUNED --load 400-0
uv run python collect.py $TUNED --load 400-200 --seed 1
```

Without `--current-gains`, the motor keeps its stored gains. Without `--natural-frequency`, `kp` and `kd`
come from `rig.py`.

The last load is held out from the fit. The new seed also gives it new signals.

Position tracking alone cannot separate `delay` from `armature` well, because at these gains both look
like extra inertia. Use the `torque` recordings to see how the motor reacts. Do not fit them with
`fit.py`. Small torque errors add up to a position drift, which makes the held-out error worse.

> [!WARNING]
> The arm moves when you press Enter. Clear its full circle and keep the motor power switch in reach.

The script damps the arm and disables the motor if you press Ctrl+C, if the motor reports a fault or
stops replying, or if the motion exceeds 1 rad, 10 rad/s, or 70 deg C. It also sets the motor's CAN
timeout to 100 ms. Old firmware, such as RS02 0.2.3.9 and RS00 0.0.3.22, accepts this setting without
acting on it. With such firmware, turn off the motor power if the script or the computer fails.

The printed command period must stay close to 5 ms, and the script must report no more than a few missed
replies. If not, close other programs and repeat the run. In a simulated J4340P with 5 % missed replies, the
fitted armature was 13 % too high.

Compare the printed motor settings with those of a motor on the robot. Torque and current limits stay
in the motor after a power cycle.

## Fit

```bash
uv run python fit.py data/rs-05_tuned/{0-0,200-200,400-0}_multisine_{10,20}hz_0.npz --test data/rs-05_tuned/{200-200_steps_10hz_0,200-200_steps_20hz_0,400-200_multisine_10hz_1,400-200_multisine_20hz_1,400-200_steps_20hz_1}.npz
```

The script fits two simulations and writes `fit.json` and `fit.png` next to the recordings:

- **physical** (Euler, 1 ms) approximates the continuous PD loop in the motor.
- **training** (`implicitfast`, 5 ms) matches MuJoCo's `position` actuator, as mjlab's `BuiltinPositionActuator` steps it.
  It fits each delay in `TRAINING_DELAY_STEPS` and keeps the best one.

> [!IMPORTANT]
> The training values belong to one actuator model, timestep, and pair of gains. If your simulator uses
> another integrator or timestep, change `SIMULATIONS` and fit again. Use `armature` and `delay` from the same
> fit.

`armature` is an effective value at these gains, not the rotor inertia, because a lag in the motor torque
looks like extra inertia. If your training code computes `kp`, `kd`, or the action scale from the armature,
keep them at the deployed values.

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

- `repeatability`: difference between the two repeats. No model can be much better than this.
- `target tracking`: target minus measured position. This is the error of the controller, not of the model.
- `start values`: error of the model with the datasheet armature.
- `fitted`: error of the fitted model. A wrong model can come close at one set of gains, because a longer
  delay hides a missing armature.

The confidence intervals cover noise only, not effects that the model lacks. Judge the model by the
held-out error.

## Damiao motors

Use `--motor dm-j4340p` or `--motor dm-j6248p`. These motors have more armature and friction than the RobStride
motors, so `rig.py` gives them stronger test signals and heavier loads.

> [!IMPORTANT]
> The motor limits `kd` to 5 N*m*s/rad. At 5 Hz, the training code computes 5.03 for the J4340P and 18.8 for the
> J6248P. The J6248P therefore runs with about a quarter of the damping that the training code assumes.
> `rig.py` applies the same limit.

### Set up the motor

1. Set a CAN ID from 1 to 15. The reply holds only the lower four bits of the ID.
2. Set the CAN bitrate to 1 Mbit/s.
3. Find the motor from the `examples` folder: `uv run python discover_actuators.py --vendor damiao`.
4. Turn the shaft slowly with the script `move_damiao.py`, before you mount the arm.

`collect.py` and `tune.py` set MIT mode and a CAN timeout of 100 ms. The motor forgets both at power-off. The
motor reports its ranges of position, speed and torque, and the driver reads them at the start.

### Tune

Damiao motors measure their own winding and have one setting for the current loop, its bandwidth. `tune.py` does
not change this setting. It only checks that the position loop stays quiet at 3 Hz and 5 Hz:

```bash
uv run python tune.py --id 1 --motor dm-j4340p --load 0-0
uv run python tune.py --id 1 --motor dm-j4340p --load 400-400 --check data/dm-j4340p_tuning/0-0/tune.json
```

### Collect and fit

```bash
RUN="--id 1 --motor dm-j4340p --natural-frequency 3 5"
uv run python collect.py $RUN --load 0-0
uv run python collect.py $RUN --load 400-400
uv run python collect.py $RUN --load 600-0
uv run python collect.py $RUN --load 600-400 --seed 1
uv run python fit.py data/dm-j4340p/{0-0,400-400,600-0}_multisine_{3,5}hz_0.npz --test data/dm-j4340p/600-400_{multisine,steps}_{3,5}hz_1.npz
```

The torque pulses are 0.8 N*m on the J4340P and 1.6 N*m on the J6248P. The J6248P plays position targets of half
the size, which limits the torque on the mount. Both motors stop at 9 rad/s.

### Measure the torque scale

On the J6248P, the fit cannot separate `torque_scale` from `armature`. A weaker motor and a larger armature give
almost the same motion, because the armature is much larger than the inertia of the weights. Measure the torque
scale directly while the off-center load is on the arm:

```bash
uv run python swing.py --id 1 --motor dm-j6248p --load 600-0
```

The motor swings the load slowly by 0.9 rad to each side for 31 s. Friction changes sign with the direction of
motion, and gravity does not. The script compares the commanded torque that follows the angle with the known gravity
torque of the weights. The result was 0.86 on our J6248P and 0.93 on our J4340P.

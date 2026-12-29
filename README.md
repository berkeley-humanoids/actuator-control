# Actuator Control

Actuator Control drives Damiao, eRob, Robstride, and Sito actuators over SocketCAN. The core is in Rust,
with a Python API.

## Installation

The package builds with `maturin`. Use `uv` to sync, build, and run it:

```bash
uv sync
```

The examples need the `examples` extra:

```bash
uv sync --extra examples
```

Set the bitrate and bring the CAN interface up before you connect, as `examples/canup.sh` does:

```bash
sudo ip link set can0 up type can bitrate 1000000
```

## Usage

```python
from actuator_control import Actuator, RobstrideBus

bus = RobstrideBus("can0", {"knee": Actuator(id=11, model="rs-02")})
bus.connect()
try:
    bus.enable("knee")
    bus.write_mit_control("knee", position=0.25, kp=10.0, kd=1.0)
    print(bus.get_state("knee"))
finally:
    bus.disconnect()
```

`DamiaoBus`, `ERobBus`, `RobstrideBus`, and `SitoBus` share the `Bus` API:

| Member | Description |
|---|---|
| `connect()` | Open the CAN channel and start the receive thread. |
| `disconnect(disable_torque=True)` | Disable every actuator, then close the channel. |
| `enable(actuator)`, `disable(actuator)` | Turn the actuator's torque on or off. |
| `write_mit_control(actuator, position, kp, kd, velocity=0.0, torque=0.0)` | Send one MIT command. |
| `get_state(actuator)` | Return the latest `ActuatorState`, or `None` before the first feedback. |
| `is_connected`, `tx_counter`, `rx_counter` | Connection state and frame counts. |

`ActuatorState` has `position`, `velocity`, `torque`, `temperature` (°C), and `faults`.

Vendor-specific members:

- `ERobBus.read(actuator, parameter)` and `ERobBus.write(actuator, parameter, value)` access integer
  registers. `ERobParameter` lists them.
- `DamiaoBus` and `RobstrideBus` have `read` and `write` for integer and float parameters.
  `DamiaoParameter` and `RobstrideParameter` list them.
- `DamiaoBus` and `RobstrideBus` have `clear_fault(actuator)`, which clears the faults of the motor.
- `DamiaoBus` and `RobstrideBus` have `ping(channel, device_id, timeout=0.1)`, which returns the reply
  of one device ID, or `None`.
- `SitoBus(channel, actuators, calibration=None, control_frequency=50.0)` sets the period of the
  feedback streams from `control_frequency`.

An unknown actuator name raises `KeyError`. An invalid value, a parameter that a Robstride actuator
cannot read, or a fault that the actuator reports raises `ValueError`. A missing reply raises
`TimeoutError`, and a command on a closed bus raises `RuntimeError`.

## MIT control

An MIT command has five fields:

- `position`: target output position in radians
- `velocity`: target output velocity in radians per second
- `kp`: stiffness
- `kd`: damping
- `torque`: feedforward output torque in newton-meters

The commanded output torque is:

```text
tau = kp * (position_target - position) + kd * (velocity_target - velocity) + torque_feedforward
```

Each bus has a receive thread. It reads the channel and updates a state cache for each actuator.
`get_state()` reads this cache and does not send frames.

## Calibration

Calibration is optional. Give it for each actuator by name:

```python
calibration = {"knee": {"direction": -1, "homing_offset": 0.15}}
bus = RobstrideBus("can0", actuators, calibration=calibration)
```

`direction` must be 1 or -1. The actuator position is `direction * position + homing_offset`.
All positions, velocities, and torques in the API use the calibrated frame.

## Backend notes

### Damiao

- `connect()` reads the master ID and the position, velocity, and torque ranges from each motor. It
  raises `TimeoutError` if a motor does not reply.
- The motor limits `kp` to 500 and `kd` to 5. `write_mit_control()` clamps larger values.
- `enable()` selects MIT mode. The motor replies to every command with its state.
- `enable`, `disable`, and `clear_fault` repeat the command until the motor reports the new status.
  They raise `ValueError` if it does not.
- Changes made with `write()` last until the next power cycle.
- The reported torque of the DM-J4340P is low-pass filtered. It lags the delivered torque by
  about 7 ms.
- The CAN timeout is off by default. `DamiaoParameter.CAN_TIMEOUT` sets it in steps of 50 us.
- The library supports classic CAN at up to 1 Mbit/s, not CAN FD.

### eRob

- eRob has no MIT mode. `write_mit_control()` writes `kp` and `kd` to the position and speed loop
  gains, sends the target position, and reads back position and velocity into the state cache.
  It ignores `velocity` and `torque`.
- Each command waits for its acknowledgment.
- The loop gains are written only when `kp` or `kd` changes.

### Robstride

- Each MIT command is one operation-control frame. The status reply updates the state cache.
- `enable`, `disable`, `write`, and `clear_fault` wait for the status reply. They raise
  `ValueError` if the actuator reports a fault.

### Sito

- The actuator streams feedback after `enable()`.
- The MIT gains are sent only when `kp` or `kd` changes.

## Examples

- `examples/move.py {erob,robstride,sito}` moves the actuators on one bus through a sine wave.
- `examples/move_damiao.py --id 1` moves one Damiao motor slowly around its start position.
- `examples/discover_actuators.py` scans a channel for Damiao or Robstride actuators.
- `examples/actuator_characterization/` identifies the simulation parameters of an actuator on a load rig.

## Tests

`cargo test` runs the protocol tests. They connect each bus to a Unix socket pair that acts as
the actuators, so they do not need CAN hardware.

## Actuator Database site

`docs/` is a static site for GitHub Pages that helps you choose an actuator:

- `index.html`: actuator types, a selector that estimates gear ratio, mass, and size
  from torque and speed, and an example of our bench results.
- `catalog.html`: filter, sort, and plot all actuators.
- `sysid.html`: the actuators that we tested on our own bench, side by side.
- `compare.html`: up to four actuators next to each other.
- `actuator.html`: all values of one actuator.
- `guide.html`: definitions, trends, and limits of the data.

The data is the actuator catalog of
[Draft](https://arxiv.org/abs/2609.38405) (MIT license), 183 integrated actuators from
datasheets, plus the actuators in `docs/data/additions.yaml`. Draft's license is kept in
`docs/data/LICENSE`. Actuators that this library can drive (Damiao, eRob, and RobStride)
carry a badge.

To preview the site locally:

```bash
python3 -m http.server -d docs
```

Then open http://localhost:8000. The pages load `docs/data/actuators.json` with
`fetch`, so opening the HTML files directly from disk does not work.

To rebuild `docs/data/actuators.json` from a checkout of the Draft repository:

```bash
uv run --no-project --with pyyaml python docs/build_catalog.py /path/to/draft
```

To add an actuator that Draft does not have, put it in `docs/data/additions.yaml` and
rebuild.

`docs/data/tests.json` holds our own bench results, keyed by actuator id. The compare
and System Identification pages show them next to the datasheet values. `docs/data/tests/<id>.json` holds the
curves for the "In-house testing" section of the actuator page. To add a tested
actuator, add an entry, a curve file, and a drawing of each load as
`docs/assets/test-rig/<id>_<load>.png`.

`docs/data/media.json` holds each actuator's product page and STEP model link, found
on vendor sites and edited by hand. The thumbnails in `docs/assets/thumbnails/` are
line-art renders of those STEP models. To download the STEP files and render the
thumbnails:

```bash
uv run --no-project --with "cadquery-ocp<8" --with moderngl --with numpy --with pillow \
  python docs/render_thumbnails.py
```

The script saves each model as `docs/models/<id>.step`, renders it with OpenGL, and
writes the image path into `media.json`. Git ignores `docs/models/`, so the site links
to the vendor for STEP downloads. Actuators that share a model share one file. The
script keeps files and images that already exist: delete a STEP file to download it
again, or use `--force` to render again. Rendering needs an EGL device, which can be a
GPU or Mesa's software renderer. Select one with `--egl-device` if the default fails.
If a render shows the back of the actuator, set `"render_flip": true` on that entry in
`media.json`. Actuators without a STEP link get a drawing made from their diameter and
length.

On each push to `main` that changes `docs/`, `.github/workflows/pages.yml` deploys the
site to https://berkeley-humanoids.github.io/actuator-control/. The repository's Pages
source must be set to GitHub Actions.

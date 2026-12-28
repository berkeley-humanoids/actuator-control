# Actuator Control

Actuator Control is a communication library to interface with Damiao, eRob, Robstride, and Sito actuators
over SocketCAN. The implementation is in Rust, with Python bindings.

The main control model exposed by the library is MIT control. At the API level,
an MIT command is one control frame with five fields:

- `position`: target output position in radians
- `velocity`: target output velocity in radians per second
- `kp`: proportional gain, or stiffness
- `kd`: derivative gain, or damping
- `torque`: feedforward output torque in newton-meters

Those values are sent with `write_mit_control()`. The library keeps that control
surface consistent across backends even when the underlying device protocol does
not use a literal MIT packet on the wire.

## Installation

The package uses `maturin` to provide Python-Rust binding under the hood, but `uv` remains the user-facing
workflow for syncing, building, and running the project.

```bash
uv sync
```

For the scripts in `examples`, including `examples/actuator_characterization`:

```bash
uv sync --extra examples
```

## Runtime model

## MIT control model

`write_mit_control(actuator, position, velocity, kp, kd, torque)` is the main
command interface for closed-loop actuator control.

Conceptually, the commanded output torque is:

```text
tau = kp * (position_target - position) +
      kd * (velocity_target - velocity) +
      torque_feedforward
```

All backends use the same receive architecture:

1. Python API calls send command frames on the calling thread
2. a dedicated receive thread continuously reads the bus
3. received frames are dispatched by protocol/message type
4. the receiver updates the local actuator state buffer
5. `get_state()` returns the latest cached state reported by the backend

For eRob, `write_mit_control()` refreshes the cached position and velocity
before returning.

## Examples

```python
from actuator_control import Actuator, ERobBus

actuators = {
    "joint": Actuator(id=15, model="eRob70"),
}

bus = ERobBus(channel="can0", actuators=actuators, bitrate=1_000_000)
bus.connect()

try:
    bus.enable("joint")
    bus.write_mit_control("joint", position=0.25, velocity=0.0, kp=10.0, kd=1.0, torque=0.0)
    state = bus.get_state("joint")
    if state is not None:
        print(state.position, state.velocity)
finally:
    bus.disconnect()
```

More examples can be found in `./examples/` folder.

## Calibration

Optional calibration is passed as a Python dictionary:

```python
calibration = {
    "joint": {
        "direction": -1,
        "homing_offset": 0.15,
    },
}
```

## Backend notes

### Damiao

- `connect()` reads the reply ID and the position, velocity, and torque ranges from each
  motor. It fails if a configured motor does not reply.
- The motor limits `kp` to 500 and `kd` to 5. `write_mit_control()` clamps larger values.
- `enable()` selects MIT mode. The motor replies to every command with its state.
- Changes made with `write()` last until the next power cycle.
- The reported torque of the DM-J4340P is low-pass filtered. It lags the delivered torque by
  about 7 ms.
- The CAN timeout is off by default. Register `0x09` sets it in steps of 50 us.
- The library supports classic CAN at up to 1 Mbit/s, not CAN FD.

### eRob

- MIT control is still mapped onto the position-mode protocol.
- `write_mit_control()` performs the explicit register reads needed to refresh
  the local state cache.
- `write_mit_control()` caches the last applied `kp` and `kd` per actuator and
  only rewrites the loop-gain registers when they change.

### Robstride

- MIT gains are packed directly into each operation-control frame.
- Operation-control writes are followed by a device status frame that updates
  the local state cache.

### Sito

- The actuator streams feedback continuously after `enable()`.
- `write_mit_control()` caches the last applied `kp` and `kd` per actuator and
  only sends `SET_MIT_KP_KD` when they change.
- `with_control_frequency()` sets the requested feedback intervals for the
  feedback-1 and feedback-2 streams.

## Actuator catalog site

`docs/` is a static site for GitHub Pages that helps you choose an actuator. You can
filter and sort the catalog, plot any two properties against each other, compare up
to four actuators, and estimate a joint's gear ratio, mass, and size from its torque
and speed. The data is the actuator catalog of
[Draft](https://arxiv.org/abs/2609.38405) (MIT license): 183 integrated actuators from
datasheets. Its license is kept in `docs/data/LICENSE`. Actuators that this library
can drive (eRob and RobStride) carry a badge.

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

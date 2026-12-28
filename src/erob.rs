use std::collections::HashMap;
use std::f64::consts::PI;
use std::thread;
use std::time::{Duration, Instant};

use pyo3::prelude::*;
use socketcan::{CanFrame, EmbeddedFrame, Frame};

use crate::bus::{
    Actuator, Bus, Calibration, Error, Joint, Protocol, REPLY_TIMEOUT, Result, Shared,
    checked_round,
};

const REQUEST_ID: u32 = 0x640;
const REPLY_ID: u32 = 0x5C0;
const SUCCESS: u8 = 0x3E;

const COUNTS_PER_REV: i32 = 524_287;
const COUNTS_PER_RAD: f64 = COUNTS_PER_REV as f64 / (2.0 * PI);

const START_MOTION: u8 = 0x83;
const STOP_MOTION: u8 = 0x84;

const ACTUAL_POSITION: u16 = 0x0002;
const ACTUAL_SPEED: u16 = 0x0005;
const ERROR_CODE: u16 = 0x001F;
const CONTROL_MODE: u16 = 0x004E;
const POSITION_LOOP_GAIN: u16 = 0x0064;
const SPEED_LOOP_GAIN: u16 = 0x0066;
const SPEED_LOOP_INTEGRAL: u16 = 0x0067;
const TARGET_POSITION: u16 = 0x0086;
const ACCELERATION: u16 = 0x0088;
const DECELERATION: u16 = 0x0089;
const TARGET_SPEED: u16 = 0x008A;
const MOTION_MODE: u16 = 0x008D;
const MOTOR_ENABLE: u16 = 0x0100;
const PID_ADJUSTMENT: u16 = 0x0124;

const POSITION_MODE: i32 = 3;

// 100 rev/s and rev/s^2 are out of reach, so the drive's trajectory planner never clips a target.
const PROFILE_LIMIT: i32 = 100 * COUNTS_PER_REV;

#[pyclass(extends = Bus, module = "actuator_control._rust")]
pub struct ERobBus;

#[pymethods]
impl ERobBus {
    #[new]
    #[pyo3(signature = (channel, actuators, calibration = None))]
    fn new(
        channel: String,
        actuators: HashMap<String, Actuator>,
        calibration: Option<Calibration>,
    ) -> Result<(Self, Bus)> {
        Ok((
            Self,
            Bus::new(channel, Protocol::ERob, actuators, calibration)?,
        ))
    }

    fn read(slf: PyRef<'_, Self>, actuator: &str, parameter: u16) -> Result<i32> {
        let bus = slf.as_ref();
        read(bus, bus.joint(actuator)?, parameter, None)
    }

    fn write(slf: PyRef<'_, Self>, actuator: &str, parameter: u16, value: i32) -> Result<()> {
        let bus = slf.as_ref();
        write(bus, bus.joint(actuator)?, parameter, None, value)
    }
}

pub(crate) fn enable(bus: &Bus, joint: &Joint) -> Result<()> {
    write(bus, joint, CONTROL_MODE, None, POSITION_MODE)?;
    write(bus, joint, MOTION_MODE, None, 1)?;
    for parameter in [ACCELERATION, DECELERATION, TARGET_SPEED] {
        write(bus, joint, parameter, None, PROFILE_LIMIT)?;
    }
    read(bus, joint, ERROR_CODE, None)?;
    // The drive needs 500 ms after configuration before it accepts motion commands.
    thread::sleep(Duration::from_millis(500));
    write(bus, joint, MOTOR_ENABLE, None, 1)
}

pub(crate) fn disable(bus: &Bus, joint: &Joint) -> Result<()> {
    // A stop must not wait for stale replies.
    exchange(bus, joint, STOP_MOTION.into(), None, None)?;
    write(bus, joint, MOTOR_ENABLE, None, 0)
}

/// eRob has no MIT mode: the gains go to the position and speed loops and only position is
/// commanded. Reading back position and velocity refreshes the cached state.
pub(crate) fn write_mit_control(
    bus: &Bus,
    joint: &Joint,
    position: f64,
    kp: f64,
    kd: f64,
) -> Result<()> {
    if *joint.gains.lock().unwrap() != Some((kp, kd)) {
        if read(bus, joint, PID_ADJUSTMENT, None)? == 1 {
            write(bus, joint, PID_ADJUSTMENT, None, 0)?;
        }
        let (position_gain, speed_gain) = loop_gains(kp, kd)?;
        write(bus, joint, POSITION_LOOP_GAIN, Some(1), position_gain)?;
        write(bus, joint, SPEED_LOOP_GAIN, Some(1), speed_gain)?;
        write(bus, joint, SPEED_LOOP_INTEGRAL, Some(1), 0)?;
        *joint.gains.lock().unwrap() = Some((kp, kd));
    }

    // Position counts are centered on pi.
    let target = (joint.to_motor(position) + PI) * COUNTS_PER_RAD;
    write(
        bus,
        joint,
        TARGET_POSITION,
        None,
        checked_round(target, "eRob target position")?,
    )?;
    request(bus, joint, START_MOTION.into(), None, None)?;

    let position = f64::from(read(bus, joint, ACTUAL_POSITION, None)?) / COUNTS_PER_RAD - PI;
    joint.update(|state| state.position = joint.to_joint(position));
    let velocity = f64::from(read(bus, joint, ACTUAL_SPEED, Some(1))?) / COUNTS_PER_RAD;
    joint.update(|state| state.velocity = velocity * joint.direction);
    Ok(())
}

/// Converts MIT gains to eRob loop gains with constants measured on an eRob70
/// (0.132e-3 N·m/mA, 50:1 gearing).
fn loop_gains(kp: f64, kd: f64) -> Result<(i32, i32)> {
    if kd == 0.0 {
        return Ok((0, 0));
    }
    let position_gain = 1000.0 / 37.5e-4;
    let speed_gain = 1.0 / 19.3e-5;
    let milliamps_per_count = kd / (0.132e-3 * COUNTS_PER_RAD * 50.0);
    Ok((
        checked_round(
            (kp * position_gain) / (kd * speed_gain),
            "eRob position loop gain",
        )?,
        checked_round(milliamps_per_count * speed_gain, "eRob speed loop gain")?,
    ))
}

/// Replies do not say which request they answer. After a timeout, a new request waits until the
/// drive is silent for `REPLY_TIMEOUT`, so that a late reply cannot answer it.
fn request(
    bus: &Bus,
    joint: &Joint,
    parameter: u16,
    subindex: Option<u16>,
    value: Option<i32>,
) -> Result<Vec<u8>> {
    loop {
        let mut stale = joint.stale.lock().unwrap();
        let wait = stale.map_or(Duration::ZERO, |last| {
            REPLY_TIMEOUT.saturating_sub(last.elapsed())
        });
        if wait.is_zero() {
            *stale = None;
            break;
        }
        drop(stale);
        thread::sleep(wait);
    }
    exchange(bus, joint, parameter, subindex, value)
}

/// Requests are `parameter [subindex] [value]`, big-endian; a command is a 1-byte parameter.
fn exchange(
    bus: &Bus,
    joint: &Joint,
    parameter: u16,
    subindex: Option<u16>,
    value: Option<i32>,
) -> Result<Vec<u8>> {
    let mut data = parameter.to_be_bytes().to_vec();
    data.extend(subindex.map(u16::to_be_bytes).into_iter().flatten());
    data.extend(value.map(i32::to_be_bytes).into_iter().flatten());
    let reply = bus.request(joint, None, REQUEST_ID + u32::from(joint.id), &data);
    if matches!(reply, Err(Error::Timeout(_))) {
        *joint.stale.lock().unwrap() = Some(Instant::now());
    }
    reply
}

fn read(bus: &Bus, joint: &Joint, parameter: u16, subindex: Option<u16>) -> Result<i32> {
    let reply = request(bus, joint, parameter, subindex, None)?;
    match *reply.as_slice() {
        [a, b] => Ok(i16::from_be_bytes([a, b]).into()),
        [a, b, c, d] => Ok(i32::from_be_bytes([a, b, c, d])),
        _ => Err(Error::InvalidValue(format!(
            "eRob replied with {} data bytes",
            reply.len()
        ))),
    }
}

fn write(
    bus: &Bus,
    joint: &Joint,
    parameter: u16,
    subindex: Option<u16>,
    value: i32,
) -> Result<()> {
    request(bus, joint, parameter, subindex, Some(value)).map(drop)
}

/// Replies come from `REPLY_ID + id` and end with `SUCCESS`; anything else is left to time out.
pub(crate) fn receive(shared: &Shared, frame: &CanFrame) {
    let id = frame.raw_id().wrapping_sub(REPLY_ID);
    if !frame.is_standard() || id >= 0x40 {
        return;
    }
    let Some((&SUCCESS, payload)) = frame.data().split_last() else {
        return;
    };
    if let Some(joint) = shared.joint(id as u8) {
        let mut stale = joint.stale.lock().unwrap();
        if !joint.reply(None, Ok(payload.to_vec())) || stale.is_some() {
            *stale = Some(Instant::now());
        }
    }
}

#[cfg(test)]
mod tests {
    use std::thread;

    use socketcan::Socket;

    use super::*;
    use crate::bus::{frame, testing};

    #[test]
    fn mit_control_waits_for_every_reply_and_refreshes_state() {
        let (bus, device) =
            testing::connect(Protocol::ERob, &[("j", 15, "eRob70")], &[("j", -1.0, 0.1)]);
        let requests = thread::scope(|scope| {
            let device = scope.spawn(|| {
                let mut requests = Vec::new();
                while let Ok(request) = device.read_frame() {
                    let reply = match request.data() {
                        [0x01, 0x24] => 1i32.to_be_bytes().to_vec(),
                        [0x00, 0x02] => (0x0003_CF1B + 17i32).to_be_bytes().to_vec(),
                        [0x00, 0x05, 0x00, 0x01] => (-1000i32).to_be_bytes().to_vec(),
                        _ => Vec::new(),
                    };
                    device
                        .write_frame(&frame(0x5CF, &[&reply[..], &[SUCCESS]].concat()))
                        .unwrap();
                    requests.push((request.raw_id(), hex(request.data())));
                    if requests.len() == 9 {
                        return requests;
                    }
                }
                requests
            });
            bus.write_mit_control("j", 0.25, 10.0, 1.0, 0.0, 0.0)
                .unwrap();
            device.join().unwrap()
        });

        let expected = [
            "0124",
            "012400000000",
            "0064000100000203",
            "0066000100000009",
            "0067000100000000",
            "00860003cf1b",
            "0083",
            "0002",
            "00050001",
        ];
        assert_eq!(requests, expected.map(|data| (0x64F, data.to_string())));
        assert_eq!(testing::state(&bus, "j"), [0.249797, 0.011984, 0.0, 0.0]);
    }

    #[test]
    fn unanswered_request_times_out() {
        let (bus, _device) = testing::connect(Protocol::ERob, &[("j", 15, "eRob70")], &[]);
        assert!(matches!(bus.disable("j"), Err(Error::Timeout(_))));
    }

    #[test]
    fn late_reply_does_not_answer_the_next_request() {
        let (bus, device) = testing::connect(Protocol::ERob, &[("j", 15, "eRob70")], &[]);
        let joint = bus.joint("j").unwrap();
        let reply = |value: i32| {
            let data = [&value.to_be_bytes()[..], &[SUCCESS]].concat();
            device.write_frame(&frame(0x5CF, &data)).unwrap();
        };
        let position = read(&bus, joint, ACTUAL_POSITION, None);
        assert!(matches!(position, Err(Error::Timeout(_))));
        device.read_frame().unwrap();
        thread::scope(|scope| {
            scope.spawn(|| {
                thread::sleep(REPLY_TIMEOUT / 5);
                reply(1);
                device.read_frame().unwrap();
                reply(2);
            });
            assert_eq!(read(&bus, joint, ACTUAL_SPEED, Some(1)).unwrap(), 2);
        });
    }

    #[test]
    fn disable_stops_at_once_after_a_timeout() {
        let (bus, device) = testing::connect(Protocol::ERob, &[("j", 15, "eRob70")], &[]);
        let joint = bus.joint("j").unwrap();
        let acknowledge = || device.write_frame(&frame(0x5CF, &[SUCCESS])).unwrap();
        assert!(read(&bus, joint, ACTUAL_POSITION, None).is_err());
        device.read_frame().unwrap();
        let start = Instant::now();
        thread::scope(|scope| {
            scope.spawn(|| {
                assert_eq!(hex(device.read_frame().unwrap().data()), "0084");
                assert!(start.elapsed() < REPLY_TIMEOUT / 2);
                acknowledge(); // the late reply to the read
                acknowledge();
                assert_eq!(hex(device.read_frame().unwrap().data()), "010000000000");
                assert!(start.elapsed() >= REPLY_TIMEOUT);
                acknowledge();
            });
            bus.disable("j").unwrap();
        });
    }

    fn hex(data: &[u8]) -> String {
        data.iter().map(|byte| format!("{byte:02x}")).collect()
    }
}

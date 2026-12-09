use std::collections::HashMap;
use std::f64::consts::PI;

use pyo3::prelude::*;
use socketcan::{CanFrame, EmbeddedFrame, Frame};

use crate::bus::{
    Actuator, Bus, Calibration, Error, Joint, Protocol, Result, Shared, checked_round,
};

const ID_BASE: u32 = 0x0506_0000;

const RESET: u8 = 0x00;
const SELECT_MODE: u8 = 0x01;
const SET_MIT_COMMAND: u8 = 0x09;
const SET_MIT_GAINS: u8 = 0x45;
const FEEDBACK_1: u8 = 0xB1;
const FEEDBACK_2: u8 = 0xB2;

const MIT_MODE: u8 = 0x09;

const COUNTS_PER_RAD: f64 = 65_536.0 / (2.0 * PI);
const TORQUE_CONSTANT: f64 = 0.00009;

#[pyclass(extends = Bus, module = "actuator_control._rust")]
pub struct SitoBus;

#[pymethods]
impl SitoBus {
    /// `control_frequency` sets the period of the actuator's feedback streams.
    #[new]
    #[pyo3(signature = (channel, actuators, calibration = None, control_frequency = 50.0))]
    fn new(
        channel: String,
        actuators: HashMap<String, Actuator>,
        calibration: Option<Calibration>,
        control_frequency: f64,
    ) -> Result<(Self, Bus)> {
        for actuator in actuators.values() {
            gear_ratio(&actuator.model)?;
        }
        let interval_ms = (1000.0 / control_frequency).round();
        if !(1.0..255.0).contains(&interval_ms) {
            return Err(Error::InvalidValue(format!(
                "control frequency {control_frequency} Hz needs a feedback interval of 1 to 254 ms"
            )));
        }
        let protocol = Protocol::Sito {
            feedback_interval_ms: interval_ms as u8,
        };
        Ok((Self, Bus::new(channel, protocol, actuators, calibration)?))
    }
}

pub(crate) fn enable(bus: &Bus, joint: &Joint, feedback_interval_ms: u8) -> Result<()> {
    let data = [
        MIT_MODE,
        feedback_interval_ms,
        feedback_interval_ms,
        0,
        0,
        0,
        0,
        0,
    ];
    bus.send(can_id(joint, SELECT_MODE), &data)
}

pub(crate) fn disable(bus: &Bus, joint: &Joint) -> Result<()> {
    bus.send(can_id(joint, RESET), &[0x55; 8])
}

pub(crate) fn write_mit_control(
    bus: &Bus,
    joint: &Joint,
    position: f64,
    kp: f64,
    kd: f64,
    velocity: f64,
    torque: f64,
) -> Result<()> {
    if *joint.gains.lock().unwrap() != Some((kp, kd)) {
        let gains = [(kp / 500.0) as f32, (kd / 0.5) as f32];
        bus.send(
            can_id(joint, SET_MIT_GAINS),
            &gains.map(f32::to_be_bytes).concat(),
        )?;
        *joint.gains.lock().unwrap() = Some((kp, kd));
    }
    let gear_ratio = gear_ratio(&joint.model)?;
    let current: i16 = checked_round(
        torque * joint.direction / TORQUE_CONSTANT / gear_ratio,
        "Sito current",
    )?;
    let velocity: i16 = checked_round(
        velocity * joint.direction * COUNTS_PER_RAD,
        "Sito velocity counts",
    )?;
    let position: i32 = checked_round(
        joint.to_motor(position) * COUNTS_PER_RAD,
        "Sito position counts",
    )?;
    let data = [
        &current.to_be_bytes()[..],
        &velocity.to_be_bytes(),
        &position.to_be_bytes(),
    ];
    bus.send(can_id(joint, SET_MIT_COMMAND), &data.concat())
}

/// The actuator streams feedback 1 (current, velocity) and 2 (position) after `enable`.
pub(crate) fn receive(shared: &Shared, frame: &CanFrame) {
    let raw_id = frame.raw_id();
    if !frame.is_extended() || raw_id & 0xFFFF_0000 != ID_BASE {
        return;
    }
    let Some(joint) = shared.joint((raw_id >> 8) as u8) else {
        return;
    };
    let (Ok(gear_ratio), Ok(data)) = (gear_ratio(&joint.model), <[u8; 8]>::try_from(frame.data()))
    else {
        return;
    };
    match raw_id as u8 {
        FEEDBACK_1 => {
            let current = f64::from(i16::from_be_bytes([data[2], data[3]]));
            let velocity = f64::from(i16::from_be_bytes([data[6], data[7]]));
            joint.update(|state| {
                state.velocity = velocity / COUNTS_PER_RAD * joint.direction;
                state.torque = current * TORQUE_CONSTANT * gear_ratio * joint.direction;
            });
        }
        FEEDBACK_2 => {
            let position = f64::from(i32::from_be_bytes([data[4], data[5], data[6], data[7]]));
            joint.update(|state| state.position = joint.to_joint(position / COUNTS_PER_RAD));
        }
        _ => {}
    }
}

fn gear_ratio(model: &str) -> Result<f64> {
    match model {
        "TA40-50" => Ok(51.0),
        "TA40-100" => Ok(101.0),
        _ => Err(Error::InvalidValue(format!(
            "unsupported Sito model {model:?}"
        ))),
    }
}

fn can_id(joint: &Joint, message: u8) -> u32 {
    ID_BASE | u32::from(joint.id) << 8 | u32::from(message)
}

#[cfg(test)]
mod tests {
    use socketcan::Socket;

    use super::*;
    use crate::bus::{frame, testing};

    #[test]
    fn mit_command_and_feedback_round_trip() {
        let protocol = Protocol::Sito {
            feedback_interval_ms: 10,
        };
        let (bus, device) =
            testing::connect(protocol, &[("p", 0x17, "TA40-100")], &[("p", -1.0, 0.2)]);
        bus.enable("p").unwrap();
        bus.write_mit_control("p", -0.4, 20.0, 1.0, -0.2, -0.3)
            .unwrap();
        bus.write_mit_control("p", -0.4, 20.0, 1.0, -0.2, -0.3)
            .unwrap();
        let expected = [
            (0x0506_1701, 0x090A_0A00_0000_0000u64),
            (0x0506_1745, 0x3D23_D70A_4000_0000),
            (0x0506_1709, 0x0021_0826_0000_1872),
            (0x0506_1709, 0x0021_0826_0000_1872),
        ];
        assert_eq!(
            testing::sent(&device),
            expected.map(|(id, data)| (id, data.to_be_bytes().to_vec()))
        );

        device
            .write_frame(&frame(0x0506_17B1, &[0, 0, 0, 0x21, 0, 0, 0x08, 0x26]))
            .unwrap();
        device
            .write_frame(&frame(0x0506_17B2, &[0, 0, 0, 0, 0, 0, 0x18, 0x72]))
            .unwrap();
        assert_eq!(
            testing::state(&bus, "p"),
            [-0.399978, -0.199993, -0.29997, 0.0]
        );
    }

    #[test]
    fn rejects_out_of_range_command() {
        let protocol = Protocol::Sito {
            feedback_interval_ms: 10,
        };
        let (bus, _device) = testing::connect(protocol, &[("r", 0x16, "TA40-50")], &[]);
        assert!(matches!(
            bus.write_mit_control("r", 1e9, 20.0, 1.0, 0.0, 0.0),
            Err(Error::InvalidValue(_))
        ));
    }
}

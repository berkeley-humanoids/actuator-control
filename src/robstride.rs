use std::collections::HashMap;
use std::f64::consts::PI;
use std::time::{Duration, Instant};

use pyo3::prelude::*;
use pyo3::types::PyBytes;
use socketcan::{CanFrame, EmbeddedFrame, Frame, Socket};

use crate::bus::{Actuator, Bus, Calibration, Error, Joint, Protocol, Result, Shared, frame, open};

const HOST_ID: u8 = 0xFF;

const GET_DEVICE_ID: u32 = 0;
const OPERATION_CONTROL: u32 = 1;
const OPERATION_STATUS: u32 = 2;
const ENABLE: u32 = 3;
const DISABLE: u32 = 4;
const READ_PARAMETER: u32 = 17;
const WRITE_PARAMETER: u32 = 18;
const FAULT_REPORT: u32 = 21;

// Bits 8..13 of the extra field of status and fault frames.
const STATUS_FAULTS: [(u32, &str); 6] = [
    (5, "uncalibrated"),
    (4, "stall overload"),
    (3, "magnetic encoder fault"),
    (2, "overtemperature"),
    (1, "gate driver fault"),
    (0, "undervoltage"),
];

// Fault report payload: fault word in bits 0..31, warning word in bits 32..63.
const REPORTED_FAULTS: [(u32, &str); 7] = [
    (0, "overtemperature"),
    (1, "gate driver fault"),
    (2, "undervoltage"),
    (3, "overvoltage"),
    (7, "uncalibrated"),
    (14, "stall overload"),
    (32, "overtemperature warning"),
];

struct Limits {
    position: f64,
    velocity: f64,
    torque: f64,
    kp: f64,
    kd: f64,
}

#[derive(Clone, Copy)]
enum Kind {
    Float,
    Unsigned(u32),
}

#[pyclass(extends = Bus, module = "actuator_control._rust")]
pub struct RobstrideBus;

#[pymethods]
impl RobstrideBus {
    #[new]
    #[pyo3(signature = (channel, actuators, calibration = None))]
    fn new(
        channel: String,
        actuators: HashMap<String, Actuator>,
        calibration: Option<Calibration>,
    ) -> Result<(Self, Bus)> {
        for actuator in actuators.values() {
            limits(&actuator.model)?;
        }
        Ok((
            Self,
            Bus::new(channel, Protocol::Robstride, actuators, calibration)?,
        ))
    }

    fn read(slf: PyRef<'_, Self>, actuator: &str, parameter: u16) -> Result<PyObject> {
        let kind = kind(parameter)?;
        let bus = slf.as_ref();
        let joint = bus.joint(actuator)?;
        let mut data = [0; 8];
        data[..2].copy_from_slice(&parameter.to_le_bytes());
        let id = can_id(READ_PARAMETER, HOST_ID.into(), joint.id);
        let reply = bus.request(joint, Some(parameter), id, &data)?;
        let value = u32::from_le_bytes(reply[4..8].try_into().unwrap());
        Ok(match kind {
            Kind::Float => f32::from_bits(value).into_py(slf.py()),
            Kind::Unsigned(max) => (value & max).into_py(slf.py()),
        })
    }

    fn write(slf: PyRef<'_, Self>, actuator: &str, parameter: u16, value: f64) -> Result<()> {
        let value = match kind(parameter)? {
            Kind::Float => (value as f32).to_le_bytes(),
            Kind::Unsigned(max) if (0.0..=f64::from(max)).contains(&value.trunc()) => {
                (value as u32).to_le_bytes()
            }
            Kind::Unsigned(_) => {
                return Err(Error::InvalidValue(format!(
                    "{value} is out of range for Robstride parameter 0x{parameter:04X}"
                )));
            }
        };
        let bus = slf.as_ref();
        let data = [&parameter.to_le_bytes()[..], &[0, 0], &value].concat();
        command(bus, bus.joint(actuator)?, WRITE_PARAMETER, &data)
    }

    fn clear_fault(slf: PyRef<'_, Self>, actuator: &str) -> Result<()> {
        let bus = slf.as_ref();
        let joint = bus.joint(actuator)?;
        command(bus, joint, DISABLE, &[1, 0, 0, 0, 0, 0, 0, 0])?;
        joint.update(|state| state.faults.clear());
        Ok(())
    }

    /// Returns the reply's extra field and payload (the device's unique id), or `None`.
    #[staticmethod]
    #[pyo3(signature = (channel, device_id, timeout = 0.1))]
    fn ping(
        py: Python<'_>,
        channel: &str,
        device_id: u8,
        timeout: f64,
    ) -> Result<Option<(u16, Py<PyBytes>)>> {
        let timeout = Duration::try_from_secs_f64(timeout)
            .map_err(|error| Error::InvalidValue(format!("timeout: {error}")))?;
        let (tx, rx) = open(channel)?;
        tx.write_frame(&frame(
            can_id(GET_DEVICE_ID, HOST_ID.into(), device_id),
            &[],
        ))?;
        let deadline = Instant::now() + timeout;
        while Instant::now() < deadline {
            let Ok(reply) = rx.read_frame() else {
                continue;
            };
            let extra = (reply.raw_id() >> 8) as u16;
            let is_reply = reply.is_extended() && reply.raw_id() >> 24 == GET_DEVICE_ID;
            if is_reply && extra as u8 == device_id {
                return Ok(Some((extra, PyBytes::new_bound(py, reply.data()).unbind())));
            }
        }
        Ok(None)
    }
}

pub(crate) fn enable(bus: &Bus, joint: &Joint) -> Result<()> {
    command(bus, joint, ENABLE, &[])
}

pub(crate) fn disable(bus: &Bus, joint: &Joint) -> Result<()> {
    command(bus, joint, DISABLE, &[0; 8])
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
    let limits = limits(&joint.model)?;
    let data = [
        to_signed(joint.to_motor(position), limits.position),
        to_signed(velocity * joint.direction, limits.velocity),
        to_unsigned(kp, limits.kp),
        to_unsigned(kd, limits.kd),
    ];
    let torque = to_signed(torque * joint.direction, limits.torque);
    bus.send(
        can_id(OPERATION_CONTROL, torque, joint.id),
        &data.map(u16::to_be_bytes).concat(),
    )
}

/// Status replies update the cached state; a fault report fails the pending command.
pub(crate) fn receive(shared: &Shared, frame: &CanFrame) {
    let raw_id = frame.raw_id();
    let extra = (raw_id >> 8) & 0xFFFF;
    if !frame.is_extended() {
        return;
    }
    // Replies carry the actuator id in the low byte of the extra field; the id field holds the host.
    let Some(joint) = shared.joint(extra as u8) else {
        return;
    };
    let Ok(data) = <[u8; 8]>::try_from(frame.data()) else {
        return;
    };
    let mut faults = flags(u64::from(extra >> 8), &STATUS_FAULTS);
    match raw_id >> 24 {
        READ_PARAMETER => {
            let parameter = u16::from_le_bytes([data[0], data[1]]);
            // The high byte of the extra field is 0 when the read succeeds.
            let reply = if extra >> 8 == 0 {
                Ok(data.to_vec())
            } else {
                Err(Error::InvalidValue(format!(
                    "Robstride actuator {:?} cannot read parameter 0x{parameter:04X}",
                    joint.name
                )))
            };
            joint.reply(Some(parameter), reply);
        }
        OPERATION_STATUS => {
            let Ok(limits) = limits(&joint.model) else {
                return;
            };
            let [position, velocity, torque, temperature] =
                [0, 2, 4, 6].map(|i| u16::from_be_bytes([data[i], data[i + 1]]));
            joint.update(|state| {
                state.position = joint.to_joint(from_signed(position, limits.position));
                state.velocity = from_signed(velocity, limits.velocity) * joint.direction;
                state.torque = from_signed(torque, limits.torque) * joint.direction;
                state.temperature = f64::from(temperature) * 0.1;
                state.faults = faults;
            });
            joint.reply(None, Ok(Vec::new()));
        }
        FAULT_REPORT => {
            faults.extend(flags(u64::from_le_bytes(data), &REPORTED_FAULTS));
            let error = Error::InvalidValue(format!(
                "Robstride actuator {:?} reported fault(s): {}",
                joint.name,
                faults.join(", ")
            ));
            joint.update(|state| state.faults = faults);
            joint.reply(None, Err(error));
        }
        _ => {}
    }
}

fn limits(model: &str) -> Result<Limits> {
    let (velocity, torque, kp, kd) = match model {
        "rs-00" => (33.0, 14.0, 500.0, 5.0),
        "rs-01" | "rs-02" => (44.0, 17.0, 500.0, 5.0),
        "rs-03" => (20.0, 60.0, 5000.0, 100.0),
        "rs-04" => (15.0, 120.0, 5000.0, 100.0),
        "rs-05" => (50.0, 5.5, 500.0, 5.0),
        "rs-06" => (50.0, 36.0, 5000.0, 100.0),
        _ => {
            return Err(Error::InvalidValue(format!(
                "unsupported Robstride model {model:?}"
            )));
        }
    };
    Ok(Limits {
        position: 4.0 * PI,
        velocity,
        torque,
        kp,
        kd,
    })
}

fn kind(parameter: u16) -> Result<Kind> {
    match parameter {
        0x7005 | 0x7029 => Ok(Kind::Unsigned(u8::MAX.into())),
        0x7026 => Ok(Kind::Unsigned(u16::MAX.into())),
        0x7028 => Ok(Kind::Unsigned(u32::MAX)),
        0x2005
        | 0x3016
        | 0x3017
        | 0x302C
        | 0x7006
        | 0x700A
        | 0x700B
        | 0x7010
        | 0x7011
        | 0x7014
        | 0x7016..=0x701C
        | 0x701E..=0x7022
        | 0x7024
        | 0x7025 => Ok(Kind::Float),
        _ => Err(Error::InvalidValue(format!(
            "unknown Robstride parameter 0x{parameter:04X}"
        ))),
    }
}

fn can_id(communication_type: u32, extra: u16, device_id: u8) -> u32 {
    communication_type << 24 | u32::from(extra) << 8 | u32::from(device_id)
}

fn command(bus: &Bus, joint: &Joint, communication_type: u32, data: &[u8]) -> Result<()> {
    let id = can_id(communication_type, HOST_ID.into(), joint.id);
    bus.request(joint, None, id, data).map(drop)
}

// MIT fields map [-limit, limit], or [0, limit] for gains, linearly onto 16 bits.
fn to_signed(value: f64, limit: f64) -> u16 {
    ((value.clamp(-limit, limit) / limit + 1.0) * 32_767.0) as u16
}

fn to_unsigned(value: f64, limit: f64) -> u16 {
    (value.clamp(0.0, limit) / limit * 65_535.0) as u16
}

fn from_signed(value: u16, limit: f64) -> f64 {
    (f64::from(value) / 32_767.0 - 1.0) * limit
}

fn flags(bits: u64, table: &[(u32, &str)]) -> Vec<String> {
    table
        .iter()
        .filter(|(bit, _)| bits >> bit & 1 == 1)
        .map(|(_, name)| name.to_string())
        .collect()
}

#[cfg(test)]
mod tests {
    use std::thread;

    use super::*;
    use crate::bus::testing;

    fn connect() -> (Bus, socketcan::CanSocket) {
        testing::connect(
            Protocol::Robstride,
            &[("a", 11, "rs-02"), ("b", 12, "rs-03")],
            &[("a", -1.0, 0.3)],
        )
    }

    #[test]
    fn mit_command_encodes_calibrated_and_clamped_fields() {
        let (bus, device) = connect();
        bus.write_mit_control("a", 0.5, 10.0, 1.0, 0.2, 1.5)
            .unwrap();
        bus.write_mit_control("b", -1.0, 6000.0, -1.0, 100.0, -200.0)
            .unwrap();
        let expected = [
            (0x0174_B30B, 0x7DF5_7F6A_051E_3333u64),
            (0x0100_000C, 0x75CF_FFFE_FFFF_0000),
        ];
        assert_eq!(
            testing::sent(&device),
            expected.map(|(id, data)| (id, data.to_be_bytes().to_vec()))
        );
    }

    #[test]
    fn status_reply_completes_command_and_updates_state() {
        let (bus, device) = connect();
        thread::scope(|scope| {
            scope.spawn(|| {
                assert_eq!(device.read_frame().unwrap().raw_id(), 0x0300_FF0B);
                let status = 0x7DF5_7F6A_74B3_012Cu64.to_be_bytes();
                device
                    .write_frame(&frame(can_id(OPERATION_STATUS, 0x210B, HOST_ID), &status))
                    .unwrap();
            });
            bus.enable("a").unwrap();
        });
        assert_eq!(
            testing::state(&bus, "a"),
            [0.500191, 0.200079, 1.500412, 30.0]
        );
        let faults = bus.get_state("a").unwrap().unwrap().faults;
        assert_eq!(faults, ["uncalibrated", "undervoltage"]);
    }

    #[test]
    fn parameter_read_checks_reply_status() {
        let (bus, device) = connect();
        let joint = bus.joint("a").unwrap();
        thread::scope(|scope| {
            scope.spawn(|| {
                for status in [0x0000, 0x0100] {
                    let request = device.read_frame().unwrap();
                    let id = can_id(READ_PARAMETER, status | 0x0B, HOST_ID);
                    device.write_frame(&frame(id, request.data())).unwrap();
                }
            });
            let data = 0x1630_0000_0000_0000u64.to_be_bytes();
            let id = can_id(READ_PARAMETER, HOST_ID.into(), joint.id);
            let read = || bus.request(joint, Some(0x3016), id, &data);
            assert_eq!(read().unwrap(), data);
            assert!(matches!(read(), Err(Error::InvalidValue(_))));
        });
    }

    #[test]
    fn fault_report_fails_command() {
        let (bus, device) = connect();
        thread::scope(|scope| {
            scope.spawn(|| {
                device.read_frame().unwrap();
                let report = (0x4081u64 | 1 << 32).to_le_bytes();
                device
                    .write_frame(&frame(can_id(FAULT_REPORT, 0x0C, HOST_ID), &report))
                    .unwrap();
            });
            assert!(matches!(bus.disable("b"), Err(Error::InvalidValue(_))));
        });
        let faults = bus.get_state("b").unwrap().unwrap().faults;
        assert_eq!(
            faults,
            [
                "overtemperature",
                "uncalibrated",
                "stall overload",
                "overtemperature warning"
            ]
        );
    }
}

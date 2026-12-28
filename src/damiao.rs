use std::collections::HashMap;
use std::thread;
use std::time::{Duration, Instant};

use pyo3::prelude::*;
use pyo3::types::PyBytes;
use socketcan::{CanFrame, EmbeddedFrame, Frame, Socket};

use crate::bus::{
    Actuator, Bus, Calibration, Error, Joint, Protocol, REPLY_TIMEOUT, Result, Shared,
    checked_round, frame, open,
};

const RETRY_INTERVAL: Duration = Duration::from_millis(20);

/// CAN id of the frames that read and write registers. The payload names the motor.
const REGISTER_CAN_ID: u32 = 0x7FF;
const READ: u8 = 0x33;
const WRITE: u8 = 0x55;

const CLEAR_FAULT: u8 = 0xFB;
const ENABLE: u8 = 0xFC;
const DISABLE: u8 = 0xFD;

const MASTER_ID: u8 = 0x07;
const CAN_ID: u8 = 0x08;
const CONTROL_MODE: u8 = 0x0A;
const POSITION_RANGE: u8 = 0x15;
const VELOCITY_RANGE: u8 = 0x16;
const TORQUE_RANGE: u8 = 0x17;
const CAN_BITRATE: u8 = 0x23;

const MIT_MODE: u32 = 1;
const STATUS_ENABLED: u8 = 1;

// The firmware fixes these limits. The position, velocity and torque ranges are registers.
const KP_LIMIT: f64 = 500.0;
const KD_LIMIT: f64 = 5.0;

/// Registers that `connect` reads: the CAN id of the motor's frames and the ranges of their fields.
#[derive(Clone, Copy)]
pub(crate) struct Settings {
    master_id: u32,
    position: f64,
    velocity: f64,
    torque: f64,
}

#[pyclass(extends = Bus, module = "actuator_control._rust")]
pub struct DamiaoBus;

#[pymethods]
impl DamiaoBus {
    #[new]
    #[pyo3(signature = (channel, actuators, calibration = None))]
    fn new(
        channel: String,
        actuators: HashMap<String, Actuator>,
        calibration: Option<Calibration>,
    ) -> Result<(Self, Bus)> {
        Ok((
            Self,
            Bus::new(channel, Protocol::Damiao, actuators, calibration)?,
        ))
    }

    fn read(slf: PyRef<'_, Self>, actuator: &str, parameter: u8) -> Result<PyObject> {
        let bus = slf.as_ref();
        let value = access(bus, bus.joint(actuator)?, READ, parameter, [0; 4])?;
        Ok(if is_integer(parameter) {
            u32::from_le_bytes(value).into_py(slf.py())
        } else {
            f32::from_le_bytes(value).into_py(slf.py())
        })
    }

    /// Changes a register until the next power cycle.
    fn write(slf: PyRef<'_, Self>, actuator: &str, parameter: u8, value: f64) -> Result<()> {
        if matches!(
            parameter,
            MASTER_ID | CAN_ID | POSITION_RANGE | VELOCITY_RANGE | TORQUE_RANGE | CAN_BITRATE
        ) {
            return Err(Error::InvalidValue(format!(
                "Damiao parameter 0x{parameter:02X} cannot change while the bus is connected"
            )));
        }
        let value = if is_integer(parameter) {
            checked_round::<u32>(value, &format!("Damiao parameter 0x{parameter:02X}"))?
                .to_le_bytes()
        } else {
            (value as f32).to_le_bytes()
        };
        let bus = slf.as_ref();
        write_register(bus, bus.joint(actuator)?, parameter, value)
    }

    /// Clears the fault. The motor stays disabled.
    fn clear_fault(slf: PyRef<'_, Self>, actuator: &str) -> Result<()> {
        let bus = slf.as_ref();
        command(bus, bus.joint(actuator)?, CLEAR_FAULT, |status| {
            fault(status).is_none()
        })
    }

    /// Returns the motor's master id and the payload of its reply, or `None`.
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
        let request = [device_id, 0, READ, MASTER_ID, 0, 0, 0, 0];
        tx.write_frame(&frame(REGISTER_CAN_ID, &request))?;
        let deadline = Instant::now() + timeout;
        while Instant::now() < deadline {
            let Ok(reply) = rx.read_frame() else {
                continue;
            };
            // Another process on this host may send the same request.
            let is_reply = !reply.is_extended() && reply.raw_id() != REGISTER_CAN_ID;
            if is_reply && reply.data().len() == 8 && reply.data()[..4] == request[..4] {
                let payload = PyBytes::new_bound(py, reply.data()).unbind();
                return Ok(Some((reply.raw_id() as u16, payload)));
            }
        }
        Ok(None)
    }
}

/// Reads the settings of every motor. Fails if a motor does not reply.
pub(crate) fn connect(bus: &Bus) -> Result<()> {
    let mut addresses = HashMap::new();
    for joint in bus.joints() {
        let read = |register| access(bus, joint, READ, register, [0; 4]);
        let read_range = |register| {
            let range = f64::from(f32::from_le_bytes(read(register)?));
            if range.is_finite() && range > 0.0 {
                Ok(range)
            } else {
                Err(Error::InvalidValue(format!(
                    "Damiao actuator {:?} has the invalid range {range} in parameter 0x{register:02X}",
                    joint.name
                )))
            }
        };
        let settings = Settings {
            master_id: u32::from_le_bytes(read(MASTER_ID)?),
            position: read_range(POSITION_RANGE)?,
            velocity: read_range(VELOCITY_RANGE)?,
            torque: read_range(TORQUE_RANGE)?,
        };
        if let Some(other) = addresses.insert((settings.master_id, joint.id & 0xF), &joint.name) {
            return Err(Error::InvalidValue(format!(
                "the feedback of Damiao actuators {other:?} and {:?} looks the same, set different master ids",
                joint.name
            )));
        }
        *joint.settings.lock().unwrap() = Some(settings);
    }
    Ok(())
}

/// Selects MIT mode and enables the motor with zero gains and zero torque.
pub(crate) fn enable(bus: &Bus, joint: &Joint) -> Result<()> {
    write_register(bus, joint, CONTROL_MODE, MIT_MODE.to_le_bytes())?;
    write_mit_control(bus, joint, 0.0, 0.0, 0.0, 0.0, 0.0)?;
    command(bus, joint, ENABLE, |status| status == STATUS_ENABLED)
}

pub(crate) fn disable(bus: &Bus, joint: &Joint) -> Result<()> {
    command(bus, joint, DISABLE, |status| status != STATUS_ENABLED)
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
    let settings =
        joint.settings.lock().unwrap().ok_or_else(|| {
            Error::Connection(format!("actuator {:?} is not connected", joint.name))
        })?;
    let position = to_signed(joint.to_motor(position), settings.position, 16);
    let velocity = to_signed(velocity * joint.direction, settings.velocity, 12);
    let kp = to_unsigned(kp / KP_LIMIT, 12);
    let kd = to_unsigned(kd / KD_LIMIT, 12);
    let torque = to_signed(torque * joint.direction, settings.torque, 12);
    let data = position << 48 | velocity << 36 | kp << 24 | kd << 12 | torque;
    bus.send(joint.id.into(), &data.to_be_bytes())
}

/// Feedback updates the cached state. Register replies have no id of their own, so they must match
/// the in-flight request.
pub(crate) fn receive(shared: &Shared, frame: &CanFrame) {
    let raw_id = frame.raw_id();
    if frame.is_extended() || raw_id == REGISTER_CAN_ID {
        return;
    }
    let Ok(data) = <[u8; 8]>::try_from(frame.data()) else {
        return;
    };
    if let [id, 0, access, register, value @ ..] = data
        && let Some(joint) = shared.joint(id)
        && joint.reply(Some(parameter(access, register)), Ok(value.to_vec()))
    {
        return;
    }

    let feedback = u64::from_be_bytes(data);
    let field = |shift: u32, bits: u32| feedback >> shift & ((1 << bits) - 1);
    let status = field(60, 4) as u8;
    for joint in &shared.joints {
        let Some(settings) = *joint.settings.lock().unwrap() else {
            continue;
        };
        if settings.master_id != raw_id || u64::from(joint.id & 0xF) != field(56, 4) {
            continue;
        }
        joint.update(|state| {
            state.position = joint.to_joint(from_signed(field(40, 16), settings.position, 16));
            state.velocity = from_signed(field(28, 12), settings.velocity, 12) * joint.direction;
            state.torque = from_signed(field(16, 12), settings.torque, 12) * joint.direction;
            state.temperature = field(0, 8) as f64;
            state.faults = fault(status).map(str::to_string).into_iter().collect();
        });
        joint.reply(None, Ok(vec![status]));
    }
}

/// Repeats a command until the motor reports an accepted status, because the first reply can still
/// hold the status from before the command.
fn command(bus: &Bus, joint: &Joint, command: u8, accepts: impl Fn(u8) -> bool) -> Result<()> {
    let data = [0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, command];
    let deadline = Instant::now() + REPLY_TIMEOUT;
    loop {
        let status = bus.request(joint, None, joint.id.into(), &data)?[0];
        if accepts(status) {
            return Ok(());
        }
        if Instant::now() >= deadline {
            return Err(Error::InvalidValue(format!(
                "Damiao actuator {:?} did not accept command 0x{command:02X}, its status is 0x{status:X} ({})",
                joint.name,
                fault(status).unwrap_or("no fault")
            )));
        }
        thread::sleep(RETRY_INTERVAL);
    }
}

fn access(
    bus: &Bus,
    joint: &Joint,
    access: u8,
    register: u8,
    [a, b, c, d]: [u8; 4],
) -> Result<[u8; 4]> {
    let data = [joint.id, 0, access, register, a, b, c, d];
    let reply = bus.request(
        joint,
        Some(parameter(access, register)),
        REGISTER_CAN_ID,
        &data,
    )?;
    Ok(reply.try_into().unwrap())
}

fn write_register(bus: &Bus, joint: &Joint, register: u8, value: [u8; 4]) -> Result<()> {
    let accepted = access(bus, joint, WRITE, register, value)?;
    if accepted != value {
        return Err(Error::InvalidValue(format!(
            "Damiao actuator {:?} did not accept the value of parameter 0x{register:02X}",
            joint.name
        )));
    }
    Ok(())
}

/// Identifies a register access, so that a read does not take the reply to a write.
fn parameter(access: u8, register: u8) -> u16 {
    u16::from_be_bytes([access, register])
}

fn is_integer(register: u8) -> bool {
    matches!(register, 0x07..=0x0A | 0x0D..=0x10 | 0x23..=0x25)
}

fn fault(status: u8) -> Option<&'static str> {
    match status {
        0 | STATUS_ENABLED => None,
        0x3 => Some("output encoder calibration"),
        0x4 => Some("sensor fault"),
        0x5 => Some("motor encoder calibration"),
        0x8 => Some("overvoltage"),
        0x9 => Some("undervoltage"),
        0xA => Some("overcurrent"),
        0xB => Some("driver overtemperature"),
        0xC => Some("coil overtemperature"),
        0xD => Some("communication lost"),
        0xE => Some("overload"),
        _ => Some("unknown fault"),
    }
}

// Fields map [-limit, limit], or [0, 1] for gains, linearly onto their bits.
fn to_signed(value: f64, limit: f64, bits: u32) -> u64 {
    to_unsigned((value / limit + 1.0) / 2.0, bits)
}

fn to_unsigned(share: f64, bits: u32) -> u64 {
    (share.clamp(0.0, 1.0) * ((1 << bits) - 1) as f64).round() as u64
}

fn from_signed(value: u64, limit: f64, bits: u32) -> f64 {
    (value as f64 / ((1 << bits) - 1) as f64 * 2.0 - 1.0) * limit
}

#[cfg(test)]
mod tests {
    use socketcan::CanSocket;

    use super::*;
    use crate::bus::testing;

    /// Two motors with the same master id. The second one turns the other way.
    fn connect() -> (Bus, CanSocket) {
        let (bus, device) = testing::connect(
            Protocol::Damiao,
            &[("a", 1, "dm-j4340p"), ("b", 2, "dm-j4340p")],
            &[("b", -1.0, 0.5)],
        );
        for name in ["a", "b"] {
            *bus.joint(name).unwrap().settings.lock().unwrap() = Some(Settings {
                master_id: 0x11,
                position: 12.5,
                velocity: 10.0,
                torque: 28.0,
            });
        }
        (bus, device)
    }

    fn receive_from(device: &CanSocket, raw_id: u32, data: u64) {
        device
            .write_frame(&frame(raw_id, &data.to_be_bytes()))
            .unwrap();
    }

    /// Answers each register read with the value that `registers` gives for the motor and register.
    fn answer_reads(device: &CanSocket, count: usize, registers: impl Fn(u8, u8) -> [u8; 4]) {
        for _ in 0..count {
            let request = device.read_frame().unwrap();
            assert_eq!(request.raw_id(), REGISTER_CAN_ID);
            let [id, 0, READ, register, 0, 0, 0, 0] = *request.data() else {
                panic!("not a register read: {request:?}");
            };
            let [a, b, c, d] = registers(id, register);
            let reply = [id, 0, READ, register, a, b, c, d];
            device.write_frame(&frame(0x11, &reply)).unwrap();
        }
    }

    fn registers(register: u8) -> [u8; 4] {
        match register {
            MASTER_ID => 0x11u32.to_le_bytes(),
            POSITION_RANGE => 12.5f32.to_le_bytes(),
            VELOCITY_RANGE => 20.0f32.to_le_bytes(),
            TORQUE_RANGE => 120.0f32.to_le_bytes(),
            _ => panic!("unexpected register 0x{register:02X}"),
        }
    }

    #[test]
    fn mit_command_packs_calibrated_and_clamped_fields() {
        let (bus, device) = connect();
        for [position, kp, kd, velocity, torque] in [
            [12.5, 0.0, 0.0, -10.0, -28.0],
            [-12.5, 0.0, 0.0, 10.0, -28.0],
            [-12.5, 500.0, 0.0, -10.0, -28.0],
            [-12.5, 0.0, 5.0, -10.0, -28.0],
            [-12.5, 0.0, 0.0, -10.0, 28.0],
            [99.0, 9999.0, 99.0, 99.0, 99.0],
        ] {
            bus.write_mit_control("a", position, kp, kd, velocity, torque)
                .unwrap();
        }
        bus.write_mit_control("b", 13.0, 0.0, 0.0, 10.0, 28.0)
            .unwrap();
        let expected = [
            (1, 0xFFFF_0000_0000_0000u64),
            (1, 0x0000_FFF0_0000_0000),
            (1, 0x0000_000F_FF00_0000),
            (1, 0x0000_0000_00FF_F000),
            (1, 0x0000_0000_0000_0FFF),
            (1, 0xFFFF_FFFF_FFFF_FFFF),
            (2, 0x0000_0000_0000_0000),
        ];
        assert_eq!(
            testing::sent(&device),
            expected.map(|(id, data)| (id, data.to_be_bytes().to_vec()))
        );
    }

    #[test]
    fn feedback_updates_only_the_motor_that_sent_it() {
        let (bus, device) = connect();
        receive_from(&device, 0x12, 0xD2FF_FFFF_FFFF_2823);
        receive_from(&device, 0x11, 0xD2FF_FFFF_FFFF_2823);
        assert_eq!(testing::state(&bus, "b"), [-12.0, -10.0, -28.0, 35.0]);
        let faults = bus.get_state("b").unwrap().unwrap().faults;
        assert_eq!(faults, ["communication lost"]);
        assert_eq!(bus.get_state("a").unwrap(), None);
        assert_eq!(bus.rx_counter(), 2);
    }

    #[test]
    fn connect_reads_the_settings_of_each_motor() {
        let (bus, device) = connect();
        thread::scope(|scope| {
            scope.spawn(|| answer_reads(&device, 8, |_, register| registers(register)));
            super::connect(&bus).unwrap();
        });
        assert_eq!(bus.get_state("a").unwrap(), None);
        bus.write_mit_control("a", 0.0, 0.0, 0.0, 20.0, 120.0)
            .unwrap();
        assert_eq!(
            testing::sent(&device),
            [(1, vec![0x80, 0x00, 0xFF, 0xF0, 0x00, 0x00, 0x0F, 0xFF])]
        );
    }

    #[test]
    fn connect_rejects_invalid_ranges_and_equal_feedback_addresses() {
        let (bus, device) = connect();
        thread::scope(|scope| {
            scope.spawn(|| {
                answer_reads(&device, 2, |_, register| match register {
                    POSITION_RANGE => f32::NAN.to_le_bytes(),
                    _ => registers(register),
                });
            });
            let result = super::connect(&bus);
            assert!(
                matches!(result, Err(Error::InvalidValue(message)) if message.contains("range"))
            );
        });

        let (bus, device) = testing::connect(Protocol::Damiao, &[("a", 1, ""), ("b", 17, "")], &[]);
        thread::scope(|scope| {
            scope.spawn(|| answer_reads(&device, 8, |_, register| registers(register)));
            let result = super::connect(&bus);
            assert!(
                matches!(result, Err(Error::InvalidValue(message)) if message.contains("master ids"))
            );
        });
    }

    #[test]
    fn enable_selects_mit_mode_and_repeats_until_the_motor_runs() {
        let (bus, device) = connect();
        thread::scope(|scope| {
            scope.spawn(|| {
                let request = device.read_frame().unwrap();
                assert_eq!(request.data(), [1, 0, WRITE, CONTROL_MODE, 1, 0, 0, 0]);
                // The reply to a read of the same register does not confirm the write.
                receive_from(&device, 0x11, 0x0100_330A_0000_0000);
                device.write_frame(&frame(0x11, request.data())).unwrap();
                let command = device.read_frame().unwrap();
                assert_eq!(command.data(), 0x8000_8000_0000_0800u64.to_be_bytes());
                for feedback in [0x0180_0080_0800_2020, 0x1180_0080_0800_2020] {
                    let enable = device.read_frame().unwrap();
                    assert_eq!(enable.raw_id(), 1);
                    assert_eq!(enable.data(), 0xFFFF_FFFF_FFFF_FFFCu64.to_be_bytes());
                    receive_from(&device, 0x11, feedback);
                }
            });
            bus.enable("a").unwrap();
        });
        assert!(testing::sent(&device).is_empty());
    }

    #[test]
    fn enable_reports_the_fault_and_disable_accepts_it() {
        let (bus, device) = connect();
        thread::scope(|scope| {
            scope.spawn(|| {
                let write = device.read_frame().unwrap();
                device.write_frame(&frame(0x11, write.data())).unwrap();
                device.read_frame().unwrap();
                while let Ok(command) = device.read_frame() {
                    receive_from(&device, 0x11, 0x9180_0080_0800_2020);
                    if command.data()[7] == DISABLE {
                        break;
                    }
                }
            });
            let result = bus.enable("a");
            assert!(
                matches!(result, Err(Error::InvalidValue(message)) if message.contains("undervoltage"))
            );
            bus.disable("a").unwrap();
        });
    }

    #[test]
    fn register_write_checks_the_accepted_value() {
        let (bus, device) = connect();
        thread::scope(|scope| {
            scope.spawn(|| {
                device.read_frame().unwrap();
                receive_from(&device, 0x11, 0x0100_5509_0000_0000);
            });
            let joint = bus.joint("a").unwrap();
            let result = write_register(&bus, joint, 0x09, 2000u32.to_le_bytes());
            assert!(matches!(result, Err(Error::InvalidValue(_))));
        });
    }
}

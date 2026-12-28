use socketcan::{CanFrame, EmbeddedFrame, Frame};

use crate::core::{ActuatorError, ParameterValue, Result};

/// CAN ID of the frames that read and write registers. The payload names the motor.
pub const REGISTER_CAN_ID: u32 = 0x7FF;
pub const MIT_MODE: i64 = 1;
/// `ERR` nibble of a motor that runs. 0 means disabled, and the other values are faults.
pub const STATUS_ENABLED: u8 = 1;

/// The firmware fixes these ranges. The ranges of position, velocity and torque are registers.
pub const KP_MAX: f64 = 500.0;
pub const KD_MAX: f64 = 5.0;

pub mod command {
    pub const CLEAR_FAULT: u8 = 0xFB;
    pub const ENABLE: u8 = 0xFC;
    pub const DISABLE: u8 = 0xFD;
}

pub mod register_access {
    pub const READ: u8 = 0x33;
    pub const WRITE: u8 = 0x55;
}

pub mod register {
    pub const MASTER_ID: u8 = 0x07;
    pub const CAN_ID: u8 = 0x08;
    pub const CONTROL_MODE: u8 = 0x0A;
    pub const POSITION_RANGE: u8 = 0x15;
    pub const VELOCITY_RANGE: u8 = 0x16;
    pub const TORQUE_RANGE: u8 = 0x17;
    pub const CAN_BITRATE: u8 = 0x23;

    /// Registers that an open bus depends on.
    pub const FIXED_WHILE_CONNECTED: [u8; 6] = [
        MASTER_ID,
        CAN_ID,
        POSITION_RANGE,
        VELOCITY_RANGE,
        TORQUE_RANGE,
        CAN_BITRATE,
    ];
}

/// Ranges that the 16-bit and 12-bit fields of a frame map to. The motor and the host must agree on them.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct MitRanges {
    pub position: f64,
    pub velocity: f64,
    pub torque: f64,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Feedback {
    pub position: f64,
    pub velocity: f64,
    pub torque: f64,
    pub coil_temperature: f64,
    pub status: u8,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct RegisterReply {
    pub actuator_id: u8,
    pub access: u8,
    pub register: u8,
    pub data: [u8; 4],
}

fn is_integer_register(register: u8) -> bool {
    matches!(register, 0x07..=0x0A | 0x0D..=0x10 | 0x23..=0x25)
}

pub fn decode_register(register: u8, data: [u8; 4]) -> ParameterValue {
    if is_integer_register(register) {
        ParameterValue::Integer(i64::from(u32::from_le_bytes(data)))
    } else {
        ParameterValue::Float(f32::from_le_bytes(data))
    }
}

pub fn encode_register(register: u8, value: ParameterValue) -> Result<[u8; 4]> {
    match (is_integer_register(register), value) {
        (true, ParameterValue::Integer(value)) => u32::try_from(value)
            .map(u32::to_le_bytes)
            .map_err(|_| ActuatorError::Protocol(format!("value {value} does not fit in u32"))),
        (false, ParameterValue::Float(value)) => Ok(value.to_le_bytes()),
        _ => Err(ActuatorError::Protocol(format!(
            "Damiao register 0x{register:02X} received a value with the wrong type"
        ))),
    }
}

pub fn register_request(actuator_id: u8, access: u8, register: u8, data: [u8; 4]) -> [u8; 8] {
    [
        actuator_id,
        0,
        access,
        register,
        data[0],
        data[1],
        data[2],
        data[3],
    ]
}

/// Parses a register reply. A feedback frame can have the same bytes, so check the result against a request.
pub fn parse_register_reply(frame: &CanFrame) -> Option<RegisterReply> {
    if frame.is_extended() || frame.raw_id() == REGISTER_CAN_ID {
        return None;
    }
    let data: [u8; 8] = frame.data().try_into().ok()?;
    let [actuator_id, 0, access, register, value @ ..] = data else {
        return None;
    };
    Some(RegisterReply {
        actuator_id,
        access,
        register,
        data: value,
    })
}

pub fn special_command(command: u8) -> [u8; 8] {
    [0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, command]
}

pub fn encode_mit_command(
    ranges: MitRanges,
    position: f64,
    velocity: f64,
    kp: f64,
    kd: f64,
    torque: f64,
) -> [u8; 8] {
    let position = quantize(position, -ranges.position, ranges.position, 16);
    let velocity = quantize(velocity, -ranges.velocity, ranges.velocity, 12);
    let kp = quantize(kp, 0.0, KP_MAX, 12);
    let kd = quantize(kd, 0.0, KD_MAX, 12);
    let torque = quantize(torque, -ranges.torque, ranges.torque, 12);
    [
        (position >> 8) as u8,
        position as u8,
        (velocity >> 4) as u8,
        ((velocity & 0xF) << 4 | kp >> 8) as u8,
        kp as u8,
        (kd >> 4) as u8,
        ((kd & 0xF) << 4 | torque >> 8) as u8,
        torque as u8,
    ]
}

/// Returns the low four bits of the motor ID that a feedback frame carries.
pub fn feedback_id(data: &[u8; 8]) -> u8 {
    data[0] & 0xF
}

pub fn decode_feedback(ranges: MitRanges, data: &[u8; 8]) -> Feedback {
    let position = u16::from_be_bytes([data[1], data[2]]);
    let velocity = u16::from(data[3]) << 4 | u16::from(data[4]) >> 4;
    let torque = u16::from(data[4] & 0xF) << 8 | u16::from(data[5]);
    Feedback {
        position: dequantize(position, ranges.position, 16),
        velocity: dequantize(velocity, ranges.velocity, 12),
        torque: dequantize(torque, ranges.torque, 12),
        coil_temperature: f64::from(data[7]),
        status: data[0] >> 4,
    }
}

pub fn fault_name(status: u8) -> Option<&'static str> {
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

fn quantize(value: f64, min: f64, max: f64, bits: u32) -> u16 {
    let steps = f64::from((1u32 << bits) - 1);
    ((value.clamp(min, max) - min) / (max - min) * steps).round() as u16
}

fn dequantize(value: u16, max: f64, bits: u32) -> f64 {
    let steps = f64::from((1u32 << bits) - 1);
    (f64::from(value) / steps * 2.0 - 1.0) * max
}

#[cfg(test)]
mod tests {
    use super::*;

    const RANGES: MitRanges = MitRanges {
        position: 12.5,
        velocity: 10.0,
        torque: 28.0,
    };

    /// Each field has its own nibbles, so swapped gains or a shifted field change the bytes.
    #[test]
    fn mit_command_packs_each_field_in_its_place() {
        assert_eq!(
            encode_mit_command(RANGES, 12.5, -10.0, 0.0, 0.0, -28.0),
            [0xFF, 0xFF, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]
        );
        assert_eq!(
            encode_mit_command(RANGES, -12.5, 10.0, 0.0, 0.0, -28.0),
            [0x00, 0x00, 0xFF, 0xF0, 0x00, 0x00, 0x00, 0x00]
        );
        assert_eq!(
            encode_mit_command(RANGES, -12.5, -10.0, KP_MAX, 0.0, -28.0),
            [0x00, 0x00, 0x00, 0x0F, 0xFF, 0x00, 0x00, 0x00]
        );
        assert_eq!(
            encode_mit_command(RANGES, -12.5, -10.0, 0.0, KD_MAX, -28.0),
            [0x00, 0x00, 0x00, 0x00, 0x00, 0xFF, 0xF0, 0x00]
        );
        assert_eq!(
            encode_mit_command(RANGES, -12.5, -10.0, 0.0, 0.0, 28.0),
            [0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x0F, 0xFF]
        );
    }

    #[test]
    fn mit_command_clamps_to_the_ranges() {
        assert_eq!(
            encode_mit_command(RANGES, 99.0, 99.0, 9999.0, 99.0, 99.0),
            [0xFF; 8]
        );
    }

    #[test]
    fn feedback_decodes_position_velocity_torque_and_status() {
        let feedback = decode_feedback(RANGES, &[0x11, 0xFF, 0xFF, 0x00, 0x0F, 0xFF, 40, 35]);
        assert_eq!(feedback.position, 12.5);
        assert_eq!(feedback.velocity, -10.0);
        assert_eq!(feedback.torque, 28.0);
        assert_eq!(feedback.coil_temperature, 35.0);
        assert_eq!(feedback.status, STATUS_ENABLED);
    }

    #[test]
    fn registers_keep_their_type() {
        let bytes = encode_register(register::CONTROL_MODE, ParameterValue::Integer(1)).unwrap();
        assert_eq!(bytes, [1, 0, 0, 0]);
        assert!(encode_register(register::TORQUE_RANGE, ParameterValue::Integer(1)).is_err());
        assert_eq!(
            decode_register(register::TORQUE_RANGE, 28.0f32.to_le_bytes()),
            ParameterValue::Float(28.0)
        );
    }

    #[test]
    fn register_requests_are_not_replies() {
        let data = register_request(1, register_access::READ, register::MASTER_ID, [0; 4]);
        let request = CanFrame::from_raw_id(REGISTER_CAN_ID, &data).unwrap();
        assert_eq!(parse_register_reply(&request), None);
        let reply = CanFrame::from_raw_id(0, &data).unwrap();
        assert_eq!(parse_register_reply(&reply).unwrap().actuator_id, 1);
    }
}

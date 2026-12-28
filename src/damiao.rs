use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc::{SyncSender, sync_channel};
use std::sync::{Arc, Mutex, RwLock};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use socketcan::{CanFrame, CanSocket, EmbeddedFrame, Frame, Socket};

use crate::core::{
    Actuator, ActuatorError, ActuatorState, CachedActuatorState, Calibration, ParameterValue,
    Result, build_frame, is_timeout_error, open_socket_pair, validate_unique_ids,
};
use crate::protocol::damiao::{self, MitRanges, register, register_access};

const RX_TIMEOUT: Duration = Duration::from_millis(20);
const COMMAND_TIMEOUT: Duration = Duration::from_millis(100);
const RETRY_INTERVAL: Duration = Duration::from_millis(20);

struct PendingRegister {
    actuator_id: u8,
    access: u8,
    register: u8,
    tx: SyncSender<ParameterValue>,
}

/// How to read the feedback of one motor.
struct Route {
    actuator: String,
    ranges: MitRanges,
    calibration: Calibration,
}

struct SharedState {
    running: AtomicBool,
    frames_sent: AtomicU64,
    frames_received: AtomicU64,
    /// Keyed by the frame ID, which is the master ID of the motor, and the low four bits of the motor ID.
    routes: RwLock<HashMap<(u32, u8), Route>>,
    states: RwLock<HashMap<String, CachedActuatorState>>,
    pending_register: Mutex<Option<PendingRegister>>,
    pending_status: Mutex<Option<(String, SyncSender<u8>)>>,
}

pub struct DamiaoBus {
    channel: String,
    bitrate: u32,
    actuators: HashMap<String, Actuator>,
    calibrations: HashMap<String, Calibration>,
    ranges: HashMap<String, MitRanges>,
    shared: Arc<SharedState>,
    tx_socket: Option<CanSocket>,
    rx_thread: Option<JoinHandle<()>>,
}

impl DamiaoBus {
    pub fn new(channel: impl Into<String>, actuators: HashMap<String, Actuator>) -> Result<Self> {
        validate_unique_ids(&actuators)?;
        let states = actuators
            .keys()
            .cloned()
            .map(|name| (name, CachedActuatorState::default()))
            .collect();

        Ok(Self {
            channel: channel.into(),
            bitrate: 1_000_000,
            actuators,
            calibrations: HashMap::new(),
            ranges: HashMap::new(),
            shared: Arc::new(SharedState {
                running: AtomicBool::new(false),
                frames_sent: AtomicU64::new(0),
                frames_received: AtomicU64::new(0),
                routes: RwLock::new(HashMap::new()),
                states: RwLock::new(states),
                pending_register: Mutex::new(None),
                pending_status: Mutex::new(None),
            }),
            tx_socket: None,
            rx_thread: None,
        })
    }

    pub fn with_bitrate(mut self, bitrate: u32) -> Self {
        self.bitrate = bitrate;
        self
    }

    pub fn with_calibrations(mut self, calibrations: HashMap<String, Calibration>) -> Self {
        self.calibrations = calibrations;
        self
    }

    /// Opens the bus and reads the command ranges from every motor. Fails if a motor does not reply.
    pub fn connect(&mut self) -> Result<()> {
        if self.tx_socket.is_some() {
            return Err(ActuatorError::AlreadyConnected(self.channel.clone()));
        }

        let (tx_socket, rx_socket) = open_socket_pair(&self.channel, RX_TIMEOUT)?;
        let shared = Arc::clone(&self.shared);
        self.shared.running.store(true, Ordering::Relaxed);
        self.rx_thread = Some(thread::spawn(move || receiver_loop(rx_socket, shared)));
        self.tx_socket = Some(tx_socket);

        let result = self.load_routes();
        if result.is_err() {
            self.disconnect(false)?;
        }
        result
    }

    fn load_routes(&mut self) -> Result<()> {
        for (name, actuator) in &self.actuators {
            let master_id = self
                .read(name, register::MASTER_ID)?
                .as_i64()
                .expect("the master ID is an integer register");
            let read_range = |register| -> Result<f64> {
                let range = self
                    .read(name, register)?
                    .as_f32()
                    .expect("the ranges are float registers");
                if !range.is_finite() || range <= 0.0 {
                    return Err(ActuatorError::Protocol(format!(
                        "actuator {name:?} has the invalid range {range} in register 0x{register:02X}"
                    )));
                }
                Ok(f64::from(range))
            };
            let ranges = MitRanges {
                position: read_range(register::POSITION_RANGE)?,
                velocity: read_range(register::VELOCITY_RANGE)?,
                torque: read_range(register::TORQUE_RANGE)?,
            };
            let route = Route {
                actuator: name.clone(),
                ranges,
                calibration: self.calibrations.get(name).copied().unwrap_or_default(),
            };
            let key = (master_id as u32, actuator.id & 0xF);
            let duplicate = self
                .shared
                .routes
                .write()
                .expect("routes poisoned")
                .insert(key, route);
            if let Some(other) = duplicate {
                return Err(ActuatorError::Protocol(format!(
                    "the feedback of actuators {name:?} and {:?} looks the same, set different master IDs",
                    other.actuator
                )));
            }
            self.ranges.insert(name.clone(), ranges);
        }
        Ok(())
    }

    pub fn disconnect(&mut self, disable_torque: bool) -> Result<()> {
        if self.tx_socket.is_none() {
            return Err(ActuatorError::NotConnected(self.channel.clone()));
        }

        let mut first_error = None;
        if disable_torque {
            for name in self.actuators.keys() {
                if let Err(error) = self.disable(name) {
                    first_error.get_or_insert(error);
                }
            }
        }

        self.shared.running.store(false, Ordering::Relaxed);
        self.tx_socket.take();
        if let Some(handle) = self.rx_thread.take() {
            let _ = handle.join();
        }
        self.shared.routes.write().expect("routes poisoned").clear();
        self.ranges.clear();

        first_error.map_or(Ok(()), Err)
    }

    /// Selects MIT mode and enables the motor with zero gains and zero torque.
    pub fn enable(&self, actuator: &str) -> Result<()> {
        self.write(
            actuator,
            register::CONTROL_MODE,
            ParameterValue::Integer(damiao::MIT_MODE),
        )?;
        self.write_mit_control(actuator, 0.0, 0.0, 0.0, 0.0, 0.0)?;
        self.command_until(actuator, damiao::command::ENABLE, "enable", |status| {
            status == damiao::STATUS_ENABLED
        })
    }

    pub fn disable(&self, actuator: &str) -> Result<()> {
        self.command_until(actuator, damiao::command::DISABLE, "disable", |status| {
            status != damiao::STATUS_ENABLED
        })
    }

    /// Clears the fault. The motor stays disabled.
    pub fn clear_fault(&self, actuator: &str) -> Result<()> {
        self.command_until(
            actuator,
            damiao::command::CLEAR_FAULT,
            "clear fault",
            |status| damiao::fault_name(status).is_none(),
        )
    }

    /// Repeats a command until the motor reports the expected status.
    fn command_until(
        &self,
        actuator: &str,
        command: u8,
        description: &str,
        accepts: impl Fn(u8) -> bool,
    ) -> Result<()> {
        let actuator_id = self.require_actuator(actuator)?.id;
        let (status_tx, status_rx) = sync_channel(16);
        *self.shared.pending_status.lock().expect("pending poisoned") =
            Some((actuator.to_string(), status_tx));

        let deadline = Instant::now() + COMMAND_TIMEOUT;
        let mut last_status = None;
        let mut result = Ok(false);
        while matches!(result, Ok(false)) && Instant::now() < deadline {
            result = self
                .send_frame(u32::from(actuator_id), &damiao::special_command(command))
                .map(|()| {
                    let retry = Instant::now() + RETRY_INTERVAL;
                    while let Ok(status) =
                        status_rx.recv_timeout(retry.saturating_duration_since(Instant::now()))
                    {
                        last_status = Some(status);
                        if accepts(status) {
                            return true;
                        }
                    }
                    false
                });
        }
        self.shared
            .pending_status
            .lock()
            .expect("pending poisoned")
            .take();

        if result? {
            return Ok(());
        }
        match last_status.and_then(damiao::fault_name) {
            Some(fault) => Err(ActuatorError::Protocol(format!(
                "actuator {actuator:?} did not accept {description:?}: {fault}"
            ))),
            None => Err(ActuatorError::Timeout {
                description: format!("Damiao {description} of actuator {actuator:?}"),
                timeout: COMMAND_TIMEOUT,
            }),
        }
    }

    pub fn read(&self, actuator: &str, register: u8) -> Result<ParameterValue> {
        self.access_register(actuator, register_access::READ, register, [0; 4])
    }

    /// Changes a register until the next power cycle.
    pub fn write(&self, actuator: &str, register: u8, value: ParameterValue) -> Result<()> {
        if register::FIXED_WHILE_CONNECTED.contains(&register) {
            return Err(ActuatorError::Protocol(format!(
                "register 0x{register:02X} cannot change while the bus is connected, use the Damiao tool"
            )));
        }
        let data = damiao::encode_register(register, value)?;
        let accepted = self.access_register(actuator, register_access::WRITE, register, data)?;
        if accepted != damiao::decode_register(register, data) {
            return Err(ActuatorError::Protocol(format!(
                "actuator {actuator:?} set register 0x{register:02X} to {accepted:?} instead of {value:?}"
            )));
        }
        Ok(())
    }

    fn access_register(
        &self,
        actuator: &str,
        access: u8,
        register: u8,
        data: [u8; 4],
    ) -> Result<ParameterValue> {
        let actuator_id = self.require_actuator(actuator)?.id;
        let (reply_tx, reply_rx) = sync_channel(1);
        *self
            .shared
            .pending_register
            .lock()
            .expect("pending poisoned") = Some(PendingRegister {
            actuator_id,
            access,
            register,
            tx: reply_tx,
        });
        let request = damiao::register_request(actuator_id, access, register, data);
        let reply = self
            .send_frame(damiao::REGISTER_CAN_ID, &request)
            .map(|()| reply_rx.recv_timeout(COMMAND_TIMEOUT));
        self.shared
            .pending_register
            .lock()
            .expect("pending poisoned")
            .take();
        reply?.map_err(|_| ActuatorError::Timeout {
            description: format!("Damiao register 0x{register:02X} of actuator {actuator:?}"),
            timeout: COMMAND_TIMEOUT,
        })
    }

    /// Sends one MIT command. Values outside the ranges of the motor are clamped, and `kd` cannot exceed 5.
    pub fn write_mit_control(
        &self,
        actuator: &str,
        position: f64,
        kp: f64,
        kd: f64,
        velocity: f64,
        torque: f64,
    ) -> Result<()> {
        let actuator_id = self.require_actuator(actuator)?.id;
        let ranges = *self
            .ranges
            .get(actuator)
            .ok_or_else(|| ActuatorError::NotConnected(self.channel.clone()))?;
        if ![position, kp, kd, velocity, torque]
            .iter()
            .all(|value| value.is_finite())
        {
            return Err(ActuatorError::Protocol(format!(
                "the MIT command for actuator {actuator:?} must be finite"
            )));
        }
        let calibration = self.calibrations.get(actuator).copied().unwrap_or_default();
        let (position, velocity, torque) = calibration.apply_command(position, velocity, torque);
        self.send_frame(
            u32::from(actuator_id),
            &damiao::encode_mit_command(ranges, position, velocity, kp, kd, torque),
        )
    }

    pub fn read_state(&self, actuator: &str) -> Result<Option<ActuatorState>> {
        self.require_actuator(actuator)?;
        Ok(self
            .shared
            .states
            .read()
            .expect("states poisoned")
            .get(actuator)
            .and_then(CachedActuatorState::state))
    }

    pub fn bitrate(&self) -> u32 {
        self.bitrate
    }

    pub fn tx_counter(&self) -> u64 {
        self.shared.frames_sent.load(Ordering::Relaxed)
    }

    pub fn rx_counter(&self) -> u64 {
        self.shared.frames_received.load(Ordering::Relaxed)
    }

    /// Returns the master ID and the payload of the reply, or `None` if no motor has this ID.
    pub fn ping_by_id(
        channel: &str,
        device_id: u8,
        timeout: Duration,
    ) -> Result<Option<(u16, Vec<u8>)>> {
        let (tx_socket, rx_socket) = open_socket_pair(channel, timeout)?;
        let request = damiao::register_request(
            device_id,
            register_access::READ,
            register::MASTER_ID,
            [0; 4],
        );
        tx_socket.write_frame(&build_frame(damiao::REGISTER_CAN_ID, &request)?)?;

        let deadline = Instant::now() + timeout;
        while Instant::now() < deadline {
            match rx_socket.read_frame() {
                Ok(frame) => {
                    let matches = damiao::parse_register_reply(&frame).is_some_and(|reply| {
                        reply.actuator_id == device_id
                            && reply.access == register_access::READ
                            && reply.register == register::MASTER_ID
                    });
                    if matches {
                        return Ok(Some((frame.raw_id() as u16, frame.data().to_vec())));
                    }
                }
                Err(error) if is_timeout_error(&error) => {}
                Err(error) => return Err(error.into()),
            }
        }
        Ok(None)
    }

    fn send_frame(&self, can_id: u32, payload: &[u8]) -> Result<()> {
        let tx_socket = self
            .tx_socket
            .as_ref()
            .ok_or_else(|| ActuatorError::NotConnected(self.channel.clone()))?;
        tx_socket.write_frame(&build_frame(can_id, payload)?)?;
        self.shared.frames_sent.fetch_add(1, Ordering::Relaxed);
        Ok(())
    }

    fn require_actuator(&self, actuator: &str) -> Result<&Actuator> {
        self.actuators
            .get(actuator)
            .ok_or_else(|| ActuatorError::UnknownActuator(actuator.to_string()))
    }
}

impl Drop for DamiaoBus {
    fn drop(&mut self) {
        let _ = self.disconnect(false);
    }
}

fn receiver_loop(rx_socket: CanSocket, shared: Arc<SharedState>) {
    while shared.running.load(Ordering::Relaxed) {
        if let Ok(frame) = rx_socket.read_frame() {
            handle_frame(&shared, &frame);
            shared.frames_received.fetch_add(1, Ordering::Relaxed);
        }
    }
}

fn handle_frame(shared: &SharedState, frame: &CanFrame) {
    if let Some(reply) = damiao::parse_register_reply(frame) {
        let mut pending = shared.pending_register.lock().expect("pending poisoned");
        let matches = pending.as_ref().is_some_and(|pending| {
            (pending.actuator_id, pending.access, pending.register)
                == (reply.actuator_id, reply.access, reply.register)
        });
        if matches {
            let value = damiao::decode_register(reply.register, reply.data);
            let _ = pending.take().expect("pending checked").tx.send(value);
            return;
        }
    }

    if frame.is_extended() {
        return;
    }
    let Ok(data) = <&[u8; 8]>::try_from(frame.data()) else {
        return;
    };
    let routes = shared.routes.read().expect("routes poisoned");
    let Some(route) = routes.get(&(frame.raw_id(), damiao::feedback_id(data))) else {
        return;
    };
    let feedback = damiao::decode_feedback(route.ranges, data);
    let (position, velocity, torque) =
        route
            .calibration
            .apply_state(feedback.position, feedback.velocity, feedback.torque);
    if let Some(state) = shared
        .states
        .write()
        .expect("states poisoned")
        .get_mut(&route.actuator)
    {
        state.set_all(position, velocity, torque, feedback.coil_temperature);
        state.set_faults(
            damiao::fault_name(feedback.status)
                .map(str::to_string)
                .into_iter()
                .collect(),
        );
    }
    if let Some((actuator, status_tx)) = shared
        .pending_status
        .lock()
        .expect("pending poisoned")
        .as_ref()
    {
        if *actuator == route.actuator {
            let _ = status_tx.try_send(feedback.status);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn bus() -> DamiaoBus {
        let actuators = HashMap::from([("knee".to_string(), Actuator::new(1, "dm-j6248p"))]);
        let bus = DamiaoBus::new("can0", actuators).unwrap();
        bus.shared.routes.write().unwrap().insert(
            (0x11, 1),
            Route {
                actuator: "knee".to_string(),
                ranges: MitRanges {
                    position: 12.5,
                    velocity: 20.0,
                    torque: 120.0,
                },
                calibration: Calibration::new(-1.0, 0.0).unwrap(),
            },
        );
        bus
    }

    #[test]
    fn feedback_updates_only_the_motor_that_sent_it() {
        let bus = bus();
        let data = [0xD1, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 40, 35];
        handle_frame(&bus.shared, &CanFrame::from_raw_id(0x12, &data).unwrap());
        assert_eq!(bus.read_state("knee").unwrap(), None);

        handle_frame(&bus.shared, &CanFrame::from_raw_id(0x11, &data).unwrap());
        let state = bus.read_state("knee").unwrap().unwrap();
        assert_eq!(
            (state.position, state.velocity, state.torque),
            (-12.5, -20.0, -120.0)
        );
        assert_eq!(state.temperature, 35.0);
        assert_eq!(state.faults, ["communication lost"]);
    }

    #[test]
    fn register_reply_does_not_change_the_state() {
        let bus = bus();
        let (tx, rx) = sync_channel(1);
        *bus.shared.pending_register.lock().unwrap() = Some(PendingRegister {
            actuator_id: 1,
            access: register_access::READ,
            register: register::TORQUE_RANGE,
            tx,
        });
        let [a, b, c, d] = 120.0f32.to_le_bytes();
        let data = [
            1,
            0,
            register_access::READ,
            register::TORQUE_RANGE,
            a,
            b,
            c,
            d,
        ];
        handle_frame(&bus.shared, &CanFrame::from_raw_id(0x11, &data).unwrap());
        assert_eq!(rx.try_recv().unwrap(), ParameterValue::Float(120.0));
        assert_eq!(bus.read_state("knee").unwrap(), None);
    }
}

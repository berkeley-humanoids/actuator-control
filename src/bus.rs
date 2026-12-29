use std::collections::HashMap;
use std::io;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering::Relaxed};
use std::sync::mpsc::{SyncSender, sync_channel};
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use pyo3::exceptions::{PyKeyError, PyRuntimeError, PyTimeoutError, PyValueError};
use pyo3::prelude::*;
use socketcan::{CanFrame, CanSocket, Frame, Socket, SocketOptions};

use crate::{damiao, erob, robstride, sito};

const RECEIVE_TIMEOUT: Duration = Duration::from_millis(20);
pub(crate) const REPLY_TIMEOUT: Duration = Duration::from_millis(100);

pub type Calibration = HashMap<String, HashMap<String, f64>>;

pub type Result<T> = std::result::Result<T, Error>;

#[derive(Debug)]
pub enum Error {
    UnknownActuator(String),
    InvalidValue(String),
    Timeout(String),
    Connection(String),
    Io(io::Error),
}

impl From<io::Error> for Error {
    fn from(error: io::Error) -> Self {
        Self::Io(error)
    }
}

impl From<Error> for PyErr {
    fn from(error: Error) -> Self {
        match error {
            Error::UnknownActuator(name) => PyKeyError::new_err(name),
            Error::InvalidValue(message) => PyValueError::new_err(message),
            Error::Timeout(message) => PyTimeoutError::new_err(message),
            Error::Connection(message) => PyRuntimeError::new_err(message),
            Error::Io(error) => error.into(),
        }
    }
}

#[pyclass(frozen, eq, hash, get_all, module = "actuator_control._rust")]
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct Actuator {
    pub id: u8,
    pub model: String,
}

#[pymethods]
impl Actuator {
    #[new]
    pub fn new(id: u8, model: String) -> Self {
        Self { id, model }
    }

    fn __repr__(&self) -> String {
        format!("Actuator(id={}, model='{}')", self.id, self.model)
    }
}

#[pyclass(frozen, eq, get_all, module = "actuator_control._rust")]
#[derive(Clone, Debug, Default, PartialEq)]
pub struct ActuatorState {
    pub position: f64,
    pub velocity: f64,
    pub torque: f64,
    pub temperature: f64,
    pub faults: Vec<String>,
}

#[pymethods]
impl ActuatorState {
    fn __repr__(&self) -> String {
        format!(
            "ActuatorState(position={:?}, velocity={:?}, torque={:?}, temperature={:?}, faults={:?})",
            self.position, self.velocity, self.torque, self.temperature, self.faults
        )
    }
}

struct Pending {
    parameter: Option<u16>,
    sender: SyncSender<Result<Vec<u8>>>,
}

pub(crate) struct Joint {
    pub name: String,
    pub id: u8,
    pub model: String,
    pub direction: f64,
    pub homing_offset: f64,
    pub gains: Mutex<Option<(f64, f64)>>,
    /// Last sign of an eRob reply that may still answer an earlier request.
    pub stale: Mutex<Option<Instant>>,
    /// Damiao registers that `connect` reads.
    pub settings: Mutex<Option<damiao::Settings>>,
    state: Mutex<Option<ActuatorState>>,
    pending: Mutex<Option<Pending>>,
}

impl Joint {
    pub fn to_motor(&self, position: f64) -> f64 {
        position * self.direction + self.homing_offset
    }

    pub fn to_joint(&self, position: f64) -> f64 {
        (position - self.homing_offset) * self.direction
    }

    pub fn update(&self, apply: impl FnOnce(&mut ActuatorState)) {
        apply(
            self.state
                .lock()
                .unwrap()
                .get_or_insert_with(ActuatorState::default),
        );
    }

    /// Completes the in-flight request if it waits for a reply about `parameter`.
    /// Returns whether it did.
    pub fn reply(&self, parameter: Option<u16>, reply: Result<Vec<u8>>) -> bool {
        let mut pending = self.pending.lock().unwrap();
        let matches = pending
            .as_ref()
            .is_some_and(|request| request.parameter == parameter);
        if matches {
            let _ = pending.take().unwrap().sender.send(reply);
        }
        matches
    }
}

pub(crate) struct Shared {
    pub joints: Vec<Joint>,
    running: AtomicBool,
    sent: AtomicU64,
    received: AtomicU64,
}

impl Shared {
    pub fn joint(&self, id: u8) -> Option<&Joint> {
        self.joints.iter().find(|joint| joint.id == id)
    }
}

#[derive(Clone, Copy)]
pub(crate) enum Protocol {
    Damiao,
    ERob,
    Robstride,
    Sito { feedback_interval_ms: u8 },
}

#[pyclass(subclass, module = "actuator_control._rust")]
pub struct Bus {
    #[pyo3(get)]
    channel: String,
    protocol: Protocol,
    shared: Arc<Shared>,
    link: Option<(CanSocket, JoinHandle<()>)>,
}

impl Bus {
    pub(crate) fn new(
        channel: String,
        protocol: Protocol,
        actuators: HashMap<String, Actuator>,
        calibration: Option<Calibration>,
    ) -> Result<Self> {
        let mut calibration = calibration.unwrap_or_default();
        let mut joints: Vec<Joint> = Vec::new();
        for (name, Actuator { id, model }) in actuators {
            if joints.iter().any(|joint| joint.id == id) {
                return Err(Error::InvalidValue(format!(
                    "actuator id {id} is used more than once"
                )));
            }
            let values = calibration.remove(&name).unwrap_or_default();
            let direction = values.get("direction").copied().unwrap_or(1.0);
            if direction.abs() != 1.0 {
                return Err(Error::InvalidValue(format!(
                    "calibration direction of {name:?} must be 1 or -1, got {direction}"
                )));
            }
            let homing_offset = values.get("homing_offset").copied().unwrap_or(0.0);
            if !homing_offset.is_finite() {
                return Err(Error::InvalidValue(format!(
                    "calibration homing_offset of {name:?} must be finite, got {homing_offset}"
                )));
            }
            joints.push(Joint {
                name,
                id,
                model,
                direction,
                homing_offset,
                gains: Mutex::default(),
                stale: Mutex::default(),
                settings: Mutex::default(),
                state: Mutex::default(),
                pending: Mutex::default(),
            });
        }
        if let Some(name) = calibration.into_keys().next() {
            return Err(Error::UnknownActuator(name));
        }
        joints.sort_by_key(|joint| joint.id);

        Ok(Self {
            channel,
            protocol,
            shared: Arc::new(Shared {
                joints,
                running: AtomicBool::new(false),
                sent: AtomicU64::new(0),
                received: AtomicU64::new(0),
            }),
            link: None,
        })
    }

    pub(crate) fn joints(&self) -> &[Joint] {
        &self.shared.joints
    }

    pub(crate) fn joint(&self, name: &str) -> Result<&Joint> {
        self.joints()
            .iter()
            .find(|joint| joint.name == name)
            .ok_or_else(|| Error::UnknownActuator(name.to_string()))
    }

    pub(crate) fn send(&self, raw_id: u32, data: &[u8]) -> Result<()> {
        let (socket, _) = self
            .link
            .as_ref()
            .ok_or_else(|| Error::Connection(format!("bus {:?} is not connected", self.channel)))?;
        socket.write_frame(&frame(raw_id, data))?;
        self.shared.sent.fetch_add(1, Relaxed);
        Ok(())
    }

    /// Sends a frame and blocks until the receiver passes `joint` a reply about `parameter`.
    pub(crate) fn request(
        &self,
        joint: &Joint,
        parameter: Option<u16>,
        raw_id: u32,
        data: &[u8],
    ) -> Result<Vec<u8>> {
        let (sender, receiver) = sync_channel(1);
        *joint.pending.lock().unwrap() = Some(Pending { parameter, sender });
        let reply = self.send(raw_id, data).and_then(|()| {
            receiver.recv_timeout(REPLY_TIMEOUT).unwrap_or_else(|_| {
                Err(Error::Timeout(format!(
                    "no reply from actuator {:?} within {REPLY_TIMEOUT:?}",
                    joint.name
                )))
            })
        });
        joint.pending.lock().unwrap().take();
        reply
    }

    fn attach(&mut self, tx: CanSocket, rx: CanSocket) {
        let shared = Arc::clone(&self.shared);
        let protocol = self.protocol;
        shared.running.store(true, Relaxed);
        let receiver = thread::spawn(move || {
            while shared.running.load(Relaxed) {
                let Ok(frame) = rx.read_frame() else {
                    continue;
                };
                shared.received.fetch_add(1, Relaxed);
                match protocol {
                    Protocol::Damiao => damiao::receive(&shared, &frame),
                    Protocol::ERob => erob::receive(&shared, &frame),
                    Protocol::Robstride => robstride::receive(&shared, &frame),
                    Protocol::Sito { .. } => sito::receive(&shared, &frame),
                }
            }
        });
        self.link = Some((tx, receiver));
    }

    fn close(&mut self) {
        if let Some((_, receiver)) = self.link.take() {
            self.shared.running.store(false, Relaxed);
            let _ = receiver.join();
        }
    }
}

#[pymethods]
impl Bus {
    pub fn connect(&mut self) -> Result<()> {
        if self.link.is_some() {
            return Err(Error::Connection(format!(
                "bus {:?} is already connected",
                self.channel
            )));
        }
        let (tx, rx) = open(&self.channel)?;
        self.attach(tx, rx);
        if let Protocol::Damiao = self.protocol
            && let Err(error) = damiao::connect(self)
        {
            self.close();
            return Err(error);
        }
        Ok(())
    }

    #[pyo3(signature = (disable_torque = true))]
    pub fn disconnect(&mut self, disable_torque: bool) -> Result<()> {
        if self.link.is_none() {
            return Err(Error::Connection(format!(
                "bus {:?} is not connected",
                self.channel
            )));
        }
        let mut result = Ok(());
        if disable_torque {
            for joint in &self.shared.joints {
                result = result.and(self.disable(&joint.name));
            }
        }
        self.close();
        result
    }

    pub fn enable(&self, actuator: &str) -> Result<()> {
        let joint = self.joint(actuator)?;
        match self.protocol {
            Protocol::Damiao => damiao::enable(self, joint),
            Protocol::ERob => erob::enable(self, joint),
            Protocol::Robstride => robstride::enable(self, joint),
            Protocol::Sito {
                feedback_interval_ms,
            } => sito::enable(self, joint, feedback_interval_ms),
        }
    }

    pub fn disable(&self, actuator: &str) -> Result<()> {
        let joint = self.joint(actuator)?;
        match self.protocol {
            Protocol::Damiao => damiao::disable(self, joint),
            Protocol::ERob => erob::disable(self, joint),
            Protocol::Robstride => robstride::disable(self, joint),
            Protocol::Sito { .. } => sito::disable(self, joint),
        }
    }

    #[pyo3(signature = (actuator, position, kp, kd, velocity = 0.0, torque = 0.0))]
    pub fn write_mit_control(
        &self,
        actuator: &str,
        position: f64,
        kp: f64,
        kd: f64,
        velocity: f64,
        torque: f64,
    ) -> Result<()> {
        let joint = self.joint(actuator)?;
        let command = [position, kp, kd, velocity, torque];
        if !command.iter().all(|value| value.is_finite()) {
            return Err(Error::InvalidValue(format!(
                "MIT command of {actuator:?} must be finite, got {command:?}"
            )));
        }
        match self.protocol {
            Protocol::Damiao => {
                damiao::write_mit_control(self, joint, position, kp, kd, velocity, torque)
            }
            Protocol::ERob => erob::write_mit_control(self, joint, position, kp, kd),
            Protocol::Robstride => {
                robstride::write_mit_control(self, joint, position, kp, kd, velocity, torque)
            }
            Protocol::Sito { .. } => {
                sito::write_mit_control(self, joint, position, kp, kd, velocity, torque)
            }
        }
    }

    pub fn get_state(&self, actuator: &str) -> Result<Option<ActuatorState>> {
        Ok(self.joint(actuator)?.state.lock().unwrap().clone())
    }

    #[getter]
    pub fn is_connected(&self) -> bool {
        self.link.is_some()
    }

    #[getter]
    pub fn tx_counter(&self) -> u64 {
        self.shared.sent.load(Relaxed)
    }

    #[getter]
    pub fn rx_counter(&self) -> u64 {
        self.shared.received.load(Relaxed)
    }
}

impl Drop for Bus {
    fn drop(&mut self) {
        self.close();
    }
}

/// Opens a transmit socket without loopback and a receive socket that wakes up every 20 ms.
pub(crate) fn open(channel: &str) -> io::Result<(CanSocket, CanSocket)> {
    let tx = CanSocket::open(channel)?;
    tx.set_loopback(false)?;
    let rx = CanSocket::open(channel)?;
    rx.set_read_timeout(RECEIVE_TIMEOUT)?;
    Ok((tx, rx))
}

pub(crate) fn frame(raw_id: u32, data: &[u8]) -> CanFrame {
    CanFrame::from_raw_id(raw_id, data).expect("protocol frames have valid ids and at most 8 bytes")
}

pub(crate) fn checked_round<T: TryFrom<i64>>(value: f64, description: &str) -> Result<T> {
    value
        .is_finite()
        .then(|| T::try_from(value.round() as i64).ok())
        .flatten()
        .ok_or_else(|| Error::InvalidValue(format!("{description} is out of range: {value}")))
}

#[cfg(test)]
pub(crate) mod testing {
    use std::os::fd::OwnedFd;
    use std::os::unix::net::UnixDatagram;

    use socketcan::EmbeddedFrame;

    use super::*;

    /// Connects a bus to a socket pair whose other end plays the actuators.
    pub fn connect(
        protocol: Protocol,
        actuators: &[(&str, u8, &str)],
        calibration: &[(&str, f64, f64)],
    ) -> (Bus, CanSocket) {
        let actuators = actuators
            .iter()
            .map(|&(name, id, model)| (name.to_string(), Actuator::new(id, model.to_string())))
            .collect();
        let calibration = calibration
            .iter()
            .map(|&(name, direction, homing_offset)| {
                let values = [("direction", direction), ("homing_offset", homing_offset)];
                (
                    name.to_string(),
                    values.map(|(key, value)| (key.to_string(), value)).into(),
                )
            })
            .collect();
        let mut bus = Bus::new("test".to_string(), protocol, actuators, Some(calibration)).unwrap();

        let (bus_end, device) = UnixDatagram::pair().unwrap();
        let rx = bus_end.try_clone().unwrap();
        rx.set_read_timeout(Some(RECEIVE_TIMEOUT)).unwrap();
        device
            .set_read_timeout(Some(Duration::from_secs(1)))
            .unwrap();
        bus.attach(OwnedFd::from(bus_end).into(), OwnedFd::from(rx).into());
        (bus, OwnedFd::from(device).into())
    }

    /// Reads the bus's frames as `(id, data)` until it stops sending.
    pub fn sent(device: &CanSocket) -> Vec<(u32, Vec<u8>)> {
        device.set_read_timeout(Duration::from_millis(50)).unwrap();
        std::iter::from_fn(|| device.read_frame().ok())
            .map(|frame| (frame.raw_id(), frame.data().to_vec()))
            .collect()
    }

    pub fn state(bus: &Bus, actuator: &str) -> [f64; 4] {
        thread::sleep(Duration::from_millis(30));
        let state = bus.get_state(actuator).unwrap().unwrap();
        [
            state.position,
            state.velocity,
            state.torque,
            state.temperature,
        ]
        .map(|value| (value * 1e6).round() / 1e6)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn actuators(entries: &[(&str, u8)]) -> HashMap<String, Actuator> {
        entries
            .iter()
            .map(|&(name, id)| (name.to_string(), Actuator::new(id, "rs-00".to_string())))
            .collect()
    }

    #[test]
    fn rejects_invalid_configuration() {
        let duplicate = Bus::new(
            "can0".into(),
            Protocol::ERob,
            actuators(&[("a", 1), ("b", 1)]),
            None,
        );
        assert!(matches!(duplicate, Err(Error::InvalidValue(_))));

        let direction = HashMap::from([("direction".to_string(), 0.5)]);
        let calibration = HashMap::from([("a".to_string(), direction)]);
        let invalid = Bus::new(
            "can0".into(),
            Protocol::ERob,
            actuators(&[("a", 1)]),
            Some(calibration),
        );
        assert!(matches!(invalid, Err(Error::InvalidValue(_))));

        let homing_offset = HashMap::from([("homing_offset".to_string(), f64::NAN)]);
        let calibration = HashMap::from([("a".to_string(), homing_offset)]);
        let not_finite = Bus::new(
            "can0".into(),
            Protocol::ERob,
            actuators(&[("a", 1)]),
            Some(calibration),
        );
        assert!(matches!(not_finite, Err(Error::InvalidValue(_))));

        let calibration = HashMap::from([("b".to_string(), HashMap::new())]);
        let unknown = Bus::new(
            "can0".into(),
            Protocol::ERob,
            actuators(&[("a", 1)]),
            Some(calibration),
        );
        assert!(matches!(unknown, Err(Error::UnknownActuator(name)) if name == "b"));
    }

    #[test]
    fn commands_need_a_connection() {
        let bus = Bus::new(
            "can0".into(),
            Protocol::Robstride,
            actuators(&[("a", 1)]),
            None,
        )
        .unwrap();
        assert!(matches!(bus.enable("a"), Err(Error::Connection(_))));
        assert!(matches!(bus.enable("b"), Err(Error::UnknownActuator(_))));
        assert_eq!(bus.get_state("a").unwrap(), None);
    }

    #[test]
    fn mit_command_that_is_not_finite_sends_nothing() {
        for protocol in [
            Protocol::Damiao,
            Protocol::ERob,
            Protocol::Robstride,
            Protocol::Sito {
                feedback_interval_ms: 10,
            },
        ] {
            let (bus, device) = testing::connect(protocol, &[("a", 1, "")], &[]);
            for value in [f64::NAN, f64::INFINITY] {
                for field in 0..5 {
                    let mut command = [0.0; 5];
                    command[field] = value;
                    let [position, kp, kd, velocity, torque] = command;
                    assert!(matches!(
                        bus.write_mit_control("a", position, kp, kd, velocity, torque),
                        Err(Error::InvalidValue(message)) if message.contains("must be finite")
                    ));
                }
            }
            assert!(testing::sent(&device).is_empty());
        }
    }

    #[test]
    fn checked_round_rejects_values_out_of_range() {
        assert_eq!(checked_round::<i16>(-1.6, "value").unwrap(), -2);
        assert!(checked_round::<i16>(32_768.0, "value").is_err());
        assert!(checked_round::<i32>(f64::NAN, "value").is_err());
    }
}

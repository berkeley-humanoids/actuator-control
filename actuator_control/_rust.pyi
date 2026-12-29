from typing import final

__all__ = ["Actuator", "ActuatorState", "Bus", "DamiaoBus", "ERobBus", "RobstrideBus", "SitoBus"]

_Calibration = dict[str, dict[str, float]]

@final
class Actuator:
    id: int
    model: str
    def __new__(cls, id: int, model: str) -> Actuator: ...

@final
class ActuatorState:
    position: float
    velocity: float
    torque: float
    temperature: float
    faults: list[str]

class Bus:
    channel: str
    is_connected: bool
    tx_counter: int
    rx_counter: int
    def connect(self) -> None: ...
    def disconnect(self, disable_torque: bool = True) -> None: ...
    def enable(self, actuator: str) -> None: ...
    def disable(self, actuator: str) -> None: ...
    def write_mit_control(
        self,
        actuator: str,
        position: float,
        kp: float,
        kd: float,
        velocity: float = 0.0,
        torque: float = 0.0,
    ) -> None: ...
    def get_state(self, actuator: str) -> ActuatorState | None: ...

@final
class DamiaoBus(Bus):
    def __new__(
        cls, channel: str, actuators: dict[str, Actuator], calibration: _Calibration | None = None
    ) -> DamiaoBus: ...
    def read(self, actuator: str, parameter: int) -> int | float: ...
    def write(self, actuator: str, parameter: int, value: float) -> None: ...
    def clear_fault(self, actuator: str) -> None: ...
    @staticmethod
    def ping(channel: str, device_id: int, timeout: float = 0.1) -> tuple[int, bytes] | None: ...

@final
class ERobBus(Bus):
    def __new__(
        cls, channel: str, actuators: dict[str, Actuator], calibration: _Calibration | None = None
    ) -> ERobBus: ...
    def read(self, actuator: str, parameter: int) -> int: ...
    def write(self, actuator: str, parameter: int, value: int) -> None: ...

@final
class RobstrideBus(Bus):
    def __new__(
        cls, channel: str, actuators: dict[str, Actuator], calibration: _Calibration | None = None
    ) -> RobstrideBus: ...
    def read(self, actuator: str, parameter: int) -> int | float: ...
    def write(self, actuator: str, parameter: int, value: float) -> None: ...
    def clear_fault(self, actuator: str) -> None: ...
    @staticmethod
    def ping(channel: str, device_id: int, timeout: float = 0.1) -> tuple[int, bytes] | None: ...

@final
class SitoBus(Bus):
    def __new__(
        cls,
        channel: str,
        actuators: dict[str, Actuator],
        calibration: _Calibration | None = None,
        control_frequency: float = 50.0,
    ) -> SitoBus: ...

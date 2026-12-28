"""Python-facing Damiao bus wrapper."""

from __future__ import annotations

from typing import Any

from .._rust import _DamiaoBus
from ..api import Actuator, BusBase, _serialize_actuators, _serialize_calibration
from .protocol import DAMIAO_PROTOCOL


class DamiaoBus(BusBase):
    """High-level Python wrapper for the Damiao CAN backend.

    `connect()` reads the position, velocity and torque ranges from each motor, so every configured motor
    must be on the bus. The motor limits `kd` to 5, and larger values are clamped. Changes made with
    `write()` last until the next power cycle.
    """

    protocol = DAMIAO_PROTOCOL

    def __init__(
        self,
        channel: str,
        actuators: dict[str, Actuator],
        calibration: dict[str, dict[str, Any]] | None = None,
        bitrate: int = 1_000_000,
    ) -> None:
        """Create a Damiao bus wrapper.

        Args:
            channel: CAN interface name, e.g. `can0`.
            actuators: Actuators keyed by logical actuator name.
            calibration: Optional per-actuator calibration overrides.
            bitrate: CAN bitrate in bits per second.
        """
        super().__init__(channel, actuators, calibration, bitrate)
        self._core = _DamiaoBus(
            channel=channel,
            actuators=_serialize_actuators(actuators),
            calibration=_serialize_calibration(calibration),
            bitrate=bitrate,
        )

    def read(self, actuator: str, parameter: int) -> int | float:
        """Read one Damiao parameter.

        Args:
            actuator: Actuator name.
            parameter: Damiao parameter ID.

        Returns:
            The decoded integer or floating-point parameter value.
        """
        return self._core.read(actuator, int(parameter))

    def write(self, actuator: str, parameter: int, value: int | float) -> None:
        """Write one Damiao parameter using its declared Python-side type.

        Args:
            actuator: Actuator name.
            parameter: Damiao parameter ID.
            value: Integer or floating-point value matching the parameter type.
        """
        parameter_id = int(parameter)
        data_type = self.protocol.parameter_data_types.get(parameter_id)
        if data_type is None:
            raise ValueError(f"Unknown {self.protocol.name} parameter id 0x{parameter_id:04X}")

        if data_type == "float":
            self._core.write_float(actuator, parameter_id, float(value))
        else:
            self._core.write_integer(actuator, parameter_id, int(value))

    def clear_fault(self, actuator: str) -> None:
        """Clear the fault of the specified actuator. The motor stays disabled."""
        self._core.clear_fault(actuator)

    @classmethod
    def ping_by_id(
        cls,
        channel: str,
        device_id: int,
        timeout: float = 0.1,
    ) -> tuple[int, bytes] | None:
        """Probe one Damiao device ID.

        Args:
            channel: CAN interface name.
            device_id: Device ID to probe.
            timeout: Receive timeout in seconds.

        Returns:
            `(master_id, payload)` when a device replies, otherwise `None`.
        """
        response = _DamiaoBus.ping_by_id(channel, int(device_id), float(timeout))
        if response is None:
            return None

        master_id, payload = response
        return int(master_id), bytes(payload)

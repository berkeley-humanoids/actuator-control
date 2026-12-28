"""Damiao protocol constants and metadata."""

from __future__ import annotations

from ..protocol import ActuatorProtocol


class DamiaoParameterType:
    """Damiao register constants used by `DamiaoBus.read` and `write`."""

    UNDERVOLTAGE_THRESHOLD = 0x00
    TORQUE_CONSTANT = 0x01
    OVERTEMPERATURE_THRESHOLD = 0x02
    OVERCURRENT_THRESHOLD = 0x03
    ACCELERATION = 0x04
    DECELERATION = 0x05
    MAX_VELOCITY = 0x06
    MASTER_ID = 0x07
    CAN_ID = 0x08
    CAN_TIMEOUT = 0x09
    CONTROL_MODE = 0x0A
    VISCOUS_DAMPING = 0x0B
    ROTOR_INERTIA = 0x0C
    HARDWARE_VERSION = 0x0D
    FIRMWARE_VERSION = 0x0E
    SERIAL_NUMBER = 0x0F
    POLE_PAIRS = 0x10
    PHASE_RESISTANCE = 0x11
    PHASE_INDUCTANCE = 0x12
    FLUX_LINKAGE = 0x13
    GEAR_RATIO = 0x14
    POSITION_RANGE = 0x15
    VELOCITY_RANGE = 0x16
    TORQUE_RANGE = 0x17
    CURRENT_BANDWIDTH = 0x18
    VELOCITY_KP = 0x19
    VELOCITY_KI = 0x1A
    POSITION_KP = 0x1B
    POSITION_KI = 0x1C
    OVERVOLTAGE_THRESHOLD = 0x1D
    GEAR_EFFICIENCY = 0x1E
    VELOCITY_DAMPING = 0x1F
    VELOCITY_FILTER_BANDWIDTH = 0x20
    CURRENT_GAIN = 0x21
    VELOCITY_GAIN = 0x22
    CAN_BITRATE = 0x23
    FIRMWARE_SUBVERSION = 0x24
    BOOTLOADER_VERSION = 0x25
    DIRECTION = 0x37
    MOTOR_ANGLE_OFFSET = 0x38
    MAX_CURRENT = 0x3B
    BUS_VOLTAGE = 0x3C
    BOARD_TEMPERATURE = 0x3D
    MOTOR_TEMPERATURE = 0x3E
    CURRENT_OFFSET_U = 0x3F
    CURRENT_OFFSET_V = 0x40
    CURRENT_OFFSET_W = 0x41
    MOTOR_POSITION = 0x50
    OUTPUT_POSITION = 0x51


_INTEGER_PARAMETERS = {
    DamiaoParameterType.MASTER_ID,
    DamiaoParameterType.CAN_ID,
    DamiaoParameterType.CAN_TIMEOUT,
    DamiaoParameterType.CONTROL_MODE,
    DamiaoParameterType.HARDWARE_VERSION,
    DamiaoParameterType.FIRMWARE_VERSION,
    DamiaoParameterType.SERIAL_NUMBER,
    DamiaoParameterType.POLE_PAIRS,
    DamiaoParameterType.CAN_BITRATE,
    DamiaoParameterType.FIRMWARE_SUBVERSION,
    DamiaoParameterType.BOOTLOADER_VERSION,
}

DAMIAO_PARAMETER_DATA_TYPES: dict[int, str] = {
    parameter: "int" if parameter in _INTEGER_PARAMETERS else "float"
    for name, parameter in vars(DamiaoParameterType).items()
    if name.isupper()
}

DAMIAO_PROTOCOL = ActuatorProtocol(
    name="damiao",
    parameter_data_types=DAMIAO_PARAMETER_DATA_TYPES,
)

__all__ = [
    "DAMIAO_PARAMETER_DATA_TYPES",
    "DAMIAO_PROTOCOL",
    "DamiaoParameterType",
]

"""What differs between the motor vendors: bus, settings and current-loop gains."""

import time
from dataclasses import asdict, dataclass

import numpy as np

from actuator_control import (
    Actuator,
    Bus,
    DamiaoBus,
    DamiaoParameter,
    RobstrideBus,
    RobstrideParameter,
)

NAME = "motor"
CAN_TIMEOUT = 2000  # 100 ms in counts of 50 us, old RobStride firmware ignores it


@dataclass(frozen=True)
class CurrentGains:
    kp: float  # V/A
    ki: float  # per loop period, the motor multiplies it by kp
    filter: float  # share of each new current sample


@dataclass(frozen=True)
class CurrentBandwidth:
    """The Damiao firmware computes the gains from this value and the winding it measured."""

    bandwidth: float  # Hz


@dataclass(frozen=True)
class Drive:
    bus: type[Bus]
    required: dict[str, int]  # settings that every test needs
    settings: dict[str, int]
    gains: type
    gain_parameters: dict[str, int]


ROBSTRIDE = Drive(
    bus=RobstrideBus,
    required={"can_timeout": CAN_TIMEOUT, "mode": 0},
    settings={
        "mode": RobstrideParameter.MODE,
        "torque_limit": RobstrideParameter.TORQUE_LIMIT,
        "current_limit": RobstrideParameter.CURRENT_LIMIT,
        "current_kp": RobstrideParameter.CURRENT_KP,
        "current_ki": RobstrideParameter.CURRENT_KI,
        "current_filter_gain": RobstrideParameter.CURRENT_FILTER_GAIN,
        "bus_voltage": RobstrideParameter.VBUS,
        "can_timeout": RobstrideParameter.CAN_TIMEOUT,
    },
    gains=CurrentGains,
    gain_parameters={
        "kp": RobstrideParameter.CURRENT_KP,
        "ki": RobstrideParameter.CURRENT_KI,
        "filter": RobstrideParameter.CURRENT_FILTER_GAIN,
    },
)

DAMIAO = Drive(
    bus=DamiaoBus,
    required={"can_timeout": CAN_TIMEOUT, "mode": 1},
    settings={
        "firmware": DamiaoParameter.FIRMWARE_VERSION,
        "mode": DamiaoParameter.CONTROL_MODE,
        "position_range": DamiaoParameter.POSITION_RANGE,
        "velocity_range": DamiaoParameter.VELOCITY_RANGE,
        "torque_range": DamiaoParameter.TORQUE_RANGE,
        "torque_constant": DamiaoParameter.TORQUE_CONSTANT,
        "gear_ratio": DamiaoParameter.GEAR_RATIO,
        "gear_efficiency": DamiaoParameter.GEAR_EFFICIENCY,
        "flux_linkage": DamiaoParameter.FLUX_LINKAGE,
        "resistance": DamiaoParameter.PHASE_RESISTANCE,
        "inductance": DamiaoParameter.PHASE_INDUCTANCE,
        "current_bandwidth": DamiaoParameter.CURRENT_BANDWIDTH,
        "current_limit": DamiaoParameter.OVERCURRENT_THRESHOLD,
        "max_current": DamiaoParameter.MAX_CURRENT,
        "bus_voltage": DamiaoParameter.BUS_VOLTAGE,
        "can_timeout": DamiaoParameter.CAN_TIMEOUT,
    },
    gains=CurrentBandwidth,
    gain_parameters={"bandwidth": DamiaoParameter.CURRENT_BANDWIDTH},
)


def drive_of(motor: str) -> Drive:
    return DAMIAO if motor.startswith("dm-") else ROBSTRIDE


def open_bus(channel: str, motor_id: int, motor: str) -> Bus:
    return drive_of(motor).bus(channel, {NAME: Actuator(id=motor_id, model=motor)})


def prepare(bus: Bus, drive: Drive) -> dict[str, float]:
    """Set what every test needs until the next power cycle, and return all settings."""
    bus.disable(NAME)
    for name, value in drive.required.items():
        if bus.read(NAME, drive.settings[name]) != value:
            bus.write(NAME, drive.settings[name], value)
    settings = {}
    for name, parameter in drive.settings.items():
        try:
            settings[name] = bus.read(NAME, parameter)
        except TimeoutError:
            settings[name] = float("nan")  # not in this firmware
    for name, value in drive.required.items():
        if settings[name] != value:
            raise RuntimeError(f"the motor must accept {name} {value}, but it holds {settings[name]}")
    return settings


def read_current_gains(bus: Bus, drive: Drive) -> CurrentGains | CurrentBandwidth:
    return drive.gains(**{name: bus.read(NAME, parameter) for name, parameter in drive.gain_parameters.items()})


def write_current_gains(bus: Bus, drive: Drive, gains: CurrentGains | CurrentBandwidth) -> None:
    """Change the gains until the next power cycle."""
    bus.disable(NAME)
    for name, parameter in drive.gain_parameters.items():
        bus.write(NAME, parameter, getattr(gains, name))
    time.sleep(0.05)
    accepted = read_current_gains(bus, drive)
    if not np.allclose(list(asdict(accepted).values()), list(asdict(gains).values()), rtol=1e-5):
        raise RuntimeError(f"the motor holds {accepted} instead of {gains}")

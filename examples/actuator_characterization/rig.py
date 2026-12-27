"""Load rig: motors, control settings and arm loads.

The motor axis is horizontal. Load names give the grams on the left and right arm tips.
"""

import math
from dataclasses import dataclass, replace

COMMAND_FREQUENCY = 200  # Hz
POLICY_FREQUENCY = 50  # Hz, position targets are held between policy steps
DAMPING_RATIO = 2.0  # as in the training code

GRAVITY = 9.81  # m/s^2
ARM_GYRATION_RADIUS = 0.0855  # m, about the motor axis, estimated from the arm shape and mass
TIP_RADIUS = 0.150  # m, motor axis to weight axis
WEIGHT_MASS = 0.200  # kg
WEIGHT_RADIUS = 0.019  # m
SCREW_MASS = 0.0049  # kg, one D-ring screw


@dataclass(frozen=True)
class Motor:
    kp: float  # N*m/rad, as on the robot
    kd: float  # N*m*s/rad, as on the robot
    torque_limit: float  # N*m
    armature: float  # kg*m^2, datasheet
    gain_armature: float  # kg*m^2, turns a natural frequency into kp and kd, as in the training code
    arm_mass: float  # kg, weigh each printed arm
    max_kp: float = 500.0  # N*m/rad, MIT command range
    max_kd: float = 5.0  # N*m*s/rad, MIT command range


MOTORS = {
    "rs-00": Motor(kp=7.9, kd=0.503, torque_limit=14.0, armature=0.001, gain_armature=0.002, arm_mass=0.0659),
    "rs-02": Motor(kp=16.6, kd=1.06, torque_limit=17.0, armature=0.0042, gain_armature=0.005, arm_mass=0.0753),
    "rs-05": Motor(kp=15.8, kd=0.503, torque_limit=5.5, armature=0.0007, gain_armature=0.001, arm_mass=0.0622),
    "rs-06": Motor(
        kp=31.6,
        kd=2.01,
        torque_limit=36.0,
        armature=0.012,
        gain_armature=0.008,
        arm_mass=0.0753,  # the RS02 arm
        max_kp=5000.0,
        max_kd=100.0,
    ),
}


def position_gains(motor: str, natural_frequency: float) -> tuple[float, float]:
    """Return kp and kd for a natural frequency in Hz, as the training code computes them."""
    omega = 2 * math.pi * natural_frequency
    inertia = MOTORS[motor].gain_armature
    return inertia * omega**2, 2 * DAMPING_RATIO * inertia * omega


@dataclass(frozen=True)
class Load:
    weights_left: int
    weights_right: int
    max_frequency: float  # Hz, keeps the excitation well below the arm resonance
    arm_mass: float = 1e-6  # MuJoCo needs a nonzero mass

    @property
    def tip_masses(self) -> list[float]:
        return [n * WEIGHT_MASS + (n > 0) * SCREW_MASS for n in (self.weights_left, self.weights_right)]

    @property
    def mass(self) -> float:
        return self.arm_mass + sum(self.tip_masses)

    @property
    def center_of_mass(self) -> float:
        """Distance from the motor axis towards the left tip, in meters."""
        left, right = self.tip_masses
        return (left - right) * TIP_RADIUS / self.mass

    @property
    def inertia(self) -> float:
        """Inertia about the motor axis, without the motor, in kg*m^2."""
        weights = (self.weights_left + self.weights_right) * WEIGHT_MASS
        return (
            self.arm_mass * ARM_GYRATION_RADIUS**2
            + sum(self.tip_masses) * TIP_RADIUS**2
            + weights * WEIGHT_RADIUS**2 / 2
        )


LOADS = {
    "none": Load(0, 0, 20.0),  # bare motor
    "0-0": Load(0, 0, 20.0),
    "200-0": Load(1, 0, 9.0),
    "400-0": Load(2, 0, 6.0),
    "200-200": Load(1, 1, 9.0),
    "400-200": Load(2, 1, 6.0),
}


def mounted_load(motor: str, name: str) -> Load:
    load = LOADS[name]
    return load if name == "none" else replace(load, arm_mass=MOTORS[motor].arm_mass)

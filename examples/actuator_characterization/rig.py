"""RS02 load rig: control settings and arm loads.

The motor axis is horizontal. Load names give the grams on the left and right arm tips.
"""

from dataclasses import dataclass

KP = 16.6  # N*m/rad
KD = 1.06  # N*m*s/rad
TORQUE_LIMIT = 17.0  # N*m

COMMAND_FREQUENCY = 200  # Hz
POLICY_FREQUENCY = 50  # Hz, position targets are held between policy steps

GRAVITY = 9.81  # m/s^2
ARM_MASS = 0.0753  # kg
ARM_GYRATION_RADIUS = 0.0855  # m, about the motor axis, estimated from the arm shape and mass
TIP_RADIUS = 0.150  # m, motor axis to weight axis
WEIGHT_MASS = 0.200  # kg
WEIGHT_RADIUS = 0.019  # m
SCREW_MASS = 0.0049  # kg, one D-ring screw


@dataclass(frozen=True)
class Load:
    weights_left: int
    weights_right: int
    max_frequency: float  # Hz, keeps the excitation well below the arm resonance
    arm_mass: float = ARM_MASS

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
    "none": Load(0, 0, 20.0, arm_mass=1e-6),  # bare motor, MuJoCo needs a nonzero mass
    "0-0": Load(0, 0, 20.0),
    "200-0": Load(1, 0, 9.0),
    "400-0": Load(2, 0, 6.0),
    "200-200": Load(1, 1, 9.0),
    "400-200": Load(2, 1, 6.0),
}

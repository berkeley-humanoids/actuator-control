import argparse
import math
import time

from loop_rate_limiters import RateLimiter

from actuator_control import Actuator, ERobBus, RobstrideBus, SitoBus

SETUPS = {
    "erob": (ERobBus, "can0", {"left_wrist_yaw": Actuator(id=15, model="eRob70")}, 10.0),
    "robstride": (
        RobstrideBus,
        "can1",
        {"actuator_1": Actuator(id=11, model="rs-02"), "actuator_2": Actuator(id=12, model="rs-00")},
        0.1,
    ),
    "sito": (
        SitoBus,
        "can2",
        {"left_wrist_roll": Actuator(id=0x16, model="TA40-50"), "left_wrist_pitch": Actuator(id=0x17, model="TA40-50")},
        20.0,
    ),
}

parser = argparse.ArgumentParser(description="Swing every actuator on one bus through a sine wave.")
parser.add_argument("vendor", choices=SETUPS)
args = parser.parse_args()

bus_type, channel, actuators, kp = SETUPS[args.vendor]
bus = bus_type(channel, actuators)
bus.connect()
for name in actuators:
    bus.enable(name)

rate = RateLimiter(frequency=50.0)
try:
    while True:
        for index, name in enumerate(actuators):
            bus.write_mit_control(name, 0.2 * math.sin(2 * math.pi * time.time() + index * math.pi / 2), kp=kp, kd=1.0)
        states = [bus.get_state(name) for name in actuators]
        print("  ".join(f"{s.position:+.3f} rad {s.velocity:+.3f} rad/s" for s in states if s is not None))
        rate.sleep()
except KeyboardInterrupt:
    pass
finally:
    bus.disconnect()

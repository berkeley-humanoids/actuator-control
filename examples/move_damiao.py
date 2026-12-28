"""Move one Damiao motor along a slow sine around its start position."""

import argparse
import math
import time

from actuator_control import Actuator, DamiaoBus, DamiaoParameterType

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("--channel", default="can0")
parser.add_argument("--id", type=int, required=True, help="motor CAN id")
args = parser.parse_args()

bus = DamiaoBus(channel=args.channel, actuators={"joint": Actuator(id=args.id, model="dm-j4340p")})
bus.connect()
try:
    bus.disable("joint")
    bus.write("joint", DamiaoParameterType.CAN_TIMEOUT, 2000)  # 100 ms
    start_position = bus.get_position("joint")
    bus.enable("joint")
    start = time.perf_counter()
    while True:
        target = start_position + 0.2 * math.sin(math.pi * (time.perf_counter() - start))
        bus.write_mit_control("joint", position=target, velocity=0.0, kp=10.0, kd=1.0, torque=0.0)
        time.sleep(0.01)
        state = bus.get_state("joint")
        print(f"position {state.position:.3f} rad, torque {state.torque:.2f} N*m, faults {state.faults}")
except KeyboardInterrupt:
    pass
finally:
    bus.disconnect()

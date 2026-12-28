import argparse

from tqdm import tqdm

from actuator_control import DamiaoBus, RobstrideBus

BUSES = {"damiao": DamiaoBus, "robstride": RobstrideBus}

parser = argparse.ArgumentParser(description="Find the Damiao or Robstride actuators on a CAN bus.")
parser.add_argument("--channel", "-c", default="can0")
parser.add_argument("--vendor", choices=BUSES, default="robstride")
args = parser.parse_args()

found = {}
for device_id in tqdm(range(1, 51), desc="Scanning"):
    if (reply := BUSES[args.vendor].ping(args.channel, device_id)) is not None:
        found[device_id] = reply

for device_id, (extra, payload) in found.items():
    print(f"{device_id}: extra=0x{extra:04X} payload={payload.hex()}")

import argparse

from tqdm import tqdm

from actuator_control import RobstrideBus

parser = argparse.ArgumentParser(description="Find the Robstride actuators on a CAN bus.")
parser.add_argument("--channel", "-c", default="can0")
args = parser.parse_args()

found = {}
for device_id in tqdm(range(1, 51), desc="Scanning"):
    if (reply := RobstrideBus.ping(args.channel, device_id)) is not None:
        found[device_id] = reply

for device_id, (extra, unique_id) in found.items():
    print(f"{device_id}: extra=0x{extra:04X} unique_id={unique_id.hex()}")

"""D-axis current steps on a RobStride motor, recorded with the oscilloscope in its firmware.

RobStride does not document these messages. They were found in the firmware of the RS05 (0.5.0.17, tested on the
motor) and the RS00 (0.0.3.36, read only).
"""

import socket
import struct
import time
from collections.abc import Container
from itertools import pairwise

import numpy as np

HOST_ID = 0xFD
LOOP_PERIOD = 50e-6  # s, current loop of the motor and time unit of the scope
SCOPE_TICKS = 8  # loop periods between samples, the bus cannot carry three signals much faster
COMMAND_PERIOD = 0.01  # s, must stay below the CAN timeout

PING, ENABLE, DISABLE, READ_TABLE, SCOPE, READ, WRITE, LIST_NAMES = 0, 3, 4, 9, 10, 17, 18, 19
ANY = range(32)
STREAM = (SCOPE, READ)  # A late read reply changes the message type of the running stream.
SCOPE_RATE, SCOPE_CHANNELS, SCOPE_START, SCOPE_STOP = range(4)

RUN_MODE, IQ_TARGET, ID_TARGET = 0x7005, 0x7006, 0x7007
MIT_MODE, CURRENT_MODE = 0, 3
SIGNALS = ("id", "cmdId", "iq")


class Scope:
    def __init__(self, channel: str, motor_id: int) -> None:
        self.motor_id = motor_id
        self.socket = socket.socket(socket.AF_CAN, socket.SOCK_RAW, socket.CAN_RAW)
        self.socket.setsockopt(socket.SOL_SOCKET, socket.SO_RCVBUF, 8 << 20)
        self.socket.bind((channel,))

    def close(self) -> None:
        self.socket.close()

    def send(self, message_type: int, data: bytes = bytes(8), flags: int = 0) -> None:
        can_id = message_type << 24 | flags << 16 | HOST_ID << 8 | self.motor_id | socket.CAN_EFF_FLAG
        self.socket.send(struct.pack("=IB3x8s", can_id, 8, data))

    def receive(self, message_types: Container[int], timeout: float) -> tuple[int, bytes] | None:
        """Return the flags and the data of the next frame of these types from the motor."""
        deadline = time.perf_counter() + timeout
        while True:
            self.socket.settimeout(max(deadline - time.perf_counter(), 0.0))
            try:
                can_id, length, data = struct.unpack("=IB3x8s", self.socket.recv(16))
            except (TimeoutError, BlockingIOError):
                return None
            # Commands from other programs on this computer carry the motor id here.
            if can_id & 0xFF != self.motor_id and (can_id & socket.CAN_EFF_MASK) >> 24 in message_types:
                return can_id >> 16 & 0xFF, data[:length]
            if time.perf_counter() > deadline:
                return None

    def read(self, index: int, value_format: str = "<f") -> float:
        """Read a setting (0x70xx) or an entry of the parameter list (0x20xx, 0x30xx)."""
        message_type = READ if index >> 8 == 0x70 else READ_TABLE
        for _ in range(5):
            self.send(message_type, struct.pack("<H6x", index))
            while reply := self.receive((message_type,), 0.02):
                error, data = reply
                if struct.unpack("<H", data[:2])[0] == index:
                    if error:
                        raise RuntimeError(f"the motor cannot read {index:#x}")
                    return struct.unpack_from(value_format, data, 4)[0]
        raise RuntimeError(f"no reply to a read of {index:#x}")

    def write(self, index: int, value: float, value_format: str = "<f") -> None:
        self.send(WRITE, struct.pack("<HH", index, 0) + struct.pack(value_format, value).ljust(4, b"\0"))

    def list_parameters(self) -> dict[str, int]:
        """Return the index of each firmware parameter. An enabled motor does not reply."""
        self.send(PING)
        if not (uid := self.receive((PING,), 0.1)):
            raise RuntimeError("the motor does not reply")
        self.send(LIST_NAMES, uid[1])
        names: dict[int, bytes] = {}
        while reply := self.receive((LIST_NAMES,), 0.3):
            frame, data = reply
            if frame < 3:
                index = struct.unpack("<H", data[:2])[0]
                names[index] = names.get(index, b"") + data[2:]
        return {name.split(b"\0")[0].decode("latin1").strip(): index for index, name in names.items()}

    def command(self, command: int, argument: int = 0, data: bytes = bytes(8)) -> None:
        self.send(SCOPE, data, flags=command | argument << 2)

    def select_signals(self, parameters: dict[str, int]) -> None:
        self.command(SCOPE_RATE, data=struct.pack("<H6x", round(1 / (SCOPE_TICKS * LOOP_PERIOD))))
        time.sleep(0.02)
        indices = [parameters[name] for name in SIGNALS]
        self.command(SCOPE_CHANNELS, (len(SIGNALS) - 1) << 2, struct.pack("<3H2x", *indices))
        time.sleep(0.02)

    def record(self, targets: list[tuple[float, float]], current_limit: float) -> dict[str, np.ndarray | bool]:
        """Play (D-axis current, duration) steps in current mode. The motor must be disabled.

        The firmware does not limit the D-axis target, so `current_limit` stops the motor here.
        """
        end_times = np.cumsum([duration for _, duration in targets])
        frames: list[tuple[int, bytes]] = []
        tripped = False
        self.write(RUN_MODE, CURRENT_MODE, "<B")
        self.write(IQ_TARGET, 0.0)
        self.write(ID_TARGET, 0.0)
        time.sleep(0.02)
        if self.read(RUN_MODE, "<B") != CURRENT_MODE or self.read(IQ_TARGET) != 0:
            raise RuntimeError("the motor did not accept current mode")
        self.command(SCOPE_START)
        self.send(ENABLE)
        try:
            start = time.perf_counter()
            step, next_command = 0, 0.0
            while (now := time.perf_counter() - start) < end_times[-1] and not tripped:
                current_step = int(np.searchsorted(end_times, now, side="right"))
                if current_step != step or now >= next_command:
                    step, next_command = current_step, now + COMMAND_PERIOD
                    self.write(ID_TARGET, targets[step][0])
                frame = self.receive(STREAM, 0.0005)
                if frame and frame[0] & 3 == SCOPE_START:
                    frames.append(frame)
                    # The first frame of a sample holds the time and the D-axis current.
                    if frame[0] >> 4 == 0:
                        tripped = not abs(struct.unpack_from("<f", frame[1], 2)[0]) < current_limit
            elapsed = time.perf_counter() - start
        finally:
            self.stop()
        record = decode(frames)
        if not tripped and not np.any(record["cmdId"]):
            raise RuntimeError("this firmware ignores the D-axis current target")
        return record | {"tripped": tripped, "elapsed": elapsed}

    def stop(self) -> None:
        """Disable the motor, stop the scope and return to MIT mode."""
        # The motor can miss a message that follows the enable message, so repeat until the scope is silent.
        for _ in range(20):
            self.send(DISABLE)
            self.write(ID_TARGET, 0.0)
            self.command(SCOPE_STOP)
            time.sleep(0.01)
            while self.receive(ANY, 0.0):
                pass
            if not self.receive(ANY, 0.005):
                break
        else:
            raise RuntimeError("the scope does not stop, turn off the motor power")
        self.send(DISABLE)
        self.write(RUN_MODE, MIT_MODE, "<B")
        time.sleep(0.02)


def decode(frames: list[tuple[int, bytes]]) -> dict[str, np.ndarray]:
    """Join the frames of each sample: a 16-bit loop counter, then one float per signal."""
    samples = []
    for (first, head), (second, tail) in pairwise(frames):
        if (first >> 4, second >> 4) == (0, 1) and len(head + tail) >= 14:
            samples.append(struct.unpack_from("<H3f", head + tail))
    if not samples:
        raise RuntimeError("the scope sent no samples")
    counter, *signals = np.array(samples).T
    tick = np.concatenate([[0], np.cumsum(np.diff(counter) % 65536)]).astype(int)
    return {"tick": tick} | dict(zip(SIGNALS, signals))

#!/usr/bin/env python3
"""#4368: the endpoint of the bad certificate proof (L3a, revision 2 on #3748). Not a database.

It sends one fixed MySQL greeting, offers TLS (in mode S it does not), answers case G with one fixed error (1045)
and closes within 5 seconds. It reads at most 4 KiB and never parses or stores what it reads. One JSON line per
connection: time, case, byte count before TLS, TLS complete, byte count inside TLS, the server name asked for, how many connections were open with it.
No payload and no peer address is ever written. Standard library only.

The mode file holds "tls" (the default) or "S". S cannot be told apart by name: the greeting goes out before the
client names a host.
"""

import argparse
import datetime
import json
import re
import socket
import ssl
import struct
import sys
import threading
import time

LIMIT = 4096
SECONDS = 5.0
CLIENT_SSL = 0x800


def packet(seq, payload):
    return struct.pack("<I", len(payload))[:3] + bytes([seq]) + payload


def greeting(tls):
    low = 0x0001 | 0x0008 | 0x0200 | 0x8000 | (CLIENT_SSL if tls else 0)
    body = b"\x0a" + b"8.0.0-l3\0" + struct.pack("<I", 1) + b"l3saltl3" + b"\0"
    body += struct.pack("<HBHHB", low, 45, 2, 0x0008, 21) + bytes(10) + b"saltl3saltl3\0"
    return packet(0, body + b"mysql_native_password\0")


ERROR = b"\xff" + struct.pack("<H", 1045) + b"#28000Access denied"


class Reader:
    """Counts every byte read, up to LIMIT, before one deadline."""

    def __init__(self, sock, deadline):
        self.sock, self.deadline, self.count = sock, deadline, 0

    def some(self, want):
        left = self.deadline - time.monotonic()
        want = min(want, LIMIT - self.count)
        if left <= 0 or want <= 0:
            return b""
        try:
            self.sock.settimeout(left)
            data = self.sock.recv(want)
        except (OSError, ValueError):
            return b""
        self.count += len(data)
        return data

    def exactly(self, n):
        data = b""
        while len(data) < n:
            more = self.some(n - len(data))
            if not more:
                break
            data += more
        return data

    def drain(self):
        while self.some(LIMIT):
            pass


def server_name(name):
    if name is None:
        return None
    name = name.lower()
    if not re.fullmatch(r"[a-z0-9.-]{1,253}", name):
        return "invalid"
    return "ip" if re.fullmatch(r"[0-9.]+", name) else name


class Endpoint:
    def __init__(self, names, certs, mode_file=None):
        """names: {case: server name}. certs: {'G'|'U'|'E': (chain, key)}. N gets G's certificate."""
        self.cases = {name: case for case, name in names.items()}
        self.certs, self.mode_file, self.lock = certs, mode_file, threading.Lock()
        self.open = 0
        self.contexts = {}
        for case, (chain, key) in certs.items():
            context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
            context.minimum_version = ssl.TLSVersion.TLSv1_2
            context.load_cert_chain(chain, key)
            self.contexts[case] = context

    def mode(self):
        if not self.mode_file:
            return "tls"
        try:
            with open(self.mode_file, encoding="ascii") as handle:
                return "S" if handle.read().strip() == "S" else "tls"
        except (OSError, UnicodeError):
            return "tls"

    def write(self, record):
        with self.lock:
            print(json.dumps(record, separators=(",", ":")), flush=True)

    def serve(self, conn):
        now = datetime.datetime.now(datetime.timezone.utc).isoformat(timespec="milliseconds")
        with self.lock:
            self.open += 1
            record = {"t": now, "case": "-", "pre": 0, "tls": False, "tlsv": None, "inside": 0, "sni": None, "open": self.open}
        deadline = time.monotonic() + SECONDS
        try:
            self.talk(conn, deadline, record)
        except Exception:  # never a traceback: it can hold the peer's address
            pass
        finally:
            with self.lock:
                self.open -= 1
            self.write(record)

    def talk(self, conn, deadline, record):
        no_tls = self.mode() == "S"
        conn.settimeout(SECONDS)
        conn.sendall(greeting(not no_tls))
        plain = Reader(conn, deadline)
        try:
            if no_tls:
                record["case"] = "S"
                plain.drain()
                return
            header = plain.exactly(4)
            body = plain.exactly(32) if header[:3] == b"\x20\0\0" else b""
            if len(body) != 32 or not struct.unpack("<I", body[:4])[0] & CLIENT_SSL:
                plain.drain()  # not the SSL request: whatever it sends in clear is counted
                return
        finally:
            record["pre"] = plain.count

        def choose(tls_socket, name, _context):
            record["sni"] = server_name(name)
            case = self.cases.get(record["sni"])
            record["case"] = case or "-"
            chosen = self.contexts.get("G" if case == "N" else case)
            if chosen is None:
                return ssl.ALERT_DESCRIPTION_UNRECOGNIZED_NAME
            tls_socket.context = chosen
            return None

        front = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        front.minimum_version = ssl.TLSVersion.TLSv1_2
        front.load_cert_chain(*self.certs["G"])
        front.sni_callback = choose
        conn.settimeout(max(0.1, deadline - time.monotonic()))
        with front.wrap_socket(conn, server_side=True) as tls:
            record["tls"] = True
            record["tlsv"] = tls.version()
            if record["sni"] is None:
                return
            inside = Reader(tls, deadline)
            try:
                header = inside.exactly(4)
                if len(header) == 4:
                    inside.exactly(int.from_bytes(header[:3], "little"))
                    if record["case"] == "G":
                        tls.sendall(packet((header[3] + 1) & 0xFF, ERROR))
                inside.drain()
            finally:
                record["inside"] = inside.count


def listen(endpoint, port, host="0.0.0.0", ready=None):
    slots = threading.BoundedSemaphore(32)
    with socket.create_server((host, port)) as server:
        if ready:
            ready(server.getsockname()[1])
        while True:
            conn = server.accept()[0]  # the peer address is dropped here
            slots.acquire()

            def run(conn=conn):
                try:
                    with conn:
                        endpoint.serve(conn)
                finally:
                    slots.release()

            threading.Thread(target=run, daemon=True).start()


def main(argv=None):
    parser = argparse.ArgumentParser(description="#4368 L3a endpoint")
    parser.add_argument("--sub-zone", required=True)
    parser.add_argument("--certs", required=True, help="folder with g.pem g.key u.pem u.key and, for E, e.pem e.key")
    parser.add_argument("--mode-file")
    parser.add_argument("--port", type=int, default=3306)
    parser.add_argument("--host", default="0.0.0.0")
    args = parser.parse_args(argv)
    names = {case: f"{case.lower()}.{args.sub_zone}" for case in "GNUE"}
    certs = {case: (f"{args.certs}/{case.lower()}.pem", f"{args.certs}/{case.lower()}.key") for case in "GUE"}
    try:
        open(certs["E"][0], "rb").close()
    except FileNotFoundError:
        del certs["E"]
    endpoint = Endpoint(names, certs, args.mode_file)
    ready = lambda port: print(json.dumps({"listening": port, "certs": sorted(certs)}), flush=True)
    listen(endpoint, args.port, args.host, ready)


if __name__ == "__main__":
    sys.exit(main())

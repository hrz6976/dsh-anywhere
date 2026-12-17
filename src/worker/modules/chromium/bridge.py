"""Relay Python's length-prefixed Playwright messages and Chromium's NUL-delimited
CDP messages over the single pair of streams available to Edge.js."""
import base64
import os
import selectors
import sys


def relay(edge, chrome, driver):
    client = sys.stdin.buffer
    with selectors.DefaultSelector() as events:
        if driver:
            events.register(client, selectors.EVENT_READ, bytearray())
        for stream in (chrome.stdout, edge.stdout):
            events.register(stream, selectors.EVENT_READ, bytearray())
        while True:
            for key, _ in events.select():
                chunk = os.read(key.fd, 65536)
                if not chunk:
                    return
                buf = key.data
                buf.extend(chunk)
                if key.fileobj is client:
                    while len(buf) >= 4:
                        end = 4 + int.from_bytes(buf[:4], 'little')
                        if len(buf) < end:
                            break
                        edge.stdin.write(b'P' + buf[4:end] + b'\n')
                        edge.stdin.flush()
                        del buf[:end]
                elif key.fileobj is chrome.stdout:
                    while (end := buf.find(b'\0')) >= 0:
                        edge.stdin.write(b'C' + buf[:end] + b'\n')
                        edge.stdin.flush()
                        del buf[:end + 1]
                else:
                    while (end := buf.find(b'\n')) >= 0:
                        data = buf[1:end]
                        if buf[:1] == b'C':
                            chrome.stdin.write(data + b'\0')
                            chrome.stdin.flush()
                        elif buf[:1] == b'O' and not driver:
                            sys.stdout.buffer.write(base64.b64decode(data))
                            sys.stdout.buffer.flush()
                        elif buf[:1] == b'P' and driver:
                            sys.stdout.buffer.write(len(data).to_bytes(4, 'little') + data)
                            sys.stdout.buffer.flush()
                        else:
                            raise ValueError('Invalid Playwright driver message')
                        del buf[:end + 1]

"""Dev-only PTY helper for scripts/devBridge.ts: runs a login shell in a pseudo terminal.

stdin -> shell, shell output -> stdout. Lines "cols rows" on fd 3 resize the terminal.
Usage: python3 devPty.py COLS ROWS SHELL
"""
import fcntl
import os
import pty
import select
import signal
import struct
import sys
import termios

cols, rows, shell = int(sys.argv[1]), int(sys.argv[2]), sys.argv[3]
pid, fd = pty.fork()
if pid == 0:
    os.execvp(shell, [shell, "-l"])


def resize(c, r):
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", r, c, 0, 0))
    os.kill(pid, signal.SIGWINCH)


resize(cols, rows)
control = b""
inputs = [fd, 0, 3]
while True:
    ready, _, _ = select.select(inputs, [], [])
    if fd in ready:
        try:
            data = os.read(fd, 65536)
        except OSError:
            break
        if not data:
            break
        os.write(1, data)
    if 0 in ready:
        data = os.read(0, 65536)
        if not data:
            break
        os.write(fd, data)
    if 3 in ready:
        data = os.read(3, 1024)
        if not data:
            inputs.remove(3)
        control += data
        while b"\n" in control:
            line, control = control.split(b"\n", 1)
            parts = line.split()
            if len(parts) == 2:
                resize(int(parts[0]), int(parts[1]))
os.kill(pid, signal.SIGHUP)

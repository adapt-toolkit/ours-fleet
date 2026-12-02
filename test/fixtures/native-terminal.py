"""PTY driver for the native-session integration test."""
import fcntl
import os
import pty
import select
import signal
import struct
import sys
import termios

pid, terminal = pty.fork()
if pid == 0:
    os.execvp(sys.argv[1], sys.argv[1:])
fcntl.ioctl(terminal, termios.TIOCSWINSZ, struct.pack('HHHH', 34, 120, 0, 0))
queries = {
    b'\x1b[6n': b'\x1b[1;1R',
    b'\x1b[c': b'\x1b[?1;2c',
    b'\x1b[>c': b'\x1b[>0;100;0c',
    b']10;?': b'\x1b]10;rgb:ffff/ffff/ffff\x1b\\',
    b']11;?': b'\x1b]11;rgb:0000/0000/0000\x1b\\',
}

def stop(*_):
    try:
        os.kill(pid, signal.SIGKILL)
    except ProcessLookupError:
        pass
    try:
        os.waitpid(pid, 0)
    except ChildProcessError:
        pass
    raise SystemExit

signal.signal(signal.SIGTERM, stop)
try:
    while True:
        readable, _, _ = select.select([terminal, 0], [], [], 1)
        if terminal in readable:
            output = os.read(terminal, 65536)
            if not output:
                break
            for query, answer in queries.items():
                if query in output:
                    os.write(terminal, answer)
            os.write(1, output)
        if 0 in readable:
            human_input = os.read(0, 65536)
            if not human_input:
                break
            os.write(terminal, human_input)
except OSError:
    pass
finally:
    stop()

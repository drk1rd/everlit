# Runs a command in a real pseudo-terminal of a fixed size, types scheduled keys, and prints
# everything the program wrote (base64), so the bytes can be rendered by a terminal emulator.
# Usage: python3 pty-run.py <cols> <rows> <total_seconds> <keys_json> -- cmd args...
import base64, fcntl, json, os, pty, select, signal, struct, sys, termios, time

cols, rows, total = int(sys.argv[1]), int(sys.argv[2]), float(sys.argv[3])
keys = json.loads(sys.argv[4])
cmd = sys.argv[sys.argv.index('--') + 1:]
pid, fd = pty.fork()
if pid == 0:
    os.execvp(cmd[0], cmd)
fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack('HHHH', rows, cols, 0, 0))
os.kill(pid, signal.SIGWINCH)
buf = bytearray()
start = time.time()
schedule = []
t = 0.0
for k in keys:
    t += k.get('wait', 0) / 1000.0
    schedule.append((t, k.get('keys', '')))
alive = True
while time.time() - start < total:
    now = time.time() - start
    while schedule and schedule[0][0] <= now:
        _, k = schedule.pop(0)
        if k:
            os.write(fd, k.encode())
    r, _, _ = select.select([fd], [], [], 0.05)
    if r:
        try:
            data = os.read(fd, 65536)
        except OSError:
            break
        if not data:
            break
        buf.extend(data)
    if alive:
        done, _ = os.waitpid(pid, os.WNOHANG)
        if done:
            alive = False
            # Drain what is left, then stop.
            time.sleep(0.2)
            try:
                while select.select([fd], [], [], 0.05)[0]:
                    data = os.read(fd, 65536)
                    if not data:
                        break
                    buf.extend(data)
            except OSError:
                pass
            break
if alive:
    os.kill(pid, signal.SIGTERM)
sys.stdout.write(base64.b64encode(bytes(buf)).decode())

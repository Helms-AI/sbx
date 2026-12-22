"""Drives one command on a real terminal: python3 terminal.py <steps as JSON> <command>...

Steps: ["expect", text], ["send", text], ["resize", rows, columns], ["wait", seconds], ["signal", number],
["close"] (hangs up).
Prints JSON: the output, the exit code (null after "close") and whether the terminal's modes were restored.
"""
import fcntl, json, os, pty, select, struct, sys, termios, time

steps, command = json.loads(sys.argv[1]), sys.argv[2:]
seen, position = b"", 0
pid, terminal = pty.fork()
if pid == 0:
    fcntl.ioctl(0, termios.TIOCSWINSZ, struct.pack("HHHH", 24, 80, 0, 0))
    os.execvp(command[0], command)
before = termios.tcgetattr(terminal)
deadline = time.time() + 40


def read(seconds):
    global seen
    if not select.select([terminal], [], [], seconds)[0]:
        return True
    try:
        data = os.read(terminal, 65536)
    except OSError:
        return False
    seen += data
    return bool(data)


code, restored, failed = None, None, None
closed = False
for step in steps:
    if step[0] == "expect":
        wanted = step[1].encode()
        alive = True
        while wanted not in seen[position:] and alive and time.time() < deadline:
            alive = read(0.2)
        if wanted not in seen[position:]:
            failed = step[1]
            break
        position = seen.index(wanted, position) + len(wanted)
    elif step[0] == "send":
        os.write(terminal, step[1].encode())
    elif step[0] == "wait":
        until = time.time() + step[1]
        while time.time() < until and read(0.05):
            pass
    elif step[0] == "resize":
        fcntl.ioctl(terminal, termios.TIOCSWINSZ, struct.pack("HHHH", step[1], step[2], 0, 0))
    elif step[0] == "signal":
        os.kill(pid, step[1])
    elif step[0] == "close":
        os.close(terminal)
        closed = True
if not closed:
    status = 0
    while time.time() < deadline:
        read(0.05)
        done, status = os.waitpid(pid, os.WNOHANG)
        if done:
            code = os.waitstatus_to_exitcode(status)
            break
    else:
        os.kill(pid, 9)
        failed = failed or "exit"
    while select.select([terminal], [], [], 0)[0] and read(0):
        pass
    try:
        restored = termios.tcgetattr(terminal)[:4] == before[:4]
    except termios.error:
        restored = None
print(json.dumps({"output": seen.decode("utf8", "replace"), "code": code, "restored": restored, "failed": failed}))

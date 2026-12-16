---
description: "Python error handling and debugging: the exception hierarchy, try/except/else/finally, exception chaining, custom exceptions, reading tracebacks, logging failures, and pdb."
difficulty: intermediate
time_estimate: "45 min"
prerequisites:
  - functions-and-modules
learning_outcomes:
  - "Choose which exceptions to catch using the built-in exception hierarchy"
  - "Wrap low-level errors in your own exception classes without losing the original cause"
  - "Read a traceback, including chained exceptions, and find the line that failed"
  - "Debug a running or crashed script with breakpoint() and pdb"
tags:
  - python
  - programming
  - debugging
  - exceptions
---
# Error Handling and Debugging

**Version:** 0.1
**Year:** 2026

---

## Copyright Notice

Copyright (c) 2025-2026 Ryan Thomas Robson / Robworks Software LLC. Licensed under [CC BY-NC-ND 4.0](../../LICENSE-CONTENT). You may share this material for non-commercial purposes with attribution, but you may not distribute modified versions.

---

The [Introduction](python_dev0_introduction.md#error-handling) showed the basic `try`/`except` block, and [Data Structures and Logic](data-structures-and-logic.md#exception-handling-patterns) added multiple exception types, `finally`, and `raise`. That is enough to stop a script from crashing. It is not enough to make a tool that fails clearly, tells the operator what went wrong, and leaves a traceback you can actually use.

This guide covers what comes next: which exceptions to catch and why, how to wrap errors without hiding their cause, how to build your own exception classes, how to read a traceback quickly, and how to step through a misbehaving script with the built-in debugger.

The examples were run on Python 3.12, the version Ubuntu 24.04 ships. Features that need a newer Python are marked with the version that added them.

---

## The Exception Hierarchy

Every exception in Python is a class, and every one of them inherits from [**`BaseException`**](https://docs.python.org/3/library/exceptions.html#exception-hierarchy). An `except` clause matches the class you name **and every subclass of it**, so knowing the tree tells you exactly what a clause will catch.

```mermaid
flowchart TD
    BE[BaseException] --> SE[SystemExit]
    BE --> KI[KeyboardInterrupt]
    BE --> GE[GeneratorExit]
    BE --> EX[Exception]
    EX --> OS[OSError]
    OS --> FNF[FileNotFoundError]
    OS --> PE[PermissionError]
    OS --> CE[ConnectionError]
    OS --> TE[TimeoutError]
    EX --> VE[ValueError]
    VE --> JDE[json.JSONDecodeError]
    VE --> UE[UnicodeError]
    EX --> LE[LookupError]
    LE --> KE[KeyError]
    LE --> IE[IndexError]
    EX --> TYE[TypeError]
    EX --> RE[RuntimeError]
```

The split at the top matters most. `SystemExit` (raised by `sys.exit()`) and `KeyboardInterrupt` (raised by Ctrl+C) sit **beside** `Exception`, not under it. That is deliberate: they are not errors, they are requests to stop. `except Exception:` lets them through, while a bare `except:` or `except BaseException:` swallows them, which is how you end up with a script that ignores Ctrl+C and keeps running after `sys.exit()`.

Catching a parent class handles a whole family at once:

```python
try:
    with open("/etc/myapp/config.json") as f:
        config = json.load(f)
except OSError as err:
    # FileNotFoundError, PermissionError, IsADirectoryError, ...
    print(f"cannot read config: {err}")
except json.JSONDecodeError as err:
    print(f"config is not valid JSON: {err}")
```

Python checks `except` clauses from top to bottom and runs the first match, so put specific classes before their parents. An `except OSError` placed above `except FileNotFoundError` makes the second clause unreachable.

You can ask Python where any exception sits in the tree with its `__mro__` (method resolution order):

```terminal
scenario: "Look up where exceptions sit in the hierarchy"
steps:
  - command: "python3 -c 'print(ConnectionRefusedError.__mro__)'"
    output: "(<class 'ConnectionRefusedError'>, <class 'ConnectionError'>, <class 'OSError'>, <class 'Exception'>, <class 'BaseException'>, <class 'object'>)"
    narration: "A refused connection is a ConnectionError, which is an OSError. So except OSError catches it, along with file and permission errors."
  - command: "python3 -c 'print(TimeoutError.__mro__)'"
    output: "(<class 'TimeoutError'>, <class 'OSError'>, <class 'Exception'>, <class 'BaseException'>, <class 'object'>)"
    narration: "TimeoutError is also an OSError. Since Python 3.10, socket.timeout is just another name for it."
  - command: "python3 -c 'import json; print(issubclass(json.JSONDecodeError, ValueError))'"
    output: "True"
    narration: "JSONDecodeError is a ValueError, so an except ValueError written for int() conversions will also catch bad JSON. Sometimes that is what you want, and sometimes it hides a bug."
  - command: "python3 -c 'print(KeyboardInterrupt.__mro__)'"
    output: "(<class 'KeyboardInterrupt'>, <class 'BaseException'>, <class 'object'>)"
    narration: "KeyboardInterrupt skips Exception entirely. That is why except Exception never blocks Ctrl+C."
```

!!! tip "Catch what you can handle"
    Catch an exception only when you have something useful to do about it: retry, fall back to a default, skip one bad record, or turn it into a clear message. If all you would do is print it and carry on, let it propagate. A crash with a traceback is easier to fix than a script that silently does the wrong thing.

---

## The Full try Statement

A `try` statement has four parts. You have seen three of them. The fourth, `else`, is the one most people skip:

```python
try:
    conn = socket.create_connection((host, port), timeout=3)
except OSError as err:
    log.warning("%s:%s unreachable: %s", host, port, err)
else:
    log.info("%s:%s ok", host, port)
    conn.close()
finally:
    checked += 1
```

| Block | Runs when |
|-------|-----------|
| `try` | Always, first |
| `except` | The `try` block raised a matching exception |
| `else` | The `try` block finished **without** raising |
| `finally` | Always, last, whether or not anything was raised or caught |

The point of `else` is to keep the `try` block small. Only the line that can fail with the exception you expect goes inside `try`. Code that should run on success goes in `else`, where an unexpected error from it will not be caught by an `except` that was written for something else.

### A finally trap

`finally` runs even when the `try` block fails before a variable is assigned. This version, which looks reasonable, turns one error into two (`connect_to_db()` stands in for a real connection that fails):

```python
def connect_to_db():
    raise ConnectionError("db01 refused connection")

try:
    conn = connect_to_db()
    result = conn.execute("SELECT count(*) FROM hosts")
finally:
    conn.close()
```

```text
Traceback (most recent call last):
  File "/home/user/report.py", line 5, in <module>
    conn = connect_to_db()
           ^^^^^^^^^^^^^^^
  File "/home/user/report.py", line 2, in connect_to_db
    raise ConnectionError("db01 refused connection")
ConnectionError: db01 refused connection

During handling of the above exception, another exception occurred:

Traceback (most recent call last):
  File "/home/user/report.py", line 8, in <module>
    conn.close()
    ^^^^
NameError: name 'conn' is not defined
```

The real problem (db01 refused the connection) is buried under a `NameError` that has nothing to do with it: `connect_to_db()` raised before `conn` was ever assigned, and then `finally` tried to use it. Acquire the resource **before** `try`, so `finally` only runs once there is something to clean up:

```python
conn = connect_to_db()
try:
    result = conn.execute("SELECT count(*) FROM hosts")
finally:
    conn.close()
```

Better still, use a `with` block if the object supports it. Context managers are covered [later in this guide](#cleanup-with-context-managers).

One more rule about `finally`: a `return`, `break`, or `continue` inside it throws away any exception that was in flight, so the caller never sees it. Python 3.14 warns about all three at compile time (`SyntaxWarning: 'return' in a 'finally' block`); older versions discard the exception silently. Keep `finally` for cleanup only.

---

## Raising and Re-raising

### Re-raising the same exception

A bare `raise` inside an `except` block re-raises the exception you are handling, with its original traceback. Use it when you want to do something (log, roll back, add context) and then let the error continue up the stack:

```python
try:
    apply_migration(version)
except Exception:
    rollback(version)
    raise
```

### Chaining with raise ... from

Low-level exceptions often make poor messages for the person running your tool. `ValueError: invalid literal for int() with base 10: 'eighty'` does not say which setting was wrong. Wrap it in something meaningful, and use `from` to keep the original attached:

```python
class ConfigError(Exception):
    pass


def parse_port(raw):
    try:
        return int(raw)
    except ValueError as err:
        raise ConfigError(f"port must be a number, got {raw!r}") from err


parse_port("eighty")
```

```text
Traceback (most recent call last):
  File "/home/user/config.py", line 7, in parse_port
    return int(raw)
           ^^^^^^^^
ValueError: invalid literal for int() with base 10: 'eighty'

The above exception was the direct cause of the following exception:

Traceback (most recent call last):
  File "/home/user/config.py", line 12, in <module>
    parse_port("eighty")
  File "/home/user/config.py", line 9, in parse_port
    raise ConfigError(f"port must be a number, got {raw!r}") from err
ConfigError: port must be a number, got 'eighty'
```

Python prints both exceptions, oldest first. The new one is what your code catches; the original is stored on its `__cause__` attribute, so a handler can still get at it.

Compare the two joining sentences, because they tell you different things:

| Message between tracebacks | Meaning | Attribute |
|----------------------------|---------|-----------|
| "The above exception was the direct cause of the following exception" | Someone wrote `raise New(...) from err` on purpose | `__cause__` |
| "During handling of the above exception, another exception occurred" | A second error happened inside an `except` or `finally` block, usually by accident | `__context__` |

When you see "During handling", look for a bug in the error-handling code itself, like the `finally` trap above.

### Hiding the cause with from None

Sometimes the original exception is just noise. A missing dictionary key is an implementation detail of how you look things up:

```python
PORTS = {"http": 80, "https": 443}


def port_for(service):
    try:
        return PORTS[service]
    except KeyError:
        raise ValueError(f"unknown service: {service!r}") from None


port_for("gopher")
```

```text
Traceback (most recent call last):
  File "/home/user/ports.py", line 11, in <module>
    port_for("gopher")
  File "/home/user/ports.py", line 8, in port_for
    raise ValueError(f"unknown service: {service!r}") from None
ValueError: unknown service: 'gopher'
```

`from None` suppresses the chained display, so the reader sees one clear error. Use it when the original adds nothing; use `from err` when it explains why.

### Adding a note (Python 3.11+)

When you want to add context without changing the exception type, attach a note with `add_note()` and re-raise:

```python
for host in hosts:
    try:
        check(host)
    except OSError as err:
        err.add_note(f"while checking {host}:8080")
        raise
```

```text
ConnectionRefusedError: [Errno 111] Connection refused
while checking web01:8080
```

The note prints under the exception message. Callers still catch `ConnectionRefusedError` (or `OSError`) exactly as before.

---

## Custom Exceptions

For anything bigger than a single script, define your own exception classes. A small hierarchy lets callers catch "anything this tool raised on purpose" with one clause, while unexpected bugs (a `TypeError` from a typo) still crash loudly:

```python
class DeployError(Exception):
    """Base class for every error this tool raises on purpose."""


class ConfigError(DeployError):
    """The deploy config is missing or invalid."""


class HealthCheckError(DeployError):
    """A host failed its post-deploy health check."""

    def __init__(self, host, status):
        super().__init__(f"{host} returned HTTP {status}")
        self.host = host
        self.status = status
```

A few conventions keep these useful:

- **Inherit from `Exception`**, never `BaseException`. Your errors should be caught by `except Exception`.
- **End the name in `Error`**, matching the built-ins.
- **Pass the message to `super().__init__()`** so `str(err)` and the traceback show it.
- **Store the useful details as attributes** (`err.host`, `err.status`) so code that catches the exception can act on them without parsing the message.

```python
try:
    deploy(release)
except HealthCheckError as err:
    if err.status == 503:
        schedule_retry(err.host)
    else:
        raise
except DeployError as err:
    log.error("deploy failed: %s", err)
    sys.exit(2)
```

[Object-Oriented Programming](object-oriented-programming.md) covers class inheritance in general; exceptions are ordinary classes and follow the same rules.

### Exception groups (Python 3.11+)

Some code can fail in several ways at once. When you check ten hosts concurrently, three of them might fail, each with its own error. An [**`ExceptionGroup`**](https://docs.python.org/3/library/exceptions.html#exception-groups) carries all of them, and `except*` lets you handle each kind separately:

```python
errors = [
    ConnectionRefusedError("web01: refused"),
    TimeoutError("web02: timed out"),
    ValueError("db01: bad response"),
]
try:
    raise ExceptionGroup("health checks failed", errors)
except* OSError as eg:
    print(f"network problems: {[str(e) for e in eg.exceptions]}")
except* ValueError as eg:
    print(f"protocol problems: {[str(e) for e in eg.exceptions]}")
```

```text
network problems: ['web01: refused', 'web02: timed out']
protocol problems: ['db01: bad response']
```

Unlike plain `except`, **every** matching `except*` clause runs, each receiving a group that holds only its matching exceptions. You will mostly meet exception groups when you use `asyncio.TaskGroup`, which raises one when several tasks fail.

---

## Cleanup with Context Managers

A `with` block guarantees cleanup without a `finally` in sight. When you write `with open(path) as f:`, the file is closed when the block ends, whether it ends normally or with an exception. The [**`contextlib`**](https://docs.python.org/3/library/contextlib.html) module has tools for the cases `open()` does not cover.

### Ignoring one specific error

`contextlib.suppress` replaces a `try`/`except`/`pass` for an error you have decided is fine:

```python
from contextlib import suppress

with suppress(FileNotFoundError):
    os.remove("/run/myapp/stale.lock")
```

If the file is already gone, nothing happens. Any other error, such as `PermissionError`, still propagates.

### Writing your own

The `@contextmanager` decorator turns a generator into a context manager. Everything before `yield` is setup, and the `finally` around `yield` is the cleanup. ([Functions and Modules](functions-and-modules.md) covers generators and decorators.)

```python
import os
from contextlib import contextmanager


@contextmanager
def lockfile(path):
    fd = os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY)
    try:
        yield path
    finally:
        os.close(fd)
        os.remove(path)


with lockfile("/run/myapp/deploy.lock"):
    run_deploy()      # if this raises, the lock is still removed
```

`os.O_EXCL` makes `os.open` fail with `FileExistsError` if the lock already exists, so two copies of the script cannot run at once. The `try`/`finally` inside the generator is what makes cleanup happen on failure; without it, an exception in `run_deploy()` would skip the lines after `yield`.

### A variable number of resources

`ExitStack` manages any number of context managers, which is handy when you do not know how many files you need until runtime:

```python
from contextlib import ExitStack

with ExitStack() as stack:
    logs = [stack.enter_context(open(p)) for p in log_paths]
    merge(logs)
# every file in logs is closed here, even if merge() raised
```

If opening the third file fails, `ExitStack` still closes the first two.

!!! warning "A class-based context manager can swallow errors"
    If you write a context manager as a class, its `__exit__(self, exc_type, exc, tb)` method receives the exception. Returning a true value from `__exit__` tells Python the exception was handled, and it disappears. Return `None` (or `False`) unless swallowing the error is the whole point, as it is for `suppress`.

---

## Reading Tracebacks

A traceback is a stack of frames, printed oldest call first. **Read it from the bottom up**: the last line is the exception type and message, and the frame just above it is where it was raised. Work upward only when you need to know how the program got there.

```text
Traceback (most recent call last):
  File "/home/user/inventory.py", line 4, in <module>
    print(address("web01"))
          ^^^^^^^^^^^^^^^^
  File "/home/user/inventory.py", line 3, in address
    return servers[name]["ip"] + ":" + servers[name]["port"]
           ~~~~~~~~~~~~~~~~~~~~~~~~~~^~~~~~~~~~~~~~~~~~~~~~~
TypeError: can only concatenate str (not "int") to str
```

1. **Last line:** a `TypeError`. Something tried to join a string and an integer.
2. **The frame above:** line 3 of `inventory.py`, in `address()`. The markers under the code show which part of the line failed: the `^` points at the second `+`, and the `~` underlines its two operands. The left side is a string, so the right side, `servers[name]["port"]`, must be the integer.
3. **Further up:** `address()` was called from line 4 at module level. You only need this when the bug is in what the caller passed in.

The `^` and `~` markers arrived in Python 3.11. Python 3.13 and later also draw them under whole-line calls, and print tracebacks in color when the output is a terminal, so a traceback on your machine may look a little different from the ones in this guide. The frames and the final line are the same.

When the traceback runs through library code (`json/decoder.py`, `requests/adapters.py`), skip those frames and find the **lowest frame in your own code**. That is almost always where the fix goes: the library was handed something it did not expect.

### Tracebacks as text

The [**`traceback`**](https://docs.python.org/3/library/traceback.html) module formats exceptions as strings, which is useful when you need to send one somewhere other than stderr, such as a chat alert or a status file:

```python
import traceback

try:
    sync_inventory()
except Exception:
    send_alert("inventory sync failed", traceback.format_exc())
    raise
```

`traceback.format_exc()` returns the same text Python would print for the exception currently being handled.

---

## Logging Exceptions

[System Automation](system-automation.md#logging) introduced the `logging` module. Two features make it the right tool for recording failures.

`logger.exception()` logs at `ERROR` level **and appends the full traceback**. Call it from inside an `except` block:

```python
import logging

logging.basicConfig(format="%(levelname)s %(name)s: %(message)s")
log = logging.getLogger("backup")


def rotate(path):
    open(path)


try:
    rotate("/var/backups/db.tar.gz")
except OSError:
    log.exception("rotation failed")
```

```text
ERROR backup: rotation failed
Traceback (most recent call last):
  File "/home/user/backup.py", line 12, in <module>
    rotate("/var/backups/db.tar.gz")
  File "/home/user/backup.py", line 8, in rotate
    open(path)
FileNotFoundError: [Errno 2] No such file or directory: '/var/backups/db.tar.gz'
```

For other levels, pass `exc_info=True`: `log.warning("retrying upload", exc_info=True)` records a warning with the traceback attached.

Avoid **log-and-raise**: logging an exception and then re-raising it, at every level of the call stack. Each layer writes the same traceback, and one failure fills the log with five copies of itself. Log where you handle the error, or at the top of the program, not both.

### Logging crashes you did not catch

An uncaught exception prints to stderr, which is lost if the script runs from cron or a systemd timer that discards output. Install a `sys.excepthook` to send it through `logging` instead:

```python
import logging
import sys

log = logging.getLogger("sync")


def log_uncaught(exc_type, exc, tb):
    if issubclass(exc_type, KeyboardInterrupt):
        sys.__excepthook__(exc_type, exc, tb)
        return
    log.critical("uncaught exception", exc_info=(exc_type, exc, tb))


sys.excepthook = log_uncaught
```

The hook only runs for exceptions nobody caught, just before the interpreter exits with status 1. Ctrl+C is passed to the default hook so it still looks like an interrupt rather than a crash.

---

## Putting It Together

This script checks that every host in a JSON inventory accepts connections. It combines a custom exception, chaining, `else`, logging, and meaningful exit codes, so whatever runs it (cron, a CI job, a monitoring check) can tell "some hosts are down" from "the tool itself could not run":

```code-walkthrough
language: python
title: A Host Checker That Fails Clearly
code: |
  #!/usr/bin/env python3
  """Check that every host in an inventory accepts connections on its port."""
  import json
  import logging
  import socket
  import sys

  log = logging.getLogger("hostcheck")


  class HostCheckError(Exception):
      """Base class for every error this tool raises on purpose."""


  class InventoryError(HostCheckError):
      """The inventory file is missing or unreadable."""


  def load_inventory(path):
      try:
          with open(path) as f:
              return json.load(f)
      except (OSError, json.JSONDecodeError) as err:
          raise InventoryError(f"cannot load inventory {path}") from err


  def check(host, port, timeout=3):
      with socket.create_connection((host, port), timeout=timeout):
          pass


  def main(argv):
      logging.basicConfig(level=logging.INFO, format="%(levelname)s %(message)s")
      if len(argv) != 2:
          print(f"usage: {argv[0]} INVENTORY", file=sys.stderr)
          return 2
      try:
          hosts = load_inventory(argv[1])
      except InventoryError as err:
          log.error("%s (%s)", err, err.__cause__)
          return 2
      failed = 0
      for host, port in hosts.items():
          try:
              check(host, port)
          except OSError as err:
              log.warning("%s:%s unreachable: %s", host, port, err)
              failed += 1
          else:
              log.info("%s:%s ok", host, port)
      return 1 if failed else 0


  if __name__ == "__main__":
      sys.exit(main(sys.argv))
annotations:
  - line: 11
    text: "The tool's own base exception. Anything raised on purpose inherits from it, so a caller that imports this module can catch HostCheckError and know it is not a bug."
  - line: 15
    text: "One subclass per kind of failure the caller might treat differently. Add more as the tool grows (AuthError, ReportError) without changing existing handlers."
  - line: 23
    text: "A tuple catches either failure: OSError covers a missing or unreadable file, JSONDecodeError covers a file that exists but is not valid JSON."
  - line: 24
    text: "Translate both into one meaningful error, and keep the original on __cause__ with from err."
  - line: 28
    text: "socket.create_connection raises an OSError subclass on failure: ConnectionRefusedError, TimeoutError, or socket.gaierror when the name does not resolve. The with block closes the socket when it succeeds."
  - line: 32
    text: "main() takes argv and returns an exit code instead of calling sys.exit() itself. That makes it easy to call from a test."
  - line: 40
    text: "The message comes from the InventoryError; the parenthesized detail comes from the original exception on __cause__, such as the JSON parser's line and column."
  - line: 41
    text: "Exit code 2 means the tool could not do its job at all. Keep it distinct from 1, which means it ran and found problems."
  - line: 44
    text: "The try block holds only the call that can fail with OSError."
  - line: 49
    text: "else runs only when check() succeeded. A bug in the logging call here would not be mistaken for an unreachable host."
  - line: 51
    text: "Exit 1 when any host failed, 0 when all passed. A monitoring system or a shell && chain can act on that without parsing the output."
  - line: 55
    text: "sys.exit(main(...)) turns the return value into the process exit status. An exception nobody caught would also exit, with status 1 and a traceback."
```

Run against an inventory with a trailing comma (`{"web01": 80,}`), the error names the file and keeps the parser's detail. Python 3.13 and later word that detail more clearly, as `Illegal trailing comma before end of object: line 1 column 13 (char 12)`.

```text
$ python3 hostcheck.py broken.json
ERROR cannot load inventory broken.json (Expecting property name enclosed in double quotes: line 1 column 14 (char 13))
$ echo $?
2
```

---

## Debugging with pdb

Print statements work, but they make you guess in advance what you need to see. [**`pdb`**](https://docs.python.org/3/library/pdb.html), the debugger built into Python, stops the program and lets you inspect anything, run expressions, and step line by line.

### Stopping at a line with breakpoint()

Put `breakpoint()` (Python 3.7+) where you want the program to pause:

```python
def parse_size(text):
    units = {"K": 1024, "M": 1024**2, "G": 1024**3}
    number, unit = text[:-1], text[-1]
    return int(number) * units[unit]


def total_bytes(sizes):
    total = 0
    for size in sizes:
        breakpoint()
        total += parse_size(size)
    return total


print(total_bytes(["512M", "2G", "1.5G"]))
```

Run the script normally with `python3 sizes.py`. Each time execution reaches `breakpoint()`, you get a `(Pdb)` prompt:

```terminal
scenario: "Find out why total_bytes() crashes on its third input"
prompt: "(Pdb) "
steps:
  - command: "p size"
    output: "'512M'"
    narration: "The script stopped at the breakpoint on the first pass through the loop. p prints any expression, here the current loop value."
  - command: "c"
    output: "> /home/user/sizes.py(11)total_bytes()\n-> total += parse_size(size)"
    narration: "c (continue) runs until the next breakpoint. pdb shows the file, line number, and function, then the line it is about to run."
  - command: "p size, total"
    output: "('2G', 536870912)"
    narration: "Print several values at once as a tuple. The first size was added correctly: 512 MiB is 536870912 bytes."
  - command: "c"
    output: "> /home/user/sizes.py(11)total_bytes()\n-> total += parse_size(size)"
    narration: "On to the third item."
  - command: "p size"
    output: "'1.5G'"
    narration: "Here is the input that crashed the script."
  - command: "p size[:-1]"
    output: "'1.5'"
    narration: "Evaluate the same slice parse_size() uses. The number part is '1.5'."
  - command: "p int(size[:-1])"
    output: "*** ValueError: invalid literal for int() with base 10: '1.5'"
    narration: "Running the suspect call by hand reproduces the error without leaving the debugger. int() does not accept decimals, so parse_size() needs float() and a final int() around the product."
  - command: "q"
    output: "Traceback (most recent call last):\n  ...\nbdb.BdbQuit"
    narration: "q quits the debugger and stops the program. Python 3.12 reports the stop as a BdbQuit traceback; that is expected and not a new error."
```

The session above is from Python 3.12, where `breakpoint()` stops on the line **after** the call. Python 3.13 and later stop on the `breakpoint()` line itself, and Python 3.14 asks you to confirm before `q` kills the program. The commands work the same way.

The commands you will use most:

| Command | Action |
|---------|--------|
| `p expr` / `pp expr` | Print (or pretty-print) an expression |
| `n` | Next: run the current line, stepping over function calls |
| `s` | Step: run the current line, stepping into a function call |
| `c` | Continue until the next breakpoint |
| `r` | Run until the current function returns |
| `l` / `ll` | List source around the current line / list the whole function |
| `w` | Where: print the stack |
| `u` / `d` | Move up to the caller's frame / back down |
| `b file:line` | Set a breakpoint without editing the code |
| `interact` | Open a full Python shell with the current variables |
| `q` | Quit |

Pressing Enter on an empty prompt repeats the last command, which makes stepping with `n` quick.

!!! danger "Never ship a breakpoint()"
    A `breakpoint()` left in a script that runs from cron or a systemd service crashes it with `bdb.BdbQuit` the moment pdb reads end-of-input, and a script whose stdin is still open (a pipe, an SSH session) hangs waiting for a debugger command. Search for it before you commit (`grep -rn "breakpoint()" .`), and for scripts that must never stop, run them with `PYTHONBREAKPOINT=0` set, which turns every `breakpoint()` call into a no-op.

### Post-mortem debugging

You do not need to know in advance where a script will fail. Run it under pdb with `-c continue`, and it runs normally until an uncaught exception, then opens the debugger **at the line that raised**, with every variable intact:

```bash
python3 -m pdb -c continue report.py --since yesterday
```

When the prompt appears after the traceback, use `p` to look at variables, `u` to walk up into the callers, and `ll` to see the surrounding code. Typing `c` or `s` restarts the program from the top. Type `q` when you are done: Python 3.13 and later exit straight away, while 3.12 restarts the program once more and needs a second `q`.

In the interactive interpreter, `import pdb; pdb.pm()` does the same for the last exception that was raised.

---

## Other Diagnostic Tools

### Development mode

`python3 -X dev script.py` (Python 3.7+) turns on extra runtime checks that are too slow or noisy for production. It shows warnings that are hidden by default, including `ResourceWarning` for files and sockets you forgot to close:

```python
def read_first(path):
    return open(path).readline()     # the file is never closed


print(read_first(__file__).strip())
```

```text
$ python3 -X dev read_first.py
/home/user/read_first.py:2: ResourceWarning: unclosed file <_io.TextIOWrapper name='/home/user/read_first.py' mode='r' encoding='UTF-8'>
  return open(path).readline()     # the file is never closed
ResourceWarning: Enable tracemalloc to get the object allocation traceback
def read_first(path):
```

Without `-X dev`, the same script prints only the line it read, `def read_first(path):`, with no warning. Development mode also enables `faulthandler` and asyncio debug mode. Run your test suite with it now and then.

To turn warnings into exceptions so that a test run fails on them, add `-W error`. You can scope it to one category, such as `-W error::DeprecationWarning`, to catch use of APIs that a future Python will remove.

### Finding where a script hangs

A script that hangs produces no traceback at all. The [**`faulthandler`**](https://docs.python.org/3/library/faulthandler.html) module can dump the stack of every thread after a timeout:

```python
import faulthandler
import time

faulthandler.dump_traceback_later(2, exit=True)


def wait_for_lock():
    while True:
        time.sleep(0.5)


wait_for_lock()
```

```text
Timeout (0:00:02)!
Thread 0x<thread id> (most recent call first):
  File "/home/user/hang.py", line 9 in wait_for_lock
  File "/home/user/hang.py", line 12 in <module>
```

On Linux you can also register a signal so you can ask a running process for its stack on demand: `faulthandler.register(signal.SIGUSR1)` near the top of the script, then `kill -USR1 <pid>` when it seems stuck. Setting `PYTHONFAULTHANDLER=1` (or passing `-X faulthandler`) prints a Python traceback even when the interpreter itself crashes with a segfault, which usually means a C extension failed.

### Build a debugging command line

```command-builder
description: Build a python3 command for debugging a script
base: "python3"
options:
  - flag: ""
    type: select
    label: "Development mode"
    explanation: "-X dev shows hidden warnings such as ResourceWarning and enables faulthandler and asyncio debug checks. Python 3.7+."
    choices:
      - ["", "Off"]
      - ["-X dev", "On (-X dev)"]
  - flag: ""
    type: select
    label: "Warnings"
    explanation: "-W error turns every warning into an exception, so it fails loudly. -W always shows each warning every time instead of once per location."
    choices:
      - ["", "Default"]
      - ["-W error", "Treat warnings as errors"]
      - ["-W error::DeprecationWarning", "Treat only deprecations as errors"]
      - ["-W always", "Show every warning"]
  - flag: ""
    type: select
    label: "Crash tracebacks"
    explanation: "-X faulthandler prints a Python traceback even when the interpreter crashes with a segfault. -X dev already includes it."
    choices:
      - ["", "Off"]
      - ["-X faulthandler", "On (-X faulthandler)"]
  - flag: ""
    type: select
    label: "Debugger"
    explanation: "-m pdb starts the script paused at its first line. Adding -c continue runs it normally and only opens the debugger if an exception goes uncaught."
    choices:
      - ["", "No debugger"]
      - ["-m pdb", "Start paused under pdb"]
      - ["-m pdb -c continue", "Post-mortem on crash"]
  - flag: ""
    type: text
    label: "Script and arguments"
    placeholder: "latency.py latency.log"
    explanation: "The script comes after all interpreter options. Anything after it is passed to the script in sys.argv."
```

---

## Check Your Understanding

```quiz
question: "A long-running script wraps its main loop in `try: ... except: pass`. What problem does the bare `except:` cause?"
type: multiple-choice
options:
  - text: "It only catches exceptions that inherit from Exception, so OSError slips through."
    feedback: "The opposite. A bare except catches everything, including OSError."
  - text: "It also catches KeyboardInterrupt and SystemExit, so Ctrl+C and sys.exit() no longer stop the script."
    correct: true
    feedback: "Correct. A bare except is the same as except BaseException. KeyboardInterrupt and SystemExit inherit from BaseException but not from Exception, so except Exception would let them through while still catching ordinary errors."
  - text: "It is a syntax error in Python 3."
    feedback: "A bare except is still valid syntax in Python 3. It is a bad habit, not an error."
  - text: "It prevents finally blocks from running."
    feedback: "finally blocks run regardless of how exceptions are caught."
```

```quiz
question: "A traceback shows two exceptions joined by \"During handling of the above exception, another exception occurred\". What does that tell you?"
type: multiple-choice
options:
  - text: "The code deliberately wrapped the first exception using raise ... from."
    feedback: "raise ... from produces a different message: \"The above exception was the direct cause of the following exception\"."
  - text: "The same exception was raised twice by two different threads."
    feedback: "Chained tracebacks describe one sequence of errors in one thread."
  - text: "A second error happened while an except or finally block was handling the first one, which often means the error-handling code itself has a bug."
    correct: true
    feedback: "Correct. This is implicit chaining: the first exception is stored on the second one's __context__. A common cause is a finally block that uses a variable the failed try block never assigned."
  - text: "Python retried the failing line and it failed again."
    feedback: "Python never retries a line on its own. Retrying is something your code has to do."
```

```quiz
question: "You want to run a script normally and only drop into the debugger, at the failing line, if it crashes. Which command does that?"
type: multiple-choice
options:
  - text: "python3 -m pdb script.py"
    feedback: "This starts the debugger paused at the script's first line, so you have to continue manually before anything runs."
  - text: "python3 -X dev script.py"
    feedback: "Development mode adds runtime checks and warnings, but it does not open a debugger."
  - text: "python3 -m pdb -c continue script.py"
    correct: true
    feedback: "Correct. -c continue runs the continue command at startup, so the script runs at full speed. If an exception goes uncaught, pdb enters post-mortem mode at the line that raised it."
  - text: "PYTHONBREAKPOINT=1 python3 script.py"
    feedback: "PYTHONBREAKPOINT controls what breakpoint() calls do (0 disables them). It does not catch crashes."
```

---

## Exercises

```exercise
title: "Report Config Errors by Line Number"
difficulty: intermediate
scenario: |
  A worker reads its limits from a file of `key = number` lines, skipping blank lines and lines starting with `#`:

  ```text
  # worker limits
  max_workers = 8
  timeout = thirty
  ```

  Today a bad value produces `ValueError: invalid literal for int() with base 10: ' thirty'`, which does not say which file or line is wrong. Write `settings.py` so that:

  1. A `ConfigError` exception class stores `path` and `lineno` attributes and has a message like `limits.conf line 3: expected key = number, got 'timeout = thirty'`.
  2. `load_settings(path)` returns a dict such as `{'max_workers': 8}` and raises `ConfigError` for any line that is not `key = number`, including a line with no `=` at all.
  3. The original `ValueError` stays attached to the `ConfigError` so it can be inspected.
  4. `main()` prints `error: <message>` to stderr and returns exit code 2 on a `ConfigError`, or prints the settings and returns 0.
hints:
  - "Both failures are ValueErrors: unpacking `line.split('=', 1)` into two names fails when there is no `=`, and `int()` fails on a non-number. One except ValueError clause covers both."
  - "Use `enumerate(f, start=1)` to get line numbers that match what an editor shows."
  - "Call `super().__init__(message)` in `ConfigError.__init__` so `str(err)` returns the message, then store path and lineno as attributes."
  - "Raise with `raise ConfigError(...) from err` so the ValueError ends up on `__cause__`."
solution: |
  ```python
  import sys


  class ConfigError(Exception):
      def __init__(self, path, lineno, message):
          super().__init__(f"{path} line {lineno}: {message}")
          self.path = path
          self.lineno = lineno


  def load_settings(path):
      settings = {}
      with open(path) as f:
          for lineno, line in enumerate(f, start=1):
              line = line.strip()
              if not line or line.startswith("#"):
                  continue
              try:
                  key, value = line.split("=", 1)
                  settings[key.strip()] = int(value)
              except ValueError as err:
                  raise ConfigError(path, lineno, f"expected key = number, got {line!r}") from err
      return settings


  def main():
      try:
          settings = load_settings(sys.argv[1])
      except ConfigError as err:
          print(f"error: {err}", file=sys.stderr)
          return 2
      print(settings)
      return 0


  if __name__ == "__main__":
      sys.exit(main())
  ```

  Run against the example file:

  ```text
  $ python3 settings.py limits.conf
  error: limits.conf line 3: expected key = number, got 'timeout = thirty'
  $ echo $?
  2
  ```

  `int()` ignores the spaces around the number, so `int(" 8")` works and no extra stripping of the value is needed. A caller that wants the low-level detail can read `err.__cause__`, which here is `ValueError("invalid literal for int() with base 10: ' thirty'")`. Only `ValueError` is caught: a missing file still raises `FileNotFoundError` with its own clear message.
```

```exercise
title: "Find a Crash with Post-mortem Debugging"
difficulty: intermediate
scenario: |
  `latency.py` averages response times from a log of `host milliseconds` lines:

  ```python
  import sys


  def parse(line):
      host, ms = line.split()
      return host, float(ms)


  def average(path):
      total = 0.0
      count = 0
      with open(path) as f:
          for line in f:
              host, ms = parse(line)
              total += ms
              count += 1
      return total / count


  print(f"average: {average(sys.argv[1]):.1f} ms")
  ```

  Running `python3 latency.py latency.log` fails with `ValueError: not enough values to unpack (expected 2, got 0)`. The log has hundreds of lines in production, so reading it by eye is not practical.

  Without adding any print statements or `breakpoint()` calls:

  1. Open the debugger at the point of the crash.
  2. Find out what the offending line of the log contained.
  3. Find out how many lines had been processed successfully before it.
  4. Fix `average()` so the script handles this kind of line.
hints:
  - "Run the script under pdb so it only stops when an exception goes uncaught."
  - "In post-mortem mode you start in the frame that raised, which is parse(). Its line argument is right there."
  - "count lives in average(), one frame up the stack. Use u to move up before printing it."
  - "Think about what `''.split()` and `'\\n'.split()` return."
solution: |
  Start the script under pdb with `-c continue`, so it runs normally and enters post-mortem mode when it crashes:

  ```text
  $ python3 -m pdb -c continue latency.py latency.log
  Traceback (most recent call last):
    ...
    File "/home/user/latency.py", line 5, in parse
      host, ms = line.split()
      ^^^^^^^^
  ValueError: not enough values to unpack (expected 2, got 0)
  Uncaught exception. Entering post mortem debugging
  Running 'cont' or 'step' will restart the program
  > /home/user/latency.py(5)parse()
  -> host, ms = line.split()
  (Pdb) p line
  '\n'
  (Pdb) u
  > /home/user/latency.py(14)average()
  -> host, ms = parse(line)
  (Pdb) p count
  2
  (Pdb) q
  Post mortem debugger finished. The /home/user/latency.py will be restarted
  > /home/user/latency.py(1)<module>()
  -> import sys
  (Pdb) q
  ```

  (On Python 3.13 and later the first `q` exits, so you will not see the restart.)

  The failing line is empty (`'\n'`), and two lines were processed before it, so it is line 3 of the log. `'\n'.split()` returns an empty list, which cannot be unpacked into two names.

  Skip blank lines before parsing:

  ```python
  for line in f:
      if not line.strip():
          continue
      host, ms = parse(line)
  ```

  Notice the second bug waiting behind the first: a log with no data lines at all would make `total / count` raise `ZeroDivisionError`. Returning `0.0` or raising a clear error when `count` is 0 closes that gap too.
```

---

## Further Reading

- [Python Tutorial: Errors and Exceptions](https://docs.python.org/3/tutorial/errors.html) - the official walkthrough of try, raise, chaining, and exception groups
- [Built-in Exceptions](https://docs.python.org/3/library/exceptions.html) - the full hierarchy and what each exception means
- [pdb Documentation](https://docs.python.org/3/library/pdb.html) - every debugger command and command-line option
- [Python Development Mode](https://docs.python.org/3/library/devmode.html) - exactly what -X dev turns on
- [Logging HOWTO](https://docs.python.org/3/howto/logging.html) - configuring loggers, handlers, and formatters
- [PEP 654](https://peps.python.org/pep-0654/) - the design of exception groups and except*

---

**Previous:** [Functions and Modules](functions-and-modules.md) | **Next:** [Regular Expressions](regular-expressions.md) | [Back to Index](README.md)

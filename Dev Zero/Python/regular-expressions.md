---
description: "Python regular expressions with the re module: raw strings, match vs search vs fullmatch, groups, substitution, flags, compiled patterns, and parsing real log files."
difficulty: intermediate
time_estimate: "40 min"
prerequisites:
  - error-handling-and-debugging
learning_outcomes:
  - "Choose between search, match, fullmatch, findall, and finditer for a task"
  - "Extract fields with named groups and read them from Match objects"
  - "Transform text with re.sub, including replacement functions"
  - "Write readable patterns with re.VERBOSE and avoid Python-specific regex traps"
tags:
  - python
  - programming
  - regex
  - text-processing
---
# Regular Expressions

**Version:** 0.1
**Year:** 2026

---

## Copyright Notice

Copyright (c) 2025-2026 Ryan Thomas Robson / Robworks Software LLC. Licensed under [CC BY-NC-ND 4.0](../../LICENSE-CONTENT). You may share this material for non-commercial purposes with attribution, but you may not distribute modified versions.

---

Regular expressions are a language of their own, and the syntax is mostly the same everywhere: `\d+`, `[a-z]`, `(...)`, `*?`. If you need the syntax itself, [Regular Expressions](../../Linux Essentials/regular-expressions.md) in Linux Essentials covers metacharacters, classes, quantifiers, anchors, and greedy versus lazy matching, and the [Perl guide](../Perl/regular-expressions.md) goes deeper into how the engine backtracks.

This guide is about using them from Python. The [**`re`**](https://docs.python.org/3/library/re.html) module has its own API, its own defaults, and a few traps that only exist in Python: string escaping, which function to call, what `findall` returns, and how `$` treats a trailing newline. It finishes with a log parser you can adapt to your own files.

The examples were run on Python 3.12. Features that need a newer Python are marked.

---

## Raw Strings

Write every pattern as a **raw string**, with an `r` before the opening quote: `r"\d+"`, not `"\d+"`.

Python processes backslash escapes in ordinary strings *before* `re` ever sees the pattern. Sometimes that happens to work: `"\d"` is not a Python escape, so the backslash survives. Since Python 3.12 that still works but prints `SyntaxWarning: invalid escape sequence '\d'`, and a future version will make it an error. Earlier versions accepted it silently.

The dangerous case is a sequence that *is* a valid Python escape. `\b` means "word boundary" to `re`, but in a normal string it is a backspace character:

```python
>>> re.findall("\bcat\b", "a cat sat")
[]
>>> re.findall(r"\bcat\b", "a cat sat")
['cat']
```

The first pattern looks for backspace, `cat`, backspace. It finds nothing and raises no warning, because `"\b"` is a perfectly valid string. The same trap applies to replacement strings: `"\1"` in a normal string is the control character `\x01`, not a reference to group 1. With raw strings, what you type is exactly what `re` receives.

---

## Searching and Matching

The `re` module has three functions for testing a single string, and the difference between them is where the match is allowed to be:

| Function | Matches |
|----------|---------|
| `re.search(p, s)` | Anywhere in the string (first occurrence) |
| `re.match(p, s)` | Only at the start of the string |
| `re.fullmatch(p, s)` | Only if the pattern covers the entire string |

Each returns a **Match object** on success or `None` on failure, so the usual pattern is an `if` check:

```python
if m := re.search(r"error code (\d+)", line):
    print("code", m.group(1))
```

The `:=` (assignment expression, Python 3.8+) assigns and tests in one line. Without it, assign `m` first and then write `if m:`.

```terminal
scenario: "Compare search, match, and fullmatch in the Python REPL"
prompt: ">>> "
steps:
  - command: "import re"
    output: ""
    narration: "Start python3 with no arguments to get the interactive prompt, then import the module. An import prints nothing on success."
  - command: 'print(re.match(r"\d+", "port 8080"))'
    output: "None"
    narration: "match only looks at the start of the string, and the string starts with 'port', not a digit. This is the most common surprise in the re module: match is not 'find a match'."
  - command: 're.search(r"\d+", "port 8080")'
    output: "<re.Match object; span=(5, 9), match='8080'>"
    narration: "search scans the whole string and returns the first match. span is the start and end index of the matched text."
  - command: 're.match(r"^\d+$", "8080\n")'
    output: "<re.Match object; span=(0, 4), match='8080'>"
    narration: "A validation pattern anchored with ^ and $ accepts '8080' followed by a newline, because $ also matches just before a newline at the end of the string. Input read from a file or stdin often ends with exactly that newline."
  - command: 'print(re.fullmatch(r"\d+", "8080\n"))'
    output: "None"
    narration: "fullmatch requires the pattern to cover every character, newline included. Use it, or end the pattern with \\Z, whenever you validate input."
  - command: 're.findall(r"\d+", "port ٨٠٨٠")'
    output: "['٨٠٨٠']"
    narration: "In Python 3, \\d matches any Unicode decimal digit, including Arabic-Indic digits. int() accepts them too, but your database, firewall, or config file may not."
  - command: 're.findall(r"\d+", "port ٨٠٨٠", re.ASCII)'
    output: "[]"
    narration: "The re.ASCII flag restricts \\d, \\w, \\s, and \\b to ASCII. Use it when a pattern must only accept 0-9, or write [0-9] explicitly."
```

`$` matching before a final newline is easy to miss in code review. If a regex is guarding something (a hostname written into a config file, a value passed to a shell command), validate with `re.fullmatch()` and strip input deliberately rather than relying on `^...$`.

---

## Working with Match Objects

A Match object holds everything about one match. Groups are numbered from 1 in the order their opening parentheses appear; group 0 is the whole match. **Named groups**, written `(?P<name>...)`, make longer patterns far easier to read:

```python
line = "web01 503 upstream timed out"
m = re.search(r"(?P<host>\S+) (?P<code>\d{3})", line)
```

```python
>>> m.group(0)
'web01 503'
>>> m.group("host"), m["code"]
('web01', '503')
>>> m.groups()
('web01', '503')
>>> m.groupdict()
{'host': 'web01', 'code': '503'}
>>> m.span("code")
(6, 9)
```

| Method | Returns |
|--------|---------|
| `m.group(n)` or `m[n]` | One group by number or name |
| `m.groups()` | A tuple of every group |
| `m.groupdict()` | A dict of the named groups |
| `m.start(n)`, `m.end(n)`, `m.span(n)` | Where the group sits in the string |

A group that did not take part in the match (for example, an optional `(...)?` that was skipped) returns `None`.

---

## Finding Every Match

`re.findall()` returns all matches as a list, and its return type changes with the number of groups in the pattern:

```python
>>> re.findall(r"\w+=\d+", "cpu=4 mem=16")
['cpu=4', 'mem=16']
>>> re.findall(r"(\w+)=(\d+)", "cpu=4 mem=16")
[('cpu', '4'), ('mem', '16')]
```

With no groups, you get the matched strings. With one group, you get that group's text. With two or more, you get tuples. Adding a pair of parentheses for grouping can therefore change what your code receives. When you need parentheses only to group, not to capture, use a **non-capturing group** `(?:...)`:

```python
>>> re.findall(r"(?:GET|POST) (\S+)", 'GET /a POST /b')
['/a', '/b']
```

`re.finditer()` yields Match objects instead, one at a time. Use it when you need named groups, positions, or more than one field per match, or when the input is large:

```python
for m in re.finditer(r"(?P<key>\w+)=(?P<value>\S+)", "cpu=4 mem=16"):
    print(m["key"], "->", m["value"])
```

### Backreferences

A **backreference** matches the same text a group already matched. Write `\1` for a numbered group, or `(?P=name)` for a named one:

```python
>>> re.findall(r"\b(\w+) \1\b", "the the cat sat sat")
['the', 'sat']
```

This finds doubled words, a classic typo in documentation and commit messages.

---

## Substitution

`re.sub(pattern, replacement, string)` replaces every match. In the replacement string, `\1` or `\g<name>` inserts a group, and `\g<0>` inserts the whole match:

```python
>>> re.sub(r"(?P<y>\d{4})-(?P<m>\d\d)-(?P<d>\d\d)", r"\g<d>/\g<m>/\g<y>", "2028-03-14")
'14/03/2028'
```

Pass `count=1` to replace only the first match. `re.subn()` does the same work and returns a tuple of the new string and the number of replacements, which is handy for reporting "changed 12 lines".

### Replacement functions

The replacement can be a **function** instead of a string. It receives each Match object and returns the text to insert, so the replacement can depend on what was matched:

```python
>>> re.sub(r"\d+", lambda m: str(int(m[0]) * 2), "3 web, 4 db")
'6 web, 8 db'
```

This is how you do anything a fixed replacement string cannot: arithmetic, lookups in a dict, masking part of a value, or leaving a match unchanged after checking it in code.

### Escaping user input

If part of a pattern comes from a variable, pass it through `re.escape()` first, so characters like `.` and `+` are matched literally:

```python
>>> re.escape("10.0.0.1")
'10\\.0\\.0\\.1'
>>> hosts = ["web01.prod", "db01.prod"]
>>> pattern = "|".join(re.escape(h) for h in hosts)
```

Without `re.escape`, the `.` in `10.0.0.1` matches any character, so `10x0y0z1` would match too.

---

## Splitting

`re.split()` splits on a pattern instead of a fixed string, which handles inconsistent separators in one pass:

```python
>>> re.split(r"\s*[,;]\s*", "web01 , web02;web03")
['web01', 'web02', 'web03']
```

If the pattern contains a capture group, the separators are kept in the result, interleaved with the pieces:

```python
>>> re.split(r"(,)", "a,b")
['a', ',', 'b']
```

Pass `maxsplit=1` to split only at the first match. For a single fixed separator, the plain `str.split()` method is simpler and faster.

---

## Flags

Flags change how a pattern is interpreted. Pass them as the last argument, or to `re.compile()`:

| Flag | Short | Effect |
|------|-------|--------|
| `re.IGNORECASE` | `re.I` | Case-insensitive matching |
| `re.MULTILINE` | `re.M` | `^` and `$` match at the start and end of every line, not just the string |
| `re.DOTALL` | `re.S` | `.` also matches a newline |
| `re.VERBOSE` | `re.X` | Whitespace and `#` comments in the pattern are ignored |
| `re.ASCII` | `re.A` | `\d`, `\w`, `\s`, `\b` match ASCII only |

Combine flags with the bitwise OR operator:

```python
errors = re.findall(r"^ERROR .*$", log_text, re.MULTILINE | re.IGNORECASE)
```

A flag can also go inside the pattern at the very start, as `(?i)` or `(?m)`. That is useful when the pattern is stored in a config file and you cannot pass flags in code.

### Readable patterns with re.VERBOSE

`re.VERBOSE` is the single best habit for patterns longer than a few characters. It lets you split the pattern over lines and comment each part:

```python
DATE = re.compile(r"""
    (?P<year>\d{4}) -     # 4-digit year
    (?P<month>\d{2}) -    # month
    (?P<day>\d{2})        # day
""", re.VERBOSE)
```

In verbose mode, all unescaped whitespace is ignored, so match a literal space with a character class like `[ ]` or by putting a backslash before the space. Use `\s` only when any whitespace character (tab, newline) is acceptable. A `#` outside a character class starts a comment.

---

## Compiled Patterns

`re.compile()` turns a pattern into a pattern object with the same methods: `pat.search(s)`, `pat.findall(s)`, `pat.sub(r, s)`, and so on.

```python
STATUS = re.compile(r"\s(?P<status>[1-5]\d\d)\s")

for line in log:
    if m := STATUS.search(line):
        ...
```

The module-level functions also compile the pattern, and `re` keeps recently used patterns in a cache, so calling `re.search(r"...", line)` in a loop does not recompile on every iteration. Compiling it yourself saves the cache lookup, which is measurable in a hot loop but rarely matters otherwise. The real benefits are readability and reuse: a named constant at the top of the module documents what the pattern is for, and every function that needs it shares the same object.

Pattern methods also accept `pos` and `endpos` arguments to search only part of a string, which module-level functions do not.

---

## Python-Specific Limits

### Lookbehind must be fixed width

Lookahead `(?=...)` and lookbehind `(?<=...)` work as described in the [Linux Essentials guide](../../Linux Essentials/regular-expressions.md#lookahead-and-lookbehind), with one Python restriction: everything inside a lookbehind must match a **fixed number of characters**.

```python
>>> re.compile(r"(?<=\d+)GB")
Traceback (most recent call last):
  ...
re.error: look-behind requires fixed-width pattern
```

Alternatives of the same length are fine, such as `(?<=GB|MB)`. Alternatives of different lengths, such as `(?<=GB|KiB)`, are not. Split them into separate lookbehinds instead: `(?:(?<=GB)|(?<=KiB))`. Often the simpler fix is to drop the lookbehind and use a capture group around the part you want.

Python 3.13 renamed the exception to `re.PatternError`. `re.error` still works as an alias, so `except re.error` is the portable spelling.

### Catastrophic backtracking

A pattern with nested quantifiers, such as `(a+)+$`, can take exponential time on input that almost matches. Against a string of `a` characters followed by `!`, each extra character roughly doubles the time. At around 35 characters, one call can stall a script for minutes. The [Perl guide](../Perl/regular-expressions.md#catastrophic-backtracking) explains why the engine does this.

Python's `re` has no timeout, so the defense is in the pattern and the input:

- Avoid a quantifier applied to a group that itself ends in a quantifier, like `(\w+\s?)+`.
- Prefer specific classes (`[^"]*`) to `.*` when you know what the field cannot contain.
- Limit input length before matching untrusted data.
- On Python 3.11 and later, use **atomic groups** `(?>...)` or **possessive quantifiers** `*+`, `++`, `?+`. Both refuse to give back characters once matched, which removes the exponential retries. On Python 3.10 and earlier, compiling them raises `re.error`.

---

## When Not to Use a Regex

A regex is the right tool for pulling structured pieces out of semi-structured text. For many everyday tasks, something simpler is clearer, faster, and more correct:

| Task | Use instead |
|------|-------------|
| Does a string start or end with a prefix? | `s.startswith("ERROR")`, `s.endswith(".log")` |
| Is a substring present? | `"timeout" in line` |
| Split on one fixed separator | `line.split(",")` |
| Validate an IP address | `ipaddress.ip_address(value)` |
| Parse a URL | `urllib.parse.urlsplit(url)` |
| Parse CSV or JSON | the `csv` and `json` modules |

The IP case is a good example. A pattern like `(?:\d{1,3}\.){3}\d{1,3}` happily accepts `999.1.1.1`. The [**`ipaddress`**](https://docs.python.org/3/library/ipaddress.html) module knows the real rules, handles IPv6, and raises `ValueError` with a clear message: `'10.0.0.256' does not appear to be an IPv4 or IPv6 address`. Use a regex to *find* candidate addresses in a log, then `ipaddress` to *validate* them.

---

## Putting It Together: Parsing an Access Log

This script reads a web server access log in the widely used Combined Log Format, counts responses by status code, and lists the paths that produced the most server errors. A sample line looks like this:

```text
203.0.113.7 - - [14/Mar/2028:09:15:03 +0000] "GET /api/v1/hosts HTTP/1.1" 503 512 "-" "curl/8.5.0"
```

```code-walkthrough
language: python
title: Access Log Statistics with a Verbose Pattern
code: |
  import re
  import sys
  from collections import Counter

  LINE = re.compile(r"""
      (?P<ip>\S+) \s+ \S+ \s+ \S+ \s+          # client address, identity, user
      \[ (?P<time>[^\]]+) \] \s+               # [timestamp]
      " (?P<method>[A-Z]+) \s+ (?P<path>\S+)   # "GET /path
      \s+ [^"]* " \s+                          # HTTP/1.1"
      (?P<status>\d{3}) \s+                    # status code
      (?P<size>\d+|-)                          # bytes sent, or - for none
  """, re.VERBOSE)


  def parse(path):
      statuses = Counter()
      errors = Counter()
      skipped = 0
      with open(path) as f:
          for line in f:
              m = LINE.match(line)
              if m is None:
                  skipped += 1
                  continue
              statuses[m["status"]] += 1
              if m["status"].startswith("5"):
                  errors[m["path"]] += 1
      return statuses, errors, skipped


  def main():
      statuses, errors, skipped = parse(sys.argv[1])
      for status, count in sorted(statuses.items()):
          print(f"{status}  {count}")
      for path, count in errors.most_common(3):
          print(f"5xx {count:>3}  {path}")
      if skipped:
          print(f"skipped {skipped} unparsable lines", file=sys.stderr)


  if __name__ == "__main__":
      main()
annotations:
  - line: 5
    text: "Compile once at module level, as a raw triple-quoted string so the pattern can span lines and keep its backslashes."
  - line: 6
    text: "In verbose mode, spaces are ignored, so every gap between fields is an explicit \\s+. The identity and user fields are usually '-', and \\S+ accepts anything without spaces."
  - line: 7
    text: "[^\\]]+ means 'one or more characters that are not a closing bracket', which stops exactly at the end of the timestamp. That is safer and faster than a lazy .*?."
  - line: 8
    text: "The request line is quoted. [A-Z]+ takes the method and \\S+ takes the path."
  - line: 9
    text: "[^\"]* skips the protocol without caring whether it is HTTP/1.1 or HTTP/2.0, and stops at the closing quote."
  - line: 11
    text: "The size is a number, or '-' when no body was sent (a 304, for example). Alternation inside the group accepts either."
  - line: 12
    text: "Close the pattern and pass re.VERBOSE. The referrer and user agent at the end of the line are not needed, and match() does not require the pattern to cover the whole line."
  - line: 21
    text: "match() anchors at the start of each line. One compiled pattern is reused for every line of the file."
  - line: 22
    text: "Count lines that do not fit instead of crashing on them. Real logs contain rotation markers, truncated lines, and requests from broken clients."
  - line: 25
    text: "Named groups make the code read like the log format: m['status'], not m.group(5)."
  - line: 35
    text: "Counter.most_common(3) returns the three paths with the most 5xx responses."
  - line: 38
    text: "Report skipped lines on stderr, so they are visible but do not mix with the statistics if stdout is piped to another tool."
```

Running it against a short sample:

```text
$ python3 logstats.py access.log
200  2
404  1
502  1
503  2
5xx   2  /api/v1/hosts
5xx   1  /api/v1/deploy
skipped 1 unparsable lines
```

To adapt it for another log format, change only the `LINE` pattern and the field names the loop reads. Test the pattern on a few real lines with `LINE.match(line).groupdict()` in the REPL before running it over the whole file.

---

## Check Your Understanding

```quiz
question: 'Which call returns a match for the string "port 8080"?'
type: multiple-choice
options:
  - text: 're.match(r"\d+", "port 8080")'
    feedback: "match only tries at the start of the string. The string starts with 'port', so it returns None."
  - text: 're.fullmatch(r"\d+", "port 8080")'
    feedback: "fullmatch requires the pattern to cover the whole string, and 'port ' is not digits."
  - text: 're.search(r"\d+", "port 8080")'
    correct: true
    feedback: "Correct. search scans the whole string and returns the first place the pattern matches, here '8080' at span (5, 9)."
  - text: 're.match(r"^\d+$", "port 8080")'
    feedback: "The ^ anchor and match() both require digits at the start of the string."
```

```quiz
question: 'What does re.findall(r"(\w+)@(\w+)", "alice@web01 bob@db01") return?'
type: multiple-choice
options:
  - text: "['alice@web01', 'bob@db01']"
    feedback: "That is what you would get with no capture groups. With groups, findall returns the groups instead of the whole match."
  - text: "[('alice', 'web01'), ('bob', 'db01')]"
    correct: true
    feedback: "Correct. With two or more groups, findall returns one tuple per match, holding each group's text. Use (?:...) for grouping that should not change the result."
  - text: "A list of Match objects"
    feedback: "That is what finditer gives you (as an iterator). findall returns strings or tuples of strings."
  - text: "['alice', 'web01', 'bob', 'db01']"
    feedback: "findall does not flatten groups into one list. Each match becomes a tuple."
```

```quiz
question: 'A script validates hostnames with re.match(r"^[a-z0-9.-]+$", name) and then writes them into a config file. Which input gets through even though it should not?'
type: multiple-choice
options:
  - text: '"web01.example.com"'
    feedback: "This is a valid hostname, and accepting it is correct."
  - text: '"WEB01"'
    feedback: "Uppercase letters are not in [a-z], so this input is rejected."
  - text: '"web01\n" (with a trailing newline)'
    correct: true
    feedback: "Correct. $ matches just before a newline at the end of the string, so the newline slips through and ends up in the config file. Use re.fullmatch(r\"[a-z0-9.-]+\", name), or end the pattern with \\Z, for validation."
  - text: '"" (an empty string)'
    feedback: "The + quantifier requires at least one character, so an empty string is rejected."
```

---

## Exercises

```exercise
title: "Find the Slowest Service in a logfmt Log"
difficulty: intermediate
scenario: |
  Your application writes **logfmt** lines: space-separated `key=value` pairs, with values in double quotes when they contain spaces.

  ```text
  ts=2028-03-14T09:15:02Z level=info service=api duration_ms=41 msg="list hosts"
  ts=2028-03-14T09:15:03Z level=warn service=api duration_ms=1830 msg="slow query on hosts table"
  ts=2028-03-14T09:15:04Z level=info service=auth duration_ms=12 msg="token refreshed"
  ts=2028-03-14T09:15:05Z level=error service=deploy duration_ms=5021 msg="rollout timed out"
  ts=2028-03-14T09:15:06Z level=info service=auth duration_ms=9 msg="login ok"
  ts=2028-03-14T09:15:07Z level=info msg="config reloaded"
  ```

  Write `logfmt.py` that takes the log path as an argument and:

  1. Parses each line into a dict of fields with one compiled pattern and `finditer`. A quoted value such as `msg="list hosts"` must come out as `list hosts`, without the quotes.
  2. Skips lines that have no `service` or no `duration_ms` field.
  3. Prints one line per service with its maximum and average duration and the number of requests, slowest service (by maximum) first.
hints:
  - "A value is either a quoted string or a run of non-space characters. Alternation handles both: (?P<value>\"[^\"]*\"|\\S+). Put the quoted alternative first."
  - "A dict comprehension over PAIR.finditer(line) builds the fields dict in one line. str.strip('\"') removes the surrounding quotes."
  - "collections.defaultdict(list) collects all durations per service. Convert duration_ms with int() before storing it."
  - "Sort with key=lambda kv: -max(kv[1]) to put the largest maximum first."
solution: |
  ```python
  import re
  import sys
  from collections import defaultdict

  PAIR = re.compile(r'(?P<key>\w+)=(?P<value>"[^"]*"|\S+)')


  def fields(line):
      return {m["key"]: m["value"].strip('"') for m in PAIR.finditer(line)}


  def main():
      slow = defaultdict(list)
      with open(sys.argv[1]) as f:
          for line in f:
              rec = fields(line)
              if "service" in rec and "duration_ms" in rec:
                  slow[rec["service"]].append(int(rec["duration_ms"]))
      for service, times in sorted(slow.items(), key=lambda kv: -max(kv[1])):
          print(f"{service:<8} max={max(times):>5}ms  avg={sum(times) / len(times):>7.1f}ms  n={len(times)}")


  if __name__ == "__main__":
      main()
  ```

  ```text
  $ python3 logfmt.py app.log
  deploy   max= 5021ms  avg= 5021.0ms  n=1
  api      max= 1830ms  avg=  935.5ms  n=2
  auth     max=   12ms  avg=   10.5ms  n=2
  ```

  The quoted alternative comes first so that `msg="list hosts"` is taken as one value. If `\S+` came first, it would match `"list` and stop at the space. The last line has no `service`, so it is skipped.
```

```exercise
title: "Redact a Log Before Sharing It"
difficulty: intermediate
scenario: |
  You need to attach a log excerpt to a public bug report, but it contains client IP addresses and credentials:

  ```text
  login from 203.0.113.7 user=alice password=hunter2hunter2
  retry via 198.51.100.23 API_KEY=sk_live_9f8e7d6c token=abc
  ```

  Write `redact.py` that reads text on stdin and writes it to stdout with:

  1. The last octet of every IPv4 address replaced by `x` (`203.0.113.7` becomes `203.0.113.x`).
  2. The value of every `password`, `token`, or `api_key` field masked, in any letter case. Values longer than 8 characters keep their first 4 characters and mask the rest with `*`. Shorter values are masked completely, so a short secret is never revealed.
  3. Everything else left unchanged.
hints:
  - "For the IP addresses, capture the first three octets as one group and replace the whole match with that group plus .x. A fixed replacement string with \\1 is enough."
  - "Use \\b at both ends of the IP pattern so it does not start or stop in the middle of a longer number."
  - "The masking rule depends on the length of the value, so a fixed replacement string cannot express it. Pass a function to sub()."
  - "re.IGNORECASE makes the key match API_KEY as well as api_key. Capture the key so the output keeps its original spelling."
solution: |
  ```python
  import re
  import sys

  IPV4 = re.compile(r"\b(\d{1,3}\.\d{1,3}\.\d{1,3})\.\d{1,3}\b")
  SECRET = re.compile(r"\b(?P<key>password|token|api_key)=(?P<value>\S+)", re.IGNORECASE)


  def mask_secret(m):
      value = m["value"]
      if len(value) > 8:
          masked = value[:4] + "*" * (len(value) - 4)
      else:
          masked = "*" * len(value)
      return f"{m['key']}={masked}"


  def redact(text):
      text = IPV4.sub(r"\1.x", text)
      return SECRET.sub(mask_secret, text)


  if __name__ == "__main__":
      sys.stdout.write(redact(sys.stdin.read()))
  ```

  ```text
  $ python3 redact.py < session.log
  login from 203.0.113.x user=alice password=hunt**********
  retry via 198.51.100.x API_KEY=sk_l************ token=***
  ```

  The IP replacement is a plain string because it never changes shape. The secret replacement needs a function because the output depends on each value's length. Because the key is captured, `API_KEY` keeps its uppercase spelling in the output.
```

---

## Further Reading

- [re module documentation](https://docs.python.org/3/library/re.html) - every function, flag, and syntax element Python supports
- [Regular Expression HOWTO](https://docs.python.org/3/howto/regex.html) - the official tutorial, including common problems
- [Regular Expressions in Linux Essentials](../../Linux Essentials/regular-expressions.md) - the pattern syntax itself, with grep and sed
- [ipaddress module documentation](https://docs.python.org/3/library/ipaddress.html) - parsing and validating IPv4 and IPv6 addresses
- [regex101](https://regex101.com/) - test a pattern against sample text, with the Python flavor selected

---

**Previous:** [Error Handling and Debugging](error-handling-and-debugging.md) | **Next:** [Networking and HTTP](networking-and-http.md) | [Back to Index](README.md)

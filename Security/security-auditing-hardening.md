---
description: "Audit and harden a Linux server: CIS benchmarks, Lynis scans, sysctl and systemd hardening, file integrity monitoring with AIDE, and activity logging with auditd."
difficulty: advanced
time_estimate: "60 min"
prerequisites: []
learning_outcomes:
  - "Run a Lynis audit, decide which findings to fix and which to accept, and track the result over time"
  - "Apply a baseline of kernel, patching, and service sandboxing settings and measure the difference"
  - "Build an AIDE baseline, read a change report, and keep the database trustworthy"
  - "Write auditd rules that record who changed a file or ran a command, and search the results"
tags:
  - security
  - hardening
  - auditing
  - auditd
  - linux
---
# Security Auditing and Hardening

**Hardening** means reducing what an attacker can reach and what they can do once they reach it. **Auditing** means checking that the hardening is really in place, and noticing when something changes. This guide covers both: a standard to measure against, a scanner that finds the gaps, the settings that close them, and two tools that tell you when a file changes and who changed it.

The other guides in this section harden one thing in depth, such as [SSH](ssh-hardening.md). This one covers the rest of the server.

The commands were tested on Debian 13 with Lynis 3.1.4, AIDE 0.19.1, and auditd 4.0.2. Package names and file locations on RHEL-family systems are noted where they differ.

---

## What "Hardened" Means

Without a written standard, hardening is a list of things somebody remembered. Benchmarks give you a list that other people have argued over.

The [**CIS Benchmarks**](https://www.cisecurity.org/cis-benchmarks) are the most widely used. The Center for Internet Security publishes one per operating system and per major application, as a free PDF after registration. Each benchmark is a few hundred recommendations, and each recommendation has a rationale, a command to check it, and a command to fix it.

Recommendations come in two profiles:

| Profile | Intent |
|---------|--------|
| Level 1 | Settings that are practical on almost any server and rarely break anything |
| Level 2 | Stricter settings for sensitive environments, with a real chance of breaking something |

Start with Level 1. Treat every recommendation as a question to answer, not an order. A recommendation you decide not to follow is fine as long as you write down why. That list of exceptions is what an auditor asks for, and it is what stops the next administrator from "fixing" a deliberate choice.

The tools in this guide each do a different job:

| Tool | Question it answers |
|------|---------------------|
| Lynis | What is weak on this machine right now? |
| OpenSCAP | Does this machine match a published benchmark profile? |
| sysctl, systemd, package tools | How do I close the gaps? |
| AIDE | Which files changed since the last known-good state? |
| auditd | Who changed it, and with what command? |

---

## Auditing with Lynis

[**Lynis**](https://cisofy.com/lynis/) is a shell script that inspects a running system and reports what it finds. It needs no agent and changes nothing. It is packaged for most distributions as `lynis`.

```bash
sudo apt install lynis
sudo lynis audit system
```

The scan prints several hundred lines, one per check. The part to read first is the summary at the end:

```text
  Lynis security scan details:

  Hardening index : 67 [#############       ]
  Tests performed : 254
  Plugins enabled : 1
```

Above the summary are the findings, in two groups. **Warnings** are things Lynis considers a real problem. **Suggestions** are improvements. Each one ends with a test ID in brackets:

```text
  Warnings (4):
  ----------------------------
  ! Found one or more vulnerable packages. [PKGS-7392]
      https://cisofy.com/lynis/controls/PKGS-7392/

  Suggestions (47):
  ----------------------------
  * Consider hardening SSH configuration [SSH-7408]
    - Details  : AllowTcpForwarding (set YES to NO)
```

Lynis writes two files on every run. `/var/log/lynis.log` records what each test looked at, and `/var/log/lynis-report.dat` holds the results in a form that is easy to search.

```terminal
title: Reading a Lynis Report
description: A fresh Debian 13 server, just after sudo lynis audit system finished.
steps:
  - command: "sudo grep -E '^(hardening_index|lynis_tests_done)=' /var/log/lynis-report.dat"
    output: |
      lynis_tests_done=254
      hardening_index=67
    narration: "The report file holds the same numbers as the summary on screen. This is the line to collect if you want to track the score over time."
  - command: "sudo grep -c '^suggestion' /var/log/lynis-report.dat"
    output: "47"
    narration: "One line per suggestion. Forty-seven is normal for a fresh install. Many of them are small."
  - command: "sudo grep '^suggestion' /var/log/lynis-report.dat | cut -d'|' -f1,2 | cut -c14-90 | sed -n '4p;19p;37p'"
    output: |
      DEB-0880|Install fail2ban to automatically ban hosts that commit multiple aut
      NAME-4028|Check DNS configuration for the dns domain name
      LOGG-2154|Enable logging to an external logging host for archiving purposes a
    narration: "Each line starts with the test ID. The findings range from packages you might install to design decisions such as shipping logs to another host."
  - command: "sudo lynis show details SSH-7408 | grep -E 'Result|Suggestion' | head -3"
    output: |
      2028-01-15 10:23:09 Result: Option AllowTcpForwarding found
      2028-01-15 10:23:09 Result: Option AllowTcpForwarding value is YES
      2028-01-15 10:23:09 Result: OpenSSH option AllowTcpForwarding is in a weak configuration state and should be fixed
    narration: "show details pulls the log lines for one test, so you can see exactly what Lynis read and why it complained."
```

### Working Through the Findings

The **hardening index** is a score out of 100 that Lynis computes from the tests that apply to your system. It is useful for comparing one machine with itself over time. It is not a grade, and two different machines with the same number are not equally secure.

On the test server, a short round of fixes moved the numbers like this:

| | Before | After |
|---|--------|-------|
| Hardening index | 67 | 78 |
| Warnings | 4 | 2 |
| Suggestions | 47 | 35 |

The fixes were eight SSH options in a drop-in file, password ages in `/etc/login.defs`, a login banner, the kernel settings shown later in this guide, an AIDE baseline, and installing pending security updates. None of them took more than a few minutes.

### Not Every Finding Is Right

A scanner applies general rules to your specific machine, and some of them will not fit. Three examples from the same scan:

- **A matter of opinion.** Lynis suggests moving SSH off port 22. That cuts log noise but does not stop anyone who scans for the port, and it complicates every firewall rule and client configuration you have.
- **A false positive.** The warning `Can't find any security repository in /etc/apt/sources.list` appeared on a server whose security repository was configured correctly. Debian 13 keeps its sources in the newer `/etc/apt/sources.list.d/debian.sources` format, which this Lynis version does not read.
- **Not practical here.** Suggestions to put `/home` and `/var` on separate partitions make sense when you build a server. They are rarely worth rebuilding a running cloud instance for.

Record the decision in a custom profile so the finding stops appearing and the reason is kept:

```bash
sudo tee /etc/lynis/custom.prf > /dev/null <<'EOF'
# SSH stays on 22: access is limited by firewall and keys (decided 2028-01-15)
skip-test=SSH-7408:port
# False positive: sources are in deb822 format in sources.list.d
skip-test=PKGS-7388
EOF
```

Lynis reads `custom.prf` in addition to `default.prf`. Check that it was picked up with `sudo lynis show profiles`.

### Running It on a Schedule

One scan tells you where you are. A scheduled scan tells you when something got worse. The `--cronjob` option runs without colors or prompts:

```bash
sudo lynis audit system --cronjob | sudo tee /var/log/lynis-$(date +%F).txt > /dev/null
```

The Debian package already installs and enables a `lynis.timer` unit that does this. Whichever way you schedule it, collect `hardening_index` and the warning count from the report file and alert when either moves the wrong way.

```command-builder
base: sudo lynis
description: "Build a Lynis command. Choose an action, then fill in only the options that go with it."
options:
  - flag: ""
    type: select
    label: "Action"
    explanation: "audit system scans the machine. show details prints the log for one test from the last scan."
    choices:
      - ["audit system", "Scan this system"]
      - ["show details", "Explain one test"]
      - ["show profiles", "List the profiles in use"]
      - ["show groups", "List the test groups"]
  - flag: ""
    type: text
    label: "Test ID (for show details)"
    placeholder: "SSH-7408"
    explanation: "The ID in brackets after a warning or suggestion. Only used with show details."
  - flag: "--tests-from-group"
    type: text
    label: "Only one group (for audit system)"
    placeholder: "ssh"
    explanation: "Runs only the tests in one group, which takes seconds instead of a minute. Use show groups to list them."
  - flag: ""
    type: select
    label: "Output (for audit system)"
    explanation: "The packaged profile runs without pauses. --wait stops after each section so you can read it. --cronjob turns off colors and prompts, for scheduled runs."
    choices:
      - ["", "No pauses (default)"]
      - ["--wait", "Pause after each section"]
      - ["--cronjob", "For cron or a timer"]
```

---

## Benchmark Scanning with OpenSCAP

Lynis uses its own checks. [**OpenSCAP**](https://www.open-scap.org/) evaluates a machine against a published profile and produces a pass or fail for every rule, which is what a formal compliance audit wants.

The scanner is `oscap`. The profiles come from the SCAP Security Guide project, packaged as `ssg-debian` and `ssg-base` on Debian and as `scap-security-guide` on RHEL-family systems.

```bash
sudo apt install openscap-scanner ssg-debian ssg-base
oscap info /usr/share/xml/scap/ssg/content/ssg-debian12-ds.xml
```

`oscap info` lists the profiles inside a content file. Pick one and evaluate it:

```bash
sudo oscap xccdf eval \
  --profile xccdf_org.ssgproject.content_profile_standard \
  --results /root/oscap-results.xml \
  --report /root/oscap-report.html \
  /usr/share/xml/scap/ssg/content/ssg-debian12-ds.xml
```

The HTML report lists every rule with its result and the fix.

!!! warning "Check that the content matches your release"
    Debian 13 ships content files for Debian 11 and 12 only. Running the Debian 12 profile on a Debian 13 server produced `notapplicable` for all 44 rules and an exit status of 0. That looks like a clean pass in a script and means nothing was checked. Always confirm that the report contains `pass` and `fail` results before trusting it.

Which profiles you get depends on the distribution. The Debian content offers the French ANSSI profiles and a basic standard profile. The RHEL-family content includes CIS profiles at both levels.

---

## A Hardening Baseline

Scanners find gaps. These are the settings that close the most common ones.

### Remove What You Do Not Use

Every listening service is something to patch and something to attack. List what is listening:

```bash
sudo ss -tulnp
```

```text
Netid State  Local Address:Port  Process
udp   UNCONN 127.0.0.53%lo:53    users:(("systemd-resolve",pid=382,fd=18))
udp   UNCONN 0.0.0.0:5355        users:(("systemd-resolve",pid=382,fd=11))
tcp   LISTEN 0.0.0.0:22          users:(("sshd",pid=764,fd=6))
tcp   LISTEN 0.0.0.0:5355        users:(("systemd-resolve",pid=382,fd=12))
```

The output above is shortened to four lines and the queue columns are left out. For each line, ask whether the server needs it and whether it needs to listen on every address. Port 5355 here is LLMNR, a name lookup protocol for local networks that a server has no use for. Turning it off takes one small file:

```bash
sudo mkdir -p /etc/systemd/resolved.conf.d
printf '[Resolve]\nLLMNR=no\n' | sudo tee /etc/systemd/resolved.conf.d/no-llmnr.conf
sudo systemctl restart systemd-resolved
```

After the restart, port 5355 no longer appears. For services you do not need at all, `sudo systemctl disable --now name.service` stops them and keeps them from starting at boot. [Firewall Fundamentals](../Linux Essentials/firewall-fundamentals.md) covers blocking what must stay running but should not be reachable.

### Install Security Updates Automatically

Most break-ins use a flaw that already had a fix available. On Debian and Ubuntu, [**unattended-upgrades**](https://wiki.debian.org/UnattendedUpgrades) installs security updates on a timer.

```bash
sudo apt install unattended-upgrades
cat /etc/apt/apt.conf.d/20auto-upgrades
```

```text
APT::Periodic::Update-Package-Lists "1";
APT::Periodic::Unattended-Upgrade "1";
```

Both lines must be `"1"`. If the file is missing, create it with `sudo dpkg-reconfigure -plow unattended-upgrades`. Which repositories it installs from is set in `/etc/apt/apt.conf.d/50unattended-upgrades`. See what it would do without changing anything:

```bash
sudo unattended-upgrade --dry-run --debug 2>&1 | grep -E 'Allowed origins|will be upgraded'
```

```text
Allowed origins are: origin=Debian,codename=trixie,label=Debian, origin=Debian,codename=trixie,label=Debian-Security, origin=Debian,codename=trixie-security,label=Debian-Security
Packages that will be upgraded: sudo
```

Updated libraries are not used until the programs that loaded them restart. The `needrestart` package lists services still running old code after an upgrade. On RHEL-family systems, `dnf-automatic` does the same job as unattended-upgrades once you set `upgrade_type = security` and `apply_updates = yes` in `/etc/dnf/automatic.conf`. By default it only downloads.

### Kernel Settings

Kernel parameters set with `sysctl` control how the network stack treats suspicious packets and how much one process can learn about another. A fresh Debian 13 server had these values:

| Parameter | Default found | Hardened | What it does |
|-----------|---------------|----------|--------------|
| `net.ipv4.conf.all.accept_redirects` | 1 | 0 | Ignores ICMP redirects, which can be forged to reroute traffic |
| `net.ipv4.conf.all.send_redirects` | 1 | 0 | A host that is not a router has no reason to send them |
| `net.ipv4.conf.all.rp_filter` | 0 | 1 | Drops packets whose source address could not have arrived on that interface |
| `net.ipv4.conf.all.log_martians` | 0 | 1 | Logs packets with impossible addresses |
| `kernel.kptr_restrict` | 0 | 2 | Hides kernel memory addresses, which exploits use to find their targets |
| `kernel.yama.ptrace_scope` | 0 | 1 | A process may only debug its own children, so one compromised program cannot read another's memory |
| `kernel.sysrq` | 438 | 0 | Disables the magic SysRq key combinations |
| `fs.protected_fifos` | 1 | 2 | Stops a class of attacks through files planted in shared directories such as `/tmp` |

Put the settings in a drop-in file so they survive a reboot:

```bash
sudo tee /etc/sysctl.d/90-hardening.conf > /dev/null <<'EOF'
net.ipv4.conf.all.accept_redirects = 0
net.ipv4.conf.default.accept_redirects = 0
net.ipv6.conf.all.accept_redirects = 0
net.ipv6.conf.default.accept_redirects = 0
net.ipv4.conf.all.send_redirects = 0
net.ipv4.conf.default.send_redirects = 0
net.ipv4.conf.all.accept_source_route = 0
net.ipv4.conf.all.rp_filter = 1
net.ipv4.conf.default.rp_filter = 1
net.ipv4.conf.all.log_martians = 1
kernel.kptr_restrict = 2
kernel.dmesg_restrict = 1
kernel.yama.ptrace_scope = 1
kernel.sysrq = 0
fs.protected_fifos = 2
fs.suid_dumpable = 0
EOF
sudo sysctl --system
```

`sysctl --system` loads every file in order and prints each one as it applies it. Confirm a value with `sysctl kernel.kptr_restrict`.

Check the result on each network interface, not only the `all` value. The `default` settings reach only interfaces created later, and for redirects the kernel honors them if either the `all` value or the interface's own value is on. On the test server, `sysctl net.ipv4.conf.ens3.accept_redirects` still printed 1 after `sysctl --system` and changed to 0 only after a reboot. The IPv6 value for the interface stayed at 1 even then, and needed its own line: `net.ipv6.conf.ens3.accept_redirects = 0`.

Reverse path filtering works the other way around. The kernel uses the higher of the `all` value and the interface value, where 1 is strict and 2 is loose. The defaults that ship with systemd set every interface to 2, so `sysctl net.ipv4.conf.ens3.rp_filter` still printed 2 after this change. Loose mode only drops packets from addresses the server has no route to at all. For strict mode, set the interface's own value to 1 as well.

!!! danger "Know what a setting breaks before you apply it"
    Strict `rp_filter` drops legitimate traffic on a server with two network paths to the same destination. A router, a VPN gateway, or a container host needs `net.ipv4.ip_forward = 1`, which scanners flag. Lynis also expects `kernel.modules_disabled = 1`, which stops the kernel from loading any module until the next reboot, including the ones your hardware needs later. Apply settings one group at a time and test the service after each.

### Sandboxing Services

[**systemd**](https://www.freedesktop.org/software/systemd/man/latest/systemd.exec.html) can restrict what a service is able to do, so that a compromised service cannot reach the rest of the system. `systemd-analyze security` scores a unit from 0 (locked down) to 10 (fully exposed).

A simple web service running as an unprivileged user, with no sandboxing, scored badly:

```bash
systemd-analyze security lab-web.service --no-pager | tail -1
```

```text
→ Overall exposure level for lab-web.service: 9.2 UNSAFE 😨
```

Adding a drop-in file with sandboxing options changes that without touching the service's own unit file:

```bash
sudo mkdir -p /etc/systemd/system/lab-web.service.d
sudo tee /etc/systemd/system/lab-web.service.d/hardening.conf > /dev/null <<'EOF'
[Service]
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes
PrivateDevices=yes
ProtectKernelTunables=yes
ProtectKernelModules=yes
ProtectKernelLogs=yes
ProtectControlGroups=yes
ProtectClock=yes
ProtectHostname=yes
ProtectProc=invisible
RestrictAddressFamilies=AF_INET AF_INET6
RestrictNamespaces=yes
RestrictRealtime=yes
RestrictSUIDSGID=yes
LockPersonality=yes
MemoryDenyWriteExecute=yes
CapabilityBoundingSet=
SystemCallFilter=@system-service
SystemCallArchitectures=native
EOF
sudo systemctl daemon-reload
sudo systemctl restart lab-web.service
```

```text
→ Overall exposure level for lab-web.service: 1.5 OK 🙂
```

The service still answered requests afterwards. Yours may not on the first try, so add options a few at a time. The ones that most often need adjusting:

| Option | What it does | When it breaks things |
|--------|--------------|-----------------------|
| `ProtectSystem=strict` | Makes the file system read-only for the service, apart from `/dev`, `/proc`, and `/sys` | The service writes somewhere. Allow that one path with `ReadWritePaths=/var/lib/myapp` |
| `ProtectHome=yes` | Hides `/home`, `/root`, and `/run/user` | The application is installed in a home directory |
| `MemoryDenyWriteExecute=yes` | Forbids memory that is both writable and executable | Runtimes that compile code while running, such as Java, Node.js, and PyPy |
| `RestrictAddressFamilies=` | Limits which kinds of socket the service may open | The service talks to a local Unix socket. Add `AF_UNIX` |
| `CapabilityBoundingSet=` | An empty value removes every root-only capability | The service binds a port below 1024. Allow it with `CapabilityBoundingSet=CAP_NET_BIND_SERVICE` |
| `SystemCallFilter=@system-service` | Allows only the system calls a typical service uses | The service does something unusual. The journal shows it was killed with `SIGSYS` |

Run `systemd-analyze security name.service` without `tail` to see every option, which ones are set, and how much each one counts.

### Files and Packages

Two quick checks find files that should not be the way they are.

A **setuid** program runs with its owner's privileges, usually root, whoever starts it. List them all, and compare the list against a known-good copy when you audit:

```bash
sudo find / -xdev -perm -4000 -type f | sort
```

The test server had twelve, including `su`, `sudo`, `passwd`, and `mount`. An unexpected entry, especially outside `/usr/bin`, deserves an immediate look.

Package tools can compare installed files against the checksums the package shipped with:

```bash
sudo apt install debsums
sudo debsums -c
```

```text
/usr/bin/uptime
```

`debsums -c` prints only changed files, so no output is the good result. Here a byte had been added to `uptime`. Add `-e` to check configuration files, where changes are expected. The built-in `dpkg --verify` gives the same answer in a different form, and `rpm -Va` is the equivalent on RHEL-family systems.

A matching checksum proves less than it seems. The checksums are stored on the same machine, so an attacker with root can update them. That is the problem the next section solves.

---

## File Integrity Monitoring with AIDE

[**AIDE**](https://aide.github.io/) records a fingerprint of every file you tell it to watch: its checksum, permissions, owner, size, and timestamps. Later it compares the file system against that record and reports every difference. It will not stop a change, but it tells you that one happened, which is the difference between finding an intruder in a day and finding one in a year.

### The Configuration

```code-walkthrough
title: A Small AIDE Configuration
description: Enough to watch one application and its configuration directory. A real configuration covers the whole system, but the rules work the same way.
language: text
code: |
  database_in=file:/var/lib/aide-lab/aide.db
  database_out=file:/var/lib/aide-lab/aide.db.new
  gzip_dbout=yes

  Full = p+i+n+u+g+s+m+c+acl+xattrs+sha256
  Logs = p+u+g+n+s+growing

  /opt/app/logs Logs
  /opt/app Full
  /etc/app-lab Full
  !/opt/app/tmp
annotations:
  - line: 1
    text: "The baseline that checks are compared against. AIDE only reads this file."
  - line: 2
    text: "Where a new baseline is written. It is a different file on purpose: you must move it into place yourself, so a baseline never replaces itself without a person deciding to."
  - line: 5
    text: "A named group of attributes: permissions, inode, link count, user, group, size, modification time, change time, ACLs, extended attributes, and a SHA-256 checksum. Any difference in any of them is reported."
  - line: 6
    text: "A looser group for log files. It checks permissions, ownership, and size, and 'growing' accepts a size that only went up. No checksum or timestamps are recorded, because they change with every log line. A log that shrinks is reported."
  - line: 8
    text: "A path and the group to apply. The most specific path wins wherever it sits in the file, so the logs directory gets the Logs group even though /opt/app is also listed."
  - line: 9
    text: "Everything else under /opt/app is checked in full."
  - line: 11
    text: "A leading ! excludes a path. Scratch directories and caches belong here, or every report will be full of them."
```

### Baseline, Check, Update

```terminal
title: Catching Changes with AIDE
description: The configuration above, saved as /etc/aide-lab/aide.conf, on a server with a few sample files in /opt/app and /etc/app-lab. Hash lines that AIDE prints about its own database are left out of the output here.
steps:
  - command: "sudo aide --config /etc/aide-lab/aide.conf --init"
    output: |
      Start timestamp: 2028-01-15 10:07:26 +0000 (AIDE 0.19.1)
      AIDE successfully initialized database.
      New AIDE database written to /var/lib/aide-lab/aide.db.new

      Number of entries:	9
    narration: "AIDE walks the paths in the configuration and records 9 files and directories. The result is a .new file, not yet the baseline."
  - command: "sudo mv /var/lib/aide-lab/aide.db.new /var/lib/aide-lab/aide.db"
    output: ""
    narration: "Moving the file into place is the moment you declare the current state to be known-good. Do it on a system you trust, ideally before it is connected to the network."
  - command: "sudo aide --config /etc/aide-lab/aide.conf --check; echo \"exit status: $?\""
    output: |
      Start timestamp: 2028-01-15 10:07:26 +0000 (AIDE 0.19.1)
      AIDE found NO differences between database and filesystem. Looks okay!!

      Number of entries:	9

      exit status: 0
    narration: "Nothing has changed yet, so the check is clean and exits with 0."
  - command: "echo 'port=9090' | sudo tee /opt/app/app.conf; sudo chmod 777 /opt/app/bin/run.sh; echo x | sudo tee /opt/app/bin/backdoor; echo more | sudo tee -a /opt/app/logs/app.log; sudo rm /etc/app-lab/legacy.conf"
    output: |
      port=9090
      x
      more
    narration: "Five changes: a rewritten configuration file, loosened permissions on a script, a new file, a line appended to a log, and a deleted file."
  - command: "sudo aide --config /etc/aide-lab/aide.conf --check | sed -n '/^Summary/,/^Detailed/p'; echo \"exit status: ${PIPESTATUS[0]}\""
    output: |
      Summary:
        Total number of entries:	9
        Added entries:		1
        Removed entries:		1
        Changed entries:		4

      ---------------------------------------------------
      Added entries:
      ---------------------------------------------------

      f++++++++++++++++++: /opt/app/bin/backdoor

      ---------------------------------------------------
      Removed entries:
      ---------------------------------------------------

      f------------------: /etc/app-lab/legacy.conf

      ---------------------------------------------------
      Changed entries:
      ---------------------------------------------------

      d = ... mc.. ..    : /etc/app-lab
      f = ... mc..H..    : /opt/app/app.conf
      d = ... mc.. ..    : /opt/app/bin
      f = p.. .c...A.    : /opt/app/bin/run.sh

      ---------------------------------------------------
      Detailed information about changes:
      exit status: 7
    narration: "Four of the five changes are reported. The appended log line is not, because the Logs group allows a log to grow. The two directories show up because adding or removing a file changes the directory's own timestamps. The chmod appears as both p and A, because the basic ACL mirrors the permission bits. The exit status is 7."
  - command: "sudo aide --config /etc/aide-lab/aide.conf --update > /dev/null; sudo mv /var/lib/aide-lab/aide.db.new /var/lib/aide-lab/aide.db"
    output: ""
    narration: "After you have confirmed that every change was intended, --update writes a new baseline that includes them, and you move it into place. Skip this, and tomorrow's report repeats today's."
```

The letters in the "Changed entries" lines say which attributes differ. A `.` means no change:

| Letter | Attribute that changed |
|--------|------------------------|
| `p` | Permissions |
| `m`, `c` | Modification time, change time |
| `n` | Link count. For a directory, a subdirectory was added or removed |
| `H` | Checksum, so the content is different |
| `A` | ACL |
| `=`, `>`, `<` | Size is the same, larger, or smaller |

The detailed section that follows shows the old and new value of each one, such as `-rwxr-xr-x` against `-rwxrwxrwx`.

The exit status of `--check` is a sum, which makes it easy to act on in a script:

| Value | Meaning |
|-------|---------|
| 0 | No differences |
| 1 | Files were added |
| 2 | Files were removed |
| 4 | Files were changed |
| 14 and above | An error, such as a missing database or a bad configuration |

A status of 7 is 1 + 2 + 4: all three kinds of difference.

### The System-Wide Setup

Distribution packages come with a configuration for the whole system, so you rarely write one from scratch.

| | Debian and Ubuntu | RHEL family |
|---|-------------------|-------------|
| Configuration | `/etc/aide/aide.conf` plus about 240 rule files in `/etc/aide/aide.conf.d/` | `/etc/aide.conf` |
| Create the baseline | `sudo aideinit` | `sudo aide --init`, then move `aide.db.new.gz` to `aide.db.gz` |
| Database location | `/var/lib/aide/aide.db` | `/var/lib/aide/aide.db.gz` |
| Scheduled check | `dailyaidecheck.timer`, enabled when the package is installed | None. Add a cron job or timer |

On Debian, the daily check does nothing useful until you have run `aideinit`. Lynis reports that state as `No AIDE database was found`.

Expect noise at first. On the test server, a full check ran after a normal afternoon of administration and reported 14 added, 1 removed, and 86 changed entries out of 30,730. Nearly all of them were legitimate: files under `/run`, a rebuilt library cache, the configuration files that had just been edited. Two were not, a new setuid program in `/usr/local/bin` and an extra line in `/etc/hosts`, and they were easy to miss among the rest.

Three habits keep the report readable:

1. **Exclude what always changes.** Add `!` rules for runtime and cache directories that the packaged rules do not already cover.
2. **Update the baseline after every planned change**, as part of the change itself. A report should contain only what nobody planned.
3. **Read the report every day.** A report that is always long gets ignored, and then it is worth nothing.

### Protecting the Database

AIDE is only as trustworthy as its baseline. An intruder with root access can change a file and then run `aide --update` to hide it. Make that harder:

- Copy the database to another machine after every update, and compare checksums before you trust a check.
- Better, run the check from another machine or from read-only media, using a database the server cannot write to.
- Send the report off the server as soon as it is produced. See [Log Management](../Linux Essentials/log-management.md).

[**Tripwire**](https://github.com/Tripwire/tripwire-open-source) is the older alternative. Its open source version signs the database and the policy file with keys protected by passphrases, which addresses the tampering problem directly, at the cost of typing a passphrase for every update. AIDE is simpler to automate and is what most distributions and benchmarks assume.

---

## Recording Activity with auditd

AIDE tells you that `/etc/sudoers.d/deploy` appeared. It cannot tell you who created it. The Linux audit system can. The kernel records the events you ask for, and [**`auditd`**](https://github.com/linux-audit/audit-documentation/wiki) writes them to `/var/log/audit/audit.log`.

```bash
sudo apt install auditd
sudo auditctl -s
```

```text
enabled 1
failure 1
pid 20188
rate_limit 0
backlog_limit 8192
lost 0
```

Those are the first six lines. `enabled 1` means auditing is on, and `pid` is the running daemon. `lost` counts events the kernel had to drop. It should stay at 0. A fresh install has no rules, so very little is recorded until you add some.

Auditing is controlled from the host. Inside a container, `auditctl` fails with `Operation not permitted`. Audit the container host instead.

### Writing Rules

Rules live in files under `/etc/audit/rules.d/`. A small baseline:

```bash
sudo tee /etc/audit/rules.d/50-baseline.rules > /dev/null <<'EOF'
## Changes to accounts, privilege, and SSH configuration
-a always,exit -F arch=b64 -F path=/etc/passwd -F perm=wa -k identity
-a always,exit -F arch=b64 -F path=/etc/shadow -F perm=wa -k identity
-a always,exit -F arch=b64 -F path=/etc/sudoers -F perm=wa -k sudoers
-a always,exit -F arch=b64 -F dir=/etc/sudoers.d -F perm=wa -k sudoers
-a always,exit -F arch=b64 -F dir=/etc/ssh -F perm=wa -k sshd_config

## Commands run as root by a person who logged in
-a always,exit -F arch=b64 -S execve -F euid=0 -F auid>=1000 -F auid!=unset -k root_cmd

## Files a logged-in person tried to open and was refused
-a always,exit -F arch=b64 -S open,openat,openat2 -F exit=-EACCES -F auid>=1000 -F auid!=unset -k access_denied
EOF
sudo augenrules --load
```

`augenrules --load` merges every file in `rules.d` into `/etc/audit/audit.rules` and loads the result into the kernel. The same happens at boot.

These rules are written for x86-64. On 64-bit ARM there is no `open` system call, and a rule that names it fails to load, so remove `open,` from the last rule there.

Each rule is built from the same parts:

| Part | Meaning |
|------|---------|
| `-a always,exit` | Record the event when the system call finishes |
| `-F arch=b64` | Match 64-bit system calls. Benchmarks ask for a second copy of each rule with `arch=b32`, because 32-bit calls are numbered differently and would otherwise slip past |
| `-F path=` or `-F dir=` | One file, or a directory and everything below it |
| `-F perm=wa` | Writes (`w`) and attribute changes (`a`) such as `chmod`. Add `r` for reads and `x` for execution |
| `-S execve` | A specific system call. `execve` is how every program starts |
| `-F auid>=1000 -F auid!=unset` | Only people who logged in. System accounts are below 1000, and `unset` is a process that no login started, such as a service |
| `-k name` | A key of your choosing. It is how you find the events later |

Older guides write file rules as `-w /etc/sudoers -p wa -k sudoers`. That form still works, but current versions of `auditctl` answer it with `Old style watch rules are slower` and recommend the form above. If you added the watch rules from [SSH Hardening](ssh-hardening.md#audit-logging), replace them with the `sshd_config` rule here so each event is recorded once.

!!! tip "Count before you record everything"
    Rules on `execve` are the noisy ones. On the test server, a few minutes of ordinary administration over SSH produced 79 `root_cmd` events against 3 for `sudoers`. Many of them came from the scripts that build the login banner. A rule without the `auid` filters would also record every command that every service runs. Start narrow, watch `aureport -k --summary` for a day, and widen from there.

### Searching the Log

[**`ausearch`**](https://man7.org/linux/man-pages/man8/ausearch.8.html) finds events and `aureport` summarizes them.

```terminal
title: Who Changed sudoers?
description: The baseline rules above are loaded. A person logged in as admin has just created a file in /etc/sudoers.d and tried to read /etc/shadow.
steps:
  - command: "sudo auditctl -l | grep -c 'key='"
    output: "7"
    narration: "Seven rules are loaded in the kernel, one for each line in the rules file."
  - command: "sudo ausearch -k sudoers --format text | tail -1"
    output: "At 10:30:17 01/15/28 admin, acting as root, successfully opened-file /etc/sudoers.d/deploy using /usr/bin/tee"
    narration: "The text format turns an event into a sentence. The login account was admin, it had become root, and it wrote the file with tee."
  - command: "sudo ausearch -k sudoers -i | grep '^type=SYSCALL' | tail -1 | grep -o -E '\\b(syscall|success|auid|uid|comm|exe|key)=[^ ]+' | tr '\\n' ' '"
    output: "syscall=openat success=yes auid=admin uid=root comm=tee exe=/usr/bin/tee key=sudoers "
    narration: "The same event in raw form, cut down to the fields that matter. The -i option turns numbers into names. auid is the account that logged in, and it stays the same through sudo and su. uid is who the process was running as."
  - command: "sudo ausearch -k access_denied --format text | tail -1"
    output: "At 10:30:18 01/15/28 admin unsuccessfully opened-file /etc/shadow using /usr/bin/cat"
    narration: "A failed attempt is recorded too. Someone looking around a system they have just broken into produces a lot of these."
  - command: "sudo aureport -k --summary"
    output: |

      Key Summary Report
      ===========================
      total  key
      ===========================
      79  root_cmd
      3  sudoers
      2  identity
      2  access_denied
      1  sshd_config
    narration: "A count of events per key. This is the report to watch when tuning rules: root_cmd is by far the noisiest. The sudoers count includes the two events from loading the rules themselves."
```

More ways to narrow a search:

| Option | Finds |
|--------|-------|
| `-ts today`, `-ts recent`, `-ts 01/15/28 09:00:00` | Events since a time. `recent` is the last 10 minutes. The date format follows the system locale |
| `-f /etc/sudoers.d/deploy` | Events that touched one file |
| `-ua 1000` | Events by one user ID, whether as login, real, or effective user |
| `-m USER_LOGIN` | Events of one type, here logins |
| `--format csv` | One line per event, for a spreadsheet or a script |

!!! warning "ausearch in a script reads standard input"
    When its input is not a terminal, `ausearch` reads events from standard input and ignores the log files. In a cron job or over a non-interactive SSH session it prints `<no matches>` even when matching events exist. Add `--input-logs` to every `ausearch` and `aureport` command in a script.

### Locking the Rules

An intruder with root access can delete the rules before doing anything else. The audit system has a lock that prevents this. Put it in a file that sorts last, so it applies after every other rule:

```bash
echo '-e 2' | sudo tee /etc/audit/rules.d/99-finalize.rules
```

Once loaded, the rules cannot be changed until the machine restarts:

```text
$ sudo auditctl -a always,exit -F arch=b64 -S execve -F uid=4243 -k x
The audit system is in immutable mode, no rule changes allowed
$ sudo auditctl -D
Error deleting rule (Operation not permitted)
```

Restarting `auditd` does not lift the lock. The cost is that you need a reboot too, for every rule change, so add the lock only after the rules have been stable for a while. The attempt itself is recorded, as a `CONFIG_CHANGE` event with `res=no`.

### Keeping the Log

`/etc/audit/auditd.conf` decides how much is kept and what happens when the disk fills. The Debian defaults:

| Setting | Default | Meaning |
|---------|---------|---------|
| `max_log_file` | `8` | Megabytes per log file |
| `num_logs` | `5` | Files kept, so about 40 MB of history |
| `max_log_file_action` | `ROTATE` | Start a new file and delete the oldest |
| `space_left_action` | `SYSLOG` | Write a warning to syslog when the disk is nearly full |
| `disk_full_action` | `SUSPEND` | Stop writing audit records when the disk is full |

Forty megabytes can be a few days on a busy server. Raise `num_logs` to match how far back you need to look. A log that stays only on the server it describes can be erased by whoever breaks into that server, so forward it to another host, as with any security log.

---

## Service Checklists

Each service has its own guide. These are the checks that matter most for each, as a starting list for an audit.

**SSH** - see [SSH Hardening](ssh-hardening.md)

- Password login is off and root login is off or key-only
- Access is limited to named users or groups
- Repeated failures are throttled or banned

**Web servers** - see [Nginx SSL/TLS and Security](../Nginx/ssl-tls-security.md)

- Only current TLS versions are accepted, and plain HTTP redirects to HTTPS
- The version number is hidden, and hidden files such as `.env` and `.git` are refused
- Request rates and body sizes are limited

**Databases** - see [Database Security](../Databases/database-security.md)

- The server listens only on the addresses that need it, never on a public one
- Each application has its own account with only the privileges it uses
- Connections and backups are encrypted

**Containers** - see [Docker Security](../Docker/security.md)

- Containers run as a non-root user with capabilities dropped
- The Docker socket is not mounted into containers
- Images are pinned and scanned

**Every service**

- It runs as its own unprivileged user, with a `systemd` sandbox
- It listens only where it must, and the firewall allows only what is needed
- Its logs leave the machine

---

## A Schedule That Holds Up

Hardening decays. Packages are added, a setting is loosened to fix an outage and never restored. A schedule catches the drift:

| How often | What | Look for |
|-----------|------|----------|
| Continuously | auditd | Events on your `sudoers`, `identity`, and `sshd_config` keys |
| Daily | AIDE check, security updates | Changes nobody planned. Updates that failed |
| Weekly | Lynis | A hardening index that dropped, or a new warning |
| After every change | AIDE baseline update | That the next report is empty again |
| Every quarter | Benchmark review | Exceptions that no longer apply. New recommendations |

---

## Interactive Quizzes

```quiz
question: "An AIDE check exits with status 5. What did it find?"
type: multiple-choice
options:
  - text: "Five changed files"
    feedback: "The status is not a count. It is a sum of flags: 1 for added, 2 for removed, 4 for changed."
  - text: "Added files and changed files, but no removed files"
    correct: true
    feedback: "Correct! 5 is 1 + 4. The flag for added files is 1 and the flag for changed files is 4. The flag for removed files, 2, is not part of the sum."
  - text: "A configuration error"
    feedback: "Errors use values of 14 and above. Values from 1 to 7 describe differences that were found."
  - text: "Removed files and changed files"
    feedback: "That would be 2 + 4, a status of 6."
```

```quiz
question: "An administrator logs in as 'maria', runs 'sudo -i' to become root, and edits /etc/passwd. In the audit record for that edit, what are auid and uid?"
type: multiple-choice
options:
  - text: "auid=root and uid=root, because the edit was made as root"
    feedback: "uid is root, but auid is set once at login and does not change when the user switches accounts."
  - text: "auid=maria and uid=root"
    correct: true
    feedback: "Correct! auid is the login account and survives sudo and su. uid is the account the process was running as. That pair is what lets you trace a root action back to a person."
  - text: "auid=unset and uid=root"
    feedback: "auid is unset only for processes that no login started, such as services launched at boot."
  - text: "auid=maria and uid=maria"
    feedback: "After sudo -i the shell and everything it starts run as root, so uid is root."
```

```quiz
question: "A scheduled OpenSCAP scan exits with status 0, and every rule in its report shows 'notapplicable'. What does that tell you?"
type: multiple-choice
options:
  - text: "The server passed every rule in the profile"
    feedback: "A passed rule shows 'pass'. 'notapplicable' means the rule was skipped."
  - text: "The profile is too strict for this server"
    feedback: "A strict profile produces 'fail' results. It does not skip rules."
  - text: "The content does not match this operating system, so nothing was checked"
    correct: true
    feedback: "Correct! Each content file targets one release. Run against a different one, every rule is skipped and the scan still exits cleanly. Check for pass and fail results before trusting a report."
  - text: "The scanner needs to be run as root"
    feedback: "Missing privileges produce 'error' or 'unknown' results for some rules, not a uniform 'notapplicable'."
```

````exercise
title: Trace a Change to a Person
difficulty: advanced
scenario: |
  The daily AIDE report on a web server lists one unexpected change: `/etc/nginx/nginx.conf` has a different checksum. Nobody on the team says they touched it. The server already runs `auditd`, but it has no rule that covers Nginx.

  You cannot recover who made this change, because nothing recorded it. Set the server up so that next time you can:

  1. Write an audit rules file that records writes and attribute changes to everything under `/etc/nginx`, with the key `nginx_config`.
  2. Load it without restarting the server.
  3. Give the command that shows, as readable sentences, every recorded change to that configuration since yesterday.
  4. Give the command you would put in a daily cron job to count those events.
  5. After you have confirmed the change was legitimate, give the commands that make tomorrow's AIDE report clean again. Assume the Debian layout.
hints:
  - "A rule that covers a directory and everything below it uses -F dir=, and -F perm= selects which kinds of access to record."
  - "Rules go in a file under /etc/audit/rules.d/, and one command merges and loads them."
  - "ausearch can limit by key and by start time, and has an output format that reads as sentences."
  - "A command in a cron job has no terminal. One ausearch option makes it read the log files anyway."
  - "AIDE never replaces its own baseline. It writes a new database that you move into place."
solution: |
  ```bash
  # 1. The rule
  echo '-a always,exit -F arch=b64 -F dir=/etc/nginx -F perm=wa -k nginx_config' | sudo tee /etc/audit/rules.d/60-nginx.rules

  # 2. Load it
  sudo augenrules --load

  # 3. Who changed the configuration since yesterday
  sudo ausearch -k nginx_config -ts yesterday --format text

  # 4. A count for a daily cron job
  ausearch -k nginx_config -ts yesterday --input-logs --format csv | grep -c ',SYSCALL,'

  # 5. Accept the change into the AIDE baseline
  sudo aide --config /etc/aide/aide.conf --update
  sudo mv /var/lib/aide/aide.db.new /var/lib/aide/aide.db
  ```

  **The rule** uses `dir=` so that files in `conf.d` and `sites-enabled` are covered too, and `perm=wa` so that both edits and permission changes are recorded.

  **Loading** with `augenrules --load` applies the rule at once and keeps it after a reboot, because the file is in `rules.d`. If the rules are locked with `-e 2`, the load is refused and the rule takes effect at the next reboot.

  **The search** shows each event as a sentence that names the login account, the account it was acting as, the file, and the program used. The login account is the answer to "who", even when the edit was made through `sudo`.

  **The cron job** needs `--input-logs`. Without a terminal, `ausearch` reads standard input and reports no matches. Counting `SYSCALL` rows leaves out the row that records the rule itself being loaded.

  **The baseline update** comes last, and only after the change is explained. Updating first would hide the very thing you were investigating.
````

---

## Further Reading

- [CIS Benchmarks](https://www.cisecurity.org/cis-benchmarks) - the benchmark documents for each operating system and application, free to download
- [Lynis Documentation](https://cisofy.com/documentation/lynis/) - installation, profiles, and the meaning of each test group
- [OpenSCAP User Manual](https://static.open-scap.org/openscap-1.3/oscap_user_manual.html) - scanning, reports, and generating fixes from a profile
- [systemd.exec](https://www.freedesktop.org/software/systemd/man/latest/systemd.exec.html) - every sandboxing option, with what it restricts
- [AIDE Manual](https://aide.github.io/doc/) - configuration syntax, attribute groups, and exit codes
- [Linux Audit Documentation](https://github.com/linux-audit/audit-documentation/wiki) - how the audit system works, from the project that maintains it
- [auditctl man page](https://man7.org/linux/man-pages/man8/auditctl.8.html) - rule syntax and every filter field
- [Kernel sysctl documentation](https://docs.kernel.org/admin-guide/sysctl/index.html) - what each kernel parameter controls

---

**Previous:** [Encryption at Rest](encryption-at-rest.md) | **Next:** [Secrets Management](secrets-management.md) | [Back to Index](README.md)

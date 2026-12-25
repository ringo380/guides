---
description: "Harden an OpenSSH server: drop-in config precedence, access limits, fail2ban and PerSourcePenalties, FIDO2 and TOTP second factors, algorithm policy, key revocation, and audit logging."
difficulty: advanced
time_estimate: "45 min"
prerequisites: []
learning_outcomes:
  - "Predict which sshd_config value wins when drop-in files and Match blocks overlap"
  - "Throttle and ban brute-force sources with PerSourcePenalties and fail2ban"
  - "Require a second factor with FIDO2 hardware keys or TOTP codes"
  - "Revoke compromised keys and trace every login back to a specific key"
tags:
  - security
  - ssh
  - hardening
  - linux
---
# SSH Hardening and Key Management

An SSH server on a public address gets scanned within minutes of coming online, and the login attempts never stop. Turning off passwords stops most of that traffic from ever succeeding, but a server that is genuinely hard to break into needs more: limits on who may log in, a second factor for the accounts that matter, a way to cut off a stolen key, and logs that tell you which key was used for every session.

This guide builds on [SSH Configuration and Key Management](../Linux Essentials/ssh-configuration.md), which covers key types, `ssh-agent`, agent forwarding, `ProxyJump`, SSH certificates, and a baseline `sshd_config`. Read that first if any of those are new to you. Here the focus is the server side and the controls that sit on top of the baseline.

Command examples target [**OpenSSH**](https://www.openssh.com/) on Linux. Features depend on the version, so check yours with `ssh -V` on both the client and the server (on a server, the client and server packages come from the same OpenSSH release). As a reference point, Ubuntu 24.04 ships OpenSSH 9.6 and Debian 13 ships 10.0.

---

## Defense in Layers

No single setting makes SSH safe. Each layer catches what the one before it lets through:

```mermaid
flowchart TB
    net["Network - firewall allows port 22 only from expected ranges"]
    throttle["Throttling - PerSourcePenalties and fail2ban slow or block attackers"]
    who["Access control - AllowGroups limits which accounts may try"]
    auth["Authentication - keys only, plus a second factor for privileged users"]
    keys["Key lifecycle - revoke lost or departed keys"]
    logs["Logging - every login traced to a key fingerprint"]
    net --> throttle --> who --> auth --> keys --> logs
```

Restricting the network is the strongest single control and is covered in [Firewall Fundamentals](../Linux Essentials/firewall-fundamentals.md). If administrators always connect from a VPN or a known office range, allow port 22 from those ranges only and most of this guide becomes a second line of defense rather than the first.

---

## How sshd Reads Its Configuration

Before changing anything, you need to know which value sshd will actually use. Two rules decide it, and together they cause more "my hardening did nothing" surprises than anything else.

**Rule 1: the first value wins.** For most keywords, sshd uses the first value it reads and ignores later ones. This is the opposite of most config files, where the last line wins.

**Rule 2: drop-in files are read first.** Debian, Ubuntu, Fedora, and RHEL ship a main `/etc/ssh/sshd_config` whose first active line is:

```bash
Include /etc/ssh/sshd_config.d/*.conf
```

The included files are read in lexical order, before the rest of the main file. Combine the two rules and you get the precedence order:

1. Drop-in files, lowest name first (`10-hardening.conf` beats `50-cloud-init.conf`)
2. Everything after the `Include` line in the main file
3. `Match` blocks, which override the global values for connections that match them

This is why editing the main file often appears to do nothing. Cloud images commonly ship a drop-in such as `50-cloud-init.conf` containing `PasswordAuthentication yes`, and because it is read first, the `PasswordAuthentication no` you set lower down in `sshd_config` is ignored.

Never trust your reading of the files. Ask sshd what it will actually do:

```bash
# Check syntax without starting anything
sudo sshd -t

# Print the effective configuration
sudo sshd -T | grep -i -E '^(passwordauthentication|permitrootlogin|authenticationmethods)'

# Print the configuration a specific connection would get, Match blocks included
sudo sshd -T -C user=alice,host=laptop.example.com,addr=192.0.2.50
```

`sshd -T` prints every keyword in lowercase with its final value, which makes it ideal for `grep`.

```terminal
scenario: "Find out why password logins still work after setting PasswordAuthentication no"
steps:
  - command: "sudo sshd -T | grep -i passwordauthentication"
    output: "passwordauthentication yes"
    narration: "The effective value is still yes, even though you edited sshd_config and reloaded the service."
  - command: "grep -n '^PasswordAuthentication' /etc/ssh/sshd_config"
    output: "58:PasswordAuthentication no"
    narration: "The main file says no. Something read earlier must be setting it first."
  - command: "grep -n '^Include' /etc/ssh/sshd_config"
    output: "12:Include /etc/ssh/sshd_config.d/*.conf"
    narration: "Line 12 pulls in the drop-in directory, long before line 58 is reached."
  - command: "grep -rn 'PasswordAuthentication' /etc/ssh/sshd_config.d/"
    output: "/etc/ssh/sshd_config.d/50-cloud-init.conf:1:PasswordAuthentication yes"
    narration: "A file written by cloud-init sets yes. Because sshd keeps the first value it reads, this line wins."
  - command: "echo 'PasswordAuthentication no' | sudo tee /etc/ssh/sshd_config.d/10-hardening.conf"
    output: "PasswordAuthentication no"
    narration: "Put your own settings in a drop-in that sorts earlier than every other file. 10- comes before 50-, so this value is read first."
  - command: "sudo sshd -t && sudo sshd -T | grep -i passwordauthentication"
    output: "passwordauthentication no"
    narration: "The syntax check passes and the effective value is now no. Always confirm with sshd -T rather than by reading the files."
  - command: "sudo systemctl reload ssh"
    output: ""
    narration: "Reloading applies the change to new connections without dropping existing ones. The unit is named ssh on Debian and Ubuntu and sshd on Fedora and RHEL."
```

!!! danger "Keep a session open while you change sshd"
    Before reloading, keep your current SSH session open and test the new configuration from a second terminal. If the test fails, the open session is how you fix it. On a cloud server, know how to reach the provider's serial or web console before you start.

---

## A Hardening Drop-in

Keep your settings in one drop-in file with a low number so it always wins, and leave the distribution's main file alone. Package upgrades can then replace `sshd_config` without undoing your work.

```code-walkthrough
title: "/etc/ssh/sshd_config.d/10-hardening.conf"
description: "A server hardening drop-in. Every line here wins over the main sshd_config and any later-sorting drop-in."
code: |
  # Who may log in, and how
  PermitRootLogin no
  PasswordAuthentication no
  KbdInteractiveAuthentication no
  AuthenticationMethods publickey
  AllowGroups ssh-users

  # Slow down guessing
  MaxAuthTries 3
  LoginGraceTime 30
  MaxStartups 10:30:60

  # Record which key opened each session
  LogLevel VERBOSE

  # Turn off features most servers never use
  X11Forwarding no
  AllowAgentForwarding no
  PermitUserEnvironment no

  # Drop legacy algorithms still enabled by default on older releases
  KexAlgorithms -diffie-hellman-group*
  MACs -hmac-sha1*,umac-64*
annotations:
  - line: 2
    text: "Nobody logs in as root directly. Administrators log in as themselves and use sudo, which leaves a record of who did what."
  - line: 3
    text: "Turns off password logins. Brute-force guessing cannot succeed when there is no password to guess."
  - line: 4
    text: "Keyboard-interactive is the other route a password prompt can arrive by, through PAM. Leave it off unless you add a second factor, as shown later in this guide."
  - line: 5
    text: "States the required methods explicitly. A comma joins methods that must all succeed; a space separates alternatives. 'publickey' alone means a key and nothing else."
  - line: 6
    text: "Only members of ssh-users may even attempt to log in. Add your own account to the group before reloading, or this line locks you out."
  - line: 9
    text: "Each connection gets three authentication attempts. A client offering many keys can use them up, so set IdentitiesOnly in your client config if you hit this."
  - line: 10
    text: "An unauthenticated connection is dropped after 30 seconds instead of the default 120, so idle scanners do not hold connection slots."
  - line: 11
    text: "Once 10 connections are waiting to authenticate, sshd starts refusing 30% of new ones, rising to all of them at 60. This keeps a flood of scanners from starving real users."
  - line: 14
    text: "VERBOSE adds the fingerprint of every key a client offers, including rejected ones. The Audit Logging section shows how to use it."
  - line: 17
    text: "X11 forwarding runs graphical apps over SSH. Servers rarely need it, and it widens what a compromised client can reach."
  - line: 18
    text: "Stops users forwarding their agent to this server. Use ProxyJump instead, which never exposes the agent on intermediate hosts."
  - line: 19
    text: "Prevents users from setting environment variables through ~/.ssh/environment, which could be used to change how their session starts."
  - line: 22
    text: "A leading minus removes matching algorithms from the default list instead of replacing it. This drops the slow finite-field Diffie-Hellman methods. OpenSSH 10.0 already removed them from the server defaults."
  - line: 23
    text: "Removes SHA-1 based and 64-bit MACs. Modern clients negotiate stronger ones automatically; a very old client may fail to connect, which is usually the point."
```

Before reloading, create the group and add yourself to it, then check the result:

```bash
sudo groupadd --system ssh-users
sudo usermod -aG ssh-users "$USER"
sudo sshd -t && sudo sshd -T | grep -E '^(allowgroups|authenticationmethods|loglevel)'
```

On Ubuntu 22.10 and later, sshd is started by systemd socket activation through `ssh.socket`. Most settings take effect with a normal `systemctl reload ssh`, but `Port` and `ListenAddress` are read when the socket is created. After changing either one on Ubuntu 24.04, run `sudo systemctl daemon-reload` and `sudo systemctl restart ssh.socket`.

---

## Rate Limiting and Banning

Even with passwords off, scanners keep trying. Each attempt costs CPU, fills logs, and could find an account you forgot about. Two tools push back.

### PerSourcePenalties

OpenSSH 9.8 added **PerSourcePenalties**, which is on by default. When a client fails to authenticate, crashes the session, or disconnects before authenticating, sshd records a penalty against its address. Once penalties pass a threshold, sshd refuses new connections from that address for a while (or from a wider network block, if you set `PerSourceNetBlockSize`). Repeat offenses lengthen the block up to a maximum.

You get this protection for free on 9.8 and later. The settings you are most likely to touch are an exemption list for your own monitoring or jump hosts, and the network block size:

```bash
# Never penalize the bastion and the monitoring server
PerSourcePenaltyExemptList 192.0.2.10,192.0.2.11

# Group IPv6 attackers by /64 rather than by single address (the default is 32:128)
PerSourceNetBlockSize 32:64
```

Ubuntu 24.04 ships OpenSSH 9.6, so it does not have PerSourcePenalties. On older releases like that, fail2ban does the job alone.

### fail2ban

[**fail2ban**](https://github.com/fail2ban/fail2ban) watches logs for failed logins and adds a firewall rule that blocks the offending address. Because the block happens in the firewall, the attacker cannot reach sshd at all during the ban, and the same tool can protect other services too.

```bash
# Debian and Ubuntu
sudo apt install fail2ban

# Fedora and RHEL (EPEL on RHEL)
sudo dnf install fail2ban
```

Never edit `jail.conf`, which package upgrades overwrite. Put your settings in `/etc/fail2ban/jail.local` or a file under `/etc/fail2ban/jail.d/`:

```ini
[sshd]
enabled = true
# Read sshd's messages from the systemd journal
backend = systemd
# Ban after 5 failures within 10 minutes
maxretry = 5
findtime = 10m
# First ban lasts an hour; repeat offenders get longer bans
bantime = 1h
bantime.increment = true
# Never ban yourself or your management hosts
ignoreip = 127.0.0.1/8 ::1 192.0.2.10
```

`backend = systemd` matters on current distributions. Debian 12 and later no longer install `rsyslog` by default, so there is no `/var/log/auth.log` for fail2ban to read, and the jail fails to start with "Have not found any log file for sshd jail". Reading the journal avoids the problem everywhere systemd is in use.

```terminal
scenario: "Check fail2ban's sshd jail and release an address that was banned by mistake"
steps:
  - command: "sudo systemctl enable --now fail2ban"
    output: ""
    narration: "Start fail2ban now and on every boot. If the service was not enabled yet, systemctl also prints a line about the symlink it created."
  - command: "sudo fail2ban-client status sshd"
    output: "Status for the jail: sshd\n|- Filter\n|  |- Currently failed: 3\n|  |- Total failed:     212\n|  `- Journal matches:  _SYSTEMD_UNIT=sshd.service + _COMM=sshd + _COMM=sshd-session\n`- Actions\n   |- Currently banned: 2\n   |- Total banned:     19\n   `- Banned IP list:   203.0.113.45 198.51.100.200"
    narration: "The jail is reading the journal and has two addresses banned right now. Your counts and addresses will differ."
  - command: "sudo journalctl -u ssh -u sshd --since '1 hour ago' | grep -c 'Invalid user'"
    output: "164"
    narration: "Most of the failures are scanners trying usernames that do not exist. Listing both unit names covers Debian-style and RHEL-style systems."
  - command: "sudo fail2ban-client set sshd unbanip 198.51.100.200"
    output: "1"
    narration: "A colleague was banned after mistyping their key passphrase too many times. unbanip lifts the ban, and the 1 means one address was released."
  - command: "sudo fail2ban-client get sshd ignoreip"
    output: "These IP addresses/networks are ignored:\n|- 127.0.0.0/8\n|- ::1\n`- 192.0.2.10"
    narration: "Confirm your management addresses are on the ignore list, so a busy day of deployments never locks out the hosts you depend on."
```

On OpenSSH 9.8 and later, authentication messages are logged by a separate `sshd-session` process. A fail2ban release whose sshd filter predates that change starts without error but never matches anything. Confirm the jail is really seeing failures: `Total failed` should rise after a deliberate failed login, or run `sudo fail2ban-regex systemd-journal sshd` to test the filter against the journal.

PerSourcePenalties and fail2ban work well together. PerSourcePenalties reacts instantly inside sshd and needs no setup, while fail2ban gives you longer, configurable bans enforced by the firewall.

---

## Two-Factor Authentication

A private key is something you have, but it is just a file. If malware copies it from a laptop along with a cached passphrase, the attacker becomes you. A second factor makes a stolen key file useless on its own. OpenSSH supports two practical approaches.

### FIDO2 Hardware Keys

A **FIDO2 security key** (a YubiKey, SoloKey, Nitrokey, or similar) can hold an SSH private key that never leaves the device. OpenSSH calls these **`-sk` keys**, for "security key". Each login needs the physical key plugged in and a touch, and optionally a PIN.

```bash
# Generate a key backed by the hardware token
ssh-keygen -t ed25519-sk -O resident -O verify-required -C "alice@yubikey"
```

| Option | Effect |
|--------|--------|
| `-t ed25519-sk` | Ed25519 key stored on the token. Use `ecdsa-sk` if your token does not support Ed25519 |
| `-O resident` | Stores the key on the token itself, so you can load it on a new machine with `ssh-keygen -K` |
| `-O verify-required` | Requires the token's PIN (or fingerprint) as well as a touch for every use |

The files written to `~/.ssh/` are only a handle. Without the physical token, they cannot sign anything. You install the public key in `authorized_keys` exactly like any other key, and you can force PIN entry on the server for every security key with:

```bash
PubkeyAuthOptions verify-required
```

FIDO2 keys need OpenSSH 8.2 or later on both ends (8.4 for `verify-required`) and the `libfido2` library on the client. Buy two tokens and register both, so that losing one does not lock you out.

### TOTP Codes

If hardware keys are not an option, you can require a time-based one-time code from an authenticator app in addition to the key. This uses PAM through the `keyboard-interactive` method and the `pam_google_authenticator` module (packaged as `libpam-google-authenticator` on Debian and Ubuntu, and `google-authenticator` in EPEL for RHEL).

The key setting is `AuthenticationMethods`. Methods joined by a comma must **all** succeed, in order:

```bash
# Key first, then a code
AuthenticationMethods publickey,keyboard-interactive
```

Putting `publickey` first means sshd never asks for a code until the client has proven it holds an authorized key, so scanners never even see the code prompt. The exercise at the end of this guide walks through the full setup for one group of users.

| | FIDO2 key | TOTP code |
|-|-----------|-----------|
| Stolen key file alone | Useless without the token | Useless without the phone |
| Phishing resistance | Strong - needs a physical touch, and the signature is bound to the SSH session so it cannot be relayed | Weak - a code typed into a fake prompt can be relayed |
| Works with automation | No, a human must touch it | No, a human must type it |
| Server setup | Install the public key | PAM module, sshd changes, per-user enrollment |

Leave service accounts used by automation on key-only authentication, restricted with `from=` and `command=` options in `authorized_keys`, and apply the second factor to human administrators.

---

## Algorithm Policy

SSH negotiates its key exchange, cipher, MAC, and host key algorithms at the start of every connection. Recent OpenSSH defaults are strong, so the job is mostly to remove legacy options and to confirm you are getting post-quantum key exchange.

**Post-quantum key exchange** protects recorded traffic against a future attacker with a large quantum computer ("store now, decrypt later"). OpenSSH 9.0 made the hybrid `sntrup761x25519` method the default, and OpenSSH 10.0 switched the default to `mlkem768x25519-sha256`. From OpenSSH 10.1 the client warns when a connection does not use a post-quantum method, and OpenSSH 10.6 added the same `WarnWeakCrypto` logging on the server.

See what your build supports and what sshd will offer:

```bash
# Algorithms this OpenSSH build knows about
ssh -Q kex
ssh -Q cipher
ssh -Q mac

# What sshd will actually offer
sudo sshd -T | grep -E '^(kexalgorithms|ciphers|macs|hostkeyalgorithms)'

# What a connection negotiated (run from a client)
ssh -v server.example.com exit 2>&1 | grep 'kex: algorithm'
```

Prefer removing algorithms with a leading `-`, as in the drop-in above, over writing out a full list. A full list freezes today's choices and stops you from getting new defaults on upgrade. If you do write a full list, every name in it must be one `ssh -Q` shows on that server, because sshd refuses to start with an algorithm name it does not recognize.

[**ssh-audit**](https://github.com/jtesta/ssh-audit) scans a server and grades every algorithm it offers, which makes it a quick way to check a fleet against your policy:

```bash
ssh-audit server.example.com
```

---

## Revoking Keys

When a laptop is stolen or someone leaves the team, you need to make sure their key stops working everywhere, immediately. Deleting the key from every `authorized_keys` file works, but only if you know every server and every account it was added to. A **key revocation list** (KRL) blocks the key on any server that checks the list, wherever it was installed.

```bash
# Create the revocation list with the first key to revoke
sudo ssh-keygen -k -f /etc/ssh/revoked_keys bob_laptop.pub

# Add another key later (-u updates instead of replacing)
sudo ssh-keygen -k -u -f /etc/ssh/revoked_keys old_deploy_key.pub

# Check whether a key is revoked
ssh-keygen -Q -f /etc/ssh/revoked_keys bob_laptop.pub
```

Then point sshd at it:

```bash
RevokedKeys /etc/ssh/revoked_keys
```

!!! warning "A missing revocation file blocks every key"
    If the `RevokedKeys` file does not exist or sshd cannot read it, sshd refuses public key authentication for every user. Create the file before adding the setting, and distribute it with the same tooling you use for `sshd_config` so it is never absent.

A KRL also revokes SSH certificates by serial number or key ID, which is how you cut off a certificate before it expires if you use the certificate authority from the SSH Configuration guide.

---

## Audit Logging

When something goes wrong, you need to answer two questions quickly: who logged in, and with which key. With `LogLevel VERBOSE` set, sshd logs enough to answer both.

```bash
# Successful logins in the last day (Debian/Ubuntu unit is ssh, RHEL/Fedora is sshd)
sudo journalctl -u ssh -u sshd --since yesterday | grep 'Accepted'

# Failed attempts against accounts that exist
sudo journalctl -u ssh -u sshd --since yesterday | grep 'Failed publickey\|Connection closed by authenticating user'
```

A successful login records the account, source address, and the fingerprint of the key that was used:

```text
Accepted publickey for alice from 198.51.100.7 port 51234 ssh2: ED25519 SHA256:Jx3mOT0gV7c1yWb5k8r2Q2lJkq4xS9H6ZcV0nKpYw1E
```

To find out which key that fingerprint belongs to, list the fingerprints in the user's `authorized_keys`. The comment at the end of each line tells you whose key it is, which is a good reason to always give keys a meaningful comment:

```bash
sudo ssh-keygen -lf /home/alice/.ssh/authorized_keys
```

```text
256 SHA256:Jx3mOT0gV7c1yWb5k8r2Q2lJkq4xS9H6ZcV0nKpYw1E alice@laptop (ED25519)
256 SHA256:Qp9vX2nE4tR8mL1cZ7bH3kW6yJ0sD5fA9gU2iO4eT8M alice@yubikey (ED25519-SK)
```

### Watching the Configuration Itself

An attacker who gets root will often add a key or loosen `sshd_config` so they can get back in later. The Linux audit framework can record every change to those files. With `auditd` installed, add a rules file such as `/etc/audit/rules.d/ssh.rules`:

```bash
-w /etc/ssh/ -p wa -k sshd_config
-w /root/.ssh/ -p wa -k root_ssh_keys
```

Load the rules with `sudo augenrules --load`, then search the log by key with `sudo ausearch -k sshd_config`. Ship these logs to a separate log server, as described in [Log Management](../Linux Essentials/log-management.md), so an intruder cannot erase the evidence on the machine they compromised.

For a quick way to build the security-key generation command, use this builder:

```command-builder
description: Build an ssh-keygen command for a hardware-backed key
base: "ssh-keygen"
options:
  - flag: ""
    type: select
    label: "Key type"
    explanation: "ed25519-sk is the best choice when your token supports it. Plain ed25519 creates an ordinary file-based key for comparison."
    choices:
      - ["-t ed25519-sk", "Ed25519 on a security key"]
      - ["-t ecdsa-sk", "ECDSA on a security key (older tokens)"]
      - ["-t ed25519", "Ed25519 file-based key (no token)"]
  - flag: ""
    type: select
    label: "Store on the token"
    explanation: "A resident key lives on the token and can be loaded on another machine with ssh-keygen -K. Only valid with -sk key types."
    choices:
      - ["", "No (handle file only)"]
      - ["-O resident", "Yes, resident key"]
  - flag: ""
    type: select
    label: "User verification"
    explanation: "verify-required asks for the token's PIN or fingerprint on every use, not just a touch. Only valid with -sk key types."
    choices:
      - ["", "Touch only"]
      - ["-O verify-required", "Touch and PIN"]
  - flag: "-C"
    type: text
    label: "Comment"
    placeholder: "alice@yubikey"
    explanation: "Shows up in authorized_keys and in ssh-keygen -l output. Name the person and the device so you can trace logins later."
  - flag: "-f"
    type: text
    label: "Output file (optional)"
    placeholder: "~/.ssh/id_ed25519_sk"
    explanation: "Where to write the key files. Leave empty for the default name."
```

---

## Hardening Checklist

| Area | Check | How to verify |
|------|-------|---------------|
| Network | Port 22 reachable only from expected ranges | Firewall rules, or a scan from outside |
| Precedence | Your drop-in sorts before every other file | `ls /etc/ssh/sshd_config.d/` |
| Root | `PermitRootLogin no` | `permitrootlogin` in `sshd -T` output |
| Passwords | `PasswordAuthentication no` | `passwordauthentication` in `sshd -T` output |
| Who | `AllowGroups` set, and you are in the group | `allowgroups` in `sshd -T` output, and `id` |
| Throttling | PerSourcePenalties (9.8+) or fail2ban running | `persourcepenalties` in `sshd -T` output, or `fail2ban-client status sshd` |
| Second factor | Required for administrators | `authenticationmethods` in `sshd -T -C user=<admin>,host=x,addr=192.0.2.1` output |
| Algorithms | No legacy methods, post-quantum key exchange in use | `ssh-audit`, or `ssh -v` on a client |
| Revocation | `RevokedKeys` file exists and is current | `ssh-keygen -Q -f /etc/ssh/revoked_keys <key>` |
| Logging | `LogLevel VERBOSE`, logs shipped off the host | `loglevel` in `sshd -T` output |
| Updates | OpenSSH patched with the rest of the system | `ssh -V`, your package manager |

---

## Interactive Quizzes

```quiz
question: "/etc/ssh/sshd_config.d/ contains 10-hardening.conf with PermitRootLogin no and 50-cloud-init.conf with PermitRootLogin yes. The main sshd_config includes that directory on its first active line. What is the effective value?"
type: multiple-choice
options:
  - text: "yes, because 50-cloud-init.conf is read last and the last value wins"
    feedback: "That is how most config files work, but sshd keeps the first value it reads for most keywords."
  - text: "no, because 10-hardening.conf is read first and sshd keeps the first value it reads"
    correct: true
    feedback: "Correct! Included files are read in lexical order and sshd uses the first value it obtains. Confirm it on the server with sudo sshd -T | grep permitrootlogin."
  - text: "sshd refuses to start because of the conflicting values"
    feedback: "Conflicting values are not an error. sshd -t passes and the first value is used silently, which is exactly why this catches people."
  - text: "It depends on which file was modified most recently"
    feedback: "sshd does not look at modification times. The order is the lexical order of the file names."
```

```quiz
question: "You add RevokedKeys /etc/ssh/revoked_keys to your hardening drop-in and reload sshd, but forget to create the file. What happens?"
type: multiple-choice
options:
  - text: "Nothing changes, because sshd treats a missing list as empty"
    feedback: "sshd deliberately fails closed here. A missing list could mean a revoked key slipping through."
  - text: "sshd refuses public key authentication for every user"
    correct: true
    feedback: "Correct! If the RevokedKeys file cannot be read, sshd refuses all public key logins. Create the file before adding the setting, and keep your existing session open while testing."
  - text: "sshd fails to start and existing sessions are dropped"
    feedback: "sshd keeps running and a reload does not drop existing sessions. The failure only appears when someone tries to log in with a key, which is why it is easy to miss."
  - text: "sshd falls back to password authentication"
    feedback: "PasswordAuthentication is still off, so there is no fallback. Key logins are simply refused."
```

```quiz
question: "Which AuthenticationMethods value requires both a public key and a one-time code, with the key checked first?"
type: multiple-choice
options:
  - text: "publickey keyboard-interactive"
    feedback: "A space separates alternatives. This accepts either a key or a code on its own, which is weaker than requiring both."
  - text: "keyboard-interactive,publickey"
    feedback: "This requires both, but asks for the code first, so anyone who connects is shown the code prompt before proving they hold a key."
  - text: "publickey,keyboard-interactive"
    correct: true
    feedback: "Correct! A comma joins methods that must all succeed, in order. Checking the key first means scanners never reach the code prompt."
  - text: "publickey+keyboard-interactive"
    feedback: "sshd does not use + as a separator. Methods are joined with commas, and alternatives are separated by spaces."
```

---

```exercise
title: "Require TOTP Codes for Administrators Only"
difficulty: advanced
scenario: |
  A Debian or Ubuntu server already uses the hardening drop-in from this guide, `/etc/ssh/sshd_config.d/10-hardening.conf`, with key-only logins for members of `ssh-users`. Members of the `admins` group must now also enter a code from an authenticator app. Everyone else, including automation accounts, must keep logging in with a key alone.

  1. Install the PAM module and enroll every member of `admins` in TOTP
  2. Configure PAM for sshd so the code is the only thing it asks for (no password prompt)
  3. Enable keyboard-interactive authentication so that the setting actually takes effect
  4. Require a key followed by a code for the `admins` group only
  5. Prove with `sshd -T -C` that an administrator needs both and a normal user needs only a key, before reloading sshd
hints:
  - "The Debian and Ubuntu package is libpam-google-authenticator. Each administrator runs google-authenticator once as themselves to create ~/.google_authenticator"
  - "Without the nullok option, an administrator who has not enrolled yet cannot log in at all once the change is live. Enroll everyone first, or add nullok during the rollout and remove it when everyone is done"
  - "In /etc/pam.d/sshd, the line @include common-auth is what asks for a Unix password. Comment it out and add the pam_google_authenticator.so line"
  - "10-hardening.conf already sets KbdInteractiveAuthentication no, and sshd keeps the first value it reads. A new drop-in named 20-something.conf would lose to it"
  - "Put the Match block at the very end of the main /etc/ssh/sshd_config, after all global settings, so it cannot swallow lines that follow it"
  - "sshd -T -C user=NAME,host=test,addr=192.0.2.50 prints the configuration a connection from that user would get"
solution: |
  # 1. Install the module, then enroll EVERY member of admins (run as each user).
  #    Anyone in admins without ~/.google_authenticator is locked out after the reload.
  sudo apt install libpam-google-authenticator
  google-authenticator -t -d -f -r 3 -R 30 -w 3
  # -t time-based codes, -d no code reuse, -f write the file without asking,
  # -r 3 -R 30 at most 3 logins per 30 seconds, -w 3 allow small clock drift.
  # Scan the QR code into the app and save the emergency scratch codes.

  # 2. /etc/pam.d/sshd - stop asking for a password, ask for a code instead
  #    Comment out this line:
  # @include common-auth
  #    Add this line in its place:
  auth required pam_google_authenticator.so

  # 3. In /etc/ssh/sshd_config.d/10-hardening.conf change
  #      KbdInteractiveAuthentication no
  #    to
  #      KbdInteractiveAuthentication yes
  #    Editing this file (rather than adding a new one) matters: it is read
  #    first, so its value wins. The global AuthenticationMethods publickey
  #    line still means normal users cannot log in with a code alone.
  sudo sed -i 's/^KbdInteractiveAuthentication no/KbdInteractiveAuthentication yes/' \
    /etc/ssh/sshd_config.d/10-hardening.conf

  # 4. Append to the END of /etc/ssh/sshd_config
  Match Group admins
      AuthenticationMethods publickey,keyboard-interactive

  # 5. Verify before reloading
  sudo sshd -t
  sudo sshd -T -C user=alice,host=test,addr=192.0.2.50 | grep authenticationmethods
  # authenticationmethods publickey,keyboard-interactive   (alice is in admins)
  sudo sshd -T -C user=deploy,host=test,addr=192.0.2.50 | grep authenticationmethods
  # authenticationmethods publickey                        (deploy is not)

  # Reload, then test from a SECOND terminal while this session stays open
  sudo systemctl reload ssh
  ssh alice@server.example.com
  # (key accepted) Verification code:
```

---

## Further Reading

- [sshd_config(5)](https://man.openbsd.org/sshd_config) - every server keyword, including which ones are allowed inside Match blocks
- [ssh-keygen(1)](https://man.openbsd.org/ssh-keygen) - key generation, FIDO2 options, and key revocation lists
- [OpenSSH Release Notes](https://www.openssh.com/releasenotes.html) - when each default and feature changed
- [fail2ban](https://github.com/fail2ban/fail2ban) - project home, filters, and jail configuration
- [Securing SSH with FIDO2](https://developers.yubico.com/SSH/Securing_SSH_with_FIDO2.html) - Yubico's guide to resident and non-resident security keys
- [google-authenticator-libpam](https://github.com/google/google-authenticator-libpam) - the TOTP PAM module and its options
- [ssh-audit](https://github.com/jtesta/ssh-audit) - algorithm and configuration auditing for SSH servers and clients

---

**Previous:** [Certificate Management](certificate-management.md) | **Next:** [Encryption at Rest](encryption-at-rest.md) | [Back to Index](README.md)

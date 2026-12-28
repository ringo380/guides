---
description: "Protect stored data on Linux: LUKS disk encryption and key slots, header backups, volume key rotation, file encryption with GPG and age, encrypted backups with restic, and key escrow."
difficulty: intermediate
time_estimate: "55 min"
prerequisites: []
learning_outcomes:
  - "Say what encryption at rest protects against and what it leaves exposed"
  - "Create a LUKS2 volume, manage its key slots, and back up and restore its header"
  - "Revoke access by rotating the volume key, not only the passphrase"
  - "Encrypt files and backups with GPG, age, and restic so the backup host cannot read them"
  - "Plan key escrow so a lost passphrase or a departed admin does not cost you the data"
tags:
  - security
  - encryption
  - luks
  - backups
  - linux
---
# Encryption at Rest

TLS protects data while it moves between machines. **Encryption at rest** protects it where it sits: on disks, in files, and in backups. This guide covers the three places you will use it on a Linux server, and the part that decides whether it helps or hurts you: who holds the keys, and what happens when one is lost.

Every command here was run on a practice volume made from an ordinary file, and you can follow along the same way without touching a real disk.

---

## What It Protects

Encryption at rest answers one question: what can someone read if they get the storage without the key? That covers more situations than a stolen laptop.

| Situation | Protected? |
|-----------|------------|
| A disk is pulled from a server, or the whole server is stolen while powered off | Yes, unless the server unlocks itself at boot (see [Unlocking at Boot](#unlocking-at-boot)) |
| A failed drive goes back to the vendor, or old hardware is sold | Yes |
| A backup file or a cloud storage bucket is copied by someone else | Yes, if the backup itself is encrypted |
| A disk snapshot is attached to another machine | Yes, if you hold the key and not the provider |
| An attacker gets a shell on the running server | No |
| The application is exploited and asked for the data | No |
| The key is stored next to the data it protects | No |

The last three rows matter most. An encrypted disk that is unlocked and mounted looks like any other disk to every process on the machine. The kernel decrypts each block as it is read, for whoever asks with the right file permissions.

```mermaid
flowchart TD
    A[Application] --> B[Filesystem: plaintext files]
    B --> C[dm-crypt: encrypts on write, decrypts on read]
    C --> D[Disk: ciphertext only]
```

Everything above the dm-crypt layer sees plaintext while the volume is open. Only the bottom box is what a thief with the bare disk gets.

### Choosing a Layer

You can encrypt at several levels, and they stack.

| Layer | Tool | Protects | Typical use |
|-------|------|----------|-------------|
| Whole disk or partition | LUKS | Everything on the device | Servers, laptops, data volumes |
| Directory | [**fscrypt**](https://docs.kernel.org/filesystems/fscrypt.html) (ext4, F2FS) | Chosen directories, with a key per user | Home directories on shared machines |
| Single file or stream | GPG, age | One file, wherever it travels | Sending files, archive copies |
| Database | TDE, column encryption | Tables or columns | See [Database Security](../Databases/database-security.md#encryption-at-rest) |
| Backup | restic and similar | Everything that leaves the machine | Off-site and cloud backups |

Disk encryption is the baseline because it needs no cooperation from applications. File and backup encryption matter because data does not stay on the disk: the moment a dump or archive leaves the machine, the disk's encryption stays behind.

Cloud providers offer their own volume encryption. It protects you if the provider's hardware is stolen or reused. It does not protect you from anyone who can attach the volume through your account, because the provider holds the key and unlocks it for them.

```quiz
question: "A database server keeps its data on a LUKS volume, unlocked and mounted. An attacker exploits the web application and gets a root shell. What does the disk encryption protect now?"
type: multiple-choice
options:
  - text: "Nothing the attacker can reach. The volume is unlocked, so every file reads as plaintext."
    correct: true
    feedback: "Correct! While the volume is open, the kernel decrypts for any process with file access. Disk encryption protects storage that is powered off, removed, or copied. A live compromise needs other defenses: patching, least privilege, and network controls."
  - text: "The database files, because the attacker does not know the LUKS passphrase"
    feedback: "The passphrase was needed once, to unlock the volume at boot. After that the decrypted view is available to the whole system."
  - text: "Everything, until the attacker reboots the server"
    feedback: "It is the other way around. A reboot locks the volume again. Until then it is open."
  - text: "Only files that were written before the attacker arrived"
    feedback: "There is no such distinction. All blocks on an open volume are decrypted on demand."
```

---

## Disk Encryption with LUKS

On Linux, disk encryption has two parts. [**dm-crypt**](https://docs.kernel.org/admin-guide/device-mapper/dm-crypt.html) is the kernel layer that encrypts and decrypts blocks. [**LUKS**](https://gitlab.com/cryptsetup/cryptsetup) (Linux Unified Key Setup) is the on-disk format that stores how to unlock it. You manage both with one tool, [**`cryptsetup`**](https://man7.org/linux/man-pages/man8/cryptsetup.8.html). LUKS2 has been the default format since cryptsetup 2.1.

The design choice to understand first is that your passphrase does not encrypt the data.

```mermaid
flowchart LR
    P[Passphrase] --> S0[Key slot 0]
    K[Recovery keyfile] --> S1[Key slot 1]
    S0 --> V[Volume key]
    S1 --> V
    V --> D[Encrypted data]
```

A random **volume key** encrypts the data. Each **key slot** in the LUKS header holds a copy of that volume key, locked by one passphrase or keyfile. This is why several people can each have their own passphrase, and why changing a passphrase takes two seconds on a disk of any size. It is also why changing a passphrase does less than you might hope, as you will see under [Rotating the Volume Key](#rotating-the-volume-key).

### A Practice Volume

A loop device turns a file into a block device, which gives you a disk to practice on.

```bash
truncate -s 256M vault.img
DEV=$(sudo losetup --find --show vault.img)
echo "$DEV"
```

The last line prints the device that was assigned, such as `/dev/loop0`. The rest of this guide uses `"$DEV"`. On a real server you would set it to the partition instead, for example `DEV=/dev/sdb1`, after checking with `lsblk` that it is the device you mean.

!!! danger "luksFormat destroys what is on the device"
    `cryptsetup luksFormat` overwrites the start of the device, and whatever was there is gone. Three other commands in this guide are just as final: `reencrypt --encrypt` on a filesystem you did not shrink first, `luksErase`, and `luksHeaderRestore` with the wrong file. Check `"$DEV"` every time, and keep practicing on the image file until the steps are familiar.

### Create, Open, Use, Close

```bash
sudo cryptsetup luksFormat --type luks2 "$DEV"
sudo cryptsetup open "$DEV" secure
sudo mkfs.ext4 /dev/mapper/secure
sudo mkdir -p /mnt/secure
sudo mount /dev/mapper/secure /mnt/secure
```

`luksFormat` writes the header and asks for the first passphrase. `open` unlocks the volume and creates `/dev/mapper/secure`, the decrypted view of the device. You make the filesystem on that mapped device, never on `"$DEV"` itself.

To lock it again, unmount and close:

```bash
sudo umount /mnt/secure
sudo cryptsetup close secure
```

```terminal
title: Creating and Opening a LUKS Volume
description: The full life cycle on the practice volume, from formatting to proving that the raw device holds no readable data.
steps:
  - command: 'sudo cryptsetup luksFormat --type luks2 "$DEV"'
    output: |
      WARNING!
      ========
      This will overwrite data on /dev/loop0 irrevocably.

      Are you sure? (Type 'yes' in capital letters): YES
      Enter passphrase for /home/admin/vault.img:
      Verify passphrase:
    narration: "The confirmation wants YES in capitals. Read the device name in the warning before you type it. The passphrase you set here goes into key slot 0."
  - command: 'sudo cryptsetup open "$DEV" secure'
    output: "Enter passphrase for /home/admin/vault.img:"
    narration: "Unlocking takes about two seconds. That delay is deliberate: the passphrase is run through Argon2id so that each guess costs an attacker the same time and memory."
  - command: "sudo cryptsetup status secure"
    output: |
      /dev/mapper/secure is active.
        type:    LUKS2
        cipher:  aes-xts-plain64
        keysize: 512 bits
        key location: keyring
        device:  /dev/loop0
        loop:    /home/admin/vault.img
        sector size:  512
        offset:  32768 sectors
        size:    491520 sectors
        mode:    read/write
    narration: "The mapped device is live. The offset of 32768 sectors is the 16 MiB LUKS2 header, so a 256 MB device gives you 240 MB of usable space."
  - command: "sudo mkfs.ext4 -q /dev/mapper/secure && sudo mount /dev/mapper/secure /mnt/secure && echo 'customer list' | sudo tee /mnt/secure/secret.txt"
    output: "customer list"
    narration: "The filesystem goes on the mapped device. From here on it behaves like any mounted disk."
  - command: "sudo umount /mnt/secure && sudo cryptsetup close secure"
    output: ""
    narration: "Closing removes /dev/mapper/secure and drops the volume key from kernel memory. The data is locked again."
  - command: "sudo grep -c -a 'customer list' vault.img"
    output: "0"
    narration: "The raw image contains no trace of the text that was written. This is what someone holding the disk without the key would find."
  - command: 'sudo blkid "$DEV"'
    output: '/dev/loop0: UUID="5d709cb1-88c0-49d8-b521-26d8c182d7a1" TYPE="crypto_LUKS"'
    narration: "The header is not hidden. Anyone can see that this is a LUKS volume and read its UUID. Only the contents are secret."
```

### Reading the Header

`cryptsetup luksDump` shows what the header holds. It never prints key material unless you ask for it explicitly, so it is safe to run and to paste into a ticket.

```code-walkthrough
title: What luksDump Tells You
description: The header of a freshly formatted volume, trimmed after the first key slot. Your sector size and time cost will differ.
language: text
code: |
  LUKS header information
  Version:        2
  Epoch:          3
  Metadata area:  16384 [bytes]
  Keyslots area:  16744448 [bytes]
  UUID:           5d709cb1-88c0-49d8-b521-26d8c182d7a1
  Label:          (no label)
  Subsystem:      (no subsystem)
  Flags:          (no flags)

  Data segments:
    0: crypt
          offset: 16777216 [bytes]
          length: (whole device)
          cipher: aes-xts-plain64
          sector: 512 [bytes]

  Keyslots:
    0: luks2
          Key:        512 bits
          Priority:   normal
          Cipher:     aes-xts-plain64
          Cipher key: 512 bits
          PBKDF:      argon2id
          Time cost:  8
          Memory:     1048576
          Threads:    4
annotations:
  - line: 2
    text: "LUKS2. If this says 1, the volume was made by an old cryptsetup or with --type luks1, and features such as online reencryption are not available."
  - line: 6
    text: "The stable name for this volume. Use it in /etc/crypttab instead of a device path, because device names can change between boots."
  - line: 9
    text: "Options stored with --persistent appear here, such as allow-discards."
  - line: 13
    text: "Encrypted data starts 16 MiB into the device. Everything before it is the header and key slot area."
  - line: 15
    text: "The cipher for the data. This is the default and there is rarely a reason to change it."
  - line: 19
    text: "Key slot 0, created by luksFormat. A LUKS2 header can hold up to 32 slots."
  - line: 20
    text: "XTS mode splits the key in two, so 512 bits here means AES-256."
  - line: 24
    text: "The function that turns a passphrase into a key. Argon2id has been the LUKS2 default since cryptsetup 2.4. It costs memory as well as time, which makes guessing on graphics cards expensive."
  - line: 26
    text: "Unlocking through this slot needs this much RAM, in kilobytes: 1 GiB here. See the performance section for what that means on a small machine."
```

---

## Managing Key Slots

One passphrase known to one person is a single point of failure. Key slots are how you fix that without sharing a secret.

```bash
# Add a second passphrase (asks for an existing one first)
sudo cryptsetup luksAddKey "$DEV"

# Add a random keyfile as a recovery key
sudo dd if=/dev/urandom of=/root/vault-recovery.key bs=64 count=1
sudo chmod 400 /root/vault-recovery.key
sudo cryptsetup luksAddKey "$DEV" /root/vault-recovery.key

# List the slots in use
sudo cryptsetup luksDump "$DEV" | grep luks2
```

After those commands the last one prints three slots:

```text
  0: luks2
  1: luks2
  2: luks2
```

The header does not record who owns a slot. Keep your own note of which person or purpose each slot number belongs to, or you will not know which one to remove later. To find the slot a passphrase belongs to, test it:

```bash
sudo cryptsetup open --test-passphrase --verbose "$DEV"
```

```text
No usable token is available.
Enter passphrase for /home/admin/vault.img:
Key slot 1 unlocked.
Command successful.
```

The first line only means no hardware token is enrolled. `--test-passphrase` checks a passphrase without opening the volume, which also makes it the right way to confirm a recovery key still works.

| Task | Command | It asks for |
|------|---------|-------------|
| Change a passphrase | `cryptsetup luksChangeKey "$DEV"` | The old passphrase, then the new one twice |
| Remove a passphrase you know | `cryptsetup luksRemoveKey "$DEV"` | The passphrase to delete |
| Remove a slot by number | `cryptsetup luksKillSlot "$DEV" 1` | Any other passphrase that still works |
| Unlock with a keyfile | `cryptsetup open --key-file /root/vault-recovery.key "$DEV" secure` | Nothing |

`luksKillSlot` is the one for a person who has left, because you do not need to know their passphrase. It refuses to run unless you prove you hold another working key, which stops you from removing the last way in by accident.

### Recovery Keys with systemd

On distributions with systemd 248 or later, [**`systemd-cryptenroll`**](https://www.freedesktop.org/software/systemd/man/latest/systemd-cryptenroll.html) can generate a recovery key for you and list slots by type:

```bash
sudo systemd-cryptenroll --recovery-key "$DEV"
sudo systemd-cryptenroll "$DEV"
```

The first command prints a long generated key once, made of groups of letters that are easy to type. Write it down then, because it is not shown again. The second prints a table such as:

```text
SLOT TYPE
   0 password
   1 recovery
```

```quiz
question: "You change the passphrase on a 2 TB LUKS volume and the command finishes in about two seconds. Why so fast?"
type: multiple-choice
options:
  - text: "Only the key slot was rewritten. The data is encrypted with the volume key, which did not change."
    correct: true
    feedback: "Correct! A passphrase only locks a copy of the volume key inside the header. Changing it rewrites one small area of the header. The two seconds are the deliberate cost of Argon2id, not disk work."
  - text: "cryptsetup re-encrypts the data in the background after the command returns"
    feedback: "Nothing happens in the background. Re-encrypting data is a separate command, cryptsetup reencrypt, and it takes time in proportion to the size of the device."
  - text: "The new passphrase only applies to data written from now on"
    feedback: "There is one volume key for all the data, old and new. Passphrases never touch the data directly."
  - text: "The disk hardware did the encryption"
    feedback: "LUKS encryption happens in the kernel, in software. The speed comes from how little had to be rewritten."
```

---

## Header Backups

The header is the only place the key slots live. If the first megabytes of the device are damaged, by a stray `dd`, a partitioning mistake, or a failing disk, every passphrase stops working at once and the data is unrecoverable. A header backup is a 16 MiB file that prevents that.

```bash
sudo cryptsetup luksHeaderBackup "$DEV" --header-backup-file /root/vault-header.img
```

```terminal
title: Losing a Header and Getting It Back
description: Overwrite the first megabyte of the practice volume, watch every key fail, then restore from the backup.
steps:
  - command: "sudo stat -c '%A %s %n' /root/vault-header.img"
    output: "-r-------- 16777216 /root/vault-header.img"
    narration: "The backup made by the command above: 16 MiB, readable by root only."
  - command: 'sudo dd if=/dev/zero of="$DEV" bs=1M count=1 conv=notrunc status=none'
    output: ""
    narration: "One megabyte of zeros over the start of the device. This simulates the accident. The encrypted data further in is untouched."
  - command: 'sudo cryptsetup open "$DEV" secure'
    output: "Device /dev/loop0 is not a valid LUKS device."
    narration: "It never asks for a passphrase. There is no header left to check one against, so every key you had is useless."
  - command: 'sudo cryptsetup luksHeaderRestore "$DEV" --header-backup-file /root/vault-header.img'
    output: |
      WARNING!
      ========
      Device /dev/loop0 does not contain LUKS2 header. Replacing header can destroy data on that device.

      Are you sure? (Type 'yes' in capital letters): YES
    narration: "Restoring writes the saved header back. Be certain the backup belongs to this device: a header from another volume holds a different volume key and would make this data unreadable."
  - command: 'sudo cryptsetup open "$DEV" secure && sudo mount /dev/mapper/secure /mnt/secure && sudo cat /mnt/secure/secret.txt'
    output: |
      Enter passphrase for /home/admin/vault.img:
      customer list
    narration: "The same passphrase works again and the data is intact."
```

Two rules follow from how the backup works.

**Store it away from the disk it protects.** A header backup on the same volume is lost in the same accident.

**Treat it like a key.** The backup holds the key slots as they were on the day you made it. A passphrase that was valid then still opens the data when combined with that file, even after you change or remove it on the live device. On the practice volume, a passphrase removed with `luksChangeKey` still unlocked and mounted the volume through an old header backup:

```bash
sudo cryptsetup open --header /root/old-header.img "$DEV" secure
```

Take a new backup after every change to the key slots, and destroy the old ones. `luksHeaderBackup` refuses to overwrite an existing file, so remove or rename the old backup first.

---

## Rotating the Volume Key

Removing someone's passphrase stops them from unlocking the device the normal way. It does not help if they kept a copy of the header, as shown above, or if they copied the volume key itself while they had root. In both cases they hold something that still fits the data, because the volume key has not changed.

`cryptsetup reencrypt` generates a new volume key and rewrites all the data with it.

```bash
sudo cryptsetup reencrypt "$DEV"
```

- It works **online**. On LUKS2 with cryptsetup 2.2 or later, you can run it while the volume is open and mounted.
- It takes time in proportion to the size of the device, because every block is read and written again.
- It is safe to interrupt with `Ctrl+C`. Run the same command again to resume.
- It asks for the passphrase of **every** key slot, so that each one can be re-locked around the new key:

```text
Enter passphrase for key slot 0:
Enter passphrase for key slot 1:
```

If one of the slots holds a keyfile, or a passphrase you do not have, name the one slot you can unlock instead. The others are removed, and you add them again afterward:

```bash
sudo cryptsetup reencrypt --key-slot 0 "$DEV"
sudo cryptsetup luksAddKey "$DEV" /root/vault-recovery.key
```

Slot numbers change during reencryption, so list them again with `luksDump` when it finishes. Then take a new header backup. The old one still passes a passphrase check, but it unlocks a volume key that no longer matches the data, and mounting through it fails.

!!! tip "Back up before you reencrypt"
    Reencryption rewrites every block on the device. It is designed to survive a crash, and the manual still tells you to have a reliable backup first. Follow that advice on anything you care about.

```quiz
question: "An administrator who knew the LUKS passphrase leaves the company. They had root on the server for two years. Which response fully revokes their access to the disk's data?"
type: multiple-choice
options:
  - text: "Remove their key slot, run cryptsetup reencrypt, then make a new header backup and destroy the old ones"
    correct: true
    feedback: "Correct! Removing the slot ends normal unlocking. Reencryption changes the volume key, which defeats a copied header or a copied key. Old header backups go because they still hold the old slots."
  - text: "Change the passphrase with luksChangeKey"
    feedback: "That replaces one key slot. A header copied before the change still opens the data with the old passphrase, because the volume key is the same."
  - text: "Remove their key slot with luksKillSlot"
    feedback: "Necessary, and not sufficient. With two years of root access they could have copied the header or the volume key, and neither is affected by removing a slot."
  - text: "Restore the header from a backup made before they joined"
    feedback: "That would bring back the key slots from that date and keep the same volume key. It revokes nothing."
```

---

## Unlocking at Boot

A volume that needs a typed passphrase needs a person at every boot. How you handle that is a trade between convenience and what the encryption still protects. The file that controls it is [**`/etc/crypttab`**](https://www.freedesktop.org/software/systemd/man/latest/crypttab.html), which lists volumes to unlock before `/etc/fstab` mounts them.

```text
# /etc/crypttab
# name    device                                      keyfile  options
secure    UUID=5d709cb1-88c0-49d8-b521-26d8c182d7a1   none     luks,nofail
```

```text
# /etc/fstab
/dev/mapper/secure  /srv/secure  ext4  defaults,nofail  0  2
```

Get the UUID with `sudo cryptsetup luksUUID "$DEV"`. A keyfile of `none` means ask for a passphrase on the console. systemd first looks for a keyfile named after the volume, here `/etc/cryptsetup-keys.d/secure.key`, and asks only if there is none. `nofail` lets the system finish booting if the volume cannot be unlocked, which is what you want for a data volume on a remote server.

| Method | Unattended boot? | What a thief with the whole machine gets |
|--------|------------------|------------------------------------------|
| Passphrase typed at the console | No | Nothing |
| Keyfile on the root disk, named in the third field | Yes | Everything, unless the root disk is itself encrypted |
| TPM2 chip, enrolled with `systemd-cryptenroll --tpm2-device=auto` and `tpm2-device=auto` in the crypttab options | Yes | The machine boots and unlocks itself. The data is safe only if the disk is taken alone. |
| Network-bound, with [**Clevis and Tang**](https://github.com/latchset/clevis) | Yes, on your network | Nothing, once the machine is off your network |
| Passphrase over SSH in the initramfs | No, but no console needed | Nothing |

A keyfile on an unencrypted root disk is the most common mistake. It protects a data disk that is pulled on its own, and nothing else. If the machine is stolen whole, or both disks are in the same snapshot, the key travels with the lock.

Remote servers usually end up with one of the last two rows. Debian and Ubuntu provide the SSH option as the `dropbear-initramfs` package. If the encrypted volume holds the root filesystem, rebuild the initramfs after changing `/etc/crypttab`: `update-initramfs -u` on Debian and Ubuntu, `dracut -f` on the Red Hat family.

---

## Encrypting a Disk That Already Has Data

The safest way to encrypt an existing filesystem is to back it up, format the device with `luksFormat`, and restore. When that is not practical, `cryptsetup reencrypt --encrypt` converts a device in place. It needs room for the header, and it takes that room from the **end** of the device.

!!! warning "Shrink the filesystem first"
    `--reduce-device-size 32M` tells cryptsetup that the last 32 MB of the device hold nothing. It does not check. Run on a filesystem that fills the device, the command still succeeds, and the filesystem is left larger than the device that holds it. On a test volume the result refused to mount with `bad geometry: block count 204800 exceeds size of device (188416 blocks)`.

For ext4, with the filesystem unmounted and a backup in hand:

```bash
# 1. Check, then shrink the filesystem by at least 32 MB (here from 200 MB to 168 MB)
sudo e2fsck -f "$DEV"
sudo resize2fs "$DEV" 168M

# 2. Encrypt in place
sudo cryptsetup reencrypt --encrypt --reduce-device-size 32M "$DEV"

# 3. Open it and grow the filesystem to fill the space that is left
sudo cryptsetup open "$DEV" secure
sudo e2fsck -f /dev/mapper/secure
sudo resize2fs /dev/mapper/secure
```

The encrypt step asks you to type `YES` before it asks for the new passphrase. Its warning names a temporary header file, not your device, which is expected. The 32 MB is twice the LUKS2 header size, which is the minimum the manual recommends. Only 16 MB is used in the end, and the final `resize2fs` reclaims the rest.

XFS has no general way to shrink, so do not use this method on it. Back up, format, and restore.

---

## Performance

Disk encryption costs less than most people expect, with two exceptions that are easy to check for.

Modern x86 and ARM server CPUs have hardware AES instructions. Confirm yours does, then measure:

```bash
grep -m1 -o -w aes /proc/cpuinfo
sudo cryptsetup benchmark
```

The first command prints `aes` if the CPU supports AES-NI. The second measures raw cipher speed in memory, without touching a disk. On one desktop CPU the lines that matter looked like this:

```text
#     Algorithm |       Key |      Encryption |      Decryption
        aes-xts        256b      9617.1 MiB/s      9410.3 MiB/s
        aes-xts        512b      8038.6 MiB/s      8155.9 MiB/s
```

The `aes-xts 512b` row is the LUKS default. When it is several times faster than your disk, the cipher is not your bottleneck. That is the usual case for spinning disks and SATA SSDs. If the first command prints nothing, the CPU has no AES instructions, the same benchmark will show a far lower figure, and encryption will be the limit.

**Fast NVMe drives.** On drives that move gigabytes per second, the cost is less the cipher than the kernel queues that dm-crypt passes each request through. Two flags bypass them, on cryptsetup 2.3.4 or later with kernel 5.9 or later:

```bash
sudo cryptsetup open --perf-no_read_workqueue --perf-no_write_workqueue --persistent "$DEV" secure
```

`--persistent` stores the flags in the header, so they apply on every later open, including at boot. Measure your own workload before and after. The manual describes these as tuning options, and they do not help every setup.

**TRIM.** SSDs work best when the filesystem can tell them which blocks are free. dm-crypt blocks those messages by default, because they reveal which parts of the disk are in use. `--allow-discards` (or the `discard` option in `/etc/crypttab`) passes them through. For most servers that is a fair trade. Skip it if hiding how full the disk is matters to you.

### Unlock Time and Memory

Opening a volume takes about two seconds by design. `luksFormat` tunes Argon2id on the machine where it runs to take that long, using up to 1 GiB of memory. That is the `Memory: 1048576` line in the header dump.

The memory figure is the one to watch. Unlocking needs that much RAM on whatever machine opens the volume. A volume formatted on a large machine and opened where memory is tight can fail. A test volume with the default 1 GiB cost, opened in a container limited to 400 MB, was killed by the kernel before it could unlock. This matters for small virtual machines and for unlocking early in boot.

Set a lower cost when you format, or convert a slot later:

```bash
# At format time: 256 MB
sudo cryptsetup luksFormat --type luks2 --pbkdf-memory 262144 "$DEV"

# On an existing slot (asks for that slot's passphrase)
sudo cryptsetup luksConvertKey --pbkdf-memory 262144 "$DEV"
```

Lower memory makes each guess cheaper for an attacker, so pair it with a longer passphrase.

```command-builder
base: "sudo cryptsetup open"
description: "Build a cryptsetup open command for a LUKS volume"
options:
  - flag: ""
    type: select
    label: "Mode"
    explanation: "Read-only is useful for inspecting a volume you do not want to change. Test mode checks the key and opens nothing."
    choices:
      - ["", "Read and write"]
      - ["--readonly", "Read-only"]
      - ["--test-passphrase --verbose", "Only test the key and report its slot"]
  - flag: "--key-file"
    type: text
    label: "Keyfile"
    explanation: "Unlock with a keyfile instead of a typed passphrase. Leave empty to be asked for a passphrase."
    placeholder: "/root/vault-recovery.key"
  - flag: ""
    type: select
    label: "TRIM"
    explanation: "Pass discard requests to an SSD. This reveals which blocks are unused."
    choices:
      - ["", "Blocked (default)"]
      - ["--allow-discards", "Allowed"]
  - flag: ""
    type: select
    label: "Queues"
    explanation: "Bypass dm-crypt's work queues on fast NVMe drives. Needs cryptsetup 2.3.4 and kernel 5.9 or later."
    choices:
      - ["", "Default"]
      - ["--perf-no_read_workqueue --perf-no_write_workqueue", "Bypass read and write queues"]
  - flag: ""
    type: select
    label: "Remember flags"
    explanation: "Store the TRIM and queue flags in the LUKS2 header so they apply on every later open."
    choices:
      - ["", "This time only"]
      - ["--persistent", "Store in the header"]
  - flag: ""
    type: text
    label: "Device (required)"
    explanation: "The encrypted partition or loop device."
    placeholder: "/dev/sdb1"
  - flag: ""
    type: text
    label: "Mapping name (required)"
    explanation: "The name that appears under /dev/mapper. Test mode ignores it."
    placeholder: "secure"
```

---

## File Encryption with GPG and age

Disk encryption stops at the edge of the disk. A database dump copied to another machine, an archive uploaded to object storage, a file sent to a colleague: each needs its own encryption that travels with it. Two tools cover this. [**GnuPG**](https://gnupg.org/) (`gpg`) is installed almost everywhere and does much more than encryption. [**age**](https://github.com/FiloSottile/age) is newer, does one job, and has no settings to get wrong.

Both can lock a file with a passphrase or with a public key. For anything automated, use a public key. The reason is the same as for SSH keys: the machine that encrypts needs only the public half, so it holds nothing that can decrypt.

### GPG with a Passphrase

```bash
gpg --symmetric app.tar.gz
gpg --decrypt --output restored.tar.gz app.tar.gz.gpg
```

The first command asks for a passphrase twice and writes `app.tar.gz.gpg`, encrypted with AES-256. The original file is left in place, so remove it yourself if it should not stay.

One habit will mislead you here. `gpg` caches the passphrase after you encrypt, so decrypting a minute later on the same machine may not ask for it. That proves nothing about whether you remember it. Test with the cache turned off:

```bash
gpg --no-symkey-cache --decrypt --output /dev/null app.tar.gz.gpg
```

### GPG with a Public Key

Create the key pair on a machine you trust, such as your workstation, and not on the server:

```bash
gpg --quick-generate-key 'Backups <backups@example.com>' default default 2y
gpg --fingerprint backups@example.com
gpg --armor --export backups@example.com > backups-public.asc
```

```text
pub   ed25519 2028-01-10 [SC] [expires: 2030-01-09]
      7F3A 91C2 0B5E 4D18 A6F0  3C7B 9E21 54D8 0A6C F1B3
uid           [ultimate] Backups <backups@example.com>
sub   cv25519 2028-01-10 [E]
```

GnuPG 2.3 and later create the `ed25519` and `cv25519` keys shown here. GnuPG 2.2, still common on older releases, creates `rsa3072` keys with the same command. Both are fine. The 40 hex digits are the **fingerprint**, the only reliable name for a key.

Copy `backups-public.asc` to the server and import it:

```bash
gpg --import backups-public.asc
gpg --fingerprint backups@example.com
```

Compare the fingerprint with the one on your workstation. Then encrypt with it, written without spaces:

```bash
tar czf - -C /srv app | gpg --encrypt \
  --recipient 7F3A91C20B5E4D18A6F03C7B9E2154D80A6CF1B3 \
  --trust-model always \
  --output app-backup.tar.gz.gpg
```

Without `--trust-model always`, a script fails here, because `gpg` has no proof the imported key belongs to who it claims:

```text
gpg: EB68116E02C0D6C7: There is no assurance this key belongs to the named user
gpg: [stdin]: encryption failed: Unusable public key
```

You supplied that proof yourself when you compared fingerprints, and naming the recipient by full fingerprint means no other key can be picked. The server can now create backups it cannot read. Asked to decrypt one, it answers `gpg: decryption failed: No secret key`.

To let a second key open the same file, add another `--recipient`. Either private key then decrypts it, which is the basis of the escrow setup later in this guide.

The `2y` gives the key an expiry date. Put that date in your calendar, along with a reminder to extend it with `gpg --quick-set-expire <fingerprint> 2y` and export the public key to the server again. Files encrypted before the expiry still decrypt afterward.

### age

```bash
# On your workstation
age-keygen -o backup-key.txt
age-keygen -y backup-key.txt > backup-recipients.txt

# On the server, with only backup-recipients.txt
tar czf - -C /srv app | age -R backup-recipients.txt > app.tar.gz.age

# Back on the workstation
age --decrypt -i backup-key.txt app.tar.gz.age | tar xzf -
```

`backup-key.txt` is the private key, called an **identity**. `backup-recipients.txt` holds the public key, a single line starting with `age1`. A recipients file can list several keys, one per line, with `#` comments to say whose each one is. Any one of the matching identities can decrypt.

```terminal
title: A Backup the Server Cannot Read
description: Encrypt on the server with a public key, then try to read the result with the wrong key and with the right one.
steps:
  - command: "age-keygen -o backup-key.txt"
    output: "Public key: age1ql3z7hjy54pw3hyww5ayyfg7zqgvc7w3j2elw8zmrj2kg5sfn9aqmcac8p"
    narration: "On the workstation. The file is created readable only by you and holds the private key. The public key is printed and is safe to share."
  - command: "age-keygen -y backup-key.txt > backup-recipients.txt"
    output: ""
    narration: "Write the public key to a file you can copy to the server. Using a file keeps long keys out of your commands and scripts."
  - command: "tar czf - -C /srv app | age -R backup-recipients.txt > app.tar.gz.age"
    output: ""
    narration: "On the server. The archive is encrypted as it streams, so no plaintext copy is ever written to disk."
  - command: "grep -c 'card numbers' app.tar.gz.age"
    output: "0"
    narration: "A line that exists in the source data does not appear in the encrypted file."
  - command: "age --decrypt -i someone-else.txt app.tar.gz.age > /dev/null"
    output: |
      age: error: no identity matched any of the recipients
      age: report unexpected or unhelpful errors at https://filippo.io/age/report
    narration: "A different private key gets nowhere. This is also what the server itself would see, since it holds no identity at all."
  - command: "age --decrypt -i backup-key.txt app.tar.gz.age | tar tzf - | head -3"
    output: |
      app/
      app/data/
      app/data/customers.csv
    narration: "Back on the workstation, the matching identity opens it. List the contents as a routine check that the backup is readable."
```

age can also use the SSH keys you already have: `age -R ~/.ssh/id_ed25519.pub` to encrypt, `age --decrypt -i ~/.ssh/id_ed25519` to decrypt. This works with `ssh-ed25519` and `ssh-rsa` keys, and needs the private key file, not `ssh-agent`. For a passphrase instead of a key, use `age -p`.

| | GPG | age |
|---|-----|-----|
| Installed by default | On most distributions | Rarely, but packaged by most |
| Keys | A keyring with trust settings and expiry dates | Plain text files |
| Signing | Yes | No, it only encrypts |
| Best for | Working with people who already use it, signed releases | Scripts, backups, new setups |

---

## Encrypted Backups

Backups are where stored data most often leaks. They are complete, they are kept for years, and they are sent to exactly the places you control least. A backup also outlives the disk it came from, so the disk's encryption does nothing for it.

You can pipe any backup through `gpg` or `age` as shown above. A backup tool with encryption built in also handles deduplication, snapshots, and checking. [**restic**](https://restic.net/) is a good default because it has no unencrypted mode: everything is encrypted on your machine before it is sent, whether the repository is a local directory, an SFTP server, or object storage.

A system backup runs as root, so that it can read every file and keep its password where only root can. Open a root shell with `sudo -i` and stay in it for the rest of this section. Putting `sudo` in front of each command does not work, because `sudo` drops the exported variables.

```bash
sudo -i
umask 077
head -c 32 /dev/urandom | base64 > /root/.restic-password
export RESTIC_REPOSITORY=/srv/backup/repo
export RESTIC_PASSWORD_FILE=/root/.restic-password

restic init
restic backup /srv/app
restic snapshots
```

`restic init` says plainly what is at stake:

```text
created restic repository 8a1f0c6e2b at /srv/backup/repo

Please note that knowledge of your password is required to access
the repository. Losing your password means that your data is
irrecoverably lost.
```

A repository can have several passwords, which work like LUKS key slots. Add a second one for recovery, and keep it somewhere other than this server:

```bash
restic key add
restic key list
```

The other key commands follow the same pattern. `restic key passwd` changes the password you are using, and `restic key remove` takes the ID of a key to delete. It refuses to remove the key you are currently using.

A backup you have not restored is a guess. Two commands turn it into a fact:

```bash
restic restore latest --target /tmp/restore-test
restic check --read-data
```

`restore` proves you can get files back with the password you hold. `check --read-data` reads every stored block and verifies it, which catches damage in the repository before you need it. To run backups on a schedule, see [Cron and Scheduled Tasks](../Linux Essentials/cron-and-scheduled-tasks.md).

!!! tip "The password file is the weak point"
    An unattended backup needs its password on the server, in `/root/.restic-password`. Anyone who takes over the server can then read the whole repository, including old snapshots. If that matters for your data, encrypt with a public key instead: the `age` pipeline above gives the server nothing to decrypt with.

```quiz
question: "A server encrypts its nightly dump with age, using a recipients file that holds one public key. The private key lives on an admin's workstation. An attacker takes over the server. What can they read?"
type: multiple-choice
options:
  - text: "The live data on the server, and none of the earlier backups"
    correct: true
    feedback: "Correct! The server holds only a public key, which cannot decrypt. Past backups stay sealed. The live data is another matter: the attacker is on a running system, where at-rest encryption does not apply."
  - text: "Everything, because the server created the backups"
    feedback: "Creating a file with a public key gives no ability to open it again. That asymmetry is the reason to use public keys for backups."
  - text: "Nothing at all"
    feedback: "The backups are safe, but the attacker has the running server and whatever data it can reach right now."
  - text: "Only the most recent backup"
    feedback: "The newest backup is sealed like the others. What the attacker can read is the source data itself, still on the server."
```

---

## Key Management and Escrow

Encryption replaces one problem with another. You no longer have to keep the data secret, only the keys. In return, losing a key now means losing the data, with no reset link and nobody to call. You saw both sides on the practice volume: one megabyte of zeros made every passphrase useless, and only a file stored somewhere else brought the data back.

**Key escrow** means arranging, in advance, a second way in that does not depend on one person or one machine. Every tool in this guide supports it.

| Tool | The secret | A second way in | What to back up |
|------|------------|-----------------|-----------------|
| LUKS | Passphrase or keyfile | Another key slot, or a recovery key | The recovery key and the header backup |
| GPG | Private key | A second `--recipient` | The private key: `gpg --armor --export-secret-keys` |
| age | Identity file | A second line in the recipients file | The identity file |
| restic | Repository password | `restic key add` | The second password |

A plan that holds up has a few properties.

- **At least two independent ways in** for anything you cannot afford to lose. One for daily use, and one that is never used and is stored offline: printed in a safe, or in a password manager that a second person can reach.
- **The key is not stored with the lock.** A keyfile on the disk it opens, or a backup password saved only inside the backup, fails exactly when it is needed.
- **More than one person can recover.** If only you know where the recovery key is, the plan fails when you are unreachable.
- **Recovery is tested.** Once or twice a year, use the escrow copy, on a different machine from the one that made the backup. `cryptsetup open --test-passphrase` and `restic restore` make that cheap.
- **It is written down.** Which volumes and repositories exist, which slot or key belongs to whom, and where each recovery copy lives.

### When Someone Leaves

Removing a person's access depends on what kind of key they held.

- **LUKS:** remove their slot with `luksKillSlot`. If they had root, also rotate the volume key with `reencrypt`, then replace the header backups.
- **restic:** remove their key with `restic key remove`. That does not change the repository's master key. Someone who kept a copy of a key file and knows its password can still decrypt every snapshot, old and new, if they can reach the storage. restic cannot rotate the master key in place. When that risk is real, create a new repository, copy the snapshots into it with `restic copy`, and delete the old one.
- **GPG and age:** take their key out of the recipient list. That protects every file encrypted from now on. Files already encrypted to their key stay readable by them, so anything they could have copied must be treated as known to them.

### Destroying Data on Purpose

The same property that makes key loss dangerous makes disposal fast. Destroy the keys and the data is gone, however large the disk.

```bash
sudo cryptsetup luksErase "$DEV"
```

It asks for confirmation, not a passphrase, and removes every key slot. Opening the volume afterward ends with `No usable keyslot is available.` Two caveats apply. Every header backup must be destroyed as well, since each one still holds working slots. And on SSDs the drive may keep old copies of overwritten blocks out of reach of the operating system, so the cryptsetup FAQ recommends physical destruction as well where the stakes call for it.

````exercise
title: Recover a Volume After a Forgotten Passphrase
difficulty: intermediate
scenario: |
  You look after an encrypted data volume. Build it the way it should have been built, then practice the day the main passphrase is forgotten.

  Work on a 256 MB image file attached as a loop device, with the device path in `$DEV`.

  1. Format the device as LUKS2 with a passphrase
  2. Add a random keyfile at `/root/practice-recovery.key` as a second way in
  3. Save a header backup to `/root/practice-header.img`
  4. Now assume the passphrase is forgotten. Using only the keyfile, set a new passphrase and remove the forgotten one
  5. Rotate the volume key so the header backup from step 3 can no longer open the data, then put the recovery keyfile back and take a new header backup
  6. Prove the recovery keyfile works without opening the volume
hints:
  - "luksAddKey normally asks for an existing passphrase. Give it --key-file and it uses the keyfile to authorize the new passphrase instead."
  - "You cannot remove a passphrase you do not know with luksRemoveKey. luksKillSlot removes a slot by number, and it also accepts --key-file."
  - "reencrypt wants the passphrase of every slot, and you cannot type a keyfile. Name the one slot you can unlock and add the keyfile again afterward. Check slot numbers with luksDump before and after."
solution: |
  ```bash
  truncate -s 256M practice.img
  DEV=$(sudo losetup --find --show practice.img)

  # 1. Format with a passphrase (slot 0)
  sudo cryptsetup luksFormat --type luks2 "$DEV"

  # 2. A random keyfile as the second way in (slot 1)
  sudo dd if=/dev/urandom of=/root/practice-recovery.key bs=64 count=1
  sudo chmod 400 /root/practice-recovery.key
  sudo cryptsetup luksAddKey "$DEV" /root/practice-recovery.key

  # 3. Header backup
  sudo cryptsetup luksHeaderBackup "$DEV" --header-backup-file /root/practice-header.img

  # 4. Forgotten passphrase: authorize a new one with the keyfile (slot 2),
  #    then remove the old slot 0
  sudo cryptsetup luksAddKey --key-file /root/practice-recovery.key "$DEV"
  sudo cryptsetup luksKillSlot --key-file /root/practice-recovery.key "$DEV" 0
  sudo cryptsetup luksDump "$DEV" | grep luks2

  # 5. Rotate the volume key, keeping only the new passphrase's slot,
  #    then restore the keyfile and replace the header backup
  sudo cryptsetup reencrypt --key-slot 2 "$DEV"
  sudo cryptsetup luksAddKey "$DEV" /root/practice-recovery.key
  sudo rm /root/practice-header.img
  sudo cryptsetup luksHeaderBackup "$DEV" --header-backup-file /root/practice-header.img

  # 6. Test the keyfile without opening anything
  sudo cryptsetup open --test-passphrase --verbose --key-file /root/practice-recovery.key "$DEV"

  # Clean up
  sudo losetup -d "$DEV"
  rm practice.img
  ```

  After step 4, `luksDump` lists slots 1 and 2: the keyfile and the new passphrase. The forgotten passphrase is gone without anyone having typed it.

  Step 5 is what makes the old header backup harmless. Before it, that file plus the forgotten passphrase would still open the data, which matters if the passphrase was not forgotten but leaked. `--key-slot` removes every other slot, so the keyfile has to be added again, and slot numbers will have changed.

  The last command should end with `Command successful.` Run that same test on a schedule for every real volume you are responsible for.
````

---

## Further Reading

- [cryptsetup FAQ](https://gitlab.com/cryptsetup/cryptsetup/-/wikis/FrequentlyAskedQuestions) - the project's own long answers on backups, recovery, SSDs, and security trade-offs
- [cryptsetup-reencrypt manual](https://man7.org/linux/man-pages/man8/cryptsetup-reencrypt.8.html) - every option for key rotation and in-place encryption
- [systemd-cryptenroll manual](https://www.freedesktop.org/software/systemd/man/latest/systemd-cryptenroll.html) - recovery keys, TPM2, and FIDO2 enrollment
- [crypttab manual](https://www.freedesktop.org/software/systemd/man/latest/crypttab.html) - all fields and options for unlocking at boot
- [The GNU Privacy Handbook](https://www.gnupg.org/gph/en/manual.html) - key management concepts behind `gpg`
- [age README](https://github.com/FiloSottile/age#readme) - usage, recipient files, and SSH key support
- [restic documentation](https://restic.readthedocs.io/en/stable/) - repositories, storage backends, and key management
- [Speeding up Linux disk encryption](https://blog.cloudflare.com/speeding-up-linux-disk-encryption/) - Cloudflare's analysis that led to the dm-crypt queue bypass flags

---

**Previous:** [SSH Hardening and Key Management](ssh-hardening.md) | **Next:** [Security Auditing and Hardening](security-auditing-hardening.md) | [Back to Index](README.md)

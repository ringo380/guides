---
description: "Keep passwords, tokens, and keys out of code and logs: encrypt files with age and SOPS, run HashiCorp Vault for policies and short-lived credentials, seal secrets for Kubernetes, and rotate them."
difficulty: advanced
time_estimate: "60 min"
prerequisites: []
learning_outcomes:
  - "Explain where secrets leak from environment variables, command lines, and Git history, and choose a safer delivery method"
  - "Encrypt files with age and manage a team's encrypted configuration in Git with SOPS"
  - "Store secrets in Vault, limit access with policies, and issue short-lived database credentials"
  - "Plan rotation for static secrets and respond correctly when one is exposed"
tags:
  - security
  - secrets
  - vault
  - sops
  - encryption
---
# Secrets Management

A **secret** is any value that grants access: a database password, an API token, a TLS private key, a signing key. Secrets management is the work of getting each of those values to the one program that needs it, without leaving copies in source code, shell history, logs, backups, or chat.

This guide starts with the ways secrets leak, then covers three tools that each solve a different part of the problem: encrypted files in Git, a central secrets server, and sealed secrets for Kubernetes. It ends with rotation, which is what limits the damage when one of the other measures fails.

The commands were tested on Debian 13 with age 1.4.0, SOPS 3.13.3, Vault 2.2.3, kubeseal 0.41.2, and Gitleaks 8.30.1.

---

## Where Secrets Leak

Most exposed secrets are not stolen by breaking encryption. They are found sitting in a place nobody thought of as public.

| Place | How the secret gets there | Who can read it |
|-------|---------------------------|-----------------|
| Source code | A password typed into a config file "for now" | Everyone with the repository, forever |
| Git history | The password was removed in a later commit | Everyone with the repository, forever |
| Command line | `myclient --password=secret`, `curl -H "Authorization: ..."` | Every user on the host, through `ps` |
| Shell history | The same commands, saved to `~/.bash_history` | Anyone who reads the home directory or its backup |
| Environment variables | `docker run -e`, a systemd `Environment=` line | Anyone who can inspect the container or the unit |
| Logs | A debug line that prints the request headers or the whole environment | Everyone with log access, plus the log aggregator |
| CI output | `set -x` in a build script | Everyone who can view the build |
| Images | `ENV` or `ARG` in a Dockerfile | Everyone who can pull the image |

Git history is the one that surprises people. A commit that deletes a password leaves the password in the commit before it:

```bash
git log --oneline -S"payment_api_key" -- settings.env
```

```text
a41c9e2 remove payment key
bc7f1e5 add payment key
```

The `-S` option lists every commit that added or removed that string. Anyone with a clone can check out `bc7f1e5` and read the key.

Three rules follow from the table, and the rest of this guide is ways to apply them:

- A secret is never stored in plain text anywhere that is copied, shared, or backed up
- A secret reaches a program through a channel only that program can read
- Every secret can be replaced quickly, because sooner or later one will need to be

---

## Environment Variables and Files

Environment variables are the most common way to hand a secret to a program, and they are better than a value in the source code. They are also less private than they look.

Every process's environment is readable from `/proc`:

```bash
tr '\0' '\n' < /proc/4761/environ | grep API_TOKEN
```

```text
API_TOKEN=tok_live_4f9a2c
```

That file is readable only by the process owner and root, which sounds safe until you count what runs as the same user. A container's variables are less protected still:

```bash
docker inspect sm-app --format '{{range .Config.Env}}{{println .}}{{end}}' | grep API
```

```text
API_TOKEN=tok_live_4f9a2c
```

Anyone who can talk to the Docker daemon can read every variable of every container. The value is also stored in the container's configuration on disk for as long as the container exists.

The larger problem is inheritance. A process passes its whole environment to every child it starts, so a secret meant for the application also reaches the shell script it calls, the image converter that script runs, and any crash reporter that collects "useful context".

Command-line arguments are worse than variables. They are visible to every user on the host:

```bash
ps -eo args | grep -- --password
```

```text
python3 client.py --password=hunter2
```

### Prefer Files

A file with mode `600` is readable by one account, is not inherited by child processes, and does not appear in `docker inspect` or `ps`. Most server software can read a secret from a file. Look for options that end in `_FILE` or `-file`, such as `POSTGRES_PASSWORD_FILE` in the official PostgreSQL image.

| Platform | How it delivers a secret as a file |
|----------|------------------------------------|
| Docker Compose | A `secrets:` entry, mounted at `/run/secrets/<name>` |
| Kubernetes | A Secret mounted as a volume |
| systemd | `LoadCredential=name:/path`, readable at `$CREDENTIALS_DIRECTORY/name` |

Compose secrets are covered with a full example in the [Docker Security](../Docker/security.md) guide. With systemd, `LoadCredential=` copies the file into a private directory that only that service can read, so the service account does not need access to the original. The [systemd credentials documentation](https://systemd.io/CREDENTIALS/) describes it, along with `systemd-creds` for encrypting the source file.

When a program only reads environment variables, set them as late as possible and for that process alone. Do not put them in a shell profile or export them in the session you work in.

!!! tip "Keep secrets out of shell history"
    Type the command with a leading space when `HISTCONTROL` includes `ignorespace` (set in the default `.bashrc` for user accounts on Debian and Ubuntu), or better, let the tool prompt for the value or read it from standard input. Several commands in this guide accept `-` to mean "read from standard input" for exactly this reason.

---

## Choosing an Approach

Delivery is the last step. Before it, the secret has to be stored somewhere and shared with the people and systems that need it. There are three common designs.

| Design | Where secrets are stored | Good fit | Weak point |
|--------|--------------------------|----------|------------|
| Encrypted files in Git | In the repository, encrypted, next to the code that uses them | Small teams, a handful of services, configuration that changes with the code | Rotation and revoking a person are manual |
| Central secrets server | In a service that programs ask at run time | Many services, short-lived credentials, a need to see who read what | Another service to run and keep available |
| Sealed secrets | In the repository, encrypted so only one cluster can decrypt | Kubernetes with configuration applied from Git | Kubernetes only, and one-way |

Cloud providers offer the second design as a managed service: AWS Secrets Manager, Google Secret Manager, and Azure Key Vault. If everything you run is in one cloud, start there, because the provider's identity system already knows which machine is which.

The designs combine. A common small setup is SOPS for the configuration in Git, with the SOPS key itself held by a cloud key service or by Vault.

---

## Encrypting Files with age

[**age**](https://github.com/FiloSottile/age) is a file encryption tool with no configuration and very few options. It replaces GPG for the job of "encrypt this file so that these people can read it".

Debian and Ubuntu package it (`sudo apt install age`). The packaged version is usually older than the current release. Debian 13 ships 1.2.1, which cannot use the keys the current release creates, as described below. Check yours with `age --version`. Release binaries are on the project's GitHub page.

### Keys

```bash
age-keygen -o key.txt
```

```text
Public key: age1pq1d9s3hl...
```

`key.txt` now holds the **identity**, which is age's word for a private key. The file is created with mode `600`, and `age-keygen` refuses to overwrite an existing one. The public key printed on the screen is the **recipient**. You can hand it to anyone. To print it again later:

```bash
age-keygen -y key.txt
```

!!! warning "Key length depends on the version"
    Since version 1.4.0, `age-keygen` creates post-quantum keys by default. The public key starts with `age1pq1` and is about 1,960 characters long. Earlier versions create keys that start with `age1` and are 62 characters long, and from 1.4.0 `age` prints a warning when you use one, because a file encrypted to such a key could be decrypted by a future quantum computer. Versions before 1.3.0 cannot use the long keys at all: they can neither encrypt to one nor decrypt with one, and decrypting fails with `unknown identity type`. That includes the 1.2.1 package in Debian 13. A new version still reads files made with the short keys. Check that everyone who must decrypt has a new enough version before you switch. This guide shortens every key to its first few characters.

### Encrypting and Decrypting

Encrypt to a recipient with `-r`, and decrypt with the identity file and `-i`:

```bash
age -r "$(age-keygen -y key.txt)" -o app.env.age app.env
age -d -i key.txt app.env.age
```

```text
DB_PASSWORD=correct-horse-battery
```

The wrong key fails with a clear message and a non-zero exit code:

```text
age: error: no identity matched any of the recipients
```

To encrypt for several people, put one public key per line in a file and use `-R`:

```bash
age -R recipients.txt -o app.env.age app.env
```

Any one of the listed people can decrypt. age can also encrypt to an SSH public key (`-R ~/.ssh/id_ed25519.pub`) and decrypt with the matching private key, which is handy when you already have a colleague's SSH key and nothing else.

The output is binary. Add `-a` for a text version that survives being pasted into an email or a YAML file.

age on its own is enough for a backup or a single file. For configuration, it has a drawback: the whole file becomes unreadable, so a one-line change shows up in Git as a completely different blob. SOPS fixes that.

---

## Encrypted Configuration with SOPS

[**SOPS**](https://getsops.io/) encrypts the values in a structured file and leaves the keys readable. It understands YAML, JSON, dotenv, and INI files, and it uses age (or a cloud key service, or GPG) to protect the key that encrypts the values.

Install it from the [release page](https://github.com/getsops/sops/releases), which has a single binary for each platform and a checksum file.

SOPS looks for your age identity in `~/.config/sops/age/keys.txt` on Linux, so create the key there:

```bash
mkdir -p ~/.config/sops/age
age-keygen -o ~/.config/sops/age/keys.txt
```

To use a different location, set `SOPS_AGE_KEY_FILE`. On a build server with no home directory, `SOPS_AGE_KEY` can hold the key itself.

### What an Encrypted File Looks Like

Start with a plain file, `secrets/prod.yaml`:

```yaml
database:
  host: db.internal.example
  user: app
  password: correct-horse-battery
api_token: tok_live_4f9a2c
```

Encrypt it in place, naming the recipient:

```bash
sops encrypt --age "$(age-keygen -y ~/.config/sops/age/keys.txt)" -i secrets/prod.yaml
```

The file now looks like this, with the long values shortened:

```yaml
database:
    host: ENC[AES256_GCM,data:whSb7Mql...,iv:A3Ixpl1h...,tag:sB4d9faj...,type:str]
    user: ENC[AES256_GCM,data:/ZOM,iv:n16E0/c+...,tag:h9n+htX+...,type:str]
    password: ENC[AES256_GCM,data:isdA9DKt...,iv:dHX1uu5X...,tag:Ck9CYuS5...,type:str]
api_token: ENC[AES256_GCM,data:l5UPIX+q...,iv:QmxAbnIv...,tag:PZmhekvM...,type:str]
sops:
    age:
        - enc: |
            -----BEGIN AGE ENCRYPTED FILE-----
            YWdlLWVuY3J5cHRpb24ub3JnL3YxCi0+...
            -----END AGE ENCRYPTED FILE-----
          recipient: age1pq1d9s3hl...
    lastmodified: "2028-03-14T10:15:23Z"
    mac: ENC[AES256_GCM,data:PaGlxpXe...,type:str]
    unencrypted_suffix: _unencrypted
    version: 3.13.3
```

The structure is still visible. You can see that there is a database password without being able to read it, and a change to one value changes one line.

The `sops:` section at the bottom is what makes it work:

```mermaid
flowchart TD
    A[Random data key] -->|encrypts each value| B[ENC values in the file]
    A -->|encrypted to recipient 1| C[sops.age entry 1]
    A -->|encrypted to recipient 2| D[sops.age entry 2]
    C --> E[Stored in the same file]
    D --> E
    B --> E
```

SOPS generates one random **data key** per file and encrypts every value with it. It then encrypts the data key once for each recipient and stores those copies in the file. Anyone who holds one of the matching identities can recover the data key and read the values. The `mac` is a checksum over the values, so an edit made without SOPS is detected:

```text
MAC mismatch. File has C515F7E9..., computed 7C4B3AED...
```

### Rules in .sops.yaml

Naming recipients on the command line does not scale past one person. A `.sops.yaml` file at the top of the repository records which keys protect which files, and SOPS reads it whenever it creates a file.

```code-walkthrough
title: A .sops.yaml for a Small Team
description: Rules are checked from top to bottom, and the first one whose path matches is used.
language: yaml
code: |
  creation_rules:
    - path_regex: secrets/prod\.yaml$
      encrypted_regex: ^(password|api_token|.*_key)$
      age: >-
        age1pq1d9s3hl...,
        age1pq16vr8sy...

    - path_regex: secrets/.*\.yaml$
      encrypted_regex: ^(password|api_token|.*_key)$
      age: >-
        age1pq1d9s3hl...,
        age1pq16vr8sy...,
        age1pq1x7kq2m...

    - path_regex: \.env$
      age: age1pq1d9s3hl...
annotations:
  - line: 1
    text: "The list of rules. SOPS searches upward from the directory you run it in until it finds a .sops.yaml, so one file at the top of the repository covers every directory below it. Run sops from inside the repository."
  - line: 2
    text: "A regular expression matched against the file's path. This rule is first because it is the most specific. Production gets a shorter list of people."
  - line: 3
    text: "Encrypt only the values whose key matches this expression, and leave the rest readable. Hostnames and usernames stay in plain text, which makes reviews and diffs easier. Without this line, every value is encrypted."
  - line: 4
    text: "The recipients, as one comma-separated string. The >- is YAML for folding the following lines into one, which keeps long keys readable."
  - line: 5
    text: "Each line is one person's or one system's public key. Paste the whole key. They are shortened here."
  - line: 8
    text: "The general rule for every other YAML file under secrets/. A third person can read these but not production."
  - line: 15
    text: "A dotenv file has no nesting, so there is nothing useful to leave readable. With no encrypted_regex, every value is encrypted."
```

With the rules in place, `sops encrypt -i secrets/prod.yaml` needs no key on the command line. A file that matches no rule is refused:

```text
error loading config: no matching creation rules found
```

Values left in plain text by `encrypted_regex` are still covered by the `mac`, so changing the hostname by hand is detected just as a changed password would be.

### Working with Encrypted Files

Decrypt to the screen, or pull out a single value:

```bash
sops decrypt secrets/prod.yaml
sops decrypt --extract '["database"]["password"]' secrets/prod.yaml
```

Change one value without opening an editor. The value is written as JSON, so a string needs its own quotes:

```bash
sops set secrets/prod.yaml '["database"]["password"]' '"new-pass-7731"'
```

Or open the decrypted file in your editor, and SOPS encrypts it again when you save and quit:

```bash
sops edit secrets/prod.yaml
```

The editor comes from `SOPS_EDITOR`, then `EDITOR`, and if neither is set SOPS tries `vim`, `nano`, and `vi`. If you quit without changing anything, SOPS says `File has not changed, exiting.` and leaves the file alone.

The command that matters most in production is `exec-env`. It decrypts the file, puts each value in the environment of one command, and nothing is written to disk:

```bash
sops exec-env app.env './start-server.sh'
```

For programs that want a file, `exec-file` provides one. The `{}` is replaced by the path of a named pipe that holds the decrypted content:

```bash
sops exec-file secrets/prod.yaml 'myapp --config {}'
```

A named pipe can be read once. If the program opens its configuration twice, add `--no-fifo` to get a temporary file instead, which SOPS deletes when the command exits.

```terminal
title: A Day with SOPS
description: A repository with .sops.yaml and an encrypted secrets/prod.yaml already committed. Git has been told how to show encrypted files, which the next section sets up.
steps:
  - command: "sops filestatus secrets/prod.yaml"
    output: '{"encrypted":true}'
    narration: "filestatus answers one question: is this file encrypted? It is the check to run in a pre-commit hook so that a plain file under secrets/ is never committed."
  - command: "sops decrypt --extract '[\"database\"][\"password\"]' secrets/prod.yaml"
    output: "new-pass-7731"
    narration: "Extract prints one value and nothing else, with no trailing newline, so redirecting it to a file gives exactly the secret."
  - command: "sops set secrets/prod.yaml '[\"database\"][\"password\"]' '\"rotated-2231\"'"
    output: ""
    narration: "The password is replaced. Only that value and the mac are re-encrypted. Every other secret in the file is byte-for-byte the same as before."
  - command: "git diff --stat | tail -1"
    output: " 1 file changed, 3 insertions(+), 3 deletions(-)"
    narration: "Three lines of the stored file changed: the password, the lastmodified time, and the mac. A reviewer can see exactly which secret was touched."
  - command: "git diff | grep -E '^[-+] '"
    output: |
      -    password: new-pass-7731
      +    password: rotated-2231
    narration: "With the textconv setting in place, git diff shows the decrypted change. People who have not set it up see the ENC[...] lines."
  - command: "sops exec-env app.env 'echo $DB_PASSWORD'"
    output: "correct-horse-battery"
    narration: "exec-env decrypts app.env and runs the command with DB_PASSWORD set. The variable exists only in that command and its children. Your own shell never has it."
```

### Readable Diffs in Git

Git can run a command on a file before comparing it. Tell it to decrypt SOPS files first:

```bash
printf 'secrets/*.yaml diff=sopsdiffer\napp.env diff=sopsdiffer\n' >> .gitattributes
git config diff.sopsdiffer.textconv "sops decrypt"
```

The `.gitattributes` line is committed and shared. The `git config` line is local, so each person runs it once per clone. What is stored and pushed is still the encrypted file. Only the display changes.

List only files that are really encrypted. Once the setting is active, `git diff` stops with `unable to read files to diff` for a matching file that SOPS cannot decrypt, either because it is plain text or because you hold no key for it.

### Adding and Removing People

To give a new teammate access, add their public key to the right rules in `.sops.yaml`, then bring each existing file in line with the rules:

```bash
sops updatekeys secrets/prod.yaml
```

```text
The following changes will be made to the file's groups:
Group 1
    age1pq1d9s3hl...
+++ age1pq16vr8sy...
Is this okay? (y/n):
```

`updatekeys` encrypts the file's existing data key for the new list of recipients. It does not touch the values, so only the `sops:` section of the file changes. Add `--yes` to skip the question in a script.

Removing someone uses the same command after deleting their key from `.sops.yaml`. Follow it with a new data key:

```bash
sops updatekeys --yes secrets/prod.yaml
sops rotate -i secrets/prod.yaml
```

`rotate` generates a new data key and re-encrypts every value with it.

!!! danger "Removing a recipient does not take the secrets back"
    The person you removed could decrypt every earlier version of the file, and those versions are still in Git history and in their own clone. `updatekeys` and `rotate` only stop them from reading future changes. To actually end their access, change the secrets themselves: new database password, new API token. Then commit the new values.

---

## A Central Server: Vault

Encrypted files work until you need to answer "who read the database password last Tuesday" or "make this credential stop working in an hour". Those need a server that hands out secrets on request.

[**Vault**](https://developer.hashicorp.com/vault/docs) from HashiCorp is the most widely used. Programs and people authenticate to it, receive a **token**, and use the token to read the secrets a **policy** allows. Every request is written to an audit log.

Vault's source code has been under the Business Source License since August 2023 (version 1.15, and 1.14.9 onward), which restricts offering it as a competing service. [OpenBao](https://openbao.org/) is a fork maintained under the Linux Foundation that keeps an open source license. Its command is `bao`, and the basic commands in this section have the same names there.

### A Development Server

Vault has a development mode that starts already unlocked, keeps everything in memory, and uses a root token you choose. It is for learning and nothing else.

```bash
docker network create sm-net
docker run -d --name sm-vault --network sm-net \
  -e VAULT_DEV_ROOT_TOKEN_ID=dev-only-token hashicorp/vault:2.2
docker exec -it sm-vault sh
```

The rest of this section runs in that shell. Tell the client where the server is and which token to use:

```bash
export VAULT_ADDR=http://127.0.0.1:8200
export VAULT_TOKEN=dev-only-token
vault status
```

```text
Key             Value
---             -----
Seal Type       shamir
Initialized     true
Sealed          false
Total Shares    1
Threshold       1
Version         2.2.3
Storage Type    inmem
```

`Sealed false` means the server can read its own storage. A production server does not start that way, as described under [Running Vault for Real](#running-vault-for-real).

### Storing and Reading Secrets

Vault organizes everything by path. Different **secrets engines** are mounted at different paths, in the same way filesystems are mounted on directories. The development server mounts a key-value engine at `secret/`.

```bash
vault kv put -mount=secret myapp/db username=app password=correct-horse-battery
```

```text
==== Secret Path ====
secret/data/myapp/db

======= Metadata =======
Key                Value
---                -----
created_time       2028-03-14T10:15:05.478940833Z
custom_metadata    <nil>
deletion_time      n/a
destroyed          false
version            1
```

That command put a password on the command line, which is fine for a lab and wrong anywhere else. A value of `-` reads from standard input, and `@file` reads from a file:

```bash
vault kv put -mount=secret myapp/smtp password=-
```

Read a secret back, or one field of it:

```bash
vault kv get -mount=secret myapp/db
vault kv get -mount=secret -field=password myapp/db
```

The key-value engine keeps old versions. `kv patch` changes one field and creates version 2, and version 1 is still readable:

```bash
vault kv patch -mount=secret myapp/db password=new-pass-7731
vault kv get -mount=secret -version=1 -field=password myapp/db
```

```text
correct-horse-battery
```

Keeping the previous version is what lets you roll back a bad rotation. It also means an old password is not gone until you remove it. `vault kv delete` hides the latest version and can be undone, `vault kv destroy -versions=1` removes that version's data for good, and `vault kv metadata delete` removes the secret and all of its history.

Notice the path in the output: `secret/data/myapp/db`. The `kv` commands add `data/` for you, but policies are written against the real path, and leaving it out is the most common reason a policy does not work.

### Policies

Vault denies everything that a policy does not grant. A policy grants **capabilities** on paths.

```bash
vault policy write myapp-read - <<'EOF'
path "secret/data/myapp/*" {
  capabilities = ["read"]
}
EOF
```

| Capability | Allows |
|------------|--------|
| `create` | Writing a path that does not exist yet |
| `read` | Reading |
| `update` | Changing a path that exists |
| `patch` | Changing some fields of a path |
| `delete` | Deleting |
| `list` | Listing the names under a path, without reading them |
| `deny` | Refusing, whatever any other policy says |

Create a token that carries the policy and expires in an hour:

```bash
vault token create -policy=myapp-read -ttl=1h
```

The output includes the token, which starts with `hvs.`, and the line `token_policies ["default" "myapp-read"]`. Every token also gets the built-in `default` policy, which lets it look up and renew itself.

Used with that token, the same commands now behave differently:

```bash
VAULT_TOKEN=hvs.CAES... vault kv get -mount=secret -field=password myapp/db
VAULT_TOKEN=hvs.CAES... vault kv put -mount=secret myapp/db password=x
```

```text
new-pass-7731
Error writing data to secret/data/myapp/db: Error making API request.

URL: PUT http://127.0.0.1:8200/v1/secret/data/myapp/db
Code: 403. Errors:

* 1 error occurred:
	* permission denied
```

Reading works, writing is refused, and so is reading any path outside `myapp/`. Listing is refused too, because `list` was not granted and because listing uses a different path, `secret/metadata/myapp`.

A token can be cancelled before it expires with `vault token revoke`. After that, every request made with it is refused.

```command-builder
base: vault token create
description: "Build a command that creates a Vault token. A token with no policy and no time limit should not exist outside a lab."
options:
  - flag: "-policy"
    type: text
    label: "Policy"
    placeholder: "myapp-read"
    explanation: "The policy to attach. Without one, the token gets the policies of the token that created it, which for a root token means everything."
  - flag: "-ttl"
    type: text
    label: "Lifetime"
    placeholder: "1h"
    explanation: "How long until the token expires. A renewable token can be extended before then. Without this option the token gets the system default of 768 hours, which is 32 days."
  - flag: "-explicit-max-ttl"
    type: text
    label: "Hard limit"
    placeholder: "24h"
    explanation: "The point after which the token cannot be renewed any further."
  - flag: "-use-limit"
    type: text
    label: "Number of uses"
    placeholder: "1"
    explanation: "The token stops working after this many requests. A limit of 1 suits a token handed to a script for one read."
  - flag: ""
    type: select
    label: "Output"
    explanation: "The table is for reading. -field=token prints only the token, for use in a script. JSON gives everything in a form a program can parse."
    choices:
      - ["", "Table (default)"]
      - ["-field=token", "Token only"]
      - ["-format=json", "JSON"]
```

### Logging In Without a Shared Token

Handing each application a long-lived token moves the problem instead of solving it. **Auth methods** let a client prove who it is and receive a short-lived token in return. The list is long: Kubernetes service accounts, cloud instance identities, OIDC for people, TLS certificates.

**AppRole** is the general-purpose one for machines. It splits the login into two parts that travel separately:

```bash
vault auth enable approle
vault write auth/approle/role/myapp token_policies=myapp-read \
  token_ttl=20m token_max_ttl=1h secret_id_ttl=24h
vault read auth/approle/role/myapp/role-id
vault write -f auth/approle/role/myapp/secret-id
```

The **role ID** identifies the application and is not secret. It can be baked into the image or the configuration. The **secret ID** is the password, and it is delivered at deploy time by whatever starts the application. Neither is enough alone.

The application trades the pair for a token:

```bash
vault write auth/approle/login role_id="$ROLE_ID" secret_id="$SECRET_ID"
```

```text
Key                     Value
---                     -----
token                   hvs.CAES...
token_duration          20m
token_renewable         true
token_policies          ["default" "myapp-read"]
token_meta_role_name    myapp
```

The token lasts 20 minutes. The application renews it while it runs, up to the one hour maximum, and then logs in again. A stolen token is useful for minutes, not months.

### Short-Lived Database Credentials

So far Vault has stored a password somebody else created. It can also create them. With the **database secrets engine**, Vault holds one privileged login to the database and uses it to make a new account for each request, with an expiry.

Start a PostgreSQL server from another terminal on the host:

```bash
docker run -d --name sm-pg --network sm-net \
  -e POSTGRES_PASSWORD=bootstrap-pw -e POSTGRES_DB=appdb postgres:18
```

Back in the Vault shell, tell Vault how to connect and what a new account should look like:

```bash
vault secrets enable database
vault write database/config/appdb \
  plugin_name=postgresql-database-plugin \
  allowed_roles=app-readonly \
  connection_url='postgresql://{{username}}:{{password}}@sm-pg:5432/appdb' \
  username=postgres password=bootstrap-pw
vault write database/roles/app-readonly db_name=appdb \
  default_ttl=1h max_ttl=24h \
  creation_statements="CREATE ROLE \"{{name}}\" WITH LOGIN PASSWORD '{{password}}' VALID UNTIL '{{expiration}}'; GRANT pg_read_all_data TO \"{{name}}\";"
```

The `creation_statements` are ordinary SQL with three placeholders that Vault fills in. `pg_read_all_data` is a built-in PostgreSQL role, available since version 14, that allows reading every table.

```terminal
title: Credentials That Expire
description: The Vault development server with the database engine configured as above, and the PostgreSQL container sm-pg on the same network. The vault commands run in the Vault shell, and the docker exec commands in a terminal on the host.
steps:
  - command: "vault read database/creds/app-readonly"
    output: |
      Key                Value
      ---                -----
      lease_id           database/creds/app-readonly/cRHDUF8EGz5hdTyuMsVbvU0T
      lease_duration     1h
      lease_renewable    true
      password           <20 random characters>
      username           v-token-app-read-lu8AzYWdKAaSfAEcbz8P-1836468286
    narration: "Each read creates a new PostgreSQL account. The username says where it came from: v for Vault, the auth method that asked, and the role name. The lease is Vault's record that it owes a cleanup."
  - command: "docker exec sm-pg psql -U postgres -d appdb -Atc \"select rolname, rolvaliduntil from pg_roles where rolname like 'v-%'\""
    output: "v-token-app-read-lu8AzYWdKAaSfAEcbz8P-1836468286|2028-03-14 11:15:21+00"
    narration: "Run from the host terminal, not the Vault shell. The account exists in PostgreSQL with an expiry one hour out, a few seconds after the lease ends. Even if Vault were down when the hour ended, PostgreSQL would stop accepting the password."
  - command: "vault lease revoke database/creds/app-readonly/cRHDUF8EGz5hdTyuMsVbvU0T"
    output: "All revocation operations queued successfully!"
    narration: "Revoking the lease ends the credential early. This is what you run when a host is compromised: revoke its leases and every credential it held stops working."
  - command: "docker exec sm-pg psql -U postgres -d appdb -Atc \"select count(*) from pg_roles where rolname like 'v-%'\""
    output: "0"
    narration: "Vault dropped the account. Nothing is left to rotate, and no password was ever written to a configuration file."
  - command: "vault write -f database/rotate-root/appdb"
    output: "Success! Data written to: database/rotate-root/appdb"
    narration: "The last step of the setup. Vault changes the postgres password to a value only it knows. The bootstrap password that was typed on a command line no longer works, and no person can log in as the superuser with it."
```

!!! warning "Rotate the root credential only for a dedicated account"
    After `rotate-root`, nobody can retrieve the new password, not even a Vault administrator. In production, create a separate database account for Vault with the right to manage roles, and rotate that one. Do not hand Vault the only superuser login you have.

### Encryption as a Service

The **transit engine** is the other half of Vault that is worth knowing. It never stores your data. Applications send it plain text and receive ciphertext, and the key never leaves Vault:

```bash
vault secrets enable transit
vault write -f transit/keys/orders
vault write -field=ciphertext transit/encrypt/orders \
  plaintext=$(printf 'card 4111' | base64)
```

```text
vault:v1:JCUF0VZsO3XoZCkJY82vXN30ZoOP6lqV/krS6CNNbbF/IEnxNg==
```

The application stores that string in its own database. The `v1` is the key version. After `vault write -f transit/keys/orders/rotate`, new encryptions use `v2`, old ciphertext still decrypts, and `transit/rewrap/orders` upgrades an old value to the new key without the application ever seeing the plain text. SOPS can use a transit key in place of an age key, which puts the audit log and the policies in front of your encrypted files.

### The Audit Log

Turn on an audit device before anything else in a real installation:

```bash
vault audit enable file file_path=/vault/logs/audit.log
```

Each request and each response becomes one JSON line with the time, the path, the operation, the policies that allowed it, and the client's address. Tokens and secret values in the log are replaced with an HMAC (`hmac-sha256:582bb169...`), so the log can be shipped to a central system without becoming a list of secrets. Vault can compute the same HMAC for a value you supply, which lets you search the log for uses of a particular token.

If an audit device is enabled and Vault cannot write to any of them, it stops answering requests. That is deliberate. Monitor the disk the log is on.

When you are finished with the lab, leave the container shell and remove everything:

```bash
docker rm -f sm-vault sm-pg
docker network rm sm-net
```

### Running Vault for Real

A production server differs from the development one in the ways that matter most.

Vault encrypts everything it stores with a key that is itself encrypted by a **root key**. When the server starts, it does not have the root key, and it cannot read anything. It is **sealed**. By default the key that protects the root key is split into shares using Shamir's secret sharing, and several people must each supply one.

A minimal configuration with built-in storage:

```hcl
api_addr      = "https://vault.example.com:8200"
cluster_addr  = "https://vault.example.com:8201"
disable_mlock = true

storage "raft" {
  path    = "/vault/file"
  node_id = "vault-1"
}

listener "tcp" {
  address       = "0.0.0.0:8200"
  tls_cert_file = "/vault/tls/vault.crt"
  tls_key_file  = "/vault/tls/vault.key"
}
```

`disable_mlock` has had no default since Vault 1.20, and the server refuses to start with this storage type until you set it. `true` is the recommended value for built-in storage. It lets the operating system move Vault's memory to swap, so turn swap off on the host or encrypt it.

The first start requires initialization, which happens once in the life of the installation:

```bash
vault operator init -key-shares=5 -key-threshold=3
```

This prints five unseal keys and one root token, one time only. Give each key to a different person. Then three of them each run:

```bash
vault operator unseal
```

The command prompts for a key, so it stays out of shell history. Progress shows after each one:

```text
Sealed             true
Total Shares       5
Threshold          3
Unseal Progress    2/3
```

After the third key, `Sealed` becomes `false`. Every restart seals the server again, and until it is unsealed every request fails with `Vault is sealed` and `vault status` exits with code 2.

A new server also has no key-value engine. `vault secrets enable -path=secret kv-v2` mounts the one the development server gave you for free.

That is the price of the design: a reboot at 3 am needs three people. **Auto-unseal** removes it by having Vault ask a cloud key service to decrypt the root key at startup. Most installations use it. Hardware security modules can do the same job in Vault Enterprise. The trade is that whoever controls that key service can now unseal your Vault.

A short checklist for the first day:

- Use TLS on the listener. Tokens travel in request headers
- Enable an audit device
- Create named administrators through an auth method, then revoke the root token with `vault token revoke`. A new root token can be generated later with a quorum of unseal keys
- Take storage snapshots with `vault operator raft snapshot save`, and practice restoring one
- Run three or five nodes. A single Vault is a single point of failure for everything that depends on it

---

## Sealed Secrets for Kubernetes

A Kubernetes Secret is base64-encoded, which is not encryption. Anyone who can read the manifest can read the value, so the manifest cannot go in Git next to your Deployments.

[**Sealed Secrets**](https://github.com/bitnami-labs/sealed-secrets) solves that with public-key encryption. A controller in the cluster holds a private key. You encrypt a Secret with the matching public key and commit the result, a `SealedSecret`. Only the controller can turn it back into a Secret.

```mermaid
flowchart LR
    A[Secret manifest on your machine] -->|kubeseal with the public key| B[SealedSecret]
    B -->|commit and apply| C[Cluster]
    C -->|controller decrypts with its private key| D[Secret in the namespace]
```

Fetch the controller's certificate and keep it in the repository. It is public. Fetch it again from time to time, because the controller adds a new key every 30 days and new secrets should be sealed with the latest one:

```bash
kubeseal --fetch-cert > sealed-secrets.crt
```

Write an ordinary Secret manifest, and do not commit it:

```yaml
apiVersion: v1
kind: Secret
metadata:
  name: myapp-db
  namespace: prod
type: Opaque
stringData:
  password: correct-horse-battery
```

Seal it. With `--cert`, this step needs no access to the cluster at all:

```bash
kubeseal --cert sealed-secrets.crt --format yaml < secret.yaml > sealed.yaml
```

```yaml
apiVersion: bitnami.com/v1alpha1
kind: SealedSecret
metadata:
  name: myapp-db
  namespace: prod
spec:
  encryptedData:
    password: AgCv7jayh6luooCVoptWSqjI...
  template:
    metadata:
      name: myapp-db
      namespace: prod
    type: Opaque
```

`sealed.yaml` is safe to commit. When it is applied, the controller creates a Secret named `myapp-db` in `prod`, and your Deployment uses that Secret as it would any other.

The name and namespace are part of the encryption. If you copy the encrypted value into a SealedSecret with a different name, the controller refuses it:

```text
error: no key could decrypt secret (password)
```

This **strict** scope is the default, and it stops someone with access to one namespace from copying a sealed value into their own namespace to have it decrypted there. `--scope namespace-wide` allows a rename within the namespace, and `--scope cluster-wide` allows the value anywhere.

Three things to plan for:

- The controller creates a new key pair every 30 days and keeps all the old ones, so existing SealedSecrets keep working. New keys do not re-encrypt anything. They only limit how much is exposed if one key leaks
- The controller's private keys are themselves Secrets in its namespace. Back them up somewhere outside the cluster. If the cluster is lost without them, every SealedSecret in Git is unreadable
- Sealing is one-way. There is no command to read a value back from Git for day-to-day use, so the source of truth for the plain value has to live somewhere else

That last point is why larger setups often use the [External Secrets Operator](https://external-secrets.io/) instead. It keeps the values in Vault or a cloud secrets service, and the repository holds only a reference to them.

---

## Rotation

**Rotation** means replacing a secret with a new one and making the old one stop working. It limits how long a leaked secret is useful, and it proves that you are able to change the secret at all. A password nobody has changed in four years is usually a password nobody knows how to change.

### Rotating Without an Outage

Changing a password in place breaks every client between the moment the database changes and the moment the client learns the new value. The fix is to have two valid credentials during the change.

1. Create a second account or key with the same rights as the first
2. Deploy the new credential to every client, and confirm from the server's logs that the old one is no longer used
3. Disable the old credential
4. After a waiting period, delete it

Services that issue API keys usually support this directly by allowing two active keys. For a database, keep two accounts per application, such as `app_a` and `app_b`, and alternate between them.

The step people skip is the second half of step 2. Until the server's own log shows no logins with the old credential, something is still using it.

### How Often

| Kind of secret | Reasonable interval | Notes |
|----------------|---------------------|-------|
| Vault dynamic credentials | Hours | Nothing to do. Expiry is the rotation |
| Tokens from an auth method | Minutes to hours | Renewed and re-issued by the client |
| Database and service passwords | 30 to 90 days | Automate it, or it will not happen |
| API keys from third parties | 90 days, and when staff leave | Use the two-key overlap |
| TLS private keys | With each certificate renewal | See [Certificate Management](certificate-management.md) |
| age and SOPS keys | When a holder leaves or a device is lost | Followed by rotating the secrets they protected |
| SSH host and user keys | When a holder leaves or a device is lost | See [SSH Hardening](ssh-hardening.md) |

Fixed intervals matter less than events. Rotate at once when a person with access leaves, when a laptop is lost, when a secret appears in a log or a ticket, and when a vendor reports a breach.

### When a Secret Leaks

The order matters.

1. **Revoke it first.** Change the password or delete the key at the service that issued it. Until that is done, nothing else helps
2. **Check what it was used for.** Read the service's access logs for the period it was exposed
3. **Find how it leaked** and close that path
4. **Clean up the copies** last, and only if it is worth the disruption

Removing a secret from Git history with `git filter-repo` rewrites every commit after it and forces everyone to clone again. It also cannot reach forks, existing clones, or caches on the hosting service. Once the secret is revoked, the copy in history is a harmless string. The [Git Security](../Git/security.md) guide covers the history rewrite if you still need it.

### Finding Secrets Before They Ship

[**Gitleaks**](https://github.com/gitleaks/gitleaks) scans a repository's whole history for strings that look like credentials:

```bash
gitleaks git --redact -v .
```

```text
Finding:     payment_api_key = "REDACTED"
Secret:      REDACTED
RuleID:      generic-api-key
Entropy:     3.889823
File:        settings.env
Line:        2
Commit:      bc7f1e5d7ca2308c4cca0b9975f60bd1c66d8d00
Author:      Lab
Email:       lab@example.com
Date:        2028-03-14T10:05:59Z
Fingerprint: bc7f1e5d7ca2308c4cca0b9975f60bd1c66d8d00:settings.env:generic-api-key:2

10:06AM INF 3 commits scanned.
10:06AM WRN leaks found: 1
```

It found the key in a commit even though the current file no longer contains it. The exit code is 1 when anything is found, so the same command works as a CI check. `--redact` keeps the secret out of the scanner's own output, which would otherwise put it in the build log.

To stop a secret before it is committed, scan the staged changes in a pre-commit hook:

```bash
gitleaks git --pre-commit --staged --redact -v .
```

A scanner recognizes known token formats and long random strings. It does not recognize a weak password:

```text
password = "hunter2"
```

Gitleaks reports no leaks for that line. Treat a clean scan as "nothing obvious", not as proof.

The Gitleaks author has announced that it now receives security fixes only, and that new work goes into a successor named [Betterleaks](https://github.com/betterleaks/betterleaks). The commands above are from Gitleaks 8.30.1.

---

## Interactive Quizzes

```quiz
question: "A contractor's key is removed from .sops.yaml, and you run sops updatekeys and sops rotate on every file and push the result. Can the contractor still get the production database password?"
type: multiple-choice
options:
  - text: "No. The data key was replaced, so nothing they hold can decrypt the files"
    feedback: "The new data key protects the new commits. The contractor's clone still contains the older commits, encrypted with a data key their identity can recover."
  - text: "Yes. Earlier commits are still readable with their key, and the password in them has not changed"
    correct: true
    feedback: "Correct! Removing a recipient only affects versions of the file written afterwards. The contractor can decrypt any earlier version from their clone or from Git history, and that version holds the same password. Access ends when the password itself is changed at the database."
  - text: "No. Git history is re-encrypted by sops rotate"
    feedback: "sops rotate rewrites the file in your working directory. It does not touch earlier commits, and it could not reach the contractor's clone if it did."
  - text: "Only if they also kept a copy of .sops.yaml"
    feedback: ".sops.yaml is only read when a file is created or its keys are updated. Decrypting needs the encrypted file and an identity, and they have both."
```

```quiz
question: "After a host reboot, every application that reads from Vault fails with a 503 error. vault status shows Sealed true and Unseal Progress 0/3. What is going on?"
type: multiple-choice
options:
  - text: "The storage was corrupted by the reboot and must be restored from a snapshot"
    feedback: "Nothing is damaged. A sealed Vault has its data intact and encrypted. It is waiting for the key that decrypts it."
  - text: "The root token expired and a new one has to be generated"
    feedback: "Tokens are not involved yet. A sealed Vault refuses every request, whatever token it carries."
  - text: "Vault always starts sealed, and three unseal key holders must each run vault operator unseal"
    correct: true
    feedback: "Correct! The key that unlocks Vault's storage is never written to disk in a usable form. With Shamir shares, every start needs a quorum of key holders. Auto-unseal with a cloud key service or an HSM is how most installations avoid a manual step after each restart."
  - text: "The audit device cannot be written, so Vault stopped answering"
    feedback: "A blocked audit device does make Vault refuse requests, but it would not report Sealed true. The seal status is the clue."
```

```quiz
question: "A team moves a SealedSecret manifest from the staging namespace to prod by changing metadata.namespace and applying it. The Secret never appears. Why?"
type: multiple-choice
options:
  - text: "The controller has rotated its key since the secret was sealed"
    feedback: "The controller keeps every old key, so a secret sealed with an earlier one still decrypts."
  - text: "The namespace and name are part of what was encrypted, and the default strict scope rejects any change to them"
    correct: true
    feedback: "Correct! With the strict scope, a sealed value only decrypts under the exact name and namespace it was sealed for. This stops someone from copying a sealed value into a namespace they control. Seal the secret again for prod, or choose a wider scope when sealing."
  - text: "SealedSecrets can only be applied once"
    feedback: "A SealedSecret can be applied any number of times. The controller creates or updates the Secret each time."
  - text: "kubeseal must be run against the cluster, not with --cert"
    feedback: "Sealing with a saved certificate works without any cluster access and produces the same result."
```

---

## Exercise

````exercise
title: Change Who Can Read the Secrets
difficulty: intermediate
scenario: |
  A repository holds `secrets/prod.yaml`, encrypted with SOPS for two people: you and Sam. The file contains `database.host`, `database.user`, `database.password`, and `api_token`, and all four are encrypted. Sam is leaving the team today, and Dana is joining.

  1. Write a `.sops.yaml` so that files under `secrets/` are encrypted for you and Dana, and only the values named `password` or `api_token` are encrypted from now on.
  2. Give Dana access to the existing file and take Sam's away, without re-typing any secret.
  3. Make sure the file no longer depends on a data key Sam could have recovered.
  4. Sam still has a clone of the repository. Do what is needed so that clone is no longer a risk, using the file to record the new database password `fresh-pass-5512`.
  5. Add a check that fails when a file under `secrets/` is about to be committed without encryption.
hints:
  - "The recipients for a rule are one comma-separated string under age:, and encrypted_regex chooses which keys have their values encrypted."
  - "sops updatekeys makes an existing file match the rules in .sops.yaml. sops rotate gives it a new data key."
  - "No SOPS command can change what Sam's clone already contains. Think about what would make its contents useless."
  - "sops filestatus prints JSON that says whether a file is encrypted."
  - "git diff --cached --name-only lists the files staged for the next commit, and --diff-filter=ACM limits that to added, copied, and modified ones."
solution: |
  ```yaml
  # 1. .sops.yaml - your key and Dana's, with Sam's removed
  creation_rules:
    - path_regex: secrets/.*\.yaml$
      encrypted_regex: ^(password|api_token)$
      age: >-
        age1pq1d9s3hl...,
        age1pq16vr8sy...
  ```

  ```bash
  # 2. Match the file's recipients to the rules: adds Dana, removes Sam
  sops updatekeys --yes secrets/prod.yaml

  # 3. New data key, every value re-encrypted
  sops rotate -i secrets/prod.yaml

  # 4. Change the password at the database first, then record it
  sops set secrets/prod.yaml '["database"]["password"]' '"fresh-pass-5512"'
  git add .sops.yaml secrets/prod.yaml
  git commit -m "Rotate production secrets and update recipients"
  ```

  ```bash
  #!/bin/sh
  # 5. .git/hooks/pre-commit
  for f in $(git diff --cached --name-only --diff-filter=ACM -- 'secrets/*.yaml'); do
      if ! sops filestatus "$f" | grep -q '"encrypted":true'; then
          echo "Refusing to commit unencrypted file: $f" >&2
          exit 1
      fi
  done
  ```

  **The recipients** are replaced in step 1 and applied in step 2. `updatekeys` re-encrypts the existing data key for the new list, so nobody has to type a secret again.

  **The data key** is replaced in step 3. Without it, the file would still be protected by a key that Sam's identity recovered at some point in the past.

  **The existing file keeps all four values encrypted.** `updatekeys` and `rotate` keep the settings stored in the file itself. The new `encrypted_regex` applies to files created from now on. To apply it to this one, decrypt it and encrypt it again.

  **Step 4 is the one that ends Sam's access.** Sam's clone holds earlier versions that Sam's key can still decrypt, and no command run on your side changes that. Changing the password at the database, and the API token at the service that issued it, makes those old versions worthless. The API token needs the same treatment as the password.

  **The hook** checks only staged files that were added, copied, or modified. It asks SOPS instead of searching for `ENC[`, so a file that merely mentions that text does not pass. It reads the file in your working directory, which is the same as the staged copy unless you staged only part of your changes.
````

---

## Further Reading

- [age](https://github.com/FiloSottile/age) - the README covers every option, plus SSH keys, passphrases, and the post-quantum key format
- [SOPS Documentation](https://getsops.io/docs/) - all key sources, key groups that require more than one key, and every command
- [Vault Documentation](https://developer.hashicorp.com/vault/docs) - the reference for every secrets engine and auth method
- [Vault Policies](https://developer.hashicorp.com/vault/docs/concepts/policies) - policy syntax, path matching rules, and templated policies
- [Vault Seal and Unseal](https://developer.hashicorp.com/vault/docs/concepts/seal) - how the root key is protected and how auto-unseal works
- [OpenBao Documentation](https://openbao.org/docs/) - the open source fork of Vault
- [Sealed Secrets](https://github.com/bitnami-labs/sealed-secrets) - installing the controller, scopes, key renewal, and backup
- [OWASP Secrets Management Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Secrets_Management_Cheat_Sheet.html) - a vendor-neutral checklist covering storage, rotation, and CI pipelines
- [Gitleaks](https://github.com/gitleaks/gitleaks) - rules, allowlists, and baseline files for existing repositories

---

**Previous:** [Security Auditing and Hardening](security-auditing-hardening.md) | [Back to Index](README.md)

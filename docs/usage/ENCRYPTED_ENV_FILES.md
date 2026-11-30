# Encrypted Environment Files (age64)

Age64 encrypts each secret value **independently** with age. Only changed values
show in git diff — no more 200-line re-encryption noise from SOPS.

## Format

```
KEY=age64:YWdlLWVuY3J5cHRpb24ub3JnL3Yx...
```

Each `age64:base64...` is an age ciphertext for a single value. A comment or blank
line in `.env.age` passes through verbatim, but every `KEY=` assignment must be
`age64:...` — a plaintext `KEY=VALUE` line inside `.env.age` is rejected on decrypt
(a sign the file was hand-edited or corrupted), not silently passed through. Keep
non-secret values in `.env`/`.env.example`, not in the encrypted file.

## Prerequisites

None — encryption runs in-process
([`@spy4x/server/env-age64`](https://jsr.io/@spy4x/server/doc/env-age64)),
so there's no `age` binary to install.

## Quick Start

### 1. Set up the age key

```bash
rostok env setup
```

Generates `.age/key.txt` and prints the public key (safe to share).

### 2. Create / edit .env

`rostok server create` and `rostok stack add` write `servers/<name>/.env`
for you. To change a value later, edit it by hand:

```bash
nano servers/home/.env
```

### 3. Encrypt

```bash
rostok env encrypt
```

Produces `servers/home/.env.age` with age64-encrypted values.
Only changed values get re-encrypted — unchanged ciphertext stays identical byte-for-byte.

### 4. Decrypt (for deploy or editing)

```bash
rostok env decrypt
```

Decrypts all age64 values back to plain `.env`.

## Workflow

```bash
# Edit secrets
vim servers/home/.env

# Re-encrypt (only changed lines)
rostok env encrypt

# See clean diff
git diff servers/home/.env.age  # ← only YOUR changes shown

# Commit
git add servers/home/.env.age
git commit -m "fix(env): rotate CALDAV_PASSWORD"

# Deploy
rostok env decrypt
rostok deploy home caldav-mcp
```

## Values that contain `$`

`rostok deploy` hands the server `.env` and `.env.root` to docker compose
with `--env-file`. Compose reads `$name` or `${name}` in a value as a
variable, so a password such as `p$ssw0rd` would reach the container as
`p`, and compose would print a warning naming the variable `ssw0rd`, part
of the password, on every deploy.

- `rostok server create` and `rostok stack add` write a new value that
  contains `$` in single quotes: `KEY='p$ssw0rd'`. Compose, Deno's
  `--env-file` and deploy hooks all read that literally.
- When you edit `.env` by hand, do the same. Writing each `$` as `$$`
  (`KEY=p$$ssw0rd`) also works for compose and hooks, but not for Deno's
  `--env-file`, so prefer single quotes.
- A single-quoted value cannot contain `'`. For a value with both `$` and
  `'`, write it in double quotes with each `$` doubled:
  `KEY="it's$$secret"`.
- `rostok deploy` refuses a `.env` or `.env.root` that still holds a bare
  `$` compose would read as a variable. It checks each file on its own,
  because compose reads both, even a `.env.root` value the server `.env`
  overrides. The error names the keys and the file, never the values. Fix
  the values as above, run `rostok env encrypt`, and deploy again.
- A reference to another key is allowed where compose can resolve it: a
  server `.env` value may name a key of either file
  (`MAIL_HOST=mail.${DOMAIN}`), a `.env.root` value only a key of
  `.env.root`. A reference to a name defined in neither file, such as
  `$HOME`, is refused on purpose: compose would read it from the shell of
  whoever deploys, so the result would differ from machine to machine.
- `rostok stack add --var KEY='${DOMAIN}'` now writes the value literally,
  in single quotes. To refer to another key, edit `.env` by hand.

## Domains stay readable

Every `rostok env encrypt` (and the encrypt the wizard runs after each write) also copies the
domain keys of `.env.root` and each `servers/<server>/.env` to a plaintext `domains.json` beside
the file: `SERVER_NAME`, `DOMAIN` and every `*_DOMAIN`, nothing else. Domains are not secrets:
they are public in DNS and in certificate transparency logs. Commit `domains.json` with
`.env.age`: it lets `rostok llms --check` run without the age key, in CI or a fresh clone.

Each entry holds the value and the SHA-256 of that key's ciphertext in `.env.age`. An unchanged
value keeps its ciphertext, so the file does not churn; a changed one without a fresh
`domains.json` is caught, and `rostok llms` names the key. Never put a secret in a key named
`*_DOMAIN`.

## File Structure

```
servers/
└── home/
    ├── .env.age          # ✅ age64-encrypted (safe in Git)
    ├── domains.json      # ✅ Plaintext domain keys of .env (commit it)
    └── .env              # ❌ Decrypted (gitignored)
.age/
└── key.txt               # ❌ Secret key (gitignored, in main repo)
```

## Key Management

### Personal Key

Key lives at `<repo-root>/.age/key.txt`. This is shared across git worktrees
(the key file only exists in the main repo checkout).

### Sharing Access

To allow multiple people to decrypt, share the `.age/key.txt` file securely
(password manager, encrypted storage). Age supports multiple recipients, but
`@spy4x/server/env-age64` encrypts for a single one derived from that key.

### Security

- **Age uses X25519 + ChaCha20Poly1305** (modern, audited)
- **Each value authenticated individually** — tampering detected per-value
- **No file-level MAC** (vs SOPS) — intentional tradeoff for stable diffs
- **Key rotation**: re-encrypt all values with new key (one-time script)

## Commands Reference

| Command | Description |
|---------|-------------|
| `rostok env encrypt` | `.env` → `.env.age` (diff-based, only changed values), plus `domains.json` |
| `rostok env decrypt` | `.env.age` → `.env` (decrypts age64) |

## Troubleshooting

### "No age key found"
```bash
# Ensure .age/key.txt exists
find /path/to/main/repo -path "*/.age/key.txt"
chmod 600 .age/key.txt
```

### "Failed to decrypt value"
Ensure the age key matches what was used to encrypt. Keys are at
`<repo-root>/.age/key.txt`.

## Why age64?

age64 encrypts each value independently with age. Compared to the previous
SOPS-based approach:

- **Stable diffs**: only changed values show in `git diff`
- **No merge conflicts**: branches editing different vars don't conflict
- **Fewer deps**: age only, no SOPS needed
- **Tradeoff**: per-value AEAD instead of file-level MAC; key rotation requires re-encrypting all values

## Resources

- [Age Documentation](https://github.com/FiloSottile/age)
- [Age Encryption Format](https://github.com/C2SP/C2SP/blob/main/age.md)

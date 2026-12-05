# CLI for Blip

Unofficial, works with Blip, not affiliated with or endorsed by Blip Studio Inc.
The earlier name was blip-cli. Keep the `blip` command, the `blip-cli` paths, and the
`blip-cli` client name and app id unchanged until the maintainer picks replacements.

Zero-dependency Node (>=22) client for the local DRPC socket of Blip's native
Linux and macOS engines. `native/host.c` hosts the engine without launching
the desktop app. macOS retains the vendor-signed framework intact.
`install.sh` builds that launcher and extracts the pinned native library from
the official archive, verifying its SHA-256 checksum. No GUI app is installed.
`platform.mjs` defines platform paths and version pins for RPC metadata.

- Keep it dependency-free.
- Run `node --test` after every change. `test/` drives the CLI and the DRPC
  client against a fake Blip on a unix socket, so it needs no Blip install.
  When you add or change a message, a guard or an exit code, add a test there.
- Real-engine startup and sign-in need a supported OS with the native runtime. Use a
  throwaway `HOME` and `BLIP_APP` / `BLIP_LIB` pointing at the native host and
  library to keep tests separate from the live session. A test login adds a
  device to the account you sign in to, under the name you pass with
  `--name`. Pick a distinct name and run `blip logout` afterwards, which
  removes that device again.
- macOS uses its own CLI profile under ~/Library; leave the desktop app
  Group Container and session untouched. Real Mac login and transfer tests
  need a signed-in CLI profile: create one under a throwaway `HOME` with a
  distinct `--name` and log it out afterwards. Never use the user's own
  `~/Library/Application Support/blip-cli` profile. Apple Foundation APIs
  ignore `$HOME`, so a throwaway `HOME` isolates only the paths `blip` passes
  to the engine. Intel macOS remains experimental.
- Before migrating a Linux desktop service, stop it and replace its desktop launch
  command. The installer changes `~/.local/bin/blip` to the CLI; keep the
  existing data directory to preserve the session and device identity.
- Linux engine pins are 1.2.6; macOS pins are 1.2.3. Keep the Mac framework
  signature valid by retaining its Info.plist and resources. Verify hosting, shutdown
  and RPC compatibility before changing either pin. The pins live in
  `install.sh` (version, URL, SHA-256), `platform.mjs` (`engineVersion`, sent
  to Blip), `README.md`, `LEGAL.md` and the `native/host.c` header comment;
  change them together.
- `blip logout` proves the device removal by the engine's `DeviceRemove` log line.
  Check that line again when a pin changes: if its text differs, logout always exits 4.
  Test its failures with the engine running without network against a fake server.
  A test login as described above covers the success case.
- When you change a message, exit code or default in `blip.mjs`, update the
  matching text in `README.md`.
- Sending to other people's devices (`--to-contact`, `blip contacts`) is off by
  default and gated by a password (`contacts-gate.json`, a scrypt hash, with
  lockout). Keep the gate closed to anything an agent can fill in: the password
  comes only from a hidden prompt on a terminal or from `--password-file`, never
  from a flag, an environment variable or stdin, and turning the feature on is
  terminal-only. A new way to supply it needs a test in `test/cli.test.mjs`
  proving the old routes still fail. Exit code 5 means "ask the person".
  Own-device sends (`--to`) stay ungated. The terminal tests drive `blip` through
  a pty with python3 and skip themselves without it. Test names, emails and ids
  are made up; the repo is public, so never put a real contact in a test or doc.
- `send --to-contact` without `--contact-device` sends to the person: a PeerId with
  the contact's user id and an empty device id, whatever the number of devices
  (proven by one real send). `--contact-device <id>` pins one device and is
  tested against the fake only. The README says so; keep it in step.

Never print raw `GetState` output or read Blip's `state.dat` while testing:
both hold the signed-in account's session credentials.

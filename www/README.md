# pastapp

Past from the terminal, and the self-host server. Your files, end-to-end encrypted, synced on every device: the drive opens with the code from the page (Settings › Devices › Add a computer) and stays sealed everywhere else.

Needs [Node](https://nodejs.org) 24+ or [Bun](https://bun.sh) 1.2+.

```sh
npm install -g pastapp        # or: bun install -g pastapp, or: curl -fsSL past.app/cli.sh | sh
past login https://past.app/<handle> <code>
```

## Commands

- `past ls [path]` · folders and files under a path
- `past get <path> [dest]` / `put <file> [path]` / `rm <path>` / `mv <from> <to>` · one file or folder; a delete waits 30 days in the trash
- `past sync <dir>` · a local mirror of the drive, decrypted; run again for the changes
- `past backup <dir> [prefix]` · a local folder into the drive; run again for the new and changed files
- `past mount [dir]` · the drive as a local volume (Finder, Explorer, Nautilus); read-only from its cache when offline
- `past import <zip…>` · Google Takeout archives into the drive; `--takeout` reads the export from Google by range, nothing lands on disk
- `past trash [--empty]` / `restore <path>` · what waits in the trash, and one file back
- `past share <path> [password] [devices]` / `shares` / `unshare <sid>` · links
- `past serve` · the authorizer + the page on your own machine: `STORE=fs|webdav` (`s3` under Bun), `DRIVE_ROOT`, `PORT`, `ORIGINS`, `TLS_CERT`/`TLS_KEY`

`past` (no arguments) prints the full usage.

## Self-host

```sh
STORE=fs DRIVE_ROOT=~/past PORT=8080 past serve
```

The page at `http://localhost:8080/` creates the first passkey; the recovery code it shows is the only other way in. WebAuthn needs HTTPS on any host but `localhost`: set `TLS_CERT`/`TLS_KEY`.

AGPL-3.0-only · [github.com/vbrajon/past.app](https://github.com/vbrajon/past.app)

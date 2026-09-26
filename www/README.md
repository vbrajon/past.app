# pastapp

Past from the terminal: your drive as a volume in Finder or Explorer, your Google Photos brought in, a folder backed up. Everything stays end-to-end encrypted; the code from your page is the only key, and it never leaves your machine.

## Install

Needs [Node](https://nodejs.org) 24+ or [Bun](https://bun.sh) 1.2+ — `cli.sh` takes whichever is there, and installs Bun otherwise.

```sh
curl -fsSL past.app/cli.sh | sh        # or: npm install -g pastapp
```

## Log in

On your page, Settings › Devices › **Add a computer** shows a code, once. It opens this drive from here, with everything a passkey can do — treat it like a private key. Revoke it from Devices any time.

```sh
past login https://past.app/<handle> <code>
```

## Mount

The drive as a local volume: Finder, Explorer (`net use`), Files (`dav://`). Read, write, rename, delete — the page and your phone see it as it happens. Whole reads stay in a sealed cache, so the volume opens offline too, read-only, on what it holds. Ctrl-C unmounts.

```sh
past mount
```

## Import Google Takeout

Your export read straight from Google, by range: nothing lands on this disk, and Google counts one click per part, not five. A window opens on takeout.google.com — sign in, click Download once on the smallest part, done.

```sh
past import --takeout
```

Photos come before videos (`--no-videos` leaves them out); an export half imported picks up where it stopped; a newer export, the same command again. Zips already downloaded go in the same way:

```sh
past import ~/Downloads/takeout-*.zip        # --plan says what the drive still lacks, per zip
```

The window and its session are Chrome, Brave, Edge or Arc on a Mac for now; anywhere else, hand the session over — `--session session.json` holding `{"url":"<the part's link>","jar":{"__Secure-1PSID":"…","__Secure-1PSIDTS":"…"}}` — and your devices make the thumbnails later.

## Back up a folder, keep a mirror

The two things the page cannot do for you. Both are safe to run again, and from cron:

```sh
past backup ~/Documents                      # this folder into the drive, new and changed files only; deletes nothing
past sync ~/Past                             # a local, decrypted mirror of the drive; renames follow, removes only its own
```

## Self-host

The authorizer and the page on your own machine, files on a folder or a WebDAV box (a Hetzner Storage Box). The first visit creates the passkey; the recovery code it shows is the only other way in.

```sh
STORE=fs DRIVE_ROOT=~/past PORT=8080 past serve
```

WebAuthn needs HTTPS on any host but `localhost`: `TLS_CERT`/`TLS_KEY`. `STORE=webdav` takes `WEBDAV_URL`, `WEBDAV_USER`, `WEBDAV_PASS`.

## Everything else

`past` alone prints the usage: `ls`, `get`, `put`, `rm`, `mv`, `trash`, `restore`, `share` — the pieces the above are built from, there for a script. For a person, the volume and the page do the same with less to remember.

AGPL-3.0-only · [github.com/vbrajon/past.app](https://github.com/vbrajon/past.app)

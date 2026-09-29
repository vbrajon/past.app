# pastapp

Past from the terminal: your drive as a volume in Finder or Explorer, your Google Photos brought in, a folder backed up. Everything stays end-to-end encrypted; the code from your page is the only key, and it never leaves your machine.

## Install

Needs [Node](https://nodejs.org) 24+ or [Bun](https://bun.sh) 1.2+ — `cli.sh` takes whichever is there, and installs Bun otherwise.

```sh
curl -fsSL past.app/cli.sh | sh        # or: npm install -g pastapp
```

## Log in

On your page, Settings › Access › **Add a computer** shows a code, once. It opens this drive from here, with everything a passkey can do — treat it like a private key. Revoke it from Access any time.

```sh
past login https://past.app/<handle> <code>
```

## Mount

The drive as a local volume: Finder, Explorer (`net use`), Files (`dav://`). Read, write, rename, delete — the page and your phone see it as it happens. Whole reads stay in a sealed cache, so the volume opens offline too, read-only, on what it holds. Ctrl-C unmounts.

```sh
past mount
```

## Import Google Photos

Your Takeout, read straight from Google by range: nothing lands on this disk, and Google counts one click per part, not five. A window opens on takeout.google.com — Past's own, on whatever Chromium this machine has. Sign in, click Download once on the smallest part; the window closes itself and the import runs from here, for hours if it must. The session stays sealed under your drive's key, so running it again asks nothing.

```sh
past import
```

Photos come before videos (`--no-videos` leaves them out); an export half imported picks up where it stopped; a newer export, the same command again. Zips already downloaded go in the same way:

```sh
past import ~/Downloads/takeout-*.zip        # --plan says what the drive still lacks, per zip
```

`past import chrome` (or `brave`, `edge`, `chromium`) reads the session of a browser you already use instead of opening one — not on Windows, where Chrome keeps its cookies to itself since version 127. For anything else, `--session session.json` holding `{"url":"<the part's link>","jar":{"__Secure-1PSID":"…","__Secure-1PSIDTS":"…"}}` from DevTools. Thumbnails are made on the way, by sips on a Mac and ffmpeg elsewhere; without either, your devices make them later.

How long: a 100 GB export is ~6 000 sidecars per 50 GB part and the media. The sidecars (Google's JSON beside each photo: taken time, place, people, albums — kept whole on the drive, so the zips are never needed again) are round trips, not bytes: about two minutes per part, running beside the media. What they say worth keeping lands on the photo itself: its caption, its star, who is in it, and where it came from — a partner's sharing, a phone, the web. The gallery shows them, and the star is yours to change. The media is your uplink, and nothing else — every byte read from Google is sealed here and sent to your drive: at 5 MB/s up, 100 GB in 5–6 h; at 20 MB/s, under 1½ h; at 500 KB/s (a 4 Mbit/s line), two and a half days — and it can be stopped and resumed at any point. Albums go first, whole — their photos and videos, each entry written as its photo lands; then the other photos, newest year first; then the videos; then Drive and the rest. Thumbnails the drive still lacks are made beside the import.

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

AGPL-3.0-only · [github.com/vbrajon/past.app](https://github.com/vbrajon/past.app) · place names from [GeoNames](https://www.geonames.org) (CC BY 4.0), in `apps/media/places.txt` and `countries.js`

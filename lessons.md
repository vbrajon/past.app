# Lessons

- **Uniqueness under concurrent writers** · Journals are independent writes: never pick a discriminator (suffix, counter) at registration. Key rows by a random id; resolve display collisions deterministically over the merged state at render.
- **Stale line numbers** · A `grep` snapshot is not an edit anchor once any edit touched the file; re-`read` the range before a hashline edit. A clobbered line passed silently.
- **CDP `Runtime.evaluate`** · No top-level `await` without `replMode`; a failing `until(...)` returns `false` and burns its timeout without asserting. Use `import(...).then(...)` or an async IIFE, and check the result.
- **New journal ops vs stale bundles** · sw.js is stale-while-revalidate: the first boot after a deploy runs the old code, and old `apply` lands any unknown op as an entry, then compacts it into the shared index. Extend an op every build already handles (`meta`), never add one, unless the guard shipped a release earlier.

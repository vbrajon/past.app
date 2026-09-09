// Dev TLS front, STATELESS: terminate HTTPS (:443) and route by prefix —
// /minidrive/* to MinIO (same-origin presigned URLs, no mixed content),
// the rest to the authorizer. Only the authorizer writes state.json.
const AUTHZ = process.env.UPSTREAM ?? "http://localhost:8090"
const S3 = process.env.S3_UPSTREAM ?? "http://localhost:9000"
const BUCKET = `/${process.env.S3_BUCKET ?? "minidrive"}/`
Bun.serve({
  port: Number(process.env.PORT ?? 443),
  hostname: "0.0.0.0",
  tls: { cert: Bun.file(process.env.TLS_CERT ?? `${import.meta.dir}/tls/cert.pem`), key: Bun.file(process.env.TLS_KEY ?? `${import.meta.dir}/tls/key.pem`) },
  async fetch(req) {
    const url = new URL(req.url)
    const toS3 = url.pathname.startsWith(BUCKET)
    const headers = new Headers(req.headers)
    // SigV4 signs the public host (drive.localhost): preserve it toward MinIO.
    if (toS3) headers.set("host", "drive.localhost")
    else headers.set("x-forwarded-proto", "https")
    const upstream = await fetch(`${toS3 ? S3 : AUTHZ}${url.pathname}${url.search}`, {
      method: req.method,
      headers,
      body: req.body,
      // @ts-expect-error duplex required by fetch for a streaming body
      duplex: "half",
    })
    return new Response(upstream.body, { status: upstream.status, headers: upstream.headers })
  },
})
console.log("tls-front :443 ->", AUTHZ, "+", S3)

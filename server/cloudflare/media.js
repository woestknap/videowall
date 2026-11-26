const MAX_JSON_BODY_BYTES = 16 * 1024

async function readJson(request) {
  const reader = request.body?.getReader()
  if (!reader) throw new TypeError('Request body must be valid JSON.')
  const chunks = []
  let size = 0
  try {
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > MAX_JSON_BODY_BYTES) throw new TypeError('Request body is too large.')
      chunks.push(value)
    }
  } finally {
    await reader.cancel().catch(() => undefined)
    reader.releaseLock()
  }
  const bytes = new Uint8Array(size)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  try { return JSON.parse(new TextDecoder().decode(bytes)) }
  catch { throw new TypeError('Request body must be valid JSON.') }
}

export async function handleMediaRequest(request, { auth, mediaStore, allowedOrigins }) {
  const origin = request.headers.get('Origin')
  if (origin && !allowedOrigins.includes(origin)) {
    return Response.json({ error: 'Origin is not allowed.' }, { status: 403 })
  }
  const headers = new Headers({ Vary: 'Origin', 'Cache-Control': 'no-store' })
  if (origin) headers.set('Access-Control-Allow-Origin', origin)
  const json = (status, body) => Response.json(body, { status, headers })
  if (request.method === 'OPTIONS') {
    headers.set('Access-Control-Allow-Methods', 'POST, DELETE, OPTIONS')
    headers.set('Access-Control-Allow-Headers', 'Authorization, Content-Type')
    headers.set('Access-Control-Max-Age', '3600')
    return new Response(null, { status: 204, headers })
  }
  const path = new URL(request.url).pathname
  const upload = request.method === 'POST' && path === '/api/media/upload-url'
  const deletion = request.method === 'DELETE' && path === '/api/media/object'
  if (!upload && !deletion) return json(404, { error: 'Not found.' })
  try {
    const token = /^Bearer ([^\s]+)$/.exec(request.headers.get('Authorization') ?? '')?.[1]
    if (!token || !await auth.authenticateEditor(token)) {
      return json(401, { error: 'A valid editor access token is required.' })
    }
    const body = await readJson(request)
    if (upload) return json(200, await mediaStore.createUploadAuthorization(body))
    await mediaStore.deleteObject(body?.objectKey)
    return new Response(null, { status: 204, headers })
  } catch (error) {
    if (error instanceof TypeError) return json(400, { error: error.message })
    return json(500, { error: 'Media operation failed.' })
  }
}

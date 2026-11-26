import assert from 'node:assert/strict'
import test from 'node:test'
import { createServer } from 'node:http'
import { WebSocket } from 'ws'
import { unstable_dev } from 'wrangler'

const WALL = '11111111-1111-4111-8111-111111111111'
const DEVICE = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const SOURCE = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const TOKEN = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
const ACCESS_TOKEN = 'test-editor-access-token'
const ORIGIN = 'http://localhost:5173'

function nextMessage(socket) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { cleanup(); reject(new Error('WebSocket message timed out.')) }, 5_000)
    const receive = raw => { cleanup(); resolve(JSON.parse(raw.toString())) }
    const close = () => { cleanup(); reject(new Error('WebSocket closed before response.')) }
    function cleanup() { clearTimeout(timer); socket.off('message', receive); socket.off('close', close) }
    socket.once('message', receive)
    socket.once('close', close)
  })
}

test('actual Cloudflare runtime signs direct uploads, enforces CORS, and relays authenticated live sessions', { timeout: 60_000 }, async () => {
  const leases = new Map()
  const api = createServer(async (request, response) => {
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {}
    let result = null
    if (request.url === '/auth/v1/user') {
      if (request.headers.authorization !== `Bearer ${ACCESS_TOKEN}`) {
        response.writeHead(401, { 'Content-Type': 'application/json' })
        response.end(JSON.stringify({ message: 'Invalid token' }))
        return
      }
      result = { id: WALL, email: 'test@example.com' }
    } else if (request.url === '/rest/v1/rpc/create_live_session_lease') {
      result = { session_id: body.requested_session_id, wall_id: body.requested_wall_id, target_device_id: body.requested_target_device_id, live_source_id: body.requested_live_source_id, expires_at: body.requested_expires_at }
      leases.set(result.session_id, result)
    } else if (request.url === '/rest/v1/rpc/validate_live_player') {
      if (body.requested_device_id === DEVICE && body.requested_token === TOKEN) result = leases.get(body.requested_session_id) ?? null
    } else if (request.url === '/rest/v1/rpc/renew_live_session_lease') {
      const lease = leases.get(body.requested_session_id)
      if (lease) lease.expires_at = body.requested_expires_at
    } else if (request.url === '/rest/v1/rpc/end_live_session_lease') {
      leases.delete(body.requested_session_id)
    }
    response.writeHead(200, { 'Content-Type': 'application/json' })
    response.end(JSON.stringify(result))
  })
  await new Promise(resolve => api.listen(0, '127.0.0.1', resolve))
  let worker
  const clients = []
  try {
    worker = await unstable_dev('server/cloudflare/worker.js', {
      config: 'wrangler.jsonc', local: true, ip: '127.0.0.1', port: 0, persist: false, logLevel: 'error',
      vars: {
        SUPABASE_URL: `http://127.0.0.1:${api.address().port}`, SUPABASE_SERVICE_ROLE_KEY: 'test-service-key',
        R2_ACCOUNT_ID: '1234567890abcdef1234567890abcdef', R2_ACCESS_KEY_ID: 'test-access-key', R2_SECRET_ACCESS_KEY: 'test-secret', R2_BUCKET_NAME: 'test-media',
      },
      experimental: { disableExperimentalWarning: true, disableDevRegistry: true, watch: false },
    })
    const base = `http://${worker.address}:${worker.port}`
    const preflight = await fetch(`${base}/api/media/upload-url`, { method: 'OPTIONS', headers: { Origin: ORIGIN } })
    assert.equal(preflight.status, 204)
    assert.equal(preflight.headers.get('Access-Control-Allow-Origin'), ORIGIN)
    const denied = await fetch(`${base}/api/media/upload-url`, { method: 'OPTIONS', headers: { Origin: 'https://evil.example' } })
    assert.equal(denied.status, 403)
    const unauthorized = await fetch(`${base}/api/media/upload-url`, { method: 'POST', headers: { Origin: ORIGIN } })
    assert.equal(unauthorized.status, 401)
    const upload = await fetch(`${base}/api/media/upload-url`, {
      method: 'POST', headers: { Origin: ORIGIN, Authorization: `Bearer ${ACCESS_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ filename: 'runtime-test.png', mimeType: 'image/png', sizeBytes: 10 }),
    })
    assert.equal(upload.status, 200, await upload.clone().text())
    const signed = await upload.json()
    assert.match(signed.objectKey, /^media\/[a-f0-9-]+\/runtime-test\.png$/)
    assert.equal(new URL(signed.uploadUrl).searchParams.get('X-Amz-Expires'), '300')
    assert.match(new URL(signed.uploadUrl).searchParams.get('X-Amz-SignedHeaders'), /content-length/)

    const open = async () => {
      const socket = new WebSocket(base.replace('http:', 'ws:'), { origin: ORIGIN })
      clients.push(socket)
      await new Promise((resolve, reject) => { socket.once('open', resolve); socket.once('error', reject) })
      return socket
    }
    const editor = await open()
    const editorResponse = nextMessage(editor)
    editor.send(JSON.stringify({ version: 1, type: 'auth', role: 'editor', accessToken: ACCESS_TOKEN, wallId: WALL, targetDeviceId: DEVICE, liveSourceId: SOURCE }))
    const scope = await editorResponse
    assert.equal(scope.type, 'authenticated')
    const player = await open()
    const playerResponse = nextMessage(player)
    player.send(JSON.stringify({ version: 1, type: 'auth', role: 'player', deviceId: DEVICE, deviceToken: TOKEN, sessionId: scope.sessionId }))
    assert.equal((await playerResponse).role, 'player')
    const message = (type, payload) => ({ version: 1, type, sessionId: scope.sessionId, liveSourceId: SOURCE, targetDeviceId: DEVICE, generation: scope.generation, payload })
    const offerResponse = nextMessage(player)
    editor.send(JSON.stringify(message('offer', { sdp: 'runtime-offer' })))
    assert.equal((await offerResponse).payload.sdp, 'runtime-offer')
    const endResponse = nextMessage(player)
    editor.send(JSON.stringify(message('session-ended', { reason: 'controller-stopped' })))
    assert.equal((await endResponse).type, 'session-ended')
    const cleanupDeadline = Date.now() + 2_000
    while (leases.size && Date.now() < cleanupDeadline) await new Promise(resolve => setTimeout(resolve, 10))
    assert.equal(leases.size, 0)
  } finally {
    for (const socket of clients) socket.terminate()
    if (worker) await worker.stop()
    await new Promise(resolve => api.close(resolve))
  }
})

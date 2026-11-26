import assert from 'node:assert/strict'
import test from 'node:test'
import { SignalingHub } from '../server/cloudflare/hub.js'
import { handleMediaRequest } from '../server/cloudflare/media.js'

const WALL = '11111111-1111-4111-8111-111111111111'
const DEVICE = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const SOURCE = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const SOURCE_B = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
const TOKEN = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
const ACCESS_TOKEN = 'valid-editor-access-token'
const env = {
  PUBLIC_SIGNALING_URL: 'wss://signal.example.com',
  SIGNALING_ALLOWED_ORIGINS: 'https://editor.example.com,http://localhost:5173',
  SUPABASE_URL: 'https://example.supabase.co', SUPABASE_SERVICE_ROLE_KEY: 'test-key',
}

function socket() {
  return {
    readyState: 1, messages: [], attachment: { authDeadline: Date.now() + 10_000 },
    send(raw) { this.messages.push(JSON.parse(raw)) },
    serializeAttachment(value) { this.attachment = structuredClone(value) },
    deserializeAttachment() { return structuredClone(this.attachment) },
    close(code, reason) { this.readyState = 3; this.closeCode = code; this.closeReason = reason },
  }
}

async function fixture(overrides = {}) {
  const values = new Map()
  const sockets = []
  const ctx = {
    blockConcurrencyWhile: action => action(),
    getWebSockets: () => sockets.filter(item => item.readyState === 1),
    storage: {
      get: async key => structuredClone(values.get(key)),
      put: async (key, value) => values.set(key, structuredClone(value)),
      delete: async key => values.delete(key),
      setAlarm: async value => values.set('alarm', value),
      deleteAlarm: async () => values.delete('alarm'),
    },
  }
  const leases = new Map()
  const auth = {
    async authorizeExistingEditor(input) { return input.accessToken === ACCESS_TOKEN && input.controllerUserId === 'user' },
    async authorizeEditor(input) {
      if (input.accessToken !== ACCESS_TOKEN || input.wallId !== WALL || input.targetDeviceId !== DEVICE) return null
      const scope = { sessionId: input.sessionId, wallId: WALL, liveSourceId: input.liveSourceId, targetDeviceId: DEVICE, controllerUserId: 'user', expiresAt: input.expiresAt }
      leases.set(scope.sessionId, { ...scope })
      return scope
    },
    async authorizePlayer(input) {
      if (input.deviceId !== DEVICE || input.deviceToken !== TOKEN) return null
      return leases.get(input.sessionId)
    },
    async renewLease(scope) { leases.set(scope.sessionId, { ...scope }) },
    async endLease(scope) { leases.delete(scope.sessionId) },
  }
  const hub = new SignalingHub(ctx, { ...env, ...overrides })
  await hub.ready
  hub.auth = auth
  const open = () => { const result = socket(); sockets.push(result); return result }
  const message = (peer, value) => hub.webSocketMessage(peer, JSON.stringify(value))
  const editor = async (changes = {}) => {
    const peer = open()
    await message(peer, { version: 1, type: 'auth', role: 'editor', accessToken: ACCESS_TOKEN, wallId: WALL, targetDeviceId: DEVICE, liveSourceId: SOURCE, ...changes })
    return peer
  }
  const player = async (sessionId, changes = {}) => {
    const peer = open()
    await message(peer, { version: 1, type: 'auth', role: 'player', deviceId: DEVICE, deviceToken: TOKEN, sessionId, ...changes })
    return peer
  }
  return { hub, ctx, auth, values, leases, open, message, editor, player }
}

function envelope(scope, type, payload = {}) {
  return { version: 1, type, sessionId: scope.sessionId, liveSourceId: scope.liveSourceId, targetDeviceId: scope.targetDeviceId, generation: scope.generation, payload }
}

test('Worker signaling authenticates peers and relays offers, answers, and candidates without persisting them', async () => {
  const f = await fixture()
  const editor = await f.editor()
  const scope = editor.messages[0]
  assert.equal(scope.role, 'editor')
  assert.equal(scope.controllerUserId, undefined)
  const player = await f.player(scope.sessionId)
  assert.equal(player.messages[0].role, 'player')
  await f.message(player, envelope(scope, 'peer-ready'))
  assert.equal(editor.messages.at(-1).type, 'peer-ready')
  await f.message(editor, envelope(scope, 'offer', { sdp: 'secret-offer' }))
  assert.equal(player.messages.at(-1).payload.sdp, 'secret-offer')
  await f.message(player, envelope(scope, 'answer', { sdp: 'secret-answer' }))
  assert.equal(editor.messages.at(-1).payload.sdp, 'secret-answer')
  await f.message(editor, envelope(scope, 'ice-candidate', { candidate: 'secret-address', sdpMid: '0', sdpMLineIndex: 0 }))
  assert.equal(player.messages.at(-1).type, 'ice-candidate')
  assert.doesNotMatch(JSON.stringify([...f.values]), /secret-offer|secret-answer|secret-address|valid-editor-access-token|eeeeeeee/)
  assert.doesNotMatch(JSON.stringify([editor.attachment, player.attachment]), /secret|token/i)
})

test('hibernation restores socket ownership, scope, and lease renewal without changing generation', async () => {
  const f = await fixture()
  const editor = await f.editor()
  const scope = editor.messages[0]
  const player = await f.player(scope.sessionId)
  const restored = new SignalingHub(f.ctx, env)
  await restored.ready
  restored.auth = f.auth
  assert.equal(restored.sessions.get(scope.sessionId).editor, editor)
  assert.equal(restored.sessions.get(scope.sessionId).player, player)
  restored.sessions.get(scope.sessionId).renewAt = Date.now() - 1
  await restored.alarm()
  assert.equal(restored.sessions.get(scope.sessionId).scope.generation, 1)
  assert.ok(Date.parse(f.leases.get(scope.sessionId).expiresAt) > Date.now() + 40_000)
  await restored.webSocketMessage(editor, JSON.stringify(envelope(scope, 'offer', { sdp: 'resumed-offer' })))
  assert.equal(player.messages.at(-1).payload.sdp, 'resumed-offer')
})

test('duplicate player replacement and stale close cannot detach the current player', async () => {
  const f = await fixture()
  const editor = await f.editor()
  const scope = editor.messages[0]
  const old = await f.player(scope.sessionId)
  const replacement = await f.player(scope.sessionId)
  assert.equal(old.closeReason, 'replaced')
  await f.hub.webSocketClose(old, 1008, 'replaced')
  assert.equal(f.hub.sessions.get(scope.sessionId).player, replacement)
})

test('editor reconnect resumes the same lease and expiry removes disconnected sessions', async () => {
  const f = await fixture()
  const editor = await f.editor()
  const scope = editor.messages[0]
  editor.readyState = 3
  await f.hub.webSocketClose(editor, 1006, '')
  const replacement = await f.editor({ sessionId: scope.sessionId })
  assert.equal(replacement.messages[0].sessionId, scope.sessionId)
  f.hub.sessions.get(scope.sessionId).scope.expiresAt = new Date(0).toISOString()
  await f.hub.alarm()
  assert.equal(f.hub.sessions.size, 0)
  assert.equal(f.leases.size, 0)
  assert.equal(f.values.has('sessions'), false)
  assert.equal(replacement.closeReason, 'session-ended')
})

test('independent sources remain isolated and session-ended cleans up only the bound source', async () => {
  const f = await fixture()
  const editorA = await f.editor()
  const editorB = await f.editor({ liveSourceId: SOURCE_B })
  const scope = editorA.messages[0]
  const playerA = await f.player(scope.sessionId)
  const playerB = await f.player(editorB.messages[0].sessionId)
  await f.message(editorA, envelope(scope, 'offer', { sdp: 'only-a' }))
  assert.equal(playerA.messages.at(-1).payload.sdp, 'only-a')
  assert.equal(playerB.messages.length, 1)
  await f.message(editorA, envelope(scope, 'session-ended', { reason: 'controller-stopped' }))
  assert.equal(playerA.closeReason, 'session-ended')
  assert.equal(f.hub.sessions.size, 1)
  assert.equal(f.hub.sessions.get(editorB.messages[0].sessionId).player, playerB)
})

test('authentication, scope, role, payload-size and capacity protections apply in the Worker', async () => {
  const f = await fixture({ SIGNALING_MAX_SESSIONS: '1' })
  const invalid = await f.editor({ accessToken: 'invalid-access-token-123' })
  assert.equal(invalid.messages[0].code, 'unauthorized')
  const editor = await f.editor()
  const scope = editor.messages[0]
  assert.equal((await f.editor({ liveSourceId: SOURCE_B })).messages[0].code, 'capacity')
  assert.equal((await f.player(scope.sessionId, { deviceToken: 'ffffffff-ffff-4fff-8fff-ffffffffffff' })).messages[0].code, 'unauthorized')
  const player = await f.player(scope.sessionId)
  await f.message(player, envelope(scope, 'offer', { sdp: 'wrong-role' }))
  assert.equal(player.messages.at(-1).code, 'role-forbidden')
  await f.message(editor, { ...envelope(scope, 'peer-ready'), generation: 2 })
  assert.equal(editor.messages.at(-1).code, 'scope-mismatch')
  const oversized = f.open()
  await f.hub.webSocketMessage(oversized, 'x'.repeat(65_537))
  assert.equal(oversized.closeCode, 1009)
  const binary = f.open()
  await f.hub.webSocketMessage(binary, new ArrayBuffer(5))
  assert.equal(binary.messages[0].code, 'malformed-message')
})

test('unauthenticated idle sockets are closed by an alarm', async () => {
  const f = await fixture()
  const peer = f.open()
  peer.attachment.authDeadline = Date.now() - 1
  await f.hub.alarm()
  assert.equal(peer.closeCode, 1008)
  assert.equal(f.values.has('alarm'), false)
})

const mediaServices = {
  allowedOrigins: ['https://editor.example.com', 'http://localhost:5173'],
  auth: { async authenticateEditor(token) { return token === ACCESS_TOKEN ? { id: 'user' } : null } },
  mediaStore: {
    async createUploadAuthorization(body) {
      if (body.mimeType !== 'image/png') throw new TypeError('mimeType is not supported.')
      return { uploadUrl: 'https://signed.example.com', objectKey: 'media/test/image.png', publicUrl: 'https://media.example.com/image.png' }
    },
    async deleteObject(key) { if (key !== 'media/test/image.png') throw new TypeError('Invalid object key.') },
  },
}
function mediaRequest(method, path, { origin = 'https://editor.example.com', token, body } = {}) {
  const headers = { 'Content-Type': 'application/json' }
  if (origin) headers.Origin = origin
  if (token) headers.Authorization = `Bearer ${token}`
  return new Request(`https://signal.example.com${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) })
}

test('Worker media preflights allow exact origins and reject unknown origins', async () => {
  for (const origin of mediaServices.allowedOrigins) {
    const response = await handleMediaRequest(mediaRequest('OPTIONS', '/api/media/upload-url', { origin }), mediaServices)
    assert.equal(response.status, 204)
    assert.equal(response.headers.get('Access-Control-Allow-Origin'), origin)
    assert.equal(response.headers.get('Access-Control-Max-Age'), '3600')
    assert.equal(response.headers.get('Access-Control-Allow-Headers'), 'Authorization, Content-Type')
    assert.equal(await response.text(), '')
  }
  const denied = await handleMediaRequest(mediaRequest('OPTIONS', '/api/media/upload-url', { origin: 'https://evil.example' }), mediaServices)
  assert.equal(denied.status, 403)
  assert.equal(denied.headers.get('Access-Control-Allow-Origin'), null)
})

test('Worker media success and 400/401/404/500 responses retain allowed-origin CORS', async () => {
  const requests = [
    [mediaRequest('POST', '/api/media/upload-url'), mediaServices, 401],
    [mediaRequest('POST', '/api/media/upload-url', { token: ACCESS_TOKEN, body: { mimeType: 'bad' } }), mediaServices, 400],
    [mediaRequest('GET', '/api/media/missing'), mediaServices, 404],
    [mediaRequest('POST', '/api/media/upload-url', { token: ACCESS_TOKEN, body: { mimeType: 'image/png' } }), mediaServices, 200],
    [mediaRequest('POST', '/api/media/upload-url', { token: ACCESS_TOKEN, body: {} }), { ...mediaServices, mediaStore: { async createUploadAuthorization() { throw new Error('private-credential') } } }, 500],
  ]
  for (const [request, services, status] of requests) {
    const response = await handleMediaRequest(request, services)
    assert.equal(response.status, status)
    assert.equal(response.headers.get('Access-Control-Allow-Origin'), 'https://editor.example.com')
    assert.equal(response.headers.get('Vary'), 'Origin')
    assert.doesNotMatch(await response.text(), /private-credential/)
  }
})

test('Worker media rejects oversized JSON and supports authenticated deletion without Origin', async () => {
  const oversized = await handleMediaRequest(mediaRequest('POST', '/api/media/upload-url', { token: ACCESS_TOKEN, body: { padding: 'x'.repeat(17_000) } }), mediaServices)
  assert.equal(oversized.status, 400)
  const deleted = await handleMediaRequest(mediaRequest('DELETE', '/api/media/object', { origin: null, token: ACCESS_TOKEN, body: { objectKey: 'media/test/image.png' } }), mediaServices)
  assert.equal(deleted.status, 204)
  assert.equal(deleted.headers.get('Access-Control-Allow-Origin'), null)
})

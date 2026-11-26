import { randomBytes } from 'node:crypto'
import { errorMessage, parseClientMessage, SIGNALING_VERSION } from '../signaling/protocol.js'
import { createSupabaseSignalingAuth } from '../signaling/supabaseAuth.js'
import { loadSignalingConfig } from '../signaling/config.js'

const SESSION_TTL_MS = 45_000
const RENEW_INTERVAL_MS = 15_000
const AUTH_TIMEOUT_MS = 10_000

function sameScope(left, right) {
  return left.sessionId === right.sessionId && left.wallId === right.wallId && left.liveSourceId === right.liveSourceId && left.targetDeviceId === right.targetDeviceId
}

function scopedMessage(scope, type, payload) {
  return { version: SIGNALING_VERSION, type, sessionId: scope.sessionId, liveSourceId: scope.liveSourceId, targetDeviceId: scope.targetDeviceId, generation: scope.generation, payload }
}

// One coordinator retains the original global session/connection capacities.
// Storage and socket attachments contain scope metadata only. SDP, candidates,
// device tokens and access tokens are never persisted.
export class SignalingHub {
  constructor(ctx, env) {
    this.ctx = ctx
    this.config = loadSignalingConfig(env)
    this.auth = createSupabaseSignalingAuth(this.config)
    this.sessions = new Map()
    this.queue = Promise.resolve()
    this.ready = ctx.blockConcurrencyWhile(async () => {
      const saved = await ctx.storage.get('sessions') ?? []
      for (const entry of saved) this.sessions.set(entry.scope.sessionId, { ...entry, editor: null, player: null })
      for (const socket of ctx.getWebSockets()) {
        const binding = socket.deserializeAttachment()
        const session = this.sessions.get(binding?.sessionId)
        if (session && ['editor', 'player'].includes(binding.role)) session[binding.role] = socket
      }
    })
  }

  async exclusive(action) {
    await this.ready
    const result = this.queue.then(action)
    this.queue = result.catch(() => undefined)
    return result
  }

  send(socket, message) {
    if (socket?.readyState === 1) socket.send(JSON.stringify(message))
  }

  reject(socket, code, message, closeCode = 1008) {
    this.send(socket, errorMessage(code, message))
    socket.serializeAttachment(null)
    socket.close(closeCode, code)
  }

  authenticated(socket, session, role) {
    socket.serializeAttachment({ role, sessionId: session.scope.sessionId })
    const { controllerUserId: _privateUserId, ...scope } = session.scope
    this.send(socket, { version: SIGNALING_VERSION, type: 'authenticated', role, ...scope })
  }

  async persist() {
    const entries = [...this.sessions.values()].map(({ scope, renewAt }) => ({ scope, renewAt }))
    if (entries.length) await this.ctx.storage.put('sessions', entries)
    else await this.ctx.storage.delete('sessions')
    await this.scheduleAlarm()
  }

  async scheduleAlarm() {
    const deadlines = []
    for (const session of this.sessions.values()) {
      deadlines.push(Date.parse(session.scope.expiresAt))
      if (session.editor?.readyState === 1) deadlines.push(session.renewAt)
    }
    for (const socket of this.ctx.getWebSockets()) {
      const binding = socket.deserializeAttachment()
      if (binding?.authDeadline) deadlines.push(binding.authDeadline)
    }
    if (deadlines.length) await this.ctx.storage.setAlarm(Math.max(Date.now() + 1, Math.min(...deadlines)))
    else await this.ctx.storage.deleteAlarm()
  }

  async endSession(session, reason, initiator) {
    this.sessions.delete(session.scope.sessionId)
    for (const socket of [session.editor, session.player]) {
      if (!socket) continue
      socket.serializeAttachment(null)
      if (socket !== initiator) {
        this.send(socket, scopedMessage(session.scope, 'session-ended', { reason }))
        if (socket.readyState === 1) socket.close(1000, 'session-ended')
      }
    }
    await this.auth.endLease(session.scope).catch(() => undefined)
  }

  fetch(request) {
    return this.exclusive(async () => {
      if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') return new Response('Upgrade Required', { status: 426 })
      if (!this.config.allowedOrigins.includes(request.headers.get('Origin'))) return new Response('Origin is not allowed.', { status: 403 })
      const openSockets = this.ctx.getWebSockets().filter(socket => socket.readyState === 1)
      if (openSockets.length >= this.config.maxConnections) return new Response('Connection capacity reached.', { status: 503 })
      const [client, server] = Object.values(new WebSocketPair())
      this.ctx.acceptWebSocket(server)
      server.serializeAttachment({ authDeadline: Date.now() + AUTH_TIMEOUT_MS })
      await this.scheduleAlarm()
      return new Response(null, { status: 101, webSocket: client })
    })
  }

  async authenticateEditor(socket, message) {
    if (message.sessionId) {
      const session = this.sessions.get(message.sessionId)
      const valid = session && Date.parse(session.scope.expiresAt) > Date.now()
        && sameScope(message, session.scope)
        && await this.auth.authorizeExistingEditor({ accessToken: message.accessToken, controllerUserId: session.scope.controllerUserId })
      if (!valid) return this.reject(socket, 'unauthorized', 'Editor is not authorized to resume this live session.')
      if (session.editor && session.editor !== socket) {
        session.editor.serializeAttachment(null)
        session.editor.close(1008, 'replaced')
      }
      session.editor = socket
      this.authenticated(socket, session, 'editor')
      if (session.player?.readyState === 1) this.send(socket, scopedMessage(session.scope, 'peer-ready', {}))
      return
    }
    if (this.sessions.size >= this.config.maxSessions) return this.reject(socket, 'capacity', 'The signaling service is at session capacity.', 1013)
    const id = randomBytes(24).toString('base64url')
    const expiresAt = new Date(Date.now() + SESSION_TTL_MS).toISOString()
    const scope = await this.auth.authorizeEditor({ ...message, sessionId: id, expiresAt, signalingUrl: this.config.publicUrl })
    if (!scope || !sameScope({ ...message, sessionId: id }, scope)) return this.reject(socket, 'unauthorized', 'Editor is not authorized for this live session.')
    scope.generation = 1
    scope.expiresAt = expiresAt
    for (const existing of [...this.sessions.values()]) {
      if (existing.scope.targetDeviceId === scope.targetDeviceId && existing.scope.liveSourceId === scope.liveSourceId) await this.endSession(existing, 'replaced')
    }
    const session = { scope, editor: socket, player: null, renewAt: Date.now() + RENEW_INTERVAL_MS }
    this.sessions.set(id, session)
    this.authenticated(socket, session, 'editor')
  }

  async authenticatePlayer(socket, message) {
    const scope = await this.auth.authorizePlayer(message)
    const session = scope ? this.sessions.get(scope.sessionId) : null
    if (!scope || !session || !sameScope(scope, session.scope) || Date.parse(scope.expiresAt) <= Date.now()) {
      return this.reject(socket, 'unauthorized', 'Player is not authorized for this live session.')
    }
    if (session.player && session.player !== socket) {
      session.player.serializeAttachment(null)
      session.player.close(1008, 'replaced')
    }
    session.player = socket
    this.authenticated(socket, session, 'player')
  }

  webSocketMessage(socket, raw) {
    return this.exclusive(async () => {
      if (typeof raw !== 'string') return this.reject(socket, 'malformed-message', 'Binary signaling messages are not supported.')
      const parsed = parseClientMessage(raw)
      if (!parsed.ok) return this.reject(socket, parsed.code, parsed.message, parsed.code === 'message-too-large' ? 1009 : 1008)
      const message = parsed.message
      const binding = socket.deserializeAttachment()
      if (!binding?.sessionId) {
        if (!binding?.authDeadline || binding.authDeadline <= Date.now()) return this.reject(socket, 'unauthorized', 'Authentication timed out.')
        if (message.type !== 'auth') return this.reject(socket, 'authentication-required', 'Authenticate before signaling.')
        try {
          if (message.role === 'editor') await this.authenticateEditor(socket, message)
          else await this.authenticatePlayer(socket, message)
          await this.persist()
        } catch {
          this.reject(socket, 'unauthorized', 'Authentication failed.')
        }
        return
      }
      if (message.type === 'auth') return this.reject(socket, 'already-authenticated', 'This connection is already authenticated.')
      const session = this.sessions.get(binding.sessionId)
      const scope = session?.scope
      if (!session || session[binding.role] !== socket || Date.parse(scope.expiresAt) <= Date.now()
        || message.sessionId !== scope.sessionId || message.liveSourceId !== scope.liveSourceId
        || message.targetDeviceId !== scope.targetDeviceId || message.generation !== scope.generation) {
        return this.reject(socket, 'scope-mismatch', 'Signaling scope does not match the authenticated session.')
      }
      if (['peer-ready', 'answer'].includes(message.type) && binding.role !== 'player') return this.reject(socket, 'role-forbidden', 'Message is not allowed for this role.')
      if (message.type === 'offer' && binding.role !== 'editor') return this.reject(socket, 'role-forbidden', 'Message is not allowed for this role.')
      if (message.type === 'session-ended') {
        await this.endSession(session, message.payload.reason, socket)
        socket.close(1000, 'session-ended')
        await this.persist()
        return
      }
      const peer = binding.role === 'editor' ? session.player : session.editor
      if (peer?.readyState !== 1) return this.send(socket, errorMessage('peer-unavailable', 'The other peer is not connected.'))
      this.send(peer, message)
    })
  }

  webSocketClose(socket, code, reason) {
    return this.exclusive(async () => {
      const binding = socket.deserializeAttachment()
      socket.serializeAttachment(null)
      const closeCode = [1004, 1005, 1006, 1015].includes(code) ? 1000 : code
      if (socket.readyState === 1 || socket.readyState === 2) socket.close(closeCode, reason)
      const session = this.sessions.get(binding?.sessionId)
      if (!session || session[binding.role] !== socket) return
      session[binding.role] = null
      if (binding.role === 'player') this.send(session.editor, scopedMessage(session.scope, 'session-ended', { reason: 'player-left' }))
      await this.persist()
    })
  }

  webSocketError(socket) {
    return this.webSocketClose(socket, 1011, 'socket-error')
  }

  alarm() {
    return this.exclusive(async () => {
      const now = Date.now()
      for (const socket of this.ctx.getWebSockets()) {
        const binding = socket.deserializeAttachment()
        if (binding?.authDeadline <= now) this.reject(socket, 'unauthorized', 'Authentication timed out.')
      }
      for (const session of [...this.sessions.values()]) {
        if (Date.parse(session.scope.expiresAt) <= now) {
          await this.endSession(session, 'expired')
        } else if (session.editor?.readyState === 1 && session.renewAt <= now) {
          try {
            const expiresAt = new Date(now + SESSION_TTL_MS).toISOString()
            await this.auth.renewLease({ ...session.scope, expiresAt })
            session.scope.expiresAt = expiresAt
            session.renewAt = now + RENEW_INTERVAL_MS
          } catch {
            await this.endSession(session, 'signaling-error')
          }
        }
      }
      await this.persist()
    })
  }
}

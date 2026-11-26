import { loadSignalingConfig } from '../signaling/config.js'
import { createSupabaseSignalingAuth } from '../signaling/supabaseAuth.js'
import { loadMediaConfig } from '../media/config.js'
import { createR2MediaStore } from '../media/r2.js'
import { handleMediaRequest } from './media.js'

export { SignalingHub } from './hub.js'

let services
let servicesEnv

export default {
  async fetch(request, env) {
    if (servicesEnv !== env) {
      const config = loadSignalingConfig(env)
      services = {
        auth: createSupabaseSignalingAuth(config),
        mediaStore: createR2MediaStore(loadMediaConfig(env)),
        allowedOrigins: config.allowedOrigins,
      }
      servicesEnv = env
    }
    const path = new URL(request.url).pathname
    if (path === '/health' && request.method === 'GET') {
      return Response.json({ status: 'ok', service: 'screenmesh-backend' }, { headers: { 'Cache-Control': 'no-store' } })
    }
    if (path === '/api/media' || path.startsWith('/api/media/')) return handleMediaRequest(request, services)
    if (request.headers.get('Upgrade')?.toLowerCase() === 'websocket') {
      if (!services.allowedOrigins.includes(request.headers.get('Origin'))) return new Response('Origin is not allowed.', { status: 403 })
      const id = env.SIGNALING_HUB.idFromName('screenmesh-signaling-v1')
      return env.SIGNALING_HUB.get(id).fetch(request)
    }
    return new Response('Upgrade Required', { status: 426, headers: { Upgrade: 'websocket' } })
  },
}

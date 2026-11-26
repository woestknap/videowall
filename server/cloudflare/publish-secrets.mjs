import { readFileSync } from 'node:fs'
import { parseEnv } from 'node:util'
import { spawn } from 'node:child_process'
import { resolve } from 'node:path'
import { loadMediaConfig } from '../media/config.js'

// Secret values travel through stdin directly to Wrangler, never through shell
// arguments, generated deployment files, or console output.
const settings = {
  ...parseEnv(readFileSync('.env', 'utf8')),
  ...parseEnv(readFileSync('.dev.vars', 'utf8')),
  R2_PUBLIC_BASE_URL: 'https://media.screenmesh.app',
}
loadMediaConfig(settings)
const names = ['SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY', 'R2_ACCOUNT_ID', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY', 'R2_BUCKET_NAME']
for (const name of names) {
  if (!settings[name]?.trim()) throw new Error(`${name} is required in .env or .dev.vars.`)
}
const child = spawn(process.execPath, [resolve('node_modules/wrangler/bin/wrangler.js'), 'secret', 'bulk'], {
  stdio: ['pipe', 'inherit', 'inherit'],
})
child.stdin.on('error', () => undefined)
child.stdin.end(JSON.stringify(Object.fromEntries(names.map(name => [name, settings[name]]))))
child.on('error', () => { console.error('Could not start Wrangler.'); process.exitCode = 1 })
child.on('exit', code => { process.exitCode = code ?? 1 })

import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'

test('delta player state folds heartbeat into authenticated state polling and returns compact unchanged responses', async () => {
  const sql = await readFile(new URL('../supabase/migrations/20261013110000_player_state_delta_polling.sql', import.meta.url), 'utf8')
  assert.match(sql, /create or replace function public\.get_player_state_delta\(/i)
  assert.match(sql, /last_seen_at = clock_timestamp\(\)/i)
  assert.match(sql, /known_state_revision is not null and known_state_revision = state_revision/i)
  assert.match(sql, /jsonb_build_object\('unchanged', true, 'state_revision', state_revision/i)
  assert.doesNotMatch(sql, /'last_seen_at', last_seen_at/i)
  assert.match(sql, /grant execute on function public\.get_player_state_delta\(uuid, uuid, text, integer, integer\) to anon, authenticated/i)
})

test('player prefers compact delta state and uses the legacy heartbeat only during rollout fallback', async () => {
  const player = await readFile(new URL('../src/player/Player.tsx', import.meta.url), 'utf8')
  assert.match(player, /client\.rpc\('get_player_state_delta'/)
  assert.match(player, /known_state_revision: playerStateRevisionRef\.current/)
  assert.match(player, /if \(data\?\.unchanged\)/)
  assert.match(player, /error\?\.code === 'PGRST202'/)
  assert.match(player, /if \(usingLegacyStateRpc && Date\.now\(\) - lastHeartbeatAt >= 4_000\)/)
})

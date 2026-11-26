import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { advanceDuePlayerTransitions } from '../src/lib/playerTransitions.ts'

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

test('unchanged polls still commit a manual activation so reloading cannot restore the old wall scene', async () => {
  const start = Date.parse('2026-11-26T10:00:00Z')
  const device = { id: 'pi', token: 'test-token' }
  let wallScene = 'old-scene'
  let manual = { generation: 'generation', status: 'ARMED', target_scene_id: 'new-scene', activation_at: new Date(start + 2000).toISOString() }
  let cachedManual = null
  let knownRevision = null
  let calls = 0
  const rpc = async (name, args) => {
    assert.equal(name, 'advance_manual_scene_if_due')
    assert.deepEqual(args, { requested_device_id: 'pi', requested_token: 'test-token', expected_generation: 'generation' })
    calls++
    wallScene = manual.target_scene_id
    manual = null
    return { data: { applied: true }, error: null }
  }
  const poll = async now => {
    const revision = JSON.stringify({ wallScene, manual })
    const unchanged = revision === knownRevision
    if (!unchanged) { knownRevision = revision; cachedManual = manual }
    await advanceDuePlayerTransitions(rpc, device, null, cachedManual, now)
    return unchanged
  }
  assert.equal(await poll(start), false)
  assert.equal(await poll(start + 400), true)
  assert.equal(calls, 0)
  assert.equal(await poll(start + 2000), true)
  assert.equal(calls, 1)
  assert.equal(wallScene, 'new-scene')
  assert.equal(await poll(start + 2400), false)
  assert.equal(await poll(start + 2800), true)
  assert.equal(calls, 1)
  assert.equal(manual, null)
})

test('playlist deadlines advance on unchanged state without adding idle or early RPCs', async () => {
  const now = Date.parse('2026-11-26T10:00:00Z')
  const due = new Date(now).toISOString()
  const later = new Date(now + 1000).toISOString()
  const device = { id: 'pi', token: 'test-token' }
  const runtime = { status: 'PLAYING', phase: 'DISPLAYING', generation: 'run', sequence: 2, next_transition_at: due }
  const advanced = { ...runtime, phase: 'PREPARING' }
  let calls = 0
  const rpc = async (name, args) => {
    calls++
    assert.equal(name, 'advance_playlist_if_due')
    assert.equal(args.expected_generation, 'run')
    assert.equal(args.expected_sequence, 2)
    return { data: advanced, error: null }
  }
  for (const state of [runtime, { ...runtime, phase: 'ARMED', activation_at: due }, { ...runtime, phase: 'PREPARING', transition_deadline_at: due }]) {
    assert.equal(await advanceDuePlayerTransitions(rpc, device, state, null, now), advanced)
  }
  assert.equal(calls, 3)
  for (const state of [null, { ...runtime, status: 'STOPPED' }, { ...runtime, status: 'PAUSED' }, { ...runtime, next_transition_at: later }, { ...runtime, phase: 'ARMED', activation_at: later }, { ...runtime, phase: 'PREPARING', transition_deadline_at: later }]) {
    assert.equal(await advanceDuePlayerTransitions(rpc, device, state, null, now), state)
  }
  assert.equal(calls, 3)
})

test('manual preparation is never activated automatically and failed commits can retry', async () => {
  const now = Date.parse('2026-11-26T10:00:00Z')
  const manual = { generation: 'manual', status: 'ARMED', activation_at: new Date(now).toISOString() }
  let calls = 0
  const rpc = async () => { calls++; return { data: null, error: { message: 'Temporary failure' } } }
  for (const state of [null, { ...manual, status: 'PREPARING' }, { ...manual, status: 'READY' }, { ...manual, activation_at: null }, { ...manual, activation_at: 'invalid' }]) {
    await advanceDuePlayerTransitions(rpc, { id: 'pi', token: 'test-token' }, null, state, now)
  }
  assert.equal(calls, 0)
  await advanceDuePlayerTransitions(rpc, { id: 'pi', token: 'test-token' }, null, manual, now)
  await advanceDuePlayerTransitions(rpc, { id: 'pi', token: 'test-token' }, null, manual, now + 400)
  assert.equal(calls, 2)
})

test('both changed and unchanged responses use the deadline advancement path', async () => {
  const player = await readFile(new URL('../src/player/Player.tsx', import.meta.url), 'utf8')
  assert.match(player, /if \(data\?\.unchanged\)\s*\{[\s\S]*?return advanceTransitions\(playlistRuntimeRef\.current, manualSceneRuntimeRef\.current\)/)
  assert.match(player, /const effectiveRuntime = await advanceTransitions\(runtime, manualRuntime\)/)
  assert.match(player, /performance\.now\(\) \+ serverEpochOffsetRef\.current/)
})

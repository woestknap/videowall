import type { ManualSceneRuntime, PlaylistRuntime } from '../types'

type TransitionRpc = (
  name: 'advance_playlist_if_due' | 'advance_manual_scene_if_due',
  args: Record<string, string | number>,
) => PromiseLike<{ data: unknown; error: unknown }>

function timestampIsDue(timestamp: string | null, serverNowMs: number) {
  return timestamp !== null && Date.parse(timestamp) <= serverNowMs
}

/** Unchanged scene data does not mean a shared activation deadline is unchanged in time. */
export async function advanceDuePlayerTransitions(
  rpc: TransitionRpc,
  device: { id: string; token: string },
  runtime: PlaylistRuntime | null,
  manualRuntime: ManualSceneRuntime | null,
  serverNowMs: number,
) {
  let effectiveRuntime = runtime
  const playlistDue = runtime && runtime.status !== 'STOPPED' && (
    runtime.phase === 'PREPARING' ? timestampIsDue(runtime.transition_deadline_at, serverNowMs)
      : runtime.phase === 'ARMED' ? timestampIsDue(runtime.activation_at, serverNowMs)
        : runtime.status === 'PLAYING' && timestampIsDue(runtime.next_transition_at, serverNowMs)
  )
  if (playlistDue) {
    const { data, error } = await rpc('advance_playlist_if_due', {
      requested_device_id: device.id, requested_token: device.token,
      expected_generation: runtime.generation, expected_sequence: runtime.sequence,
    })
    if (!error && data && typeof data === 'object') effectiveRuntime = data as PlaylistRuntime
  }
  if (manualRuntime?.status === 'ARMED' && timestampIsDue(manualRuntime.activation_at, serverNowMs)) {
    await rpc('advance_manual_scene_if_due', {
      requested_device_id: device.id, requested_token: device.token,
      expected_generation: manualRuntime.generation,
    })
  }
  return effectiveRuntime
}

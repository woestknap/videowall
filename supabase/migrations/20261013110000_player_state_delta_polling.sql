-- Keep the existing player RPC available for rollback while giving current
-- players a compact unchanged response. This removes repeated scene/layer JSON
-- from ordinary polling and folds the liveness heartbeat into the same request.
create or replace function public.get_player_state_delta(
  requested_device_id uuid,
  requested_token uuid,
  known_state_revision text default null,
  viewport_width integer default null,
  viewport_height integer default null
)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  device public.devices;
  current_scene public.scenes;
  target_scene public.scenes;
  loading_scene public.scenes;
  manual_target_scene public.scenes;
  wall_devices jsonb;
  virtual_geometry jsonb;
  scene_changed_at timestamptz;
  live_leases jsonb;
  runtime public.playlist_runtime;
  manual_runtime public.manual_scene_runtime;
  runtime_json jsonb;
  manual_runtime_json jsonb;
  state_payload jsonb;
  state_revision text;
begin
  select * into device from public.devices where id = requested_device_id and player_token = requested_token;
  if device.id is null then raise exception 'Unknown player'; end if;

  update public.devices set
    last_seen_at = clock_timestamp(),
    width = coalesce(viewport_width, width),
    height = coalesce(viewport_height, height)
  where id = device.id
  returning * into device;

  select coalesce(jsonb_agg(jsonb_build_object(
    'id', id, 'name', name, 'wall_id', wall_id, 'included_in_wall', included_in_wall,
    'layout_x', layout_x, 'layout_y', layout_y, 'layout_width', layout_width, 'layout_height', layout_height
  ) order by layout_y, layout_x), '[]'::jsonb)
  into wall_devices from public.devices where wall_id = device.wall_id;
  select public.current_virtual_wall_geometry(device.wall_id) into virtual_geometry;
  select s.* into current_scene from public.wall_state ws join public.scenes s on s.id = ws.active_scene_id where ws.wall_id = device.wall_id;
  select changed_at into scene_changed_at from public.wall_state where wall_id = device.wall_id;
  select * into runtime from public.playlist_runtime where wall_id = device.wall_id;
  if runtime.wall_id is not null then
    runtime_json := public.playlist_runtime_payload(runtime);
    if runtime.target_scene_id is not null then select * into target_scene from public.scenes where id = runtime.target_scene_id; end if;
    if runtime.loading_scene_id is not null then select * into loading_scene from public.scenes where id = runtime.loading_scene_id; end if;
  end if;
  select * into manual_runtime from public.manual_scene_runtime where wall_id = device.wall_id;
  if manual_runtime.wall_id is not null then
    manual_runtime_json := public.manual_scene_runtime_payload(manual_runtime);
    select * into manual_target_scene from public.scenes where id = manual_runtime.target_scene_id;
  end if;
  select coalesce(jsonb_agg(jsonb_build_object(
    'sessionId', session_id, 'liveSourceId', live_source_id, 'targetDeviceId', target_device_id,
    'expiresAt', expires_at, 'signalingUrl', signaling_url
  ) order by expires_at desc), '[]'::jsonb)
  into live_leases from public.live_session_leases
  where target_device_id = device.id and wall_id = device.wall_id and expires_at > now();

  state_payload := jsonb_build_object(
    'devices', wall_devices, 'virtual_wall_geometry', virtual_geometry,
    'scene_started_at', scene_changed_at, 'live_sessions', live_leases,
    'live_session', coalesce(live_leases -> 0, 'null'::jsonb),
    'playlist_runtime', runtime_json,
    'target_scene', case when target_scene.id is null then null else to_jsonb(target_scene) end,
    'loading_scene', case when loading_scene.id is null then null else to_jsonb(loading_scene) end,
    'manual_scene_runtime', manual_runtime_json,
    'manual_target_scene', case when manual_target_scene.id is null then null else to_jsonb(manual_target_scene) end,
    'scene', case when current_scene.id is null then null else to_jsonb(current_scene) end
  );
  state_revision := md5(state_payload::text);
  if known_state_revision is not null and known_state_revision = state_revision then
    return jsonb_build_object('unchanged', true, 'state_revision', state_revision, 'server_now', clock_timestamp());
  end if;
  return state_payload || jsonb_build_object('unchanged', false, 'state_revision', state_revision, 'server_now', clock_timestamp());
end;
$$;

revoke all on function public.get_player_state_delta(uuid, uuid, text, integer, integer) from public;
grant execute on function public.get_player_state_delta(uuid, uuid, text, integer, integer) to anon, authenticated;

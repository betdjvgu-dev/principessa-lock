-- Lock database only. Existing recovery rows represent same-phone recovery.
begin;
alter table public.device_recovery_requests
  add column if not exists target_hardware text check (target_hardware ~ '^[0-9a-f]{64}$'),
  add column if not exists previous_hardware text,
  add column if not exists replacement boolean generated always as (target_hardware is not null) stored;

create or replace function public.request_phone_recovery(p_hardware text,p_name text,p_username text,p_secret_hash text)
returns jsonb language plpgsql security definer set search_path=public,pg_temp as $$
declare d public.devices%rowtype; s public.subs%rowtype; r public.device_recovery_requests%rowtype;
begin
  if coalesce(p_hardware,'') !~ '^[0-9a-f]{64}$' or coalesce(p_secret_hash,'') !~ '^[0-9a-f]{64}$'
    or coalesce(trim(p_name),'')='' then raise exception 'recovery_invalid'; end if;
  select * into d from public.devices where hardware_id_hash=p_hardware;
  if found then
    select * into s from public.subs where id=d.sub_id;
    if d.access_revoked_at is not null or s.status is distinct from 'active'
      or (p_username is null and lower(trim(d.device_name)) is distinct from lower(trim(p_name)))
      then raise exception 'recovery_unavailable'; end if;
    return public.request_device_recovery(p_hardware,coalesce(p_username,s.username),p_secret_hash);
  end if;
  -- A name can nominate an account, never authorize a credential.
  select * into d from public.devices where lower(device_name)=lower(trim(p_name));
  if not found then raise exception 'recovery_unavailable'; end if;
  select * into s from public.subs where id=d.sub_id for update;
  select * into d from public.devices where id=d.id for update;
  if d.sub_id is distinct from s.id or d.access_revoked_at is not null or s.status is distinct from 'active'
    or lower(d.device_name) is distinct from lower(trim(p_name))
    or (p_username is not null and lower(s.username) is distinct from lower(p_username))
    then raise exception 'recovery_unavailable'; end if;
  if d.hardware_id_hash=p_hardware then
    return public.request_device_recovery(p_hardware,s.username,p_secret_hash);
  end if;
  if exists(select 1 from public.devices where device_secret_hash=p_secret_hash or hardware_id_hash=p_hardware)
    then raise exception 'recovery_unavailable'; end if;
  update public.device_recovery_requests set status='expired' where device_id=d.id and status='pending' and expires_at<=clock_timestamp();
  select * into r from public.device_recovery_requests where device_id=d.id and status='pending';
  if found then
    if r.target_hardware is distinct from p_hardware or r.candidate_secret_hash<>p_secret_hash then
      raise exception 'recovery_pending'; end if;
  else
    if exists(select 1 from public.device_recovery_requests where device_id=d.id and candidate_secret_hash=p_secret_hash and status='rejected')
      then raise exception 'recovery_rejected'; end if;
    insert into public.device_recovery_requests(device_id,sub_id,candidate_secret_hash,previous_secret_hash,previous_hardware,target_hardware)
      values(d.id,s.id,p_secret_hash,d.device_secret_hash,d.hardware_id_hash,p_hardware) returning * into r;
  end if;
  return jsonb_build_object('status','pending','reference',upper(left(r.id::text,8)));
end $$;

create or replace function public.decide_phone_recovery(p_id uuid,p_approve boolean,p_actor text,p_reference text)
returns void language plpgsql security definer set search_path=public,pg_temp as $$
declare r public.device_recovery_requests%rowtype; d public.devices%rowtype; s public.subs%rowtype;
begin
  select * into r from public.device_recovery_requests where id=p_id;
  if not found then raise exception 'recovery_unavailable'; end if;
  select * into s from public.subs where id=r.sub_id for update;
  select * into d from public.devices where id=r.device_id for update;
  select * into r from public.device_recovery_requests where id=p_id for update;
  if r.status<>'pending' or r.expires_at<=clock_timestamp() then raise exception 'recovery_not_pending'; end if;
  if d.access_revoked_at is not null or d.sub_id is distinct from r.sub_id or s.status is distinct from 'active'
    or d.device_secret_hash is distinct from r.previous_secret_hash then raise exception 'recovery_unavailable'; end if;
  if p_approve and r.replacement then
    if upper(trim(p_reference)) is distinct from upper(left(r.id::text,8)) then raise exception 'recovery_reference'; end if;
    if d.hardware_id_hash is distinct from r.previous_hardware or
      exists(select 1 from public.devices where hardware_id_hash=r.target_hardware) or
      exists(select 1 from public.access_transfers where source_sub_id=s.id and status in ('pending','issued') and expires_at>clock_timestamp())
      then raise exception 'recovery_conflict'; end if;
  end if;
  update public.device_recovery_requests set status=case when p_approve then 'approved' else 'rejected' end,
    decided_at=clock_timestamp(),decided_by=p_actor where id=p_id;
  if p_approve then
    update public.devices set device_secret_hash=r.candidate_secret_hash,device_secret_rotated_at=clock_timestamp(),
      device_secret_created_at=coalesce(device_secret_created_at,clock_timestamp()),
      hardware_id_hash=coalesce(r.target_hardware,hardware_id_hash),
      fcm_token=case when r.replacement then null else fcm_token end where id=d.id;
    if r.replacement then
      update public.devices set installed_apps='[]'::jsonb,device_manufacturer=null,device_model=null,
        android_release=null,android_sdk_int=null,last_latitude=null,last_longitude=null,
        last_location_at=null,last_location_accuracy_m=null where id=d.id;
    end if;
  end if;
exception when unique_violation then raise exception 'recovery_conflict';
end $$;
-- Older admin clients can still decide same-phone requests but cannot approve a replacement by accident.
create or replace function public.decide_device_recovery(p_id uuid,p_approve boolean,p_actor text)
returns void language sql security definer set search_path=public,pg_temp as $$
  select public.decide_phone_recovery(p_id,p_approve,p_actor,null)
$$;
revoke all on function public.request_phone_recovery(text,text,text,text),public.decide_phone_recovery(uuid,boolean,text,text) from public,anon,authenticated;
grant execute on function public.request_phone_recovery(text,text,text,text),public.decide_phone_recovery(uuid,boolean,text,text) to service_role;
commit;

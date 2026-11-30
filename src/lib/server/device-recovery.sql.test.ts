import { PGlite } from "@electric-sql/pglite";
import { readFileSync } from "node:fs";
import { beforeAll, afterAll, beforeEach, expect, it } from "vitest";
let db: PGlite;
const device = "20000000-0000-4000-8000-000000000001", sub = "10000000-0000-4000-8000-000000000001";
const hardware = "a".repeat(64), old = "b".repeat(64), candidate = "c".repeat(64);
async function request(secret = candidate, username = "owner") {
  return (await db.query<{ value: Record<string, string> }>("select request_device_recovery($1,$2,$3) as value", [hardware, username, secret])).rows[0].value;
}
async function id() { return (await db.query<{ id: string }>("select id from device_recovery_requests where status='pending'")).rows[0].id; }
async function decide(approve = true) { await db.query("select decide_device_recovery($1,$2,'admin:test')", [await id(), approve]); }
beforeAll(async () => {
  db = new PGlite();
  await db.exec(`create role anon; create role authenticated; create role service_role;
    create table subs(id uuid primary key,username text,status text);
    create table devices(id uuid primary key,sub_id uuid references subs(id),device_name text,
      hardware_id_hash text unique,device_secret_hash text unique,device_secret_created_at timestamptz,device_secret_rotated_at timestamptz,fcm_token text,
      installed_apps jsonb,device_manufacturer text,device_model text,android_release text,android_sdk_int integer,
      last_latitude double precision,last_longitude double precision,last_location_at timestamptz,last_location_accuracy_m double precision);
    create table sessions(id uuid primary key default gen_random_uuid(),device_id uuid references devices(id),status text,starts_at timestamptz);
    create table private_messages(sub_id uuid references subs(id),message text);`);
  await db.exec(readFileSync("supabase/phase-access-transfers-20260928.sql", "utf8"));
  await db.exec(readFileSync("supabase/phase-device-recovery-20261007.sql", "utf8"));
  await db.exec(readFileSync("supabase/phase-replacement-phone-recovery-20261130.sql", "utf8"));
  await db.exec(readFileSync("supabase/phase-replacement-phone-recovery-20261130.sql", "utf8"));
}, 60000);
afterAll(async () => { await db?.close(); });
beforeEach(async () => {
  await db.exec("truncate subs,devices,sessions,private_messages,device_recovery_requests cascade");
  await db.query("insert into subs values($1,'owner','active')", [sub]);
  await db.query("insert into devices(id,sub_id,device_name,hardware_id_hash,device_secret_hash) values($1,$2,'Phone',$3,$4)", [device, sub, hardware, old]);
});
it("requires admin approval, preserves account/session/history and invalidates old credential", async () => {
  await db.query("insert into sessions(device_id,status,starts_at) values($1,'active',now())", [device]);
  await db.query("insert into private_messages values($1,'private')", [sub]);
  expect(await request()).toEqual({ status: "pending" });
  expect(await request()).toEqual({ status: "pending" });
  expect((await db.query("select device_secret_hash from devices")).rows[0]).toEqual({ device_secret_hash: old });
  await decide();
  const result = await request();
  expect(result.status).toBe("approved"); expect(result.deviceId).toBe(device); expect(result.sessionId).toBeTruthy();
  expect((await db.query("select device_secret_hash from devices")).rows[0]).toEqual({ device_secret_hash: candidate });
  expect((await db.query("select status from subs")).rows[0]).toEqual({ status: "active" });
  expect((await db.query("select * from private_messages")).rows).toHaveLength(1);
  expect(await request()).toEqual(result);
});
it("wrong username and another pending candidate cannot recover access", async () => {
  await expect(request(candidate, "other")).rejects.toThrow("recovery_unavailable");
  await request(); await expect(request("d".repeat(64))).rejects.toThrow("recovery_pending");
});
it.each(["revoked", "completed", "expired"])("does not restore a %s session ended after approval", async status => {
  await db.query("insert into sessions(device_id,status,starts_at) values($1,'active',now())", [device]);
  await request(); await decide();
  await db.query("update sessions set status=$1 where device_id=$2", [status, device]);
  expect(await request()).toMatchObject({ status: "approved", deviceId: device, sessionId: null });
  expect((await db.query("select status from sessions")).rows).toEqual([{ status }]);
});
it("approval retry without any session restores identity without creating a session", async () => {
  await request(); await decide();
  const first = await request();
  expect(first).toMatchObject({ status: "approved", sessionId: null });
  expect(await request()).toEqual(first);
  expect((await db.query("select id from sessions")).rows).toHaveLength(0);
});
it("a late pickup after the account is archived does not return an approved identity", async () => {
  await request(); await decide();
  await db.query("update subs set status='archived' where id=$1", [sub]);
  await expect(request()).rejects.toThrow("recovery_unavailable");
});
it("retries with the rejected candidate neither reopen the request nor change the device", async () => {
  await request(); await decide(false);
  for (let n = 0; n < 2; n++) await expect(request()).rejects.toThrow("recovery_rejected");
  expect((await db.query("select status from device_recovery_requests")).rows).toEqual([{ status: "rejected" }]);
  expect((await db.query("select device_secret_hash from devices")).rows).toEqual([{ device_secret_hash: old }]);
});
it("rejected and expired requests cannot rotate credentials", async () => {
  await request(); await decide(false); await expect(request()).rejects.toThrow("recovery_rejected");
  await request("e".repeat(64));
  await db.exec("update device_recovery_requests set expires_at=now()-interval '1 second' where status='pending'");
  await expect(decide()).rejects.toThrow("recovery_not_pending");
  expect((await db.query("select device_secret_hash from devices")).rows[0]).toEqual({ device_secret_hash: old });
});
it("revocation or credential rotation after requesting invalidates approval", async () => {
  await request(); await db.query("update devices set device_secret_hash=$1", ["f".repeat(64)]);
  await expect(decide()).rejects.toThrow("recovery_unavailable");
});
it("admin recovery works for transferred-to devices without disabling transfer protection", async () => {
  await db.exec("update devices set transfer_protected=true");
  await request(); await decide(); expect((await request()).status).toBe("approved");
  expect((await db.query("select transfer_protected from devices")).rows[0]).toEqual({ transfer_protected: true });
  await expect(db.query("update devices set device_secret_hash=$1", ["e".repeat(64)])).rejects.toThrow("transfer_credential_required");
});
it("revoked devices and archived accounts cannot request recovery", async () => {
  await db.exec("update devices set access_revoked_at=now(),device_secret_hash=null");
  await expect(request()).rejects.toThrow("recovery_unavailable");
});
it("database clients cannot invoke recovery functions or read candidate hashes", async () => {
  await db.exec("set role anon");
  await expect(request()).rejects.toThrow("permission denied");
  await expect(replacement()).rejects.toThrow("permission denied");
  await expect(db.query("select * from device_recovery_requests")).rejects.toThrow("permission denied");
  await db.exec("reset role");
});
const newPhone = "9".repeat(64);
async function replacement(hw = newPhone, name = "phone", secret = candidate) {
  return (await db.query<{v: Record<string,string>}>("select request_phone_recovery($1,$2,null,$3) v", [hw,name,secret])).rows[0].v;
}
async function approveReplacement(ref: string) {
  return db.query("select decide_phone_recovery($1,true,'admin:test',$2)", [await id(),ref]);
}
it("moves only the approved candidate, preserving the same account/session without keeping the old push token", async () => {
  await db.exec(`update devices set fcm_token='old-token',transfer_protected=true,last_location_at=now(),installed_apps='["old-app"]'`);
  const sid = (await db.query<{id:string}>("insert into sessions(device_id,status,starts_at) values($1,'paused',now()) returning id",[device])).rows[0].id;
  const pending = await replacement();
  expect(pending).toEqual({status:"pending",reference:expect.stringMatching(/^[A-F0-9]{8}$/)});
  expect(await replacement()).toEqual(pending);
  await expect(replacement("8".repeat(64))).rejects.toThrow("recovery_pending");
  await expect(decide()).rejects.toThrow("recovery_reference");
  await expect(approveReplacement("invalid")).rejects.toThrow("recovery_reference");
  expect((await db.query("select hardware_id_hash,device_secret_hash,fcm_token from devices")).rows)
    .toEqual([{hardware_id_hash:hardware,device_secret_hash:old,fcm_token:"old-token"}]);
  await approveReplacement(pending.reference);
  const result = await replacement();
  expect(result).toMatchObject({status:"approved",deviceId:device,username:"owner",sessionId:sid});
  expect(await replacement()).toEqual(result);
  expect((await db.query("select installed_apps,last_location_at from devices")).rows).toEqual([{installed_apps:[],last_location_at:null}]);
  expect((await db.query("select hardware_id_hash,device_secret_hash,fcm_token from devices")).rows)
    .toEqual([{hardware_id_hash:newPhone,device_secret_hash:candidate,fcm_token:null}]);
  await expect(request()).rejects.toThrow("recovery_unavailable");
});
it("checks the registered name, expiry and current target ownership", async () => {
  await expect(replacement(newPhone,"different")).rejects.toThrow("recovery_unavailable");
  const { reference } = await replacement();
  await db.query("insert into devices(id,sub_id,device_name,hardware_id_hash) values(gen_random_uuid(),$1,'other',$2)",[sub,newPhone]);
  await expect(approveReplacement(reference)).rejects.toThrow("recovery_conflict");
  await expect(replacement()).rejects.toThrow("recovery_unavailable");
  await db.exec("update device_recovery_requests set expires_at=now()-interval '1 second'");
  await expect(approveReplacement(reference)).rejects.toThrow("recovery_not_pending");
});
it("rejecting a replacement leaves the original binding untouched", async () => {
  await replacement(); await decide(false);
  await expect(replacement()).rejects.toThrow("recovery_rejected");
  expect((await db.query("select hardware_id_hash,device_secret_hash from devices")).rows)
    .toEqual([{hardware_id_hash:hardware,device_secret_hash:old}]);
});

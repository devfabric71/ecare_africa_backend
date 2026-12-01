import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { mkdir, readFile, readdir, rename, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { prisma } from "../database/prisma";
import { env } from "../configs/env";
import { AppError } from "../middleware/errorHandler";

const serverBase = () => (process.env.FK_DEVICE_SERVER_URL || "http://127.0.0.1:8005").replace(/\/$/, "");
const tokenSettingKey = "FK_DEVICE_SERVER_TOKEN_ENC";
const requestTimeoutMs = Number(process.env.FK_DEVICE_SERVER_TIMEOUT_MS || 8000);

function tokenEncryptionKey() {
  return createHash("sha256").update(`ecareafrica:fk-device-server-token:v1:${env.PLATFORM_JWT_SECRET}`).digest();
}

function encryptServerToken(token: string) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", tokenEncryptionKey(), iv);
  const ciphertext = Buffer.concat([cipher.update(token, "utf8"), cipher.final()]);
  return `v1:${iv.toString("base64")}:${cipher.getAuthTag().toString("base64")}:${ciphertext.toString("base64")}`;
}

function decryptServerToken(value: string) {
  const [version, ivText, tagText, ciphertextText] = value.split(":");
  if (version !== "v1" || !ivText || !tagText || !ciphertextText) {
    throw new AppError("internal_error", "Stored FK Device-Server credential cannot be read", 500);
  }
  try {
    const decipher = createDecipheriv("aes-256-gcm", tokenEncryptionKey(), Buffer.from(ivText, "base64"));
    decipher.setAuthTag(Buffer.from(tagText, "base64"));
    return Buffer.concat([decipher.update(Buffer.from(ciphertextText, "base64")), decipher.final()]).toString("utf8");
  } catch {
    throw new AppError("internal_error", "Stored FK Device-Server credential cannot be decrypted; re-enter it in Super Admin", 500);
  }
}

async function findStoredServerToken() {
  return prisma.system_settings.findFirst({ where: { school_id: null, key_name: tokenSettingKey } });
}

async function resolveServerToken() {
  const setting = await findStoredServerToken();
  if (setting?.value) return decryptServerToken(setting.value);
  return process.env.FK_DEVICE_SERVER_TOKEN?.trim() || undefined;
}

export async function getServerCredentialStatus() {
  const setting = await findStoredServerToken();
  if (setting?.value) return { configured: true, source: "superadmin" as const };
  if (process.env.FK_DEVICE_SERVER_TOKEN?.trim()) return { configured: true, source: "environment" as const };
  return { configured: false, source: "none" as const };
}

export async function setServerToken(tokenInput: string, updatedBy: string) {
  const token = tokenInput.trim();
  if (token.length > 2048) throw new AppError("bad_request", "FK Device-Server token is too long", 400);
  if (!/^\d+$/.test(updatedBy)) throw new AppError("unauthorized", "Invalid platform user context", 401);
  const existing = await findStoredServerToken();
  if (!token) {
    if (existing) await prisma.system_settings.delete({ where: { id: existing.id } });
    return getServerCredentialStatus();
  }
  const encrypted = encryptServerToken(token);
  if (existing) {
    await prisma.system_settings.update({
      where: { id: existing.id },
      data: { value: encrypted, updated_by: BigInt(updatedBy), updated_at: new Date() },
    });
  } else {
    await prisma.system_settings.create({
      data: {
        school_id: null,
        key_name: tokenSettingKey,
        value: encrypted,
        type: "string",
        updated_by: BigInt(updatedBy),
      },
    });
  }
  return getServerCredentialStatus();
}

type WanDevice = {
  deviceId: string;
  name?: string;
  deviceTime?: string;
  info?: Record<string, unknown> | null;
  remoteAddress?: string;
  lastSeen?: string;
  online?: boolean;
};

// The web UI polls status every two seconds. Cache the device server list briefly
// and share concurrent requests so multiple pages do not fan out to the WAN server.
let liveDeviceSnapshot: { fetchedAt: number; devices: WanDevice[] } | null = null;
let liveDeviceSnapshotRequest: Promise<WanDevice[]> | null = null;
const LIVE_DEVICE_SNAPSHOT_TTL_MS = 1200;

async function getLiveDeviceSnapshot(): Promise<WanDevice[]> {
  if (liveDeviceSnapshot && Date.now() - liveDeviceSnapshot.fetchedAt < LIVE_DEVICE_SNAPSHOT_TTL_MS) {
    return liveDeviceSnapshot.devices;
  }
  if (liveDeviceSnapshotRequest) return liveDeviceSnapshotRequest;
  liveDeviceSnapshotRequest = serverRequest<WanDevice[]>("/api/devices").then(devices => {
    if (!Array.isArray(devices)) throw new AppError("bad_gateway", "FK WAN Device-Server returned an invalid device list", 502);
    liveDeviceSnapshot = { fetchedAt: Date.now(), devices };
    return devices;
  }).finally(() => { liveDeviceSnapshotRequest = null; });
  return liveDeviceSnapshotRequest;
}
type DeviceServerSummary = {
  userCount?: number;
  biometricTemplateCount?: number;
  capacity?: number | null;
  capacitySource?: string | null;
};

function capacityFromInfo(info: Record<string, unknown> | undefined) {
  const candidate = info?.user_capacity ?? info?.max_users ?? info?.max_user_count ?? info?.user_limit;
  const capacity = Number(candidate);
  return Number.isInteger(capacity) && capacity > 0 ? capacity : null;
}

async function deviceServerSummary(deviceUid: string): Promise<DeviceServerSummary | null> {
  try {
    return await serverRequest<DeviceServerSummary>(`/api/devices/${encodeURIComponent(deviceUid)}/summary`);
  } catch {
    // Older Device-Server builds do not have this optional inventory endpoint.
    return null;
  }
}

async function serverRequest<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  const serverToken = await resolveServerToken();
  if (serverToken) headers.set("Authorization", `Bearer ${serverToken}`);
  try {
    const response = await fetch(`${serverBase()}${path}`, {
      ...init,
      headers,
      signal: AbortSignal.timeout(requestTimeoutMs),
    });
    const text = await response.text();
    let payload: any;
    try { payload = text ? JSON.parse(text) : null; } catch { payload = { error: text }; }
    if (!response.ok) {
      throw new AppError("service_unavailable", `FK WAN server returned HTTP ${response.status}`, 502);
    }
    return payload as T;
  } catch (error) {
    if (error instanceof AppError) throw error;
    throw new AppError("service_unavailable", "FK WAN Device-Server is unreachable", 503);
  }
}

function safeDate(value?: string): Date | null {
  if (!value) return null;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

function deviceIdOk(id: string) {
  return /^[A-Za-z0-9_-]{1,100}$/.test(id);
}

export async function syncDiscoveredDevices() {
  const devices = await serverRequest<WanDevice[]>("/api/devices");
  if (!Array.isArray(devices)) throw new AppError("bad_gateway", "FK WAN Device-Server returned an invalid device list", 502);

  for (const device of devices) {
    const id = String(device?.deviceId || "");
    if (!deviceIdOk(id)) continue;
    const deviceName = String(device.name || "FK device").trim().slice(0, 100) || "FK device";
    const info = device.info && typeof device.info === "object" ? device.info : undefined;
    const firmware = typeof info?.firmware === "string" ? info.firmware.slice(0, 100) : null;
    const summary = await deviceServerSummary(id);
    const reportedCapacity = summary?.capacity ?? capacityFromInfo(info);
    const existing = await prisma.fk_wan_devices.findUnique({ where: { device_uid: id }, select: { device_capacity: true, capacity_source: true } });
    const capacity = reportedCapacity ?? existing?.device_capacity ?? null;
    const capacitySource = reportedCapacity !== null ? "device" : existing?.capacity_source ?? "unavailable";
    await prisma.fk_wan_devices.upsert({
      where: { device_uid: id },
      create: {
        device_uid: id,
        device_name: deviceName,
        assigned_name: deviceName,
        remote_address: String(device.remoteAddress || "").slice(0, 100) || null,
        firmware_version: firmware,
        device_time: String(device.deviceTime || "").slice(0, 40) || null,
        device_info: info as any,
        is_online: Boolean(device.online),
        device_users_count: Math.max(0, Number(summary?.userCount ?? 0)),
        biometric_templates_count: Math.max(0, Number(summary?.biometricTemplateCount ?? 0)),
        device_capacity: capacity,
        capacity_source: capacitySource,
        last_seen_at: safeDate(device.lastSeen),
      },
      update: {
        device_name: deviceName,
        remote_address: String(device.remoteAddress || "").slice(0, 100) || null,
        firmware_version: firmware,
        device_time: String(device.deviceTime || "").slice(0, 40) || null,
        device_info: info as any,
        is_online: Boolean(device.online),
        ...(summary ? {
          device_users_count: Math.max(0, Number(summary.userCount ?? 0)),
          biometric_templates_count: Math.max(0, Number(summary.biometricTemplateCount ?? 0)),
        } : {}),
        ...(reportedCapacity !== null ? { device_capacity: reportedCapacity, capacity_source: "device" } : {}),
        last_seen_at: safeDate(device.lastSeen),
      },
    });
  }

  const records = await prisma.fk_wan_devices.findMany({
    orderBy: [{ is_online: "desc" }, { last_seen_at: "desc" }, { device_name: "asc" }],
    include: { school: { select: { id: true, name: true } } },
  });
  for (const device of records) {
    if (device.school_id === null) continue;
    await prisma.devices.updateMany({
      where: { device_uid: device.device_uid },
      data: {
        is_connected: device.is_online,
        last_seen_at: device.last_seen_at,
        last_connection_at: device.is_online ? device.last_seen_at : undefined,
        last_sync_status: device.is_online ? "online" : "offline",
        last_status_message: device.is_online ? "FK terminal connected directly by WAN" : "FK terminal has not polled recently",
        device_users_count: device.device_users_count,
      },
    });
  }
  return records;
}

/** Read fresh online/last-seen values without running inventory summary calls or
 * database upserts. Used by the two-second UI status poll. */
export async function listDiscoveredDeviceStatuses() {
  const [liveDevices, records] = await Promise.all([
    getLiveDeviceSnapshot(),
    prisma.fk_wan_devices.findMany({
      orderBy: [{ is_online: "desc" }, { last_seen_at: "desc" }, { device_name: "asc" }],
      include: { school: { select: { id: true, name: true } } },
    }),
  ]);
  const liveById = new Map(liveDevices.map(device => [String(device.deviceId), device]));
  return records.map(record => {
    const live = liveById.get(record.device_uid);
    return {
      ...record,
      is_online: Boolean(live?.online),
      last_seen_at: safeDate(live?.lastSeen) ?? record.last_seen_at,
      remote_address: live?.remoteAddress ?? record.remote_address,
    };
  }).sort((a, b) => Number(b.is_online) - Number(a.is_online)
    || String(b.last_seen_at || "").localeCompare(String(a.last_seen_at || ""))
    || a.device_name.localeCompare(b.device_name));
}
export async function listDiscoveredDevices() {
  await syncDiscoveredDevices();
  return prisma.fk_wan_devices.findMany({
    orderBy: [{ is_online: "desc" }, { last_seen_at: "desc" }, { device_name: "asc" }],
    include: { school: { select: { id: true, name: true } } },
  });
}

export async function assignDeviceToSchool(input: {
  deviceUid: string;
  schoolId: string;
  assignedName: string;
  assignedBy: string;
}) {
  if (!deviceIdOk(input.deviceUid)) throw new AppError("bad_request", "Invalid FK device ID", 400);
  if (!/^\d+$/.test(input.schoolId)) throw new AppError("bad_request", "Select a valid school", 400);
  const name = input.assignedName.trim();
  if (!name || name.length > 100) throw new AppError("bad_request", "Device label must be 1 to 100 characters", 400);
  if (!/^\d+$/.test(input.assignedBy)) throw new AppError("unauthorized", "Invalid platform user context", 401);

  const [current, school] = await Promise.all([
    prisma.fk_wan_devices.findUnique({ where: { device_uid: input.deviceUid } }),
    prisma.schools.findFirst({ where: { id: BigInt(input.schoolId), deleted_at: null }, select: { id: true, name: true } }),
  ]);
  if (!current) throw new AppError("not_found", "Device has not been discovered by the WAN server yet", 404);
  if (!school) throw new AppError("not_found", "School not found", 404);

  const firmware = current.firmware_version?.slice(0, 20) || null;
  const externalUrl = `${serverBase()}/fk`;
  const result = await prisma.$transaction(async (tx) => {
    const appDevice = await tx.devices.upsert({
      where: { device_uid: input.deviceUid },
      create: {
        school_id: school.id,
        device_uid: input.deviceUid,
        name,
        type: "kiosk",
        mode: "gate",
        is_active: true,
        is_connected: current.is_online,
        last_seen_at: current.last_seen_at,
        last_connection_at: current.last_seen_at,
        last_sync_status: current.is_online ? "online" : "offline",
        firmware_version: firmware,
        device_serial: input.deviceUid,
        api_url: externalUrl,

      },
      update: {
        school_id: school.id,
        name,
        is_active: true,
        is_connected: current.is_online,
        last_seen_at: current.last_seen_at,
        last_sync_status: current.is_online ? "online" : "offline",
        firmware_version: firmware,
        api_url: externalUrl,

        updated_at: new Date(),
      },
      select: { id: true },
    });

    const registry = await tx.fk_wan_devices.update({
      where: { device_uid: input.deviceUid },
      data: {
        school_id: school.id,
        assigned_name: name,
        assigned_by_platform_user_id: BigInt(input.assignedBy),
        updated_at: new Date(),
      },
      include: { school: { select: { id: true, name: true } } },
    });
    if (current.school_id !== school.id) {
      await tx.device_admin_operations.create({ data: {
        device_uid: input.deviceUid,
        operation: current.school_id === null ? "assign_device" : "reassign_device",
        from_school_id: current.school_id,
        to_school_id: school.id,
        platform_user_id: BigInt(input.assignedBy),
        details: { assigned_name: name, previous_assigned_name: current.assigned_name },
      } });
    }
    return { ...registry, app_device_id: appDevice.id.toString() };
  });
  return result;
}

export async function getDeviceAdminHistory(deviceUid: string, from?: Date, to?: Date) {
  if (!deviceIdOk(deviceUid)) throw new AppError("bad_request", "Invalid FK device ID", 400);
  const device = await prisma.fk_wan_devices.findUnique({ where: { device_uid: deviceUid }, select: { id: true } });
  if (!device) throw new AppError("not_found", "FK device not found", 404);
  const dateRange = from || to ? { ...(from ? { gte: from } : {}), ...(to ? { lte: to } : {}) } : undefined;
  const [operations, backups, attendance] = await Promise.all([
    prisma.device_admin_operations.findMany({ where: { device_uid: deviceUid, ...(dateRange ? { created_at: dateRange } : {}) }, orderBy: { created_at: "desc" }, take: 1000 }),
    listDeviceBackupSnapshots(deviceUid),
    prisma.attendance_logs.findMany({
      where: {
        OR: [
          { device_id: deviceUid },
          { raw_data: { path: ["device_uid"], equals: deviceUid } },
          { device_id: device.id.toString() },
        ],
        ...(dateRange ? { timestamp: dateRange } : {}),
      },
      orderBy: { timestamp: "desc" }, take: 10000,
      select: { id: true, school_id: true, student_id: true, student_device_id: true, student_name: true, device_id: true, timestamp: true, status: true, attendance_period: true, raw_data: true },
    }),
  ]);
  return {
    operations: operations.map(row => ({ ...row, id: row.id.toString(), platform_user_id: row.platform_user_id?.toString() ?? null, from_school_id: row.from_school_id?.toString() ?? null, to_school_id: row.to_school_id?.toString() ?? null })),
    backups,
    attendance: attendance.map(row => ({ ...row, id: row.id.toString(), school_id: row.school_id.toString(), timestamp: row.timestamp.toISOString() })),
  };
}

export async function renameDiscoveredDevice(deviceUid: string, assignedName: string, assignedBy: string) {
  if (!deviceIdOk(deviceUid)) throw new AppError("bad_request", "Invalid FK device ID", 400);
  const name = assignedName.trim();
  if (!name || name.length > 100) throw new AppError("bad_request", "Device name must be 1 to 100 characters", 400);
  if (!/^\d+$/.test(assignedBy)) throw new AppError("unauthorized", "Invalid platform user context", 401);

  const current = await prisma.fk_wan_devices.findUnique({ where: { device_uid: deviceUid } });
  if (!current) throw new AppError("not_found", "Device has not been discovered by the WAN server yet", 404);

  const registry = await prisma.fk_wan_devices.update({
    where: { device_uid: deviceUid },
    data: {
      assigned_name: name,
      assigned_by_platform_user_id: BigInt(assignedBy),
      updated_at: new Date(),
    },
    include: { school: { select: { id: true, name: true } } },
  });

  // Keep the school's device-facing label in sync when this terminal has
  // already been assigned. Unassigned discoveries remain only in the registry.
  if (current.school_id !== null) {
    await prisma.devices.updateMany({ where: { device_uid: deviceUid }, data: { name, updated_at: new Date() } });
  }
  return registry;
}

export async function setDeviceCapacity(deviceUid: string, capacityInput: number | null) {
  if (!deviceIdOk(deviceUid)) throw new AppError("bad_request", "Invalid FK device ID", 400);
  if (capacityInput !== null && (!Number.isInteger(capacityInput) || capacityInput < 1 || capacityInput > 1_000_000)) {
    throw new AppError("bad_request", "Device capacity must be a positive whole number", 400);
  }
  const current = await prisma.fk_wan_devices.findUnique({ where: { device_uid: deviceUid }, select: { device_info: true } });
  if (!current) throw new AppError("not_found", "Device has not been discovered by the WAN server yet", 404);
  const info = current.device_info && typeof current.device_info === "object" ? current.device_info as Record<string, unknown> : undefined;
  const reported = capacityFromInfo(info);
  return prisma.fk_wan_devices.update({
    where: { device_uid: deviceUid },
    data: {
      device_capacity: capacityInput ?? reported,
      capacity_source: capacityInput !== null ? "manual" : reported !== null ? "device" : "unavailable",
      updated_at: new Date(),
    },
    include: { school: { select: { id: true, name: true } } },
  });
}

export async function queueFullUserPull(deviceUid: string) {
  if (!deviceIdOk(deviceUid)) throw new AppError("bad_request", "Invalid FK device ID", 400);
  return serverRequest<{ commandIds?: string[]; status?: string; message?: string }>(
    `/api/devices/${encodeURIComponent(deviceUid)}/users`, { method: "POST" }
  );
}

export async function getDeviceUsers(deviceUid: string) {
  if (!deviceIdOk(deviceUid)) throw new AppError("bad_request", "Invalid FK device ID", 400);
  return serverRequest<Array<{
    userId: string;
    name?: string;
    biometricMethods?: string[];
    lastPulledAt?: string;
  }>>(`/api/devices/${encodeURIComponent(deviceUid)}/users`);
}

export async function queueFullAttendancePull(deviceUid: string) {
  if (!deviceIdOk(deviceUid)) throw new AppError("bad_request", "Invalid FK device ID", 400);
  return serverRequest<{ commandId?: string; status?: string; message?: string }>(
    `/api/devices/${encodeURIComponent(deviceUid)}/attendance/pull`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    }
  );
}

export async function hasPendingDeviceCommand(deviceUid: string, cmdCode: string) {
  if (!deviceIdOk(deviceUid)) throw new AppError("bad_request", "Invalid FK device ID", 400);
  const commands = await serverRequest<Array<{ deviceId?: string; cmdCode?: string; status?: string }>>(
    "/api/commands?limit=500"
  );
  return Array.isArray(commands) && commands.some(command =>
    command.deviceId === deviceUid && command.cmdCode === cmdCode && ["WAIT", "RUN"].includes(String(command.status))
  );
}

function biometricBackupKey() {
  return createHash("sha256").update(`ecareafrica:fk-biometric-backup:v1:${env.PLATFORM_JWT_SECRET}`).digest();
}

function encryptedBackup(plaintext: Buffer) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", biometricBackupKey(), iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return Buffer.from(JSON.stringify({
    version: 1,
    algorithm: "aes-256-gcm",
    iv: iv.toString("base64"),
    tag: cipher.getAuthTag().toString("base64"),
    ciphertext: ciphertext.toString("base64"),
  }));
}

function decryptBackup(encrypted: Buffer) {
  const envelope = JSON.parse(encrypted.toString("utf8")) as { version: number; algorithm: string; iv: string; tag: string; ciphertext: string };
  if (envelope.version !== 1 || envelope.algorithm !== "aes-256-gcm") throw new AppError("conflict", "Unsupported backup format", 409);
  const decipher = createDecipheriv("aes-256-gcm", biometricBackupKey(), Buffer.from(envelope.iv, "base64"));
  decipher.setAuthTag(Buffer.from(envelope.tag, "base64"));
  return JSON.parse(Buffer.concat([decipher.update(Buffer.from(envelope.ciphertext, "base64")), decipher.final()]).toString("utf8")) as {
    version: number; deviceUid: string; schoolId: string; schoolName: string; savedAt: string;
    users: Array<Record<string, unknown>>; biometrics: Array<Record<string, unknown>>;
  };
}

function safeFolderName(value: string) {
  return value.normalize("NFKD").replace(/[^A-Za-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60) || "school";
}

export async function saveDeviceBiometricBackup(deviceUid: string, requiredUserIds: string[] = []) {
  if (!deviceIdOk(deviceUid)) throw new AppError("bad_request", "Invalid FK device ID", 400);
  const device = await prisma.fk_wan_devices.findUnique({
    where: { device_uid: deviceUid }, include: { school: { select: { id: true, name: true } } },
  });
  if (!device?.school_id || !device.school) throw new AppError("conflict", "Device is not assigned to a school", 409);
  const snapshot = await serverRequest<{
    users?: Array<Record<string, unknown>>;
    biometrics?: Array<Record<string, unknown>>;
  }>(`/api/devices/${encodeURIComponent(deviceUid)}/backup`);
  const users = Array.isArray(snapshot.users) ? snapshot.users : [];
  const biometrics = (Array.isArray(snapshot.biometrics) ? snapshot.biometrics : []).filter((item) => {
    const encoded = String(item.templateBase64 ?? "");
    return item.deviceId === deviceUid && encoded.length > 0 && /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(encoded);
  });
  const requiredWithTemplates = users
    .filter(user => requiredUserIds.includes(String(user.userId)) && Array.isArray(user.biometricMethods) && user.biometricMethods.length > 0)
    .map(user => String(user.userId));
  const backedUpUserIds = new Set(biometrics.map(item => String(item.userId)));
  const missingTemplateUsers = requiredWithTemplates.filter(userId => !backedUpUserIds.has(userId));
  if (missingTemplateUsers.length) {
    throw new AppError("conflict", `Refusing device deletion: biometric backup is incomplete for ${missingTemplateUsers.length} selected user(s)`, 409);
  }
  if (!users.length) return { saved: false, available: false, users: 0, biometrics: 0, reason: "The FK Device-Server returned no user snapshot to back up" };

  const savedAt = new Date();
  const payload = Buffer.from(JSON.stringify({
    version: 1,
    deviceUid,
    deviceName: device.assigned_name,
    schoolId: device.school_id.toString(),
    schoolName: device.school.name,
    savedAt: savedAt.toISOString(),
    users,
    biometrics,
  }));
  const contentHash = createHash("sha256").update(payload).digest("hex");
  const root = resolve(process.env.FK_BIOMETRIC_BACKUP_DIR || (process.env.NODE_ENV === "production"
    ? "/var/lib/ecareafrica/device-biometric-backups"
    : join(process.cwd(), "data", "device-biometric-backups")));
  const directory = join(root, `school-${device.school_id}-${safeFolderName(device.school.name)}`, safeFolderName(deviceUid));
  const dataPath = join(directory, "latest.json.enc");
  const hashPath = join(directory, "latest.sha256");
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const oldHash = await readFile(hashPath, "utf8").catch(() => "");
  const existingBackup = await readFile(dataPath).catch(() => null);
  const changed = oldHash.trim() !== contentHash || !existingBackup;
  if (changed) {
    const tempPath = `${dataPath}.${randomBytes(6).toString("hex")}.tmp`;
    const encrypted = encryptedBackup(payload);
    // Keep immutable snapshots alongside the latest copy so later device
    // removals/resets cannot replace the only copy of an earlier enrollment.
    const historyPath = join(directory, `${savedAt.toISOString().replace(/[:.]/g, "-")}.json.enc`);
    await writeFile(historyPath, encrypted, { mode: 0o600 });
    await writeFile(tempPath, encrypted, { mode: 0o600 });
    await rename(tempPath, dataPath);
    await writeFile(hashPath, `${contentHash}\n`, { mode: 0o600 });
  }
  await prisma.fk_wan_devices.update({ where: { device_uid: deviceUid }, data: {
    biometric_templates_count: biometrics.length,
    device_users_count: users.length,
    last_biometric_backup_at: savedAt,
  } });
  return { saved: changed, available: true, users: users.length, biometrics: biometrics.length, biometricUserIds: [...backedUpUserIds], directory, savedAt: savedAt.toISOString() };
}

export async function listDeviceBackupSnapshots(deviceUid: string) {
  if (!deviceIdOk(deviceUid)) throw new AppError("bad_request", "Invalid FK device ID", 400);
  const root = resolve(process.env.FK_BIOMETRIC_BACKUP_DIR || (process.env.NODE_ENV === "production"
    ? "/var/lib/ecareafrica/device-biometric-backups"
    : join(process.cwd(), "data", "device-biometric-backups")));
  const folders = await readdir(root, { withFileTypes: true }).catch(() => []);
  const snapshots: Array<Record<string, unknown>> = [];
  for (const folder of folders.filter(entry => entry.isDirectory() && entry.name.startsWith("school-"))) {
    const directory = join(root, folder.name, safeFolderName(deviceUid));
    const files = await readdir(directory).catch((): string[] => []);
    const history = files.filter(name => /^\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3}Z\.json\.enc$/.test(name));
    const candidates = history.length ? history : files.includes("latest.json.enc") ? ["latest.json.enc"] : [];
    for (const file of candidates) {
      try {
        const backup = decryptBackup(await readFile(join(directory, file)));
        if (backup.deviceUid !== deviceUid) continue;
        const biometricUsers = new Set(backup.biometrics.map(item => String(item.userId)));
        snapshots.push({
          backup_id: file,
          device_uid: backup.deviceUid,
          school_id: backup.schoolId,
          school_name: backup.schoolName,
          saved_at: backup.savedAt,
          users: backup.users.map(user => ({
            user_id: String(user.userId ?? ""),
            name: String(user.name ?? ""),
            biometric_methods: Array.isArray(user.biometricMethods) ? user.biometricMethods : [],
            biometric_templates_backed_up: biometricUsers.has(String(user.userId)),
          })),
          biometric_template_count: backup.biometrics.length,
        });
      } catch (error) {
        // Keep listing usable when one damaged snapshot exists, but never
        // represent an unreadable/unauthenticated file as a valid backup.
        continue;
      }
    }
  }
  return snapshots.sort((a, b) => String(b.saved_at).localeCompare(String(a.saved_at)));
}

export async function restoreBackedUpDeviceUser(input: {
  sourceDeviceUid: string; targetDeviceUid: string; backupId: string; userId: string; actorId: string;
}) {
  if (![input.sourceDeviceUid, input.targetDeviceUid].every(deviceIdOk)
    || !/^\d+$/.test(input.actorId)
    || !/^\d+$/.test(input.userId)
    || !/^([\w-]+\.json\.enc)$/.test(input.backupId)) {
    throw new AppError("bad_request", "Invalid device backup restore selection", 400);
  }
  const source = await prisma.fk_wan_devices.findUnique({ where: { device_uid: input.sourceDeviceUid } });
  const target = await prisma.fk_wan_devices.findUnique({ where: { device_uid: input.targetDeviceUid } });
  if (!source?.school_id || !target?.school_id || source.school_id !== target.school_id) {
    throw new AppError("conflict", "Restore is limited to a target device assigned to the backup's original school", 409);
  }
  if (!target.is_online) throw new AppError("conflict", "The target device must be online to restore a backed-up user", 409);
  const snapshots = await listDeviceBackupSnapshots(input.sourceDeviceUid);
  const snapshot = snapshots.find(item => item.backup_id === input.backupId);
  if (!snapshot || snapshot.school_id !== target.school_id.toString()) throw new AppError("not_found", "Backup snapshot is unavailable for this school", 404);
  const root = resolve(process.env.FK_BIOMETRIC_BACKUP_DIR || (process.env.NODE_ENV === "production"
    ? "/var/lib/ecareafrica/device-biometric-backups"
    : join(process.cwd(), "data", "device-biometric-backups")));
  const schoolFolder = `school-${source.school_id}-${safeFolderName((snapshot.school_name as string) || "school")}`;
  const backup = decryptBackup(await readFile(join(root, schoolFolder, safeFolderName(input.sourceDeviceUid), input.backupId)));
  const user = backup.users.find(entry => String(entry.userId) === input.userId);
  if (!user) throw new AppError("not_found", "User is not in the selected snapshot", 404);
  const methods = Array.isArray(user.biometricMethods) ? user.biometricMethods.map(String) : [];
  const backedTemplate = backup.biometrics.some(entry => String(entry.userId) === input.userId);
  if (methods.length && !backedTemplate) throw new AppError("conflict", "This snapshot does not contain the selected user's biometric template", 409);
  // Device-Server uses sourceDeviceId to attach its retained template blobs to
  // SET_USER_INFO. Verify the resulting user list before reporting success.
  const operation = await prisma.device_admin_operations.create({ data: {
    device_uid: input.targetDeviceUid,
    operation: "restore_user",
    from_school_id: source.school_id,
    to_school_id: target.school_id,
    platform_user_id: BigInt(input.actorId),
    details: { source_device_uid: input.sourceDeviceUid, backup_id: input.backupId, user_id: input.userId, biometric_methods: methods, result: "started" },
  } });
  try {
    await setDeviceUser(input.targetDeviceUid, input.userId, String(user.name ?? ""), input.sourceDeviceUid);
    await queueDeviceCommand(input.targetDeviceUid, "GET_USER_ID_LIST", {});
    const restoredUsers = await getDeviceUsers(input.targetDeviceUid);
    const restored = restoredUsers.find(entry => String(entry.userId) === input.userId);
    if (!restored) throw new AppError("conflict", "The device did not report the restored user after read-back", 409);
    const restoredMethods = (restored.biometricMethods ?? []).map(value => String(value).toLowerCase());
    if (methods.some(method => !restoredMethods.includes(method.toLowerCase()))) {
      throw new AppError("conflict", "User metadata was restored, but biometric read-back did not verify every backed-up method", 409);
    }
    await prisma.device_admin_operations.update({ where: { id: operation.id }, data: { details: { source_device_uid: input.sourceDeviceUid, backup_id: input.backupId, user_id: input.userId, biometric_methods: methods, result: "verified" } } });
    return { restored: true, user_id: input.userId, biometric_methods: restored.biometricMethods ?? [], source_device_uid: input.sourceDeviceUid, target_device_uid: input.targetDeviceUid };
  } catch (error) {
    await prisma.device_admin_operations.update({ where: { id: operation.id }, data: { details: { source_device_uid: input.sourceDeviceUid, backup_id: input.backupId, user_id: input.userId, biometric_methods: methods, result: "failed", error: error instanceof Error ? error.message.slice(0, 500) : "Restore failed" } } });
    throw error;
  }
}

export async function getAttendanceFromDeviceServer(options: { limit?: number; offset?: number; deviceUid?: string; since?: Date | null } = {}) {
  const limit = Math.max(1, Math.min(options.limit ?? 50000, 100000));
  let offset = Math.max(0, Math.floor(options.offset ?? 0));
  const all: Array<{ deviceId: string; receivedAt?: string; userName?: string | null; payload?: Record<string, unknown> }> = [];
  for (let page = 0; page < 100; page += 1) {
    const query = new URLSearchParams({ limit: String(limit), offset: String(offset) });
    if (options.deviceUid) query.set("deviceId", options.deviceUid);
    if (options.since) query.set("since", options.since.toISOString());
    const batch = await serverRequest<Array<{ deviceId: string; receivedAt?: string; userName?: string | null; payload?: Record<string, unknown> }>>(
      `/api/attendance?${query.toString()}`
    );
    if (!Array.isArray(batch)) throw new AppError("bad_gateway", "FK WAN Device-Server returned invalid attendance data", 502);
    all.push(...batch);
    offset += batch.length;
    if (batch.length < limit) break;
  }
  return all;
}

export async function queueDeviceCommand(deviceUid: string, cmdCode: string, cmdParam: Record<string, unknown>) {
  const queued = await serverRequest<{ commandId: string; status: string }>("/api/commands", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      deviceId: deviceUid,
      cmdCode,
      cmdParam,
      replyProfile: "proposed-close",
      wireFormat: "vendor-le32",
    }),
  });
  if (!queued.commandId) throw new AppError("bad_gateway", "FK WAN server did not return a command ID", 502);

  return waitForCommand(queued.commandId, cmdCode);
}

async function waitForCommand(commandId: string, cmdCode: string) {
  const deadline = Date.now() + Number(process.env.FK_DEVICE_COMMAND_TIMEOUT_MS || 90000);
  while (Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 1000));
    const commands = await serverRequest<Array<{ id: string; status: string; cmdCode?: string; resultDecoded?: unknown }>>(
      "/api/commands?limit=500"
    );
    const command = Array.isArray(commands) ? commands.find(item => item.id === commandId) : null;
    if (command && command.status !== "WAIT" && command.status !== "RUN") {
      if (command.status !== "OK") {
        throw new AppError("bad_gateway", `FK terminal rejected ${cmdCode}: ${command.status}`, 502);
      }
      return { commandId, status: command.status, resultDecoded: command.resultDecoded };
    }
  }
  throw new AppError("gateway_timeout", `Timed out waiting for FK terminal command ${commandId}`, 504);
}

export async function setDeviceUser(deviceUid: string, userId: string, name: string, sourceDeviceId?: string) {
  // Use the Device-Server's user-aware endpoint: it supplies the known FK
  // metadata fields (including user_vid) in the terminal's expected framing.
  const queued = await serverRequest<{ commandId: string; status: string; biometricMethods?: string[] }>("/api/users/push", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ deviceId: deviceUid, userId: String(userId), name, privilege: 0, ...(sourceDeviceId ? { sourceDeviceId } : {}) }),
  });
  if (!queued.commandId) throw new AppError("bad_gateway", "FK WAN server did not return a user command ID", 502);
  const result = await waitForCommand(queued.commandId, "SET_USER_INFO");
  return { ...result, biometricMethods: queued.biometricMethods ?? [] };
}

export async function deleteDeviceUser(deviceUid: string, userId: string) {
  const removed = await queueDeviceCommand(deviceUid, "DELETE_USER", { user_id: String(userId) });
  // A command ACK alone is not proof that the terminal removed the enrollment.
  // Refresh the device's ID list and check the read-back before reporting success.
  await queueDeviceCommand(deviceUid, "GET_USER_ID_LIST", {});
  const users = await getDeviceUsers(deviceUid);
  if (users.some(user => String(user.userId) === String(userId))) {
    throw new AppError("conflict", `The device acknowledged deletion but still reports user ${userId}`, 409);
  }
  return { ...removed, verifiedRemoved: true };
}

export async function clearDeviceLogs(deviceUid: string) {
  const cleared = await queueDeviceCommand(deviceUid, "CLEAR_LOG_DATA", {});
  const readback = await queueDeviceCommand(deviceUid, "GET_LOG_DATA", {});
  const decoded = (readback.resultDecoded ?? {}) as Record<string, unknown>;
  const count = Number(decoded.log_count);
  if (!Number.isFinite(count)) {
    throw new AppError("bad_gateway", "The device acknowledged log clearing, but did not return a verifiable log count", 502);
  }
  if (count > 0) {
    throw new AppError("conflict", `The device still reports ${count} attendance log(s); server attendance history was preserved`, 409);
  }
  return { ...cleared, verifiedEmpty: true, serverAttendancePreserved: true };
}

export async function syncDeviceTime(deviceUid: string) {
  const now = new Date();
  const timezone = process.env.FK_SYNC_TIMEZONE || process.env.TZ || "Africa/Kampala";
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
  }).formatToParts(now);
  const values = Object.fromEntries(parts.map(part => [part.type, part.value]));
  const time = `${values.year}${values.month}${values.day}${values.hour}${values.minute}${values.second}`;
  const result = await queueDeviceCommand(deviceUid, "SET_TIME", { time });
  return { ...result, requestedDeviceTime: time, timezone, acknowledged: true };
}

export async function checkDeviceStatus(deviceUid: string) {
  return queueDeviceCommand(deviceUid, "GET_DEVICE_STATUS", {});
}

import { createHash } from "crypto";
import { prisma } from "../database/prisma";
import * as fkWanDeviceService from "../services/fk-wan-device.service";
import { isDeviceSessionSmsEligible, normalizeLegacyAttendanceConfig, resolveDeviceAttendance, type DeviceAttendanceSession } from "../services/attendance/device-attendance-rules.service";
import { sendAttendanceNotification, type AttendanceNotificationKind } from "../services/attendance/notification.service";
import { logger } from "../utils/logger";

// Keep the slower inventory refresh independent from the attendance loop so
// device summary requests cannot delay log pulls. The .env settings remain
// untouched; attendance uses a fixed two-second heartbeat.
const DISCOVERY_INTERVAL_MS = Math.max(15_000, Number(process.env.FK_DEVICE_SYNC_INTERVAL_MS || 15_000));
const INTERVAL_MS = 2_000;
const LOG_PULL_INTERVAL_MS = 2_000;
const STALE_LOG_PULL_RETRY_MS = 10_000;
const SYNC_TIMEZONE = process.env.FK_SYNC_TIMEZONE || process.env.TZ || "Africa/Kampala";
const BIOMETRIC_BACKUP_AFTER_MS = 4 * 60 * 60 * 1000;
const BACKUP_RETRY_MS = 6 * 60 * 60 * 1000;
let running = false;
let maintenanceRunning = false;
let lastDiscoverySyncAt = 0;
const backupAttemptAt = new Map<string, number>();
// Track which devices were online in the previous sweep so we can detect
// the offline → online transition and trigger an immediate full log pull.
const previousOnlineState = new Map<string, boolean>();

function localParts(date: Date) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: SYNC_TIMEZONE, year: "numeric", month: "2-digit", day: "2-digit",
  }).formatToParts(date);
  return Object.fromEntries(parts.map(part => [part.type, part.value]));
}

function localWeekKey(date: Date) {
  const parts = localParts(date);
  const localDay = new Date(Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day)));
  const daysSinceMonday = (localDay.getUTCDay() + 6) % 7;
  localDay.setUTCDate(localDay.getUTCDate() - daysSinceMonday);
  return localDay.toISOString().slice(0, 10);
}

// ── One attendance SMS per student, per session, per day ─────────────────────
// Every new scan inside an SMS-enabled session window notifies parents, no
// matter how late the log reaches the server (network/power outages). The
// session is resolved from the tap time, and the day is the tap's local date.
// The unique row in attendance_session_sms is the claim: a second tap for the
// same student/session/day fails the insert and sends nothing.
function sessionSmsKey(mode: string, sessionName: string) {
  return `${mode || "gate"}:${sessionName.trim().toLowerCase()}`.slice(0, 255);
}

function localAttendanceDate(date: Date) {
  const parts = localParts(date);
  return new Date(`${parts.year}-${parts.month}-${parts.day}T00:00:00.000Z`);
}

async function claimSessionSms(input: { schoolId: bigint; studentId: bigint; sessionKey: string; attendanceDate: Date; logId: string }) {
  try {
    const claim = await prisma.attendance_session_sms.create({
      data: {
        school_id: input.schoolId, student_id: input.studentId, session_key: input.sessionKey,
        attendance_date: input.attendanceDate, log_id: input.logId, status: "sending",
      },
      select: { id: true },
    });
    return claim.id;
  } catch (error) {
    if (error instanceof Error && "code" in error && (error as { code?: string }).code === "P2002") return null;
    throw error;
  }
}

async function settleSessionSms(claimId: bigint, sent: boolean) {
  // Release a failed claim so the student's next tap in the same session retries.
  if (sent) await prisma.attendance_session_sms.update({ where: { id: claimId }, data: { status: "sent" } });
  else await prisma.attendance_session_sms.delete({ where: { id: claimId } });
}

function asString(value: unknown): string | null {
  if (value === undefined || value === null || value === "") return null;
  return String(value).slice(0, 255);
}

function eventDate(value: unknown, receivedAt?: string): Date | null {
  const raw = value ?? receivedAt;
  if (!raw) return null;
  const date = new Date(String(raw));
  return Number.isNaN(date.getTime()) ? null : date;
}

function methodLabel(value: unknown): string {
  const raw = String(value ?? "").toLowerCase();
  if (raw.includes("face") || raw === "20") return "face";
  if (raw.includes("card") || raw.includes("rfid") || raw === "3") return "nfc";
  if (raw.includes("pin") || raw.includes("password") || raw === "2") return "manual";
  return "fingerprint";
}

function notificationFor(mode: string, sessionName: string | null, status: string, direction: string): AttendanceNotificationKind {
  const late = status === "late";
  if (mode === "classroom") return late ? "class_late" : "class_entry";
  if (mode === "boarding") {
    const evening = /evening|night/i.test(sessionName ?? "");
    return late ? "device_late" : evening ? "dormitory_evening_present" : "dormitory_morning_present";
  }
  return late ? "device_late" : direction === "exit" ? "school_exit" : "school_entry";
}

function directionLabel(value: unknown): string {
  const raw = String(value ?? "").toLowerCase();
  return raw.includes("out") || ["2", "4", "6", "8"].includes(raw) ? "exit" : "entry";
}

type AutomaticPullDevice = {
  id: bigint;
  device_uid: string;
  school_id: bigint | null;
  is_online: boolean;
  last_logs_pull_at: Date | null;
};

export async function queueAutomaticAttendancePulls(devices: AutomaticPullDevice[], now = new Date()) {
  await Promise.all(devices.map(async device => {
    if (device.school_id === null) return;

    // Only pull from online devices. Offline devices have no live connection
    // to the terminal, so a GET_LOG_DATA command will just sit pending.
    // When the device comes back online it is detected as a transition below
    // and immediately gets a fresh pull queued.
    if (!device.is_online) return;

    const lastPullAt = device.last_logs_pull_at?.getTime() ?? 0;
    const pullDue = !lastPullAt || now.getTime() - lastPullAt >= LOG_PULL_INTERVAL_MS;
    if (!pullDue) return;

    try {
      const pending = await fkWanDeviceService.hasPendingDeviceCommand(device.device_uid, "GET_LOG_DATA");
      const pendingPullIsStale = !lastPullAt || now.getTime() - lastPullAt >= STALE_LOG_PULL_RETRY_MS;

      // Skip if a pull is already pending and not yet stale — the terminal
      // is still processing it. Retry if it has been pending too long (stuck).
      if (pending && !pendingPullIsStale) return;

      const queued = await fkWanDeviceService.queueFullAttendancePull(device.device_uid);
      if (queued.commandId) {
        await prisma.fk_wan_devices.update({ where: { id: device.id }, data: { last_logs_pull_at: now } });
        logger.info({ deviceUid: device.device_uid, commandId: queued.commandId, online: device.is_online, intervalMs: LOG_PULL_INTERVAL_MS }, "FK WAN automatic log pull queued");
      }
    } catch (error) {
      logger.warn({ err: error, deviceUid: device.device_uid }, "FK WAN scheduled log pull could not be queued; it will retry");
    }
  }));
}

async function runDeviceMaintenance(assigned: Awaited<ReturnType<typeof prisma.fk_wan_devices.findMany>>, now: Date) {
  if (maintenanceRunning) return;
  maintenanceRunning = true;
  try {
    if (now.getTime() - lastDiscoverySyncAt >= DISCOVERY_INTERVAL_MS) {
      try {
        await fkWanDeviceService.syncDiscoveredDevices();
        lastDiscoverySyncAt = now.getTime();
      } catch (error) {
        logger.warn({ err: error }, "FK WAN device inventory refresh failed; attendance sync will use saved assignments");
      }
    }

    const week = localWeekKey(now);
    for (const device of assigned) {
      if (!device.is_online) continue;
      try {
        if (!device.last_users_pull_at || localWeekKey(device.last_users_pull_at) !== week) {
          const queued = await fkWanDeviceService.queueFullUserPull(device.device_uid);
          if (queued.commandIds?.length || queued.status) {
            await prisma.fk_wan_devices.update({ where: { id: device.id }, data: { last_users_pull_at: now } });
            logger.info({ deviceUid: device.device_uid, commandIds: queued.commandIds, week }, "FK WAN weekly user and biometric pull queued");
          }
        }
      } catch (error) {
        logger.warn({ err: error, deviceUid: device.device_uid }, "FK WAN scheduled pull could not be queued; it will retry");
      }
    }

    for (const device of assigned) {
      if (!device.last_users_pull_at || now.getTime() - device.last_users_pull_at.getTime() < BIOMETRIC_BACKUP_AFTER_MS) continue;
      if (device.last_biometric_backup_at && device.last_biometric_backup_at >= device.last_users_pull_at) continue;
      if ((backupAttemptAt.get(device.device_uid) ?? 0) + BACKUP_RETRY_MS > now.getTime()) continue;
      backupAttemptAt.set(device.device_uid, now.getTime());
      try {
        const backup = await fkWanDeviceService.saveDeviceBiometricBackup(device.device_uid);
        if (backup.saved) logger.info({ deviceUid: device.device_uid, users: backup.users, biometrics: backup.biometrics, directory: backup.directory }, "Encrypted FK WAN biometric backup saved");
      } catch (error) {
        logger.warn({ err: error, deviceUid: device.device_uid }, "FK WAN biometric backup failed; it will retry later");
      }
    }
  } finally {
    maintenanceRunning = false;
  }
}

async function sweep() {
  if (running) return;
  running = true;
  try {
    const now = new Date();
    const assigned = await prisma.fk_wan_devices.findMany({ where: { school_id: { not: null } } });
    // Inventory, weekly users/biometrics, and backups can take many seconds.
    // Keep these out of the fast attendance feed so a slow command cannot
    // starve log ingestion for every assigned device.
    void runDeviceMaintenance(assigned, now);

    // Detect devices that just came online (offline → online transition).
    // Immediately clear their last_logs_pull_at so queueAutomaticAttendancePulls
    // treats them as overdue and queues a full pull right away, pulling all
    // logs that accumulated while they were offline.
    const justCameOnline = assigned.filter(device => {
      const wasOnline = previousOnlineState.get(device.device_uid);
      const isOnline = device.is_online;
      previousOnlineState.set(device.device_uid, isOnline);
      return isOnline && wasOnline === false;
    });
    if (justCameOnline.length > 0) {
      await Promise.all(justCameOnline.map(device => {
        logger.info({ deviceUid: device.device_uid }, "FK WAN device came online — triggering immediate full log pull");
        return prisma.fk_wan_devices.update({ where: { id: device.id }, data: { last_logs_pull_at: null } });
      }));
      // Re-read so the cleared last_logs_pull_at is visible to queueAutomaticAttendancePulls.
      const refreshed = await prisma.fk_wan_devices.findMany({ where: { school_id: { not: null } } });
      await queueAutomaticAttendancePulls(refreshed, now);
    } else {
      await queueAutomaticAttendancePulls(assigned, now);
    }

    const assignedByUid = new Map(assigned.map(device => [device.device_uid, device]));
    if (!assignedByUid.size) return;

    const appDevices = await prisma.devices.findMany({
      where: { OR: assigned.map(device => ({ device_uid: device.device_uid, school_id: device.school_id! })) },
      include: { device_sessions: { where: { deleted_at: null }, include: { attendance_windows: { orderBy: { sort_order: "asc" } } }, orderBy: { created_at: "asc" } } },
    });
    // Keep the school in the lookup key as well as the vendor UID. A historical
    // app device row for a previous school must never be selected by UID alone.
    const appDeviceByUid = new Map(appDevices.map(device => [`${device.school_id}:${device.device_uid}`, device]));

    const logsByDevice = await Promise.all(assigned.map(async device => {
      const cursor = device.last_attendance_received_at;
      // Re-read a short overlap; stable event hashes make this safe and guard
      // against same-millisecond records on page boundaries.
      const since = cursor ? new Date(cursor.getTime() - 60_000) : null;
      try {
        return await fkWanDeviceService.getAttendanceFromDeviceServer({ deviceUid: device.device_uid, since, limit: 100_000 });
      } catch (error) {
        logger.warn({ err: error, deviceUid: device.device_uid }, "FK WAN attendance log read failed; it will retry");
        return [];
      }
    }));
    const logs = logsByDevice.flat();
    if (!Array.isArray(logs) || !logs.length) return;
    const maxReceivedByUid = new Map<string, Date>();
    for (const log of logs) {
      const uid = String(log?.deviceId || "");
      if (!assignedByUid.has(uid)) continue;
      const receivedAt = eventDate(log.receivedAt);
      if (receivedAt && receivedAt > (maxReceivedByUid.get(uid) ?? new Date(0))) maxReceivedByUid.set(uid, receivedAt);
    }
    // Diagnostics: count why fetched logs were dropped before storage, so a
    // scan that never reaches attendance_logs (and so never sends SMS) can be explained.
    const dropped = { unassignedDevice: 0, noAppDevice: 0, badPayload: 0, badTimestamp: 0 };
    const validLogs = logs.flatMap(log => {
      const deviceUid = String(log?.deviceId || "");
      const device = assignedByUid.get(deviceUid);
      const payload = log?.payload;
      if (!device) { dropped.unassignedDevice += 1; return []; }
      const appDevice = appDeviceByUid.get(`${device.school_id}:${deviceUid}`);
      if (!appDevice) { dropped.noAppDevice += 1; return []; }
      if (!payload || typeof payload !== "object") { dropped.badPayload += 1; return []; }
      const raw = payload as Record<string, unknown>;
      const timestamp = eventDate(raw.io_time ?? raw.timestamp, log.receivedAt);
      const userId = asString(raw.user_id ?? raw.userId);
      if (!timestamp) { dropped.badTimestamp += 1; return []; }
      return [{ log, deviceUid, device, appDevice, raw, timestamp, userId }];
    });
    if (Object.values(dropped).some(count => count > 0)) {
      logger.warn({ dropped }, "FK WAN attendance logs dropped before storage");
    }
    const schoolIds = [...new Set(validLogs.map(item => item.device.school_id!.toString()))].map(BigInt);
    const userIds = [...new Set(validLogs.map(item => item.userId).filter((id): id is string => Boolean(id)))];
    const students = schoolIds.length && userIds.length ? await prisma.students.findMany({
      where: { school_id: { in: schoolIds }, device_user_id: { in: userIds }, deleted_at: null },
      select: {
        id: true, school_id: true, device_user_id: true, student_id_number: true, first_name: true, last_name: true,
        student_section_enrollments: { where: { status: "active" }, take: 1, orderBy: { enrolled_at: "desc" }, select: { section: { select: { name: true, class: { select: { name: true } } } } } },
      }
    }) : [];
    const studentByKey = new Map(students.map(student => [`${student.school_id}:${student.device_user_id}`, student]));
    const rows = [];
    const scanDiagnostics = new Map<string, Record<string, unknown>>();
    const notificationRows = new Map<string, {
      row: any;
      student: (typeof students)[number];
      kind: AttendanceNotificationKind;
      sourceType: "dormitory_device" | "classroom_device" | "gate_device";
      templateId?: bigint;
      windowLabel: string;
      windowStart: string;
      windowEnd: string;
      sessionKey: string;
      attendanceDate: Date;
    }>();
    for (const { log, deviceUid, device, appDevice, raw, timestamp, userId } of validLogs) {
      // The receive timestamp changes when the same device log is re-fetched.
      // Hash only the device's stable event fields so daily history pulls stay idempotent.
      // Keep event identity independent of school assignment. If a terminal is
      // later reassigned, old device scans remain owned by their original
      // school and cannot be cloned into the new school's attendance history.
      const sourceIdentity = JSON.stringify([deviceUid, raw.user_id ?? raw.userId, raw.io_time ?? raw.timestamp, raw.verify_mode, raw.io_mode, raw.work_code ?? raw.data_version ?? 0]);
      const logId = createHash("sha256").update(sourceIdentity).digest("hex");
      const student = userId ? studentByKey.get(`${device.school_id}:${userId}`) : null;
      const configuredSessions: DeviceAttendanceSession[] = appDevice.device_sessions.length
        ? appDevice.device_sessions.map(session => ({
            id: session.id.toString(), name: session.name, send_sms: session.send_sms,
            auto_approve: session.auto_approve, notification_template_id: session.notification_template_id?.toString(),
            is_active: session.is_active, windows: session.attendance_windows,
          }))
        : normalizeLegacyAttendanceConfig(appDevice.attendance_config);
      const resolved = resolveDeviceAttendance(configuredSessions, timestamp);
      const enrollment = student?.student_section_enrollments?.[0];
      const localDeviceId = appDevice.id.toString();
      rows.push({
        school_id: device.school_id!,
        log_id: logId,
        user_id: student?.id.toString() ?? userId,
        student_id: student?.student_id_number ?? student?.id.toString() ?? null,
        student_device_id: userId,
        student_name: student ? `${student.first_name} ${student.last_name}`.trim() : null,
        class_name: enrollment?.section.class.name ?? null,
        section: enrollment?.section.name ?? null,
        // School API selectors use this local ID. Keep the vendor UID in raw_data.
        device_id: localDeviceId,
        authentication_method: methodLabel(raw.verify_mode),
        direction: directionLabel(raw.io_mode),
        timestamp,
        status: resolved.status,
        attendance_period: resolved.sessionName,
        raw_data: {
          ...raw,
          device_uid: deviceUid,
          local_device_id: localDeviceId,
          received_at: log.receivedAt ?? null,
          attendance_session: resolved.sessionName,
          attendance_session_id: resolved.session?.id ?? null,
          attendance_status_label: resolved.statusLabel,
          attendance_window: resolved.window ? {
            label: resolved.window.label ?? null,
            start_time: resolved.window.start_time ?? resolved.window.start ?? null,
            end_time: resolved.window.end_time ?? resolved.window.end ?? null,
            grace_minutes: resolved.window.grace_minutes ?? resolved.window.graceMinutes ?? null,
          } : null,
        },
        sync_state: "synced",
        synced_at: new Date(),
      });
      // The device server's "historical" label is ignored on purpose: every
      // pulled tap carries it. Duplicates are prevented per session instead.
      const smsEligible = Boolean(
        student &&
        resolved.session &&
        resolved.window &&
        isDeviceSessionSmsEligible(resolved)
      );
      scanDiagnostics.set(`${localDeviceId}:${logId}`, {
        deviceUid,
        deviceUserId: userId,
        studentMatched: Boolean(student),
        session: resolved.sessionName,
        window: resolved.window?.label ?? null,
        status: resolved.status,
        sessionSendSms: resolved.session?.send_sms ?? null,
        scanSource: raw.source ?? null,
        delaySeconds: Math.round((Date.now() - timestamp.getTime()) / 1000),
        scannedAt: timestamp.toISOString(),
        smsEligible,
      });
      if (smsEligible && student && resolved.session && resolved.window) {
        const mode = String(appDevice.mode ?? "");
        const direction = directionLabel(raw.io_mode);
        const sourceType = mode === "boarding"
          ? "dormitory_device"
          : mode === "classroom"
            ? "classroom_device"
            : "gate_device";
        const eventKey = `${device.school_id}:${deviceUid}:${logId}`;
        notificationRows.set(eventKey, {
          row: rows[rows.length - 1],
          student,
          kind: notificationFor(mode, resolved.sessionName, resolved.status, direction),
          sourceType,
          templateId: resolved.session.notification_template_id ? BigInt(resolved.session.notification_template_id) : undefined,
          windowLabel: String(resolved.window.label ?? ""),
          windowStart: String(resolved.window.start_time ?? resolved.window.start ?? ""),
          windowEnd: String(resolved.window.end_time ?? resolved.window.end ?? ""),
          sessionKey: sessionSmsKey(mode, resolved.session.name),
          attendanceDate: localAttendanceDate(timestamp),
        });
      }
    }
    const uniqueRows = [...new Map(rows.map(row => [`${row.device_id}:${row.log_id}`, row])).values()];
    const existingByKey = new Map<string, { id: bigint; school_id: bigint }>();
    const existingByEventKey = new Map<string, { id: bigint; school_id: bigint }>();
    for (let offset = 0; offset < uniqueRows.length; offset += 400) {
      const chunk = uniqueRows.slice(offset, offset + 400);
      const existing = await prisma.attendance_logs.findMany({
        where: { OR: chunk.flatMap(row => {
          const uid = String((row.raw_data as any)?.device_uid ?? "");
          return [
            // attendance_logs is unique by (device_id, log_id), not school.
            // Query that global key and the stable vendor UID so reassignment
            // cannot create a second school's copy or mutate its old record.
            { device_id: row.device_id, log_id: row.log_id },
            { device_id: uid, log_id: row.log_id },
            ...(uid ? [{ raw_data: { path: ["device_uid"], equals: uid }, log_id: row.log_id }] : []),
          ];
        }) },
        select: { id: true, device_id: true, log_id: true, school_id: true, raw_data: true },
      });
      for (const item of existing) if (item.log_id) {
        const record = { id: item.id, school_id: item.school_id };
        existingByKey.set(`${String(item.device_id)}:${item.log_id}`, record);
        const uid = String((item.raw_data as any)?.device_uid ?? "");
        if (uid) existingByEventKey.set(`${uid}:${item.log_id}`, record);
      }
    }
    const freshRows = [];
    let refreshed = 0;
    for (const row of uniqueRows) {
      const legacyUid = String((row.raw_data as any)?.device_uid ?? "");
      const existing = existingByKey.get(`${row.device_id}:${row.log_id}`) ??
        existingByKey.get(`${legacyUid}:${row.log_id}`) ??
        existingByEventKey.get(`${legacyUid}:${row.log_id}`);
      if (!existing) {
        freshRows.push(row);
        continue;
      }
      if (existing.school_id !== row.school_id) {
        logger.warn({ deviceUid: legacyUid, logId: row.log_id, existingSchoolId: existing.school_id.toString(), currentSchoolId: row.school_id.toString() }, "Ignoring historical device scan owned by a different school");
        continue;
      }
      // Upgrade older gateway-keyed records in place and refresh their matched
      // student/session classification. This preserves one scan row and never
      // re-sends SMS for history that was already stored.
      await prisma.attendance_logs.update({
        where: { id: existing.id },
        data: {
          user_id: row.user_id, student_id: row.student_id, student_device_id: row.student_device_id,
          student_name: row.student_name, class_name: row.class_name, section: row.section,
          device_id: row.device_id, authentication_method: row.authentication_method,
          direction: row.direction, timestamp: row.timestamp, status: row.status,
          attendance_period: row.attendance_period, raw_data: row.raw_data,
          sync_state: row.sync_state, synced_at: row.synced_at,
        },
      });
      refreshed += 1;
    }
    // Use the rows actually inserted by PostgreSQL as SMS eligibility. A
    // concurrent/retried pull that loses the unique-key race must not notify
    // parents a second time.
    const insertedRows = freshRows.length
      ? await prisma.attendance_logs.createManyAndReturn({ data: freshRows, skipDuplicates: true, select: { device_id: true, log_id: true, timestamp: true } })
      : [];
    const freshLogIds = new Set(insertedRows.map(row => `${row.device_id}:${row.log_id}`));
    // One line per genuinely new scan explaining whether an SMS will be attempted.
    for (const inserted of insertedRows) {
      logger.info(scanDiagnostics.get(`${inserted.device_id}:${inserted.log_id}`) ?? {}, "FK WAN new scan stored");
    }
    // Oldest tap first, so the first scan of a session is the one that notifies.
    const freshNotifications = [...notificationRows.values()]
      .filter(item => freshLogIds.has(`${item.row.device_id}:${item.row.log_id}`))
      .sort((a, b) => a.row.timestamp.getTime() - b.row.timestamp.getTime());
    for (const item of freshNotifications) {
      const dedupe = {
        studentId: item.student.id.toString(), sessionKey: item.sessionKey,
        attendanceDate: item.attendanceDate.toISOString().slice(0, 10), logId: item.row.log_id,
      };
      let claimId: bigint | null;
      try {
        claimId = await claimSessionSms({
          schoolId: item.row.school_id, studentId: item.student.id, sessionKey: item.sessionKey,
          attendanceDate: item.attendanceDate, logId: item.row.log_id,
        });
      } catch (error) {
        logger.warn({ err: error, ...dedupe }, "Attendance SMS claim failed; SMS not sent for this scan");
        continue;
      }
      if (!claimId) {
        logger.info(dedupe, "Attendance SMS skipped: already sent for this student, session and day");
        continue;
      }
      const claim = claimId;
      logger.info(dedupe, "Attendance SMS sending for new session scan");
      void sendAttendanceNotification({
        schoolId: item.row.school_id, studentId: item.student.id,
        kind: item.kind, occurredAt: item.row.timestamp, templateId: item.templateId,
        // Keep pulled biometric scans on the same school SMS mapping path as
        // scans recorded through the device API. Without this, an automatic
        // pull could ignore a school's enabled/disabled mapping and selected
        // attendance message.
        sourceType: item.sourceType,
        scopeKey: String(item.row.device_id),
        allParents: true,
        context: {
          session_sms_enabled: true,
          attendance_status: String(item.row.status),
          status: String(item.row.status),
          session_name: String(item.row.attendance_period ?? ""),
          window_label: item.windowLabel,
          session_window_label: item.windowLabel,
          window_start: item.windowStart,
          window_end: item.windowEnd,
        },
      })
        .then(
          result => Boolean(result),
          error => {
            logger.warn({ err: error, ...dedupe }, "FK attendance session SMS failed");
            return false;
          },
        )
        .then(sent => settleSessionSms(claim, sent))
        .catch(error => logger.warn({ err: error, ...dedupe }, "Attendance SMS claim could not be updated"));
    }

    // Advance the cursor only from freshly inserted rows' own event timestamps.
    // Never advance from receivedAt of already-seen (refreshed) logs — that was
    // the original bug: cursor advanced even when inserted:0, so the next sweep's
    // `since` filter excluded all real new logs, starving the pipeline forever.
    // When nothing is inserted this cycle the cursor stays put, keeping the
    // 60-second overlap window intact so new scans are always caught next sweep.
    if (insertedRows.length > 0) {
      const insertedTimestampsByUid = new Map<string, Date>();
      for (const inserted of insertedRows) {
        const original = uniqueRows.find(r => r.device_id === inserted.device_id && r.log_id === inserted.log_id);
        if (!original) continue;
        const deviceUid = String((original.raw_data as any)?.device_uid ?? "");
        if (!deviceUid) continue;
        const ts = inserted.timestamp instanceof Date ? inserted.timestamp : new Date(inserted.timestamp as string);
        if (!Number.isNaN(ts.getTime())) {
          const current = insertedTimestampsByUid.get(deviceUid);
          if (!current || ts > current) insertedTimestampsByUid.set(deviceUid, ts);
        }
      }
      for (const [deviceUid, cursorTs] of insertedTimestampsByUid) {
        const existing = await prisma.fk_wan_devices.findUnique({ where: { device_uid: deviceUid }, select: { last_attendance_received_at: true } });
        // Only advance — never move the cursor backward.
        if (!existing?.last_attendance_received_at || cursorTs > existing.last_attendance_received_at) {
          await prisma.fk_wan_devices.update({ where: { device_uid: deviceUid }, data: { last_attendance_received_at: cursorTs } });
        }
      }
    }
    logger.info({ fetched: logs.length, accepted: rows.length, inserted: insertedRows.length, refreshed }, "FK WAN attendance sync completed");
  } catch (error) {
    logger.warn({ err: error }, "FK WAN discovery/attendance sync failed");
  } finally {
    running = false;
  }
}

export function startFkWanDevicesJob() {
  void sweep();
  const timer = setInterval(() => void sweep(), INTERVAL_MS);
  timer.unref();
  logger.info({ intervalMs: INTERVAL_MS, logPullIntervalMs: LOG_PULL_INTERVAL_MS, discoveryIntervalMs: DISCOVERY_INTERVAL_MS, timezone: SYNC_TIMEZONE }, "FK WAN device discovery, attendance, and scheduled backups started");
  return () => clearInterval(timer);
}

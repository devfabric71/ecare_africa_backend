/**
 * The rules used by biometric devices are configured in Attendance Sessions.
 *
 * Older installations also have a JSON `devices.attendance_config` field.  The
 * JSON shape is still supported as a fallback, but all device ingestion paths
 * should resolve their status through this module so they cannot disagree.
 */

export type DeviceAttendanceStatus = "present" | "absent" | "late" | "grace" | "not_scheduled";

export type DeviceAttendanceWindow = {
  label?: string | null;
  start_time?: string;
  end_time?: string;
  start?: string;
  end?: string;
  grace_minutes?: number | string | null;
  graceMinutes?: number | string | null;
};

export type DeviceAttendanceSession = {
  id?: string;
  name: string;
  send_sms?: boolean;
  auto_approve?: boolean;
  notification_template_id?: string;
  is_active?: boolean;
  windows: DeviceAttendanceWindow[];
};

export type DeviceAttendanceResolution = {
  session: DeviceAttendanceSession | null;
  window: DeviceAttendanceWindow | null;
  sessionName: string | null;
  status: DeviceAttendanceStatus;
  statusLabel: string | null;
  scheduled: boolean;
};

/** Convert the pre-session JSON shape into the common session shape. */
export const normalizeLegacyAttendanceConfig = (value: unknown): DeviceAttendanceSession[] => {
  const rawValue =
    typeof value === "object" && value !== null && Array.isArray((value as any).sessions)
      ? (value as any).sessions
      : value;

  if (!Array.isArray(rawValue)) return [];

  return rawValue
    .filter((entry): entry is Record<string, unknown> => typeof entry === "object" && entry !== null)
    .map((entry) => ({
      id: typeof entry.session_id === "string" || typeof entry.session_id === "number" || typeof entry.session_id === "bigint"
        ? String(entry.session_id)
        : typeof entry.id === "string" || typeof entry.id === "number" || typeof entry.id === "bigint"
          ? String(entry.id)
          : undefined,
      name: typeof entry.name === "string" && entry.name.trim() ? entry.name.trim() : "Session",
      windows: (Array.isArray(entry.rules) ? entry.rules : [])
        .filter((rule): rule is Record<string, unknown> => typeof rule === "object" && rule !== null)
        .map((rule) => ({
          label: typeof rule.label === "string" ? rule.label : undefined,
          start: typeof rule.start === "string" ? rule.start : "00:00",
          end: typeof rule.end === "string" ? rule.end : "23:59"
        }))
    }))
    .filter((session) => session.windows.length > 0);
};

const parseTimeToMinutes = (value?: string) => {
  const [hours, minutes] = String(value ?? "00:00").split(":").map(Number);
  return (Number.isFinite(hours) ? hours : 0) * 60 + (Number.isFinite(minutes) ? minutes : 0);
};

const parseGraceMinutes = (value?: number | string | null) => {
  if (value === undefined || value === null || value === "") return 0;
  const numeric = typeof value === "number" ? value : Number(value);
  return Number.isFinite(numeric) ? Math.max(0, numeric) : 0;
};

const isWithinRange = (minutes: number, start: number, end: number) =>
  // Use half-open intervals so adjacent windows like 17:00–18:00 and
  // 18:00–18:30 have exactly one owner at 18:00.
  start <= end ? minutes >= start && minutes < end : minutes >= start || minutes < end;

const windowStart = (window: DeviceAttendanceWindow) => window.start_time ?? window.start;
const windowEnd = (window: DeviceAttendanceWindow) => window.end_time ?? window.end;
const windowGrace = (window: DeviceAttendanceWindow) =>
  parseGraceMinutes(window.grace_minutes ?? window.graceMinutes ?? 0);

const findMatchingWindows = (session: DeviceAttendanceSession, minutes: number) => {
  return session.windows.flatMap((window) => {
    const start = windowStart(window);
    const end = windowEnd(window);
    if (!start || !end) return [];
    const startMinutes = parseTimeToMinutes(start);
    const endMinutes = parseTimeToMinutes(end);
    const graceMinutes = windowGrace(window);
    const inWindow = isWithinRange(minutes, startMinutes, endMinutes);
    const inGrace = graceMinutes > 0 && minutes > endMinutes && minutes <= endMinutes + graceMinutes;
    return inWindow || inGrace ? [{ window, inWindow, inGrace, graceMinutes }] : [];
  });
};

/**
 * Resolve one scan against the active Attendance Session and its windows.
 *
 * Each scan is assigned only to a configured window matching its own timestamp.
 * Windows are the schedule source, including weekends. Active flags do not
 * route scans into unrelated sessions. Scans outside all windows and ambiguous
 * overlaps remain stored as not scheduled.
 */
export const resolveDeviceAttendance = (
  sessions: DeviceAttendanceSession[],
  scannedAt: Date,
  requestedSessionName?: string
): DeviceAttendanceResolution => {
  const minutes = scannedAt.getHours() * 60 + scannedAt.getMinutes();
  const candidates = (requestedSessionName
    ? sessions.filter(session => session.name === requestedSessionName)
    : sessions
  ).flatMap(session => findMatchingWindows(session, minutes).map(match => ({ session, ...match })));
  const exact = candidates.filter(candidate => candidate.inWindow);
  const matches = exact.length ? exact : candidates.filter(candidate => candidate.inGrace);
  const matchedSessions = new Set(matches.map(candidate => candidate.session.id ?? candidate.session.name));
  // A single session can still have overlapping windows (for example Present
  // and Late); never pick one by array order because that would silently give
  // the scan the wrong label/template.
  if (matchedSessions.size === 1 && matches.length === 1) {
    const { session, window, inGrace } = matches[0];
    const labelSaysLate = /late/i.test(window.label ?? "");
    return {
      session,
      window,
      sessionName: session.name,
      status: labelSaysLate ? "late" : inGrace ? "grace" : "present",
      statusLabel: window.label ?? null,
      scheduled: true,
    };
  }
  return {
    session: null,
    window: null,
    sessionName: null,
    status: "not_scheduled",
    statusLabel: matches.length > 1 ? "Overlapping attendance windows" : "Outside configured attendance windows",
    scheduled: false,
  };
};

export const isAttendanceScheduled = (status: DeviceAttendanceStatus) => status !== "not_scheduled";

/** A matched configured window and its session SMS toggle determine eligibility.
 * Session activation is a UI/runtime flag that can lag a scan by up to a minute. */
export const isDeviceSessionSmsEligible = (resolution: DeviceAttendanceResolution) =>
  resolution.session?.send_sms === true &&
  Boolean(resolution.window) &&
  ["present", "late", "grace"].includes(resolution.status);

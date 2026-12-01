import { isDeviceSessionSmsEligible, resolveDeviceAttendance } from "../src/services/attendance/device-attendance-rules.service";

const sessions = [
  {
    id: "morning",
    name: "Morning",
    is_active: true,
    windows: [
      { label: "On time", start_time: "06:00", end_time: "08:00" },
      { label: "Late", start_time: "08:01", end_time: "09:00" }
    ]
  }
];

describe("device attendance session rules", () => {
  it("allows SMS for a matched enabled session even if its active flag has not refreshed yet", () => {
    const result = resolveDeviceAttendance([{
      id: "morning",
      name: "Morning",
      is_active: false,
      send_sms: true,
      windows: [{ label: "On time", start_time: "06:00", end_time: "08:00" }]
    }], new Date("2026-10-05T07:15:00"));

    expect(result.session?.is_active).toBe(false);
    expect(isDeviceSessionSmsEligible(result)).toBe(true);
    expect(isDeviceSessionSmsEligible({ ...result, session: { ...result.session!, send_sms: false } })).toBe(false);
  });

  it("uses the active session window for a present scan", () => {
    expect(resolveDeviceAttendance(sessions, new Date("2026-10-05T07:15:00"))).toMatchObject({
      sessionName: "Morning",
      status: "present",
      statusLabel: "On time",
      scheduled: true
    });
  });

  it("uses the active session window for a late scan when the grace period is exhausted", () => {
    expect(resolveDeviceAttendance(sessions, new Date("2026-10-05T08:15:00"))).toMatchObject({
      sessionName: "Morning",
      status: "late",
      statusLabel: "Late"
    });
  });

  it("classifies a scan during the configured grace window as grace", () => {
    const graceSession = [{
      id: "morning",
      name: "Morning",
      is_active: true,
      windows: [
        { label: "On time", start_time: "06:00", end_time: "08:00", grace_minutes: 15 }
      ]
    }];

    expect(resolveDeviceAttendance(graceSession, new Date("2026-10-05T08:12:00"))).toMatchObject({
      sessionName: "Morning",
      status: "grace",
      statusLabel: "On time",
      scheduled: true
    });
  });

  it("prefers the time-matching session over a stale active session", () => {
    const autoSessions = [
      {
        id: "morning",
        name: "Morning",
        is_active: true,
        windows: [
          { label: "On time", start_time: "06:00", end_time: "08:00" }
        ]
      },
      {
        id: "afternoon",
        name: "Afternoon",
        is_active: false,
        windows: [
          { label: "Afternoon present", start_time: "12:00", end_time: "14:00" }
        ]
      }
    ];

    expect(resolveDeviceAttendance(autoSessions, new Date("2026-10-05T12:30:00"))).toMatchObject({
      sessionName: "Afternoon",
      status: "present",
      statusLabel: "Afternoon present",
      scheduled: true
    });
  });

  it("does not assign a scan outside every configured window", () => {
    expect(resolveDeviceAttendance(sessions, new Date("2026-10-05T10:30:00"))).toMatchObject({
      session: null, sessionName: null, status: "not_scheduled", scheduled: false
    });
  });

  it("does not silently mark an unconfigured weekday scan present", () => {
    expect(resolveDeviceAttendance([], new Date("2026-10-05T07:15:00"))).toMatchObject({
      status: "not_scheduled",
      scheduled: false
    });
  });

  it("assigns an adjacent-window boundary to exactly one configured window", () => {
    const adjacent = [{
      id: "evening",
      name: "Evening",
      windows: [
        { label: "Leave on time", start_time: "17:00", end_time: "18:00" },
        { label: "Leave late", start_time: "18:00", end_time: "18:30" },
      ],
    }];
    expect(resolveDeviceAttendance(adjacent, new Date("2026-10-05T18:00:00"))).toMatchObject({
      sessionName: "Evening", statusLabel: "Leave late", scheduled: true,
    });
  });

  it("leaves a scan unmatched when configured windows overlap", () => {
    const overlapping = [{
      id: "morning",
      name: "Morning",
      windows: [
        { label: "Arrived on time", start_time: "07:00", end_time: "09:09" },
        { label: "Late arrival", start_time: "09:01", end_time: "17:00" },
      ],
    }];
    expect(resolveDeviceAttendance(overlapping, new Date("2026-10-05T09:05:00"))).toMatchObject({
      session: null, status: "not_scheduled", statusLabel: "Overlapping attendance windows",
    });
  });
});


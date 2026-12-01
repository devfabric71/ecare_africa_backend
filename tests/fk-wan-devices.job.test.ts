import { prisma } from "../src/database/prisma";
import * as fkWanDeviceService from "../src/services/fk-wan-device.service";
import { queueAutomaticAttendancePulls } from "../src/jobs/fk-wan-devices.job";

jest.mock("../src/database/prisma", () => ({
  prisma: { fk_wan_devices: { update: jest.fn() } },
}));

jest.mock("../src/services/fk-wan-device.service", () => ({
  hasPendingDeviceCommand: jest.fn(),
  queueFullAttendancePull: jest.fn(),
  queueFullUserPull: jest.fn(),
  saveDeviceBiometricBackup: jest.fn(),
  syncDiscoveredDevices: jest.fn(),
  getAttendanceFromDeviceServer: jest.fn(),
}));

jest.mock("../src/services/attendance/notification.service", () => ({
  sendAttendanceNotification: jest.fn(),
}));

jest.mock("../src/utils/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn() },
}));

const mockedPrisma = prisma as unknown as {
  fk_wan_devices: { update: jest.Mock };
};
const mockedWanService = fkWanDeviceService as jest.Mocked<typeof fkWanDeviceService>;

const assignedDevice = (overrides: Partial<{
  id: bigint;
  device_uid: string;
  school_id: bigint | null;
  is_online: boolean;
  last_logs_pull_at: Date | null;
}> = {}) => ({
  id: 1n,
  device_uid: "terminal-1",
  school_id: 12n,
  is_online: true,
  last_logs_pull_at: null,
  ...overrides,
});

beforeEach(() => {
  jest.clearAllMocks();
  mockedWanService.hasPendingDeviceCommand.mockResolvedValue(false);
  mockedWanService.queueFullAttendancePull.mockResolvedValue({ commandId: "command-1" });
  mockedPrisma.fk_wan_devices.update.mockResolvedValue({});
});

describe("automatic FK attendance log pulls", () => {
  it("queues a pull for every assigned device even when it is currently offline", async () => {
    await queueAutomaticAttendancePulls([
      assignedDevice({ device_uid: "online-terminal", is_online: true }),
      assignedDevice({ id: 2n, device_uid: "offline-terminal", is_online: false }),
      assignedDevice({ id: 3n, device_uid: "unassigned-terminal", school_id: null }),
    ], new Date("2026-11-30T10:00:00.000Z"));

    expect(mockedWanService.queueFullAttendancePull).toHaveBeenCalledTimes(2);
    expect(mockedWanService.queueFullAttendancePull).toHaveBeenCalledWith("online-terminal");
    expect(mockedWanService.queueFullAttendancePull).toHaveBeenCalledWith("offline-terminal");
    expect(mockedPrisma.fk_wan_devices.update).toHaveBeenCalledTimes(2);
  });

  it("retries an old pending pull for an online assigned device", async () => {
    mockedWanService.hasPendingDeviceCommand.mockResolvedValue(true);

    await queueAutomaticAttendancePulls([
      assignedDevice({
        is_online: true,
        last_logs_pull_at: new Date("2026-11-30T09:58:00.000Z"),
      }),
    ], new Date("2026-11-30T10:00:00.000Z"));

    expect(mockedWanService.queueFullAttendancePull).toHaveBeenCalledWith("terminal-1");
  });

  it("does not enqueue a duplicate command while a recent pull is pending", async () => {
    mockedWanService.hasPendingDeviceCommand.mockResolvedValue(true);

    await queueAutomaticAttendancePulls([
      assignedDevice({
        is_online: true,
        last_logs_pull_at: new Date("2026-11-30T09:59:55.000Z"),
      }),
    ], new Date("2026-11-30T10:00:00.000Z"));

    expect(mockedWanService.queueFullAttendancePull).not.toHaveBeenCalled();
  });

  it("uses the two-second automatic pull cadence", async () => {
    await queueAutomaticAttendancePulls([
      assignedDevice({
        is_online: true,
        last_logs_pull_at: new Date("2026-11-30T09:59:58.000Z"),
      }),
    ], new Date("2026-11-30T10:00:00.000Z"));

    expect(mockedWanService.queueFullAttendancePull).toHaveBeenCalledWith("terminal-1");
  });
});

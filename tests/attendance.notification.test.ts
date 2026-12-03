import { sendAttendanceNotification } from '../src/services/attendance/notification.service';
import { prisma } from '../src/database/prisma';
import { sendSMS } from '../src/services/notification/sender.service';

jest.mock('../src/database/prisma', () => ({
  prisma: {
    schools: { findFirst: jest.fn() },
    students: { findFirst: jest.fn() },
    student_parent_links: { findFirst: jest.fn() },
    attendance_sms_mappings: { findFirst: jest.fn() },
    notification_templates: { findFirst: jest.fn(), create: jest.fn() }
  }
}));

jest.mock('../src/services/notification/sender.service', () => ({
  sendSMS: jest.fn()
}));

describe('sendAttendanceNotification', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('sends a parent SMS for Ugandan schools when attendance is recorded', async () => {
    (prisma.schools.findFirst as jest.Mock).mockResolvedValue({
      id: BigInt(1),
      country: 'Uganda',
      has_bulk_sms: true
    });
    (prisma.students.findFirst as jest.Mock).mockResolvedValue({
      first_name: 'Amina',
      last_name: 'Kato'
    });
    (prisma.student_parent_links.findFirst as jest.Mock).mockResolvedValue({
      parent: {
        id: BigInt(2),
        first_name: 'Jane',
        last_name: 'Kato',
        phone: '+256773666640'
      }
    });
    (prisma.notification_templates.findFirst as jest.Mock).mockResolvedValue(null);
    (prisma.notification_templates.create as jest.Mock).mockResolvedValue({
      id: BigInt(99),
      body_en: 'Education Care\nAttendance: Your child, ${student_name}, has safely arrived at school and checked in at ${time}. Thank you.'
    });
    (sendSMS as jest.Mock).mockResolvedValue({ id: 'log-1' });

    const result = await sendAttendanceNotification({
      schoolId: '1',
      studentId: '10',
      kind: 'school_entry',
      occurredAt: new Date('2026-07-05T08:15:00Z')
    });

    expect(sendSMS).toHaveBeenCalledWith(
      '+256773666640',
      expect.stringContaining('Attendance: Your child, Amina Kato'),
      undefined,
      '1',
      expect.objectContaining({ recipientType: 'parent', triggerType: 'school_entry', templateId: BigInt(99) })
    );
    expect(sendSMS).toHaveBeenCalledWith(
      '+256773666640',
      expect.stringMatching(/Date: \d{2}\/\d{2}\/\d{4}/),
      undefined,
      '1',
      expect.objectContaining({ recipientType: 'parent', triggerType: 'school_entry', templateId: BigInt(99) })
    );
    expect(sendSMS).toHaveBeenCalledWith(
      '+256773666640',
      expect.stringMatching(/Time: \d{2}:\d{2}/),
      undefined,
      '1',
      expect.objectContaining({ recipientType: 'parent', triggerType: 'school_entry', templateId: BigInt(99) })
    );
    expect(result).toEqual({ id: 'log-1' });
  });

  it('uses the attendance result template for an SMS-enabled session without requiring a separate mapping', async () => {
    (prisma.schools.findFirst as jest.Mock).mockResolvedValue({ id: BigInt(1) });
    (prisma.students.findFirst as jest.Mock).mockResolvedValue({ first_name: 'Amina', last_name: 'Kato' });
    (prisma.student_parent_links.findFirst as jest.Mock).mockResolvedValue({
      parent: { id: BigInt(2), first_name: 'Jane', last_name: 'Kato', phone: '+256773666640' }
    });
    (prisma.attendance_sms_mappings.findFirst as jest.Mock).mockResolvedValue(null);
    (prisma.notification_templates.findFirst as jest.Mock).mockResolvedValue(null);
    (prisma.notification_templates.create as jest.Mock).mockResolvedValue({
      id: BigInt(99),
      body_en: 'Attendance: ${student_name} · ${window_label}'
    });
    (sendSMS as jest.Mock).mockResolvedValue({ id: 'log-session' });

    const result = await sendAttendanceNotification({
      schoolId: '1',
      studentId: '10',
      kind: 'school_entry',
      occurredAt: new Date('2026-11-30T08:15:00Z'),
      sourceType: 'gate_device',
      scopeKey: 'device-1',
      context: {
        session_sms_enabled: true,
        session_name: 'Morning',
        window_label: 'Arrived on time',
        window_start: '07:00',
        window_end: '09:00'
      }
    });

    expect(sendSMS).toHaveBeenCalledWith(
      '+256773666640',
      expect.stringContaining('Attendance: Amina Kato · Arrived on time'),
      undefined,
      '1',
      expect.objectContaining({ recipientType: 'parent', triggerType: 'school_entry', templateId: BigInt(99) })
    );
    // Short SMS: no session name or window time range, and the label is not repeated.
    const sentMessage = (sendSMS as jest.Mock).mock.calls[0][1] as string;
    expect(sentMessage).not.toContain('Session:');
    expect(sentMessage).not.toContain('07:00-09:00');
    expect(sentMessage.match(/Arrived on time/g)).toHaveLength(1);
    expect(result).toEqual({ id: 'log-session' });
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('does not send an SMS for non-Ugandan schools', async () => {
    (prisma.schools.findFirst as jest.Mock).mockResolvedValue({
      id: BigInt(1),
      country: 'Kenya',
      has_bulk_sms: true
    });

    const result = await sendAttendanceNotification({
      schoolId: '1',
      studentId: '10',
      kind: 'school_entry',
      occurredAt: new Date('2026-07-05T08:15:00Z')
    });

    expect(sendSMS).not.toHaveBeenCalled();
    expect(result).toBeNull();
  });
});

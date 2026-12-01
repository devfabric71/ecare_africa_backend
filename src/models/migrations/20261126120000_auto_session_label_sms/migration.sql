INSERT INTO "notification_templates" ("school_id", "name", "slug", "trigger_type", "body_en", "variables", "is_active", "created_at", "updated_at")
SELECT NULL,
       'Auto Sessions Label Status Detect.',
       'auto-sessions-label-status-detect',
       'device_session_auto',
       'Attendance update for ${student_name}: ${status_label} (${session_name}, ${window_start}-${window_end}). Date: ${date} Time: ${time}',
       '{"student_name":"Student name","status_label":"Configured attendance window label","session_name":"Matched session","window_start":"Window start time","window_end":"Window end time","date":"Scan date","time":"Scan time"}'::jsonb,
       TRUE, NOW(), NOW()
WHERE NOT EXISTS (SELECT 1 FROM "notification_templates" WHERE "school_id" IS NULL AND "slug" = 'auto-sessions-label-status-detect');

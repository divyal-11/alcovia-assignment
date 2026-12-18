import { requireSessionAccess, requireStudentAccess } from "../auth.js";
import {
  formatIstIso,
  getIstDateKey,
  getIstMonthKey,
  parseIsoDatetime
} from "../dates.js";
import { invalidRequest, needsClarification } from "../errors.js";
import {
  appendActionLog,
  getState,
  nextFeedbackId,
  nextTaskId,
  toPublicSession
} from "../store.js";
import type { Caller, PublicSession } from "../types.js";

const TWELVE_HOURS_MS = 12 * 60 * 60 * 1000;
const WINTER_BREAK_START = "2026-12-30";
const WINTER_BREAK_END = "2027-01-03";
const MAX_RESCHEDULES_PER_MONTH = 3;

export function rescheduleSession(
  caller: Caller,
  args: { session_id: string; new_datetime: string }
): { session: PublicSession } {
  // 1. Authorization first so unauthorized callers never learn session status/timing.
  const session = requireSessionAccess(caller, args.session_id);
  const state = getState();
  const student = state.students.get(session.student_id);

  // 2. Student and session state preconditions.
  if (student?.status === "paused") {
    throw invalidRequest(
      `Cannot reschedule session '${session.session_id}' while student '${session.student_id}' is paused.`
    );
  }
  if (session.status === "completed") {
    throw invalidRequest(
      `Cannot reschedule session '${session.session_id}' because it is already completed.`
    );
  }
  if (session.status === "cancelled") {
    throw invalidRequest(
      `Cannot reschedule session '${session.session_id}' because it is cancelled.`
    );
  }
  if (session.status !== "scheduled") {
    throw invalidRequest(
      `Cannot reschedule session '${session.session_id}' with status '${session.status}'.`
    );
  }

  // Catch stale records still marked "scheduled" whose start time is before meta.now (e.g. S006).
  if (session.startMs <= state.nowMs) {
    throw invalidRequest(
      `Cannot reschedule session '${session.session_id}' because its scheduled time (${session.start}) is already in the past.`
    );
  }

  // Policy F017: at least 12 hours' notice before the scheduled session start (e.g. blocks S007).
  if (session.startMs - state.nowMs < TWELVE_HOURS_MS) {
    throw invalidRequest(
      `Cannot reschedule session '${session.session_id}' with less than 12 hours' notice (starts at ${session.start}, current time is ${state.nowIso}).`
    );
  }

  // 3. Validate target datetime (explicit timezone required; never guess IST vs UTC).
  const parsedNew = parseIsoDatetime(args.new_datetime);
  if (!parsedNew) {
    throw invalidRequest(
      `Invalid new_datetime '${args.new_datetime}'. Expected ISO-8601 format such as 2026-12-28T17:30:00+05:30.`
    );
  }
  if (!parsedNew.hasTimezone) {
    throw needsClarification(
      "new_datetime is missing a timezone offset (for example '+05:30'). Please confirm the date and time with timezone."
    );
  }

  if (parsedNew.ms <= state.nowMs) {
    throw invalidRequest(
      `new_datetime (${formatIstIso(parsedNew.ms)}) must be in the future relative to ${state.nowIso}.`
    );
  }
  if (parsedNew.ms === session.startMs) {
    throw invalidRequest("new_datetime is identical to the current session start time.");
  }

  // Policy F016: no sessions from 30 December to 3 January (IST).
  // Checked against BOTH start and end of the target slot so moving S068 *out* of the break
  // is allowed, while a Dec 29 late-night slot spilling into Dec 30 is blocked.
  const newEndMs = parsedNew.ms + session.duration_min * 60_000;
  const newDateKey = getIstDateKey(parsedNew.ms);
  const newEndDateKey = getIstDateKey(newEndMs - 1);
  if (
    (newDateKey >= WINTER_BREAK_START && newDateKey <= WINTER_BREAK_END) ||
    (newEndDateKey >= WINTER_BREAK_START && newEndDateKey <= WINTER_BREAK_END)
  ) {
    throw invalidRequest(
      `Cannot schedule a session overlapping the winter break (${WINTER_BREAK_START} to ${WINTER_BREAK_END}).`
    );
  }

  // Policy F017: maximum 3 reschedules per student per calendar month (IST).
  const monthKey = `${session.student_id}:${getIstMonthKey(state.nowMs)}`;
  const usedCount = state.rescheduleCounts.get(monthKey) ?? 0;
  if (usedCount >= MAX_RESCHEDULES_PER_MONTH) {
    throw invalidRequest(
      `Student '${session.student_id}' has reached the limit of ${MAX_RESCHEDULES_PER_MONTH} reschedules this month.`
    );
  }

  // 4. Prevent overlapping sessions for either the student or the mentor.
  // Uses half-open intervals [start, end) so back-to-back sessions are permitted.
  for (const other of state.sessions.values()) {
    if (other.session_id === session.session_id) continue;
    if (other.status === "cancelled") continue;

    const otherEndMs = other.startMs + other.duration_min * 60_000;
    const overlaps = parsedNew.ms < otherEndMs && other.startMs < newEndMs;
    if (!overlaps) continue;

    if (other.student_id === session.student_id) {
      throw invalidRequest(
        `new_datetime conflicts with student '${session.student_id}'s existing session (${other.session_id} at ${other.start}).`
      );
    }
    if (other.mentor_id === session.mentor_id) {
      // Never reveal another student's session_id or exact booked slot.
      throw invalidRequest(
        `new_datetime conflicts with mentor ${session.mentor_name}'s availability at that time.`
      );
    }
  }

  // 5. Log first, then commit mutation so a logging failure cannot leave partial state.
  const oldStart = session.start;
  const newStart = formatIstIso(parsedNew.ms);

  appendActionLog({
    timestamp: state.nowIso,
    tool: "reschedule_session",
    caller_id: caller.callerId,
    role: caller.role,
    student_id: session.student_id,
    details: {
      session_id: session.session_id,
      old_start: oldStart,
      new_start: newStart
    }
  });

  session.startMs = parsedNew.ms;
  session.start = newStart;
  state.rescheduleCounts.set(monthKey, usedCount + 1);

  return { session: toPublicSession(session) };
}

export function escalateToCoach(
  caller: Caller,
  args: { student_id?: string; reason: string; summary: string }
): {
  task: {
    task_id: string;
    student_id: string;
    coach_id: string;
    reason: string;
  };
} {
  const student = requireStudentAccess(caller, args.student_id);
  const reason = args.reason.trim();
  const summary = args.summary.trim();

  if (!reason) {
    throw invalidRequest("reason must be a non-empty string.");
  }
  if (!summary) {
    throw invalidRequest("summary must be a non-empty string.");
  }

  const state = getState();
  const taskId = nextTaskId();

  appendActionLog({
    timestamp: state.nowIso,
    tool: "escalate_to_coach",
    caller_id: caller.callerId,
    role: caller.role,
    student_id: student.student_id,
    details: {
      task_id: taskId,
      coach_id: student.coach_id,
      reason,
      summary
    }
  });

  return {
    task: {
      task_id: taskId,
      student_id: student.student_id,
      coach_id: student.coach_id,
      reason
    }
  };
}

export function logFeedback(
  caller: Caller,
  args: { student_id?: string; text: string }
): {
  feedback: {
    feedback_id: string;
    student_id: string;
  };
} {
  const student = requireStudentAccess(caller, args.student_id);
  const text = args.text.trim();

  if (!text) {
    throw invalidRequest("text must be a non-empty string.");
  }

  const state = getState();
  const feedbackId = nextFeedbackId();

  appendActionLog({
    timestamp: state.nowIso,
    tool: "log_feedback",
    caller_id: caller.callerId,
    role: caller.role,
    student_id: student.student_id,
    details: {
      feedback_id: feedbackId,
      text
    }
  });

  return {
    feedback: {
      feedback_id: feedbackId,
      student_id: student.student_id
    }
  };
}

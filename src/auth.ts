import { forbidden, invalidRequest, needsClarification, notFound } from "./errors.js";
import { getState, type NormalizedSession } from "./store.js";
import type { Caller, RawStudent, Role } from "./types.js";

// Verifies that caller_id exists and genuinely holds the claimed role.
// Never trusts caller-supplied role or student_id without checking loaded records.
export function authenticateCaller(callerId: string, role: Role): Caller {
  const id = callerId.trim();
  if (!id) {
    throw forbidden("Caller identity is required.");
  }

  const state = getState();
  if (role === "teen") {
    if (!state.students.has(id)) {
      throw forbidden(`Unknown teen caller_id '${id}'.`);
    }
    return { callerId: id, role };
  }

  if (role === "parent") {
    if (!state.parents.has(id)) {
      throw forbidden(`Unknown parent caller_id '${id}'.`);
    }
    return { callerId: id, role };
  }

  if (role === "coach") {
    if (!state.coaches.has(id)) {
      throw forbidden(`Unknown coach caller_id '${id}'.`);
    }
    return { callerId: id, role };
  }

  throw forbidden(`Unsupported role '${String(role)}'.`);
}

// Returns the student_ids that an authenticated caller is permitted to access.
// Enforces bidirectional link agreement for parents and coaches (fail-closed).
export function getAccessibleStudentIds(caller: Caller): string[] {
  const state = getState();

  if (caller.role === "teen") {
    return state.students.has(caller.callerId) ? [caller.callerId] : [];
  }

  if (caller.role === "parent") {
    const parent = state.parents.get(caller.callerId);
    if (!parent) return [];
    return parent.student_ids.filter((sid) => {
      const student = state.students.get(sid);
      return student !== undefined && student.parent_ids.includes(caller.callerId);
    });
  }

  const coach = state.coaches.get(caller.callerId);
  if (!coach) return [];
  return coach.student_ids.filter((sid) => {
    const student = state.students.get(sid);
    return student !== undefined && student.coach_id === caller.callerId;
  });
}

// Single source of truth for student-level authorization across all read and action tools.
export function canAccessStudent(caller: Caller, studentId: string): boolean {
  const state = getState();
  const student = state.students.get(studentId);
  if (!student) return false;

  if (caller.role === "teen") {
    return caller.callerId === student.student_id;
  }

  if (caller.role === "parent") {
    const parent = state.parents.get(caller.callerId);
    return (
      parent !== undefined &&
      parent.student_ids.includes(student.student_id) &&
      student.parent_ids.includes(caller.callerId)
    );
  }

  const coach = state.coaches.get(caller.callerId);
  return (
    coach !== undefined &&
    coach.student_ids.includes(student.student_id) &&
    student.coach_id === caller.callerId
  );
}

// Single source of truth for internal FAQ visibility (e.g. F020 retention discount, F021 SLA).
export function canViewInternalFaqs(caller: Caller): boolean {
  return caller.role === "coach";
}

// Enforces student access for any tool targeting a student_id.
// - Omitted by a multi-student caller -> needs_clarification (never guesses)
// - Omitted by a single-student caller -> invalid_request
// - Nonexistent student -> not_found
// - Existing student outside caller's scope -> forbidden
export function requireStudentAccess(caller: Caller, studentId?: string): RawStudent {
  if (studentId === undefined) {
    const accessible = getAccessibleStudentIds(caller);
    if (accessible.length > 1) {
      throw needsClarification(
        `Multiple students are accessible to this caller (${accessible.join(", ")}). Please specify student_id.`
      );
    }
    throw invalidRequest("Missing required argument: student_id.");
  }

  const trimmed = studentId.trim();
  if (!trimmed) {
    throw invalidRequest("student_id must be a non-empty string.");
  }

  const state = getState();
  const student = state.students.get(trimmed);
  if (!student) {
    throw notFound(`Student '${trimmed}' was not found.`);
  }

  if (!canAccessStudent(caller, student.student_id)) {
    throw forbidden(
      `Caller '${caller.callerId}' (${caller.role}) is not authorized to access student '${student.student_id}'.`
    );
  }

  return student;
}

// Enforces session access by resolving the session first, then delegating to requireStudentAccess.
export function requireSessionAccess(caller: Caller, sessionId: string): NormalizedSession {
  const trimmed = sessionId.trim();
  if (!trimmed) {
    throw invalidRequest("session_id must be a non-empty string.");
  }

  const state = getState();
  const session = state.sessions.get(trimmed);
  if (!session) {
    throw notFound(`Session '${trimmed}' was not found.`);
  }

  if (!canAccessStudent(caller, session.student_id)) {
    throw forbidden(
      `Caller '${caller.callerId}' (${caller.role}) is not authorized to access session '${session.session_id}'.`
    );
  }
  return session;
}

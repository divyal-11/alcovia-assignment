export type Role = "teen" | "parent" | "coach";

export type ErrorCode =
  | "forbidden"
  | "not_found"
  | "invalid_request"
  | "needs_clarification";

export interface Caller {
  callerId: string;
  role: Role;
}

export interface ToolSuccess<T = unknown> {
  ok: true;
  data: T;
}

export interface ToolFailure {
  ok: false;
  error: {
    code: ErrorCode;
    message: string;
  };
}

export type ToolResponse<T = unknown> = ToolSuccess<T> | ToolFailure;

//Raw shapes from data/*.json

export interface RawStudent {
  student_id: string;
  name: string;
  grade: number;
  coach_id: string;
  parent_ids: string[];
  status: string; // "active" | "paused" (ST013 is paused)
  joined_on: string;
  phone: string;
}

export interface ParentRecord {
  parent_id: string;
  name: string;
  student_ids: string[];
  phone: string;
  email: string;
}

export interface CoachRecord {
  coach_id: string;
  name: string;
  email: string;
  student_ids: string[];
}

export interface MilestoneRecord {
  milestone_id: string;
  title: string;
  status: string; // "done" | "in_progress" | "not_started"
  due_date: string;
}

export interface GoalRecord {
  goal_id: string;
  title: string;
  milestones: MilestoneRecord[];
}

export interface RoadmapRecord {
  student_id: string;
  updated_at: string;
  goals: GoalRecord[];
}

export interface RawSession {
  session_id: string;
  student_id: string;
  mentor_id: string;
  mentor_name: string;
  type: string;
  start: string;
  duration_min: number;
  status: string; // "scheduled" | "completed" | "cancelled"
  internal_note: string | null;
  summary_for_family: string | null;
}

export interface ProgressLogRecord {
  log_id: string;
  student_id: string;
  date: string;
  text: string;
  logged_by: string;
}

export interface FaqRecord {
  faq_id: string;
  question: string;
  answer: string;
  category: string;
  updated_at: string;
  audience: string; // "all" | "internal"
}

export interface MetaRecord {
  now: string;
  timezone: string;
  note?: string;
}

// --- Sanitized public output shapes (match sample_calls.json) ---

export interface PublicStudent {
  student_id: string;
  name: string;
  grade: number;
  coach_id: string;
  status: string;
}

export interface PublicSession {
  session_id: string;
  student_id: string;
  type: string;
  mentor_name: string;
  start: string;
  duration_min: number;
  status: string;
  summary: string | null;
}

export interface PublicProgressEntry {
  log_id: string;
  student_id: string;
  date: string;
  text: string;
}

export interface PublicFaq {
  faq_id: string;
  question: string;
  answer: string;
  updated_at: string;
}

export interface ActionLogEntry {
  timestamp: string;
  tool: "reschedule_session" | "escalate_to_coach" | "log_feedback";
  caller_id: string;
  role: Role;
  student_id: string;
  details: Record<string, unknown>;
}
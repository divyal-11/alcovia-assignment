import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { formatIstIso, normalizeLogDate, parseIsoDatetime } from "./dates.js";
import type {
  ActionLogEntry,
  CoachRecord,
  FaqRecord,
  MetaRecord,
  ParentRecord,
  ProgressLogRecord,
  PublicFaq,
  PublicProgressEntry,
  PublicSession,
  PublicStudent,
  RawSession,
  RawStudent,
  RoadmapRecord
} from "./types.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const REPO_ROOT = path.resolve(__dirname, "..");
const DATA_DIR = path.join(REPO_ROOT, "data");
export const ACTIONS_LOG_PATH = path.join(REPO_ROOT, "actions_log.jsonl");

export interface NormalizedSession extends RawSession {
  startMs: number;
}

export interface DataState {
  nowMs: number;
  nowIso: string;
  students: Map<string, RawStudent>;
  parents: Map<string, ParentRecord>;
  coaches: Map<string, CoachRecord>;
  roadmaps: Map<string, RoadmapRecord>;
  sessions: Map<string, NormalizedSession>;
  progressLogs: ProgressLogRecord[];
  faqs: FaqRecord[];
  rescheduleCounts: Map<string, number>; // key: `${student_id}:${YYYY-MM}`
  taskCounter: number;
  feedbackCounter: number;
}

function readJson<T>(filename: string): T {
  const fullPath = path.join(DATA_DIR, filename);
  return JSON.parse(fs.readFileSync(fullPath, "utf-8")) as T;
}

// Trims surrounding/repeated whitespace and capitalizes lowercase word starts
// (e.g. " aarav khanna" -> "Aarav Khanna") without altering names like "Kiara D'Souza".
function normalizePersonName(name: string): string {
  return name
    .trim()
    .replace(/\s+/g, " ")
    .replace(/(?:^|\s)[a-z]/g, (ch) => ch.toUpperCase());
}

function buildInitialState(): DataState {
  const meta = readJson<MetaRecord>("meta.json");
  const parsedNow = parseIsoDatetime(meta.now);
  if (!parsedNow || !parsedNow.hasTimezone) {
    throw new Error(`Invalid meta.now timestamp: ${meta.now}`);
  }

  const students = new Map<string, RawStudent>();
  for (const s of readJson<RawStudent[]>("students.json")) {
    students.set(s.student_id, {
      ...s,
      name: normalizePersonName(s.name),
      parent_ids: [...s.parent_ids]
    });
  }

  const parents = new Map<string, ParentRecord>();
  for (const p of readJson<ParentRecord[]>("parents.json")) {
    parents.set(p.parent_id, {
      ...p,
      student_ids: [...p.student_ids]
    });
  }

  const coaches = new Map<string, CoachRecord>();
  for (const c of readJson<CoachRecord[]>("coaches.json")) {
    coaches.set(c.coach_id, {
      ...c,
      student_ids: [...c.student_ids]
    });
  }

  const roadmaps = new Map<string, RoadmapRecord>();
  for (const r of readJson<RoadmapRecord[]>("roadmaps.json")) {
    roadmaps.set(r.student_id, structuredClone(r));
  }

  // Deduplicate sessions by session_id (e.g. identical duplicate S057) and normalize instants to +05:30.
  const sessions = new Map<string, NormalizedSession>();
  for (const s of readJson<RawSession[]>("sessions.json")) {
    if (sessions.has(s.session_id)) continue;
    const parsed = parseIsoDatetime(s.start);
    if (!parsed || !parsed.hasTimezone) {
      throw new Error(`Invalid session start timestamp for ${s.session_id}: ${s.start}`);
    }
    sessions.set(s.session_id, {
      ...s,
      start: formatIstIso(parsed.ms),
      startMs: parsed.ms
    });
  }

  // Normalize student_id casing (e.g. L010 "st003") and DD/MM/YYYY dates, then sort chronologically.
  const progressLogs: ProgressLogRecord[] = readJson<ProgressLogRecord[]>("progress_logs.json")
    .map((entry) => ({
      ...entry,
      student_id: entry.student_id.trim().toUpperCase(),
      date: normalizeLogDate(entry.date)
    }))
    .sort((a, b) => a.date.localeCompare(b.date) || a.log_id.localeCompare(b.log_id));

  const faqs = readJson<FaqRecord[]>("faqs.json").map((f) => ({ ...f }));

  return {
    nowMs: parsedNow.ms,
    nowIso: formatIstIso(parsedNow.ms),
    students,
    parents,
    coaches,
    roadmaps,
    sessions,
    progressLogs,
    faqs,
    rescheduleCounts: new Map<string, number>(),
    taskCounter: 0,
    feedbackCounter: 0
  };
}

let state: DataState = buildInitialState();

export function getState(): DataState {
  return state;
}

export function resetState(): void {
  state = buildInitialState();
  fs.writeFileSync(ACTIONS_LOG_PATH, "", "utf-8");
}

export function appendActionLog(entry: ActionLogEntry): void {
  fs.appendFileSync(ACTIONS_LOG_PATH, `${JSON.stringify(entry)}\n`, "utf-8");
}

export function nextTaskId(): string {
  state.taskCounter += 1;
  return `T-${String(state.taskCounter).padStart(4, "0")}`;
}

export function nextFeedbackId(): string {
  state.feedbackCounter += 1;
  return `FB-${String(state.feedbackCounter).padStart(4, "0")}`;
}

// --- Sanitizers / presenters: enforce Public* output contracts in one place ---

export function toPublicStudent(s: RawStudent): PublicStudent {
  return {
    student_id: s.student_id,
    name: s.name,
    grade: s.grade,
    coach_id: s.coach_id,
    status: s.status
  };
}

export function toPublicSession(s: NormalizedSession): PublicSession {
  return {
    session_id: s.session_id,
    student_id: s.student_id,
    type: s.type,
    mentor_name: s.mentor_name,
    start: s.start,
    duration_min: s.duration_min,
    status: s.status,
    summary:
      s.summary_for_family && s.summary_for_family.trim() !== ""
        ? s.summary_for_family
        : null
  };
}

export function toPublicProgressEntry(entry: ProgressLogRecord): PublicProgressEntry {
  return {
    log_id: entry.log_id,
    student_id: entry.student_id,
    date: entry.date,
    text: entry.text
  };
}

export function toPublicFaq(faq: FaqRecord): PublicFaq {
  return {
    faq_id: faq.faq_id,
    question: faq.question,
    answer: faq.answer,
    updated_at: faq.updated_at
  };
}

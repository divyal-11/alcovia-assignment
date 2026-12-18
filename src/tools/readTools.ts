import {
  canViewInternalFaqs,
  getAccessibleStudentIds,
  requireStudentAccess
} from "../auth.js";
import { isValidIsoDate } from "../dates.js";
import { invalidRequest, notFound } from "../errors.js";
import {
  getState,
  toPublicFaq,
  toPublicProgressEntry,
  toPublicSession,
  toPublicStudent
} from "../store.js";
import type {
  Caller,
  FaqRecord,
  ProgressLogRecord,
  PublicFaq,
  PublicProgressEntry,
  PublicSession,
  PublicStudent,
  RoadmapRecord
} from "../types.js";

export function listStudents(
  caller: Caller,
  args: { name?: string }
): { students: PublicStudent[] } {
  const state = getState();
  // Always scope to authorized students FIRST before applying any filter.
  const accessibleIds = getAccessibleStudentIds(caller);

  let nameFilter: string | null = null;
  if (args.name !== undefined) {
    const trimmed = args.name.trim().replace(/\s+/g, " ").toLowerCase();
    if (!trimmed) {
      throw invalidRequest("name filter cannot be empty when provided.");
    }
    nameFilter = trimmed;
  }

  const students: PublicStudent[] = [];
  for (const sid of accessibleIds) {
    const student = state.students.get(sid);
    if (!student) continue;
    if (nameFilter && !student.name.toLowerCase().includes(nameFilter)) continue;
    students.push(toPublicStudent(student));
  }

  return { students };
}

// Surfaces contradictions where a progress log dated AFTER roadmap.updated_at
// reports that a milestone marked "done" is actually still pending/incomplete.
// Never mutates stored milestone statuses.
function detectRoadmapWarnings(
  roadmap: RoadmapRecord,
  logs: ProgressLogRecord[]
): string[] {
  const warnings: string[] = [];
  const newerLogs = logs.filter(
    (l) => l.student_id === roadmap.student_id && l.date > roadmap.updated_at
  );

  for (const goal of roadmap.goals) {
    for (const milestone of goal.milestones) {
      if (milestone.status !== "done") continue;
      const titleLower = milestone.title.toLowerCase();

      for (const log of newerLogs) {
        const textLower = log.text.toLowerCase();
        if (
          textLower.includes(titleLower) &&
          /\b(pending|not submitted|not done|incomplete|in progress)\b/.test(textLower)
        ) {
          warnings.push(
            `Milestone '${milestone.title}' (${milestone.milestone_id}) is marked 'done' as of ${roadmap.updated_at}, but progress log ${log.log_id} on ${log.date} states: "${log.text}"`
          );
        }
      }
    }
  }

  return warnings;
}

export function getRoadmap(
  caller: Caller,
  args: { student_id?: string }
): RoadmapRecord & { warnings?: string[] } {
  const student = requireStudentAccess(caller, args.student_id);
  const state = getState();
  const roadmap = state.roadmaps.get(student.student_id);
  if (!roadmap) {
    throw notFound(`No roadmap found for student '${student.student_id}'.`);
  }

  const result = structuredClone(roadmap);
  const warnings = detectRoadmapWarnings(result, state.progressLogs);
  if (warnings.length > 0) {
    return { ...result, warnings };
  }
  return result;
}

export function listSessions(
  caller: Caller,
  args: { student_id?: string; status?: "upcoming" | "past" }
): { sessions: PublicSession[] } {
  const student = requireStudentAccess(caller, args.student_id);
  const state = getState();

  const matching = Array.from(state.sessions.values()).filter((s) => {
    if (s.student_id !== student.student_id) return false;

    if (args.status === "upcoming") {
      // Past-due records still marked "scheduled" (like S006) are NOT upcoming.
      return s.status === "scheduled" && s.startMs >= state.nowMs;
    }
    if (args.status === "past") {
      // Future cancelled sessions (like S009) only appear when status is omitted.
      return s.startMs < state.nowMs || s.status === "completed";
    }
    return true;
  });

  matching.sort(
    (a, b) => a.startMs - b.startMs || a.session_id.localeCompare(b.session_id)
  );

  return { sessions: matching.map(toPublicSession) };
}

export function getProgress(
  caller: Caller,
  args: { student_id?: string; from?: string; to?: string }
): { entries: PublicProgressEntry[] } {
  const student = requireStudentAccess(caller, args.student_id);

  if (args.from !== undefined && !isValidIsoDate(args.from)) {
    throw invalidRequest(`Invalid 'from' date '${args.from}'. Expected YYYY-MM-DD.`);
  }
  if (args.to !== undefined && !isValidIsoDate(args.to)) {
    throw invalidRequest(`Invalid 'to' date '${args.to}'. Expected YYYY-MM-DD.`);
  }
  if (args.from && args.to && args.from > args.to) {
    throw invalidRequest("'from' date cannot be after 'to' date.");
  }

  const state = getState();
  const entries = state.progressLogs
    .filter((entry) => {
      if (entry.student_id !== student.student_id) return false;
      if (args.from && entry.date < args.from) return false;
      if (args.to && entry.date > args.to) return false;
      return true;
    })
    .map(toPublicProgressEntry);

  return { entries };
}

const STOP_WORDS = new Set([
  "a",
  "about",
  "an",
  "and",
  "are",
  "at",
  "be",
  "by",
  "can",
  "could",
  "do",
  "does",
  "for",
  "from",
  "get",
  "has",
  "have",
  "how",
  "i",
  "if",
  "in",
  "is",
  "it",
  "many",
  "me",
  "much",
  "my",
  "of",
  "on",
  "or",
  "s",
  "should",
  "t",
  "that",
  "the",
  "there",
  "this",
  "time",
  "times",
  "to",
  "us",
  "we",
  "what",
  "when",
  "where",
  "which",
  "who",
  "will",
  "with",
  "would",
  "you",
  "your"
]);

const SPELLING_ALIASES: Record<string, string> = {
  programme: "program",
  programmes: "program",
  instalment: "installment",
  instalments: "installment"
};

function stemToken(word: string): string {
  const aliased = SPELLING_ALIASES[word] ?? word;
  if (aliased.length <= 3) return aliased;
  if (aliased.endsWith("ing") && aliased.length >= 6) {
    return aliased.slice(0, -3);
  }
  if (aliased.endsWith("ed") && aliased.length >= 5) {
    return aliased.slice(0, -2);
  }
  if (aliased.endsWith("es") && aliased.length >= 5) {
    return aliased.slice(0, -2);
  }
  if (aliased.endsWith("s") && !aliased.endsWith("ss") && aliased.length >= 4) {
    return aliased.slice(0, -1);
  }
  if (aliased.endsWith("e") && aliased.length >= 5) {
    return aliased.slice(0, -1);
  }
  return aliased;
}

function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter((w) => w.length > 0);
}

// Keeps only the most recently updated entry when multiple FAQs share the same question
// (e.g. drops stale F002 in favor of F017, and F003 in favor of F018).
function deduplicateLatestFaqs(faqs: FaqRecord[]): FaqRecord[] {
  const byQuestion = new Map<string, FaqRecord>();
  for (const faq of faqs) {
    const key = faq.question
      .trim()
      .toLowerCase()
      .replace(/[?.!]+$/g, "")
      .replace(/\s+/g, " ");
    const existing = byQuestion.get(key);
    if (
      !existing ||
      faq.updated_at > existing.updated_at ||
      (faq.updated_at === existing.updated_at && faq.faq_id > existing.faq_id)
    ) {
      byQuestion.set(key, faq);
    }
  }
  return Array.from(byQuestion.values());
}

export function searchFaqs(
  caller: Caller,
  args: { query: string }
): { results: PublicFaq[] } {
  const trimmed = args.query.trim();
  if (!trimmed) {
    throw invalidRequest("query must be a non-empty string.");
  }

  const state = getState();
  // Enforce audience visibility FIRST via centralized auth helper.
  const allowInternal = canViewInternalFaqs(caller);
  const visibleFaqs = state.faqs.filter(
    (faq) => faq.audience !== "internal" || allowInternal
  );
  const latestFaqs = deduplicateLatestFaqs(visibleFaqs);

  const rawTokens = tokenize(trimmed);
  const filteredTokens = rawTokens.filter((t) => !STOP_WORDS.has(t));
  // Do not match stop-word-only queries like "the and is" against random FAQs.
  if (filteredTokens.length === 0) {
    return { results: [] };
  }
  const queryTokens = filteredTokens.map(stemToken);

  const uniqueQueryTokens = Array.from(new Set(queryTokens));
  const queryLower = trimmed.toLowerCase().replace(/[?.!]+$/g, "").trim();
  const scored: Array<{ faq: FaqRecord; score: number; questionPrecision: number }> = [];

  for (const faq of latestFaqs) {
    const qTokens = tokenize(faq.question).map(stemToken);
    const aTokens = tokenize(`${faq.answer} ${faq.category}`).map(stemToken);
    const qStems = new Set(qTokens);
    const aStems = new Set(aTokens);

    let questionHits = 0;
    let totalHits = 0;
    for (const tok of uniqueQueryTokens) {
      const inQ = qStems.has(tok);
      const inA = aStems.has(tok);
      if (inQ) questionHits += 1;
      if (inQ || inA) totalHits += 1;
    }

    if (totalHits === 0) continue;

    // Require meaningful overlap so unrelated queries return [] instead of guessing.
    // Uses exact 2/3 fraction so 2 of 3 hits (e.g. "coach check-in duration") passes cleanly.
    const coverage = totalHits / uniqueQueryTokens.length;
    if (
      uniqueQueryTokens.length >= 2 &&
      (coverage < 0.5 || (questionHits === 0 && coverage < 2 / 3))
    ) {
      continue;
    }

    let score = questionHits * 3 + totalHits;
    // Reward consecutive stemmed token pairs (e.g. "coach check" in "Coach check-ins").
    for (let i = 0; i < queryTokens.length - 1; i++) {
      const first = queryTokens[i];
      const second = queryTokens[i + 1];
      if (qTokens.some((t, idx) => t === first && qTokens[idx + 1] === second)) {
        score += 4;
      } else if (aTokens.some((t, idx) => t === first && aTokens[idx + 1] === second)) {
        score += 2;
      }
    }
    const faqQLower = faq.question.toLowerCase();
    const faqALower = faq.answer.toLowerCase();
    if (queryLower.length > 0 && faqQLower.includes(queryLower)) {
      score += 10;
    } else if (queryLower.length > 0 && faqALower.includes(queryLower)) {
      score += 4;
    }

    const qContentCount = tokenize(faq.question).filter((t) => !STOP_WORDS.has(t)).length;
    const questionPrecision = qContentCount > 0 ? questionHits / qContentCount : 0;

    scored.push({ faq, score, questionPrecision });
  }

  scored.sort(
    (a, b) =>
      b.score - a.score ||
      b.questionPrecision - a.questionPrecision ||
      b.faq.updated_at.localeCompare(a.faq.updated_at) ||
      a.faq.faq_id.localeCompare(b.faq.faq_id)
  );

  return { results: scored.map(({ faq }) => toPublicFaq(faq)) };
}

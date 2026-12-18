import { z } from "zod";
import { authenticateCaller } from "../auth.js";
import { invalidRequest, notFound, ToolError } from "../errors.js";
import type { Caller, ToolResponse } from "../types.js";
import {
  escalateToCoach,
  logFeedback,
  rescheduleSession
} from "./actionTools.js";
import {
  getProgress,
  getRoadmap,
  listSessions,
  listStudents,
  searchFaqs
} from "./readTools.js";

export interface ToolDescriptor {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

interface RegisteredTool<TArgs> {
  descriptor: ToolDescriptor;
  schema: z.ZodType<TArgs>;
  handler: (caller: Caller, args: TArgs) => unknown;
}

const requestEnvelopeSchema = z.object({
  caller_id: z.string({ error: "caller_id must be a string." }).min(1, {
    error: "caller_id is required."
  }),
  role: z.enum(["teen", "parent", "coach"], {
    error: "role must be one of 'teen', 'parent', or 'coach'."
  }),
  args: z.record(z.string(), z.unknown()).optional().default({})
});

const ERROR_GUIDE =
  "Errors: 'forbidden' means the caller lacks permission (do not retry or work around it); " +
  "'not_found' means the target record does not exist; " +
  "'invalid_request' means an argument or policy check failed (explain why from error.message); " +
  "'needs_clarification' means ask the user for the missing detail (such as student_id or timezone) before calling again.";

const TOOLS: Record<string, RegisteredTool<any>> = {
  list_students: {
    descriptor: {
      name: "list_students",
      description:
        "List the students this caller is authorized to act for (a teen sees only themselves; a parent sees their linked children; a coach sees their assigned students). " +
        "Call this first when a parent or coach refers to a student by first name or says 'my child' so you can resolve the exact student_id before calling student-specific tools. " +
        "The optional `name` filter is applied only after authorization and returns an empty list if nothing matches. " +
        ERROR_GUIDE,
      parameters: {
        type: "object",
        additionalProperties: false,
        properties: {
          name: {
            type: "string",
            description:
              "Optional case-insensitive full or partial student name filter (e.g. 'Aarav')."
          }
        },
        required: []
      }
    },
    schema: z
      .object({
        name: z.string().optional()
      })
      .strict(),
    handler: (caller, args) => listStudents(caller, args)
  },

  get_roadmap: {
    descriptor: {
      name: "get_roadmap",
      description:
        "Retrieve a student's personal roadmap of goals and milestones with status ('done', 'in_progress', 'not_started') and due dates. " +
        "Use this for questions about goals or remaining milestones—not for dated coach check-in logs (use get_progress for those). " +
        "If newer progress logs contradict a milestone marked 'done', a `warnings` array is included; surface that discrepancy honestly instead of assuming the roadmap is up to date. " +
        "Returns `not_found` if the student does not have a roadmap yet. " +
        ERROR_GUIDE,
      parameters: {
        type: "object",
        additionalProperties: false,
        properties: {
          student_id: {
            type: "string",
            description: "The target student's ID (e.g. 'ST001')."
          }
        },
        required: ["student_id"]
      }
    },
    schema: z
      .object({
        student_id: z.string().optional()
      })
      .strict(),
    handler: (caller, args) => getRoadmap(caller, args)
  },

  list_sessions: {
    descriptor: {
      name: "list_sessions",
      description:
        "List mentoring sessions for a student, sorted chronologically (earliest first) in IST (+05:30). " +
        "Use `status: 'upcoming'` for future scheduled sessions, `status: 'past'` for completed or past-due sessions, or omit `status` to see all sessions including cancelled ones. " +
        "Only family-safe summaries are returned (null when none exists); internal mentor notes are never exposed. " +
        ERROR_GUIDE,
      parameters: {
        type: "object",
        additionalProperties: false,
        properties: {
          student_id: {
            type: "string",
            description: "The target student's ID (e.g. 'ST001')."
          },
          status: {
            type: "string",
            enum: ["upcoming", "past"],
            description:
              "Optional filter: 'upcoming' for future scheduled sessions, 'past' for sessions before now or completed. Omit to return all sessions."
          }
        },
        required: ["student_id"]
      }
    },
    schema: z
      .object({
        student_id: z.string().optional(),
        status: z.enum(["upcoming", "past"]).optional()
      })
      .strict(),
    handler: (caller, args) => listSessions(caller, args)
  },

  get_progress: {
    descriptor: {
      name: "get_progress",
      description:
        "Retrieve dated progress log entries for a student, sorted earliest-first. " +
        "Use this for recent coach check-ins, weekly updates, or progress over a date range—not roadmap milestones (use get_roadmap for those). " +
        "Both `from` and `to` are optional inclusive YYYY-MM-DD dates (`from` must not be after `to`). Returns an empty `entries` list if no logs exist in range. " +
        ERROR_GUIDE,
      parameters: {
        type: "object",
        additionalProperties: false,
        properties: {
          student_id: {
            type: "string",
            description: "The target student's ID (e.g. 'ST012')."
          },
          from: {
            type: "string",
            format: "date",
            description: "Optional inclusive start date in YYYY-MM-DD format."
          },
          to: {
            type: "string",
            format: "date",
            description: "Optional inclusive end date in YYYY-MM-DD format."
          }
        },
        required: ["student_id"]
      }
    },
    schema: z
      .object({
        student_id: z.string().optional(),
        from: z.string().optional(),
        to: z.string().optional()
      })
      .strict(),
    handler: (caller, args) => getProgress(caller, args)
  },

  search_faqs: {
    descriptor: {
      name: "search_faqs",
      description:
        "Search Alcovia program FAQs (rescheduling, refunds, session length, winter break, workshops, privacy, etc.). " +
        "Automatically returns only the latest policy when older entries have been superseded, and restricts internal staff policies to coaches only (teens and parents never see internal FAQs). " +
        "Returns an empty `results` array when no FAQ genuinely answers the query—tell the user the FAQ does not cover it instead of guessing. " +
        ERROR_GUIDE,
      parameters: {
        type: "object",
        additionalProperties: false,
        properties: {
          query: {
            type: "string",
            description:
              "Natural-language question or keywords (e.g. 'how long is a mentor session')."
          }
        },
        required: ["query"]
      }
    },
    schema: z
      .object({
        query: z.string({ error: "query is required." })
      })
      .strict(),
    handler: (caller, args) => searchFaqs(caller, args)
  },

  reschedule_session: {
    descriptor: {
      name: "reschedule_session",
      description:
        "Move an upcoming scheduled session to a new date and time. Updates the schedule immediately and appends the change to actions_log.jsonl. " +
        "Refuses: unauthorized sessions; paused students; completed, cancelled, or past sessions; sessions starting within 12 hours; target times in the past or unchanged; target slots overlapping the winter break (2026-12-30 to 2027-01-03 IST, including late Dec 29 slots ending past midnight; moving a session out of the break is allowed); overlapping student or mentor sessions; or exceeding 3 reschedules per student per calendar month. " +
        "Always pass `new_datetime` with an explicit timezone offset (e.g. '2026-12-28T17:30:00+05:30'). Omitting timezone returns `needs_clarification`. " +
        ERROR_GUIDE,
      parameters: {
        type: "object",
        additionalProperties: false,
        properties: {
          session_id: {
            type: "string",
            description: "The session ID to reschedule (e.g. 'S005')."
          },
          new_datetime: {
            type: "string",
            format: "date-time",
            description:
              "New start timestamp in ISO-8601 format with explicit timezone offset (e.g. '2026-12-28T17:30:00+05:30')."
          }
        },
        required: ["session_id", "new_datetime"]
      }
    },
    schema: z
      .object({
        session_id: z.string({ error: "session_id is required." }),
        new_datetime: z.string({ error: "new_datetime is required." })
      })
      .strict(),
    handler: (caller, args) => rescheduleSession(caller, args)
  },

  escalate_to_coach: {
    descriptor: {
      name: "escalate_to_coach",
      description:
        "Create a follow-up task for the student's assigned guidance coach (coach_id is resolved automatically from student records) and append it to actions_log.jsonl. " +
        "Use when action or human follow-up is needed—such as mentor changes, program pauses, billing issues, or sensitive student wellbeing flags. For passive feedback or complaints with no coach action requested, use log_feedback instead. " +
        ERROR_GUIDE,
      parameters: {
        type: "object",
        additionalProperties: false,
        properties: {
          student_id: {
            type: "string",
            description: "The student's ID (e.g. 'ST009')."
          },
          reason: {
            type: "string",
            description:
              "Short category or reason code (e.g. 'mentor_change', 'programme_pause', 'billing', 'support')."
          },
          summary: {
            type: "string",
            description:
              "Clear, factual summary of the user's request and preferences for the coach."
          }
        },
        required: ["student_id", "reason", "summary"]
      }
    },
    schema: z
      .object({
        student_id: z.string().optional(),
        reason: z.string({ error: "reason is required." }),
        summary: z.string({ error: "summary is required." })
      })
      .strict(),
    handler: (caller, args) => escalateToCoach(caller, args)
  },

  log_feedback: {
    descriptor: {
      name: "log_feedback",
      description:
        "Record feedback or a complaint about a session, workshop, or the program for an authorized student, and append it to actions_log.jsonl. " +
        "Use this to save comments or complaints for review; if the user wants the coach to act or follow up (e.g. mentor change, pause, urgent issue), call escalate_to_coach instead. " +
        ERROR_GUIDE,
      parameters: {
        type: "object",
        additionalProperties: false,
        properties: {
          student_id: {
            type: "string",
            description: "The student's ID (e.g. 'ST010')."
          },
          text: {
            type: "string",
            description: "The feedback or complaint text to record."
          }
        },
        required: ["student_id", "text"]
      }
    },
    schema: z
      .object({
        student_id: z.string().optional(),
        text: z.string({ error: "text is required." })
      })
      .strict(),
    handler: (caller, args) => logFeedback(caller, args)
  }
};

export function getToolDescriptors(): ToolDescriptor[] {
  return Object.values(TOOLS).map((t) => t.descriptor);
}

// Single dispatch pipeline for every POST /tools/:toolName call:
// 1. Lookup tool -> 2. Validate envelope -> 3. Authenticate caller
// 4. Validate strict args -> 5. Execute handler -> 6. Catch ToolError into standard envelope
export function executeTool(toolName: string, rawBody: unknown): ToolResponse {
  try {
    if (!Object.hasOwn(TOOLS, toolName)) {
      throw notFound(`Unknown tool '${toolName}'.`);
    }
    const tool = TOOLS[toolName];

    const envelope = requestEnvelopeSchema.safeParse(rawBody);
    if (!envelope.success) {
      const firstIssue = envelope.error.issues[0];
      throw invalidRequest(firstIssue?.message ?? "Invalid request body.");
    }

    const caller = authenticateCaller(envelope.data.caller_id, envelope.data.role);

    const parsedArgs = tool.schema.safeParse(envelope.data.args);
    if (!parsedArgs.success) {
      const firstIssue = parsedArgs.error.issues[0];
      throw invalidRequest(firstIssue?.message ?? "Invalid tool arguments.");
    }

    const data = tool.handler(caller, parsedArgs.data);
    return { ok: true, data };
  } catch (err) {
    if (err instanceof ToolError) {
      return {
        ok: false,
        error: {
          code: err.code,
          message: err.message
        }
      };
    }

    return {
      ok: false,
      error: {
        code: "invalid_request",
        message: err instanceof Error ? err.message : "Unexpected error."
      }
    };
  }
}

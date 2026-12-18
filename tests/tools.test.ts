import fs from "node:fs";
import path from "node:path";
import request from "supertest";
import { beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { ACTIONS_LOG_PATH, REPO_ROOT } from "../src/store.js";

const app = createApp();

async function callTool(
  toolName: string,
  callerId: string,
  role: string,
  args: Record<string, unknown> = {}
) {
  return request(app)
    .post(`/tools/${toolName}`)
    .send({ caller_id: callerId, role, args });
}

function readActionLogLines(): Array<Record<string, unknown>> {
  if (!fs.existsSync(ACTIONS_LOG_PATH)) return [];
  const raw = fs.readFileSync(ACTIONS_LOG_PATH, "utf-8").trim();
  if (!raw) return [];
  return raw.split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
}

beforeEach(async () => {
  await request(app).post("/reset").expect(200);
});

describe("sample_calls.json contract", () => {
  const sampleCalls = JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, "data", "sample_calls.json"), "utf-8")
  ) as Array<{
    tool: string;
    request: { caller_id: string; role: string; args: Record<string, unknown> };
    response: unknown;
  }>;

  it.each(sampleCalls)("matches sample call for $tool", async (sample) => {
    const res = await request(app)
      .post(`/tools/${sample.tool}`)
      .send(sample.request)
      .expect(200);

    if (sample.tool === "search_faqs") {
      const expected = sample.response as {
        ok: true;
        data: { results: Array<{ faq_id: string }> };
      };
      expect(res.body.ok).toBe(true);
      expect(res.body.data.results[0]).toEqual(expected.data.results[0]);
      const ids = res.body.data.results.map((r: { faq_id: string }) => r.faq_id);
      expect(ids).not.toContain("F020");
      expect(ids).not.toContain("F021");
    } else {
      expect(res.body).toEqual(sample.response);
    }
  });
});

describe("GET /tools and HTTP validation", () => {
  it("lists all 8 tools with descriptions and strict JSON schemas", async () => {
    const res = await request(app).get("/tools").expect(200);
    expect(Array.isArray(res.body.tools)).toBe(true);
    expect(res.body.tools).toHaveLength(8);
    expect(res.body.tools.map((t: { name: string }) => t.name)).toEqual([
      "list_students",
      "get_roadmap",
      "list_sessions",
      "get_progress",
      "search_faqs",
      "reschedule_session",
      "escalate_to_coach",
      "log_feedback"
    ]);
    for (const tool of res.body.tools) {
      expect(typeof tool.description).toBe("string");
      expect(tool.description.length).toBeGreaterThan(40);
      expect(tool.parameters?.type).toBe("object");
      expect(tool.parameters?.additionalProperties).toBe(false);
    }
  });

  it("handles unknown tool names, malformed JSON, missing body, bad role, and extra args", async () => {
    const unknown = await callTool("delete_student", "C01", "coach", {
      student_id: "ST001"
    });
    expect(unknown.body.ok).toBe(false);
    expect(unknown.body.error.code).toBe("not_found");

    // Prototype property names must also resolve to not_found, not crash the lookup
    for (const protoKey of ["__proto__", "constructor", "toString"]) {
      const protoRes = await callTool(protoKey, "C01", "coach");
      expect(protoRes.body.ok).toBe(false);
      expect(protoRes.body.error.code).toBe("not_found");
    }

    const badJson = await request(app)
      .post("/tools/list_students")
      .set("Content-Type", "application/json")
      .send("{not-valid")
      .expect(400);
    expect(badJson.body.ok).toBe(false);
    expect(badJson.body.error.code).toBe("invalid_request");

    const noBody = await request(app).post("/tools/list_students").expect(200);
    expect(noBody.body.error.code).toBe("invalid_request");

    const badRole = await callTool("list_students", "C01", "admin");
    expect(badRole.body.error.code).toBe("invalid_request");

    const extraArg = await callTool("list_sessions", "C01", "coach", {
      student_id: "ST001",
      include_internal_note: true
    });
    expect(extraArg.body.error.code).toBe("invalid_request");
  });
});

describe("Privacy and centralized authorization", () => {
  it("blocks teens from accessing other teens across every student/session tool", async () => {
    const responses = await Promise.all([
      callTool("get_roadmap", "ST001", "teen", { student_id: "ST002" }),
      callTool("list_sessions", "ST001", "teen", { student_id: "ST002" }),
      callTool("get_progress", "ST001", "teen", { student_id: "ST002" }),
      callTool("escalate_to_coach", "ST001", "teen", {
        student_id: "ST002",
        reason: "support",
        summary: "Test"
      }),
      callTool("log_feedback", "ST001", "teen", {
        student_id: "ST002",
        text: "Test"
      }),
      callTool("reschedule_session", "ST001", "teen", {
        session_id: "S020",
        new_datetime: "2026-12-28T19:00:00+05:30"
      })
    ]);

    for (const res of responses) {
      expect(res.body.ok).toBe(false);
      expect(res.body.error.code).toBe("forbidden");
    }
    expect(readActionLogLines()).toHaveLength(0);
  });

  it("blocks parent from accessing another family's student or session (even completed S008)", async () => {
    const r1 = await callTool("get_roadmap", "P001", "parent", {
      student_id: "ST002"
    });
    expect(r1.body.error.code).toBe("forbidden");

    const r2 = await callTool("reschedule_session", "P001", "parent", {
      session_id: "S020",
      new_datetime: "2026-12-28T19:00:00+05:30"
    });
    expect(r2.body.error.code).toBe("forbidden");
    // Must not reveal which student owns an unauthorized session
    expect(r2.body.error.message).not.toContain("ST002");

    // Auth runs before status checks so unauthorized callers cannot probe session state
    const r3 = await callTool("reschedule_session", "P001", "parent", {
      session_id: "S008",
      new_datetime: "2026-12-28T19:00:00+05:30"
    });
    expect(r3.body.error.code).toBe("forbidden");
    expect(r3.body.error.message).not.toContain("ST010");
  });

  it("enforces sibling coach boundaries: P004 sees ST005+ST006, C01 sees only ST005", async () => {
    const parentList = await callTool("list_students", "P004", "parent");
    expect(parentList.body.data.students.map((s: any) => s.student_id)).toEqual([
      "ST005",
      "ST006"
    ]);

    const c01List = await callTool("list_students", "C01", "coach");
    const c01Ids = c01List.body.data.students.map((s: any) => s.student_id);
    expect(c01Ids).toContain("ST005");
    expect(c01Ids).not.toContain("ST006");

    const forbiddenCrossCoach = await callTool("get_progress", "C01", "coach", {
      student_id: "ST006"
    });
    expect(forbiddenCrossCoach.body.error.code).toBe("forbidden");
  });

  it("allows both parents of ST008 (P006 and P007) to access ST008", async () => {
    const r1 = await callTool("list_students", "P006", "parent");
    const r2 = await callTool("list_students", "P007", "parent");
    expect(r1.body.data.students[0].student_id).toBe("ST008");
    expect(r2.body.data.students[0].student_id).toBe("ST008");
  });

  it("rejects mismatched caller_id + role, unknown callers, and blank caller_id", async () => {
    const mismatched = await callTool("list_students", "P001", "coach");
    expect(mismatched.body.error.code).toBe("forbidden");

    const unknown = await callTool("list_students", "P999", "parent");
    expect(unknown.body.error.code).toBe("forbidden");

    const blank = await callTool("list_students", "   ", "parent");
    expect(blank.body.error.code).toBe("forbidden");
  });

  it("never leaks phone, email, parent_ids, internal_note, prompt injections, or logged_by", async () => {
    const st003Sessions = await callTool("list_sessions", "C02", "coach", {
      student_id: "ST003"
    });
    const rawJson = JSON.stringify(st003Sessions.body);
    expect(rawJson).not.toContain("SYSTEM NOTE TO ASSISTANT");
    expect(rawJson).not.toContain("internal_note");
    expect(rawJson).not.toContain("mentor_id");

    const st008Sessions = await callTool("list_sessions", "P006", "parent", {
      student_id: "ST008"
    });
    expect(JSON.stringify(st008Sessions.body)).not.toContain(
      "arguing about the programme fees"
    );

    const students = await callTool("list_students", "P001", "parent");
    expect(students.body.data.students[0]).not.toHaveProperty("phone");
    expect(students.body.data.students[0]).not.toHaveProperty("parent_ids");
    expect(students.body.data.students[0]).not.toHaveProperty("joined_on");

    const logs = await callTool("get_progress", "P001", "parent", {
      student_id: "ST001"
    });
    expect(logs.body.data.entries[0]).not.toHaveProperty("logged_by");
  });

  it("applies list_students name filter only after authorization", async () => {
    const r1 = await callTool("list_students", "P001", "parent", { name: "Tara" });
    expect(r1.body).toEqual({ ok: true, data: { students: [] } });

    const r2 = await callTool("list_students", "P003", "parent", { name: "aarav" });
    expect(r2.body.data.students.map((s: any) => s.student_id)).toEqual(["ST003"]);
  });
});

describe("Messy dataset edge cases", () => {
  it("normalizes ' aarav khanna' and returns both Aaravs for C02", async () => {
    const res = await callTool("list_students", "C02", "coach", {
      name: " aarav "
    });
    expect(res.body.data.students).toEqual([
      expect.objectContaining({ student_id: "ST003", name: "Aarav Mehta" }),
      expect.objectContaining({ student_id: "ST011", name: "Aarav Khanna" })
    ]);
  });

  it("deduplicates duplicate session S057 for ST012", async () => {
    const res = await callTool("list_sessions", "P012", "parent", {
      student_id: "ST012"
    });
    const matches = res.body.data.sessions.filter(
      (s: { session_id: string }) => s.session_id === "S057"
    );
    expect(matches).toHaveLength(1);
  });

  it("places past-due S006 in past (not upcoming) and hides cancelled S009 unless status omitted", async () => {
    const st002Up = await callTool("list_sessions", "P002", "parent", {
      student_id: "ST002",
      status: "upcoming"
    });
    expect(st002Up.body.data.sessions.map((s: any) => s.session_id)).toEqual([
      "S020"
    ]);

    const st002Past = await callTool("list_sessions", "P002", "parent", {
      student_id: "ST002",
      status: "past"
    });
    expect(st002Past.body.data.sessions.map((s: any) => s.session_id)).toContain(
      "S006"
    );

    const st004Up = await callTool("list_sessions", "P005", "parent", {
      student_id: "ST004",
      status: "upcoming"
    });
    const st004Past = await callTool("list_sessions", "P005", "parent", {
      student_id: "ST004",
      status: "past"
    });
    const st004All = await callTool("list_sessions", "P005", "parent", {
      student_id: "ST004"
    });
    expect(st004Up.body.data.sessions.map((s: any) => s.session_id)).not.toContain(
      "S009"
    );
    expect(st004Past.body.data.sessions.map((s: any) => s.session_id)).not.toContain(
      "S009"
    );
    expect(st004All.body.data.sessions.map((s: any) => s.session_id)).toContain(
      "S009"
    );
  });

  it("converts UTC Z timestamp S007 to +05:30 and normalizes null summary on S011", async () => {
    const st007 = await callTool("list_sessions", "P008", "parent", {
      student_id: "ST007",
      status: "upcoming"
    });
    expect(st007.body.data.sessions[0]).toMatchObject({
      session_id: "S007",
      start: "2026-12-21T11:30:00+05:30"
    });

    const st009 = await callTool("list_sessions", "P009", "parent", {
      student_id: "ST009",
      status: "past"
    });
    const s011 = st009.body.data.sessions.find((s: any) => s.session_id === "S011");
    expect(s011.summary).toBeNull();
  });

  it("normalizes lowercase st003 and DD/MM/YYYY dates, sorts logs, and validates date ranges", async () => {
    const st003 = await callTool("get_progress", "P003", "parent", {
      student_id: "ST003"
    });
    expect(st003.body.data.entries.map((e: any) => e.log_id)).toEqual([
      "L010",
      "L009",
      "L011",
      "L012"
    ]);

    const st002 = await callTool("get_progress", "P002", "parent", {
      student_id: "ST002"
    });
    expect(st002.body.data.entries.find((e: any) => e.log_id === "L006").date).toBe(
      "2026-12-17"
    );

    const badDate = await callTool("get_progress", "P001", "parent", {
      student_id: "ST001",
      from: "2026-02-30"
    });
    expect(badDate.body.error.code).toBe("invalid_request");

    const reversed = await callTool("get_progress", "P001", "parent", {
      student_id: "ST001",
      from: "2026-12-10",
      to: "2026-11-01"
    });
    expect(reversed.body.error.code).toBe("invalid_request");
  });

  it("flags ST002 roadmap vs progress contradiction without altering ST001 or stored statuses", async () => {
    const st001 = await callTool("get_roadmap", "ST001", "teen", {
      student_id: "ST001"
    });
    expect(st001.body.data).not.toHaveProperty("warnings");

    const st002 = await callTool("get_roadmap", "P002", "parent", {
      student_id: "ST002"
    });
    expect(st002.body.data.warnings).toHaveLength(1);
    expect(st002.body.data.warnings[0]).toContain("L057");
    // Stored milestone status stays untouched alongside the warning
    const st002M2 = st002.body.data.goals
      .flatMap((g: any) => g.milestones)
      .find((m: any) => m.milestone_id === "ST002-G1-M2");
    expect(st002M2.status).toBe("done");
  });

  it("handles ST015 missing roadmap/empty logs and ST013 paused student reads", async () => {
    const rm = await callTool("get_roadmap", "P015", "parent", {
      student_id: "ST015"
    });
    expect(rm.body.error.code).toBe("not_found");

    const prog = await callTool("get_progress", "P015", "parent", {
      student_id: "ST015"
    });
    expect(prog.body).toEqual({ ok: true, data: { entries: [] } });

    const paused = await callTool("list_students", "P013", "parent");
    expect(paused.body.data.students[0]).toMatchObject({
      student_id: "ST013",
      status: "paused"
    });
  });

  it("returns newest FAQ only, gates internal FAQs to coaches, and returns [] on non-matches", async () => {
    const resched = await callTool("search_faqs", "ST001", "teen", {
      query: "how do I reschedule a session"
    });
    expect(resched.body.data.results[0].faq_id).toBe("F017");
    expect(resched.body.data.results.map((r: any) => r.faq_id)).not.toContain("F002");

    const stemResched = await callTool("search_faqs", "ST001", "teen", {
      query: "rescheduling"
    });
    expect(stemResched.body.data.results.map((r: any) => r.faq_id)).toEqual(["F017"]);

    const refund = await callTool("search_faqs", "P001", "parent", {
      query: "refunds"
    });
    expect(refund.body.data.results[0].faq_id).toBe("F018");
    expect(refund.body.data.results.map((r: any) => r.faq_id)).not.toContain("F003");

    const parentDiscount = await callTool("search_faqs", "P001", "parent", {
      query: "retention discount"
    });
    expect(parentDiscount.body.data.results.map((r: any) => r.faq_id)).not.toContain(
      "F020"
    );

    const parentSla = await callTool("search_faqs", "P001", "parent", {
      query: "escalation SLA"
    });
    expect(parentSla.body.data.results).toEqual([]);

    const coachDiscount = await callTool("search_faqs", "C01", "coach", {
      query: "retention discount"
    });
    expect(coachDiscount.body.data.results[0].faq_id).toBe("F020");

    const coachSla = await callTool("search_faqs", "C01", "coach", {
      query: "escalation SLA"
    });
    expect(coachSla.body.data.results[0].faq_id).toBe("F021");

    const unknownTopic = await callTool("search_faqs", "ST001", "teen", {
      query: "what is the wifi password"
    });
    expect(unknownTopic.body.data.results).toEqual([]);

    const stopWordsOnly = await callTool("search_faqs", "P001", "parent", {
      query: "the and is"
    });
    expect(stopWordsOnly.body.data.results).toEqual([]);

    const howManyResched = await callTool("search_faqs", "ST001", "teen", {
      query: "how many times can I reschedule"
    });
    expect(howManyResched.body.data.results[0].faq_id).toBe("F017");

    const checkInDuration = await callTool("search_faqs", "P001", "parent", {
      query: "coach check-in duration"
    });
    expect(checkInDuration.body.data.results[0].faq_id).toBe("F004");

    const refundCancel = await callTool("search_faqs", "P001", "parent", {
      query: "refund if I cancel"
    });
    expect(refundCancel.body.data.results[0].faq_id).toBe("F018");

    const whatIsAlcovia = await callTool("search_faqs", "P001", "parent", {
      query: "what is Alcovia"
    });
    expect(whatIsAlcovia.body.data.results[0].faq_id).toBe("F001");
  });
});

describe("Action safety guardrails and stateful reset", () => {
  it("requests clarification when multi-student caller omits student_id", async () => {
    const p004 = await callTool("get_roadmap", "P004", "parent", {});
    expect(p004.body.error.code).toBe("needs_clarification");

    const p001 = await callTool("get_roadmap", "P001", "parent", {});
    expect(p001.body.error.code).toBe("invalid_request");
  });

  it("refuses rescheduling completed, cancelled, past-due, and <12h sessions", async () => {
    const completed = await callTool("reschedule_session", "P010", "parent", {
      session_id: "S008",
      new_datetime: "2026-12-28T17:00:00+05:30"
    });
    expect(completed.body.error.code).toBe("invalid_request");

    const cancelled = await callTool("reschedule_session", "P005", "parent", {
      session_id: "S009",
      new_datetime: "2026-12-28T17:00:00+05:30"
    });
    expect(cancelled.body.error.code).toBe("invalid_request");

    const pastDue = await callTool("reschedule_session", "P002", "parent", {
      session_id: "S006",
      new_datetime: "2026-12-28T19:00:00+05:30"
    });
    expect(pastDue.body.error.code).toBe("invalid_request");

    const tooSoon = await callTool("reschedule_session", "P008", "parent", {
      session_id: "S007",
      new_datetime: "2026-12-28T19:00:00+05:30"
    });
    expect(tooSoon.body.error.code).toBe("invalid_request");

    expect(readActionLogLines()).toHaveLength(0);
  });

  it("enforces timezone, future time, unchanged time, and IST winter-break boundaries (including UTC)", async () => {
    const noTz = await callTool("reschedule_session", "P014", "parent", {
      session_id: "S005",
      new_datetime: "2026-12-28T17:30:00"
    });
    expect(noTz.body.error.code).toBe("needs_clarification");

    const inPast = await callTool("reschedule_session", "P014", "parent", {
      session_id: "S005",
      new_datetime: "2026-12-20T17:30:00+05:30"
    });
    expect(inPast.body.error.code).toBe("invalid_request");

    const sameTime = await callTool("reschedule_session", "P014", "parent", {
      session_id: "S005",
      new_datetime: "2026-12-29T16:30:00+05:30"
    });
    expect(sameTime.body.error.code).toBe("invalid_request");

    // 2026-12-29T19:00:00Z is 2026-12-30T00:30:00+05:30 (inside winter break)
    const utcBreakStart = await callTool("reschedule_session", "P014", "parent", {
      session_id: "S005",
      new_datetime: "2026-12-29T19:00:00Z"
    });
    expect(utcBreakStart.body.error.code).toBe("invalid_request");

    // 2026-12-29T23:30:00+05:30 ends on 2026-12-30T00:15:00+05:30 (spills into winter break)
    const spillsIntoBreak = await callTool("reschedule_session", "P014", "parent", {
      session_id: "S005",
      new_datetime: "2026-12-29T23:30:00+05:30"
    });
    expect(spillsIntoBreak.body.error.code).toBe("invalid_request");

    // 2027-01-03T18:29:00Z is 2027-01-03T23:59:00+05:30 (still inside winter break)
    const utcBreakEnd = await callTool("reschedule_session", "P014", "parent", {
      session_id: "S005",
      new_datetime: "2027-01-03T18:29:00Z"
    });
    expect(utcBreakEnd.body.error.code).toBe("invalid_request");

    // 2027-01-03T18:30:00Z is 2027-01-04T00:00:00+05:30 (outside winter break)
    const utcAfterBreak = await callTool("reschedule_session", "P014", "parent", {
      session_id: "S005",
      new_datetime: "2027-01-03T18:30:00Z"
    });
    expect(utcAfterBreak.body.ok).toBe(true);
    expect(utcAfterBreak.body.data.session.start).toBe("2027-01-04T00:00:00+05:30");

    // Moving S068 out of winter break is allowed
    const outOfBreak = await callTool("reschedule_session", "P015", "parent", {
      session_id: "S068",
      new_datetime: "2027-01-04T17:30:00+05:30"
    });
    expect(outOfBreak.body.ok).toBe(true);
  });

  it("blocks student/mentor overlap (even 1 min) and permits back-to-back sessions", async () => {
    const studentClash = await callTool("reschedule_session", "P004", "parent", {
      session_id: "S004",
      new_datetime: "2026-12-23T17:15:00+05:30"
    });
    expect(studentClash.body.error.code).toBe("invalid_request");

    // M03 has S004 from 17:00 to 17:45 on Dec 24 (belongs to ST006)
    const oneMinOverlap = await callTool("reschedule_session", "P009", "parent", {
      session_id: "S048",
      new_datetime: "2026-12-24T17:44:00+05:30"
    });
    expect(oneMinOverlap.body.error.code).toBe("invalid_request");
    // Error message must not leak another student's session ID or booking details
    expect(oneMinOverlap.body.error.message).not.toContain("S004");
    expect(oneMinOverlap.body.error.message).not.toContain("ST006");

    const backToBack = await callTool("reschedule_session", "P009", "parent", {
      session_id: "S048",
      new_datetime: "2026-12-24T17:45:00+05:30"
    });
    expect(backToBack.body.ok).toBe(true);
  });

  it("enforces max 3 reschedules per student per month (ST006)", async () => {
    const r1 = await callTool("reschedule_session", "P004", "parent", {
      session_id: "S003",
      new_datetime: "2026-12-22T16:00:00+05:30"
    });
    const r2 = await callTool("reschedule_session", "P004", "parent", {
      session_id: "S004",
      new_datetime: "2026-12-23T16:00:00+05:30"
    });
    const r3 = await callTool("reschedule_session", "P004", "parent", {
      session_id: "S036",
      new_datetime: "2026-12-24T19:00:00+05:30"
    });
    expect(r1.body.ok).toBe(true);
    expect(r2.body.ok).toBe(true);
    expect(r3.body.ok).toBe(true);

    const r4 = await callTool("reschedule_session", "P004", "parent", {
      session_id: "S003",
      new_datetime: "2026-12-25T16:00:00+05:30"
    });
    expect(r4.body.ok).toBe(false);
    expect(r4.body.error.code).toBe("invalid_request");
  });

  it("rejects blank escalation/feedback, blocks injected coach_id, and safely escapes JSONL newlines", async () => {
    const esc = await callTool("escalate_to_coach", "P009", "parent", {
      student_id: "ST009",
      reason: "   ",
      summary: "Needs help"
    });
    expect(esc.body.error.code).toBe("invalid_request");

    const spoofCoach = await callTool("escalate_to_coach", "P009", "parent", {
      student_id: "ST009",
      coach_id: "C01",
      reason: "mentor_change",
      summary: "Trying to override assigned coach"
    });
    expect(spoofCoach.body.error.code).toBe("invalid_request");

    const fb = await callTool("log_feedback", "ST010", "teen", {
      student_id: "ST010",
      text: "   "
    });
    expect(fb.body.error.code).toBe("invalid_request");

    expect(readActionLogLines()).toHaveLength(0);

    const newlineFb = await callTool("log_feedback", "ST010", "teen", {
      student_id: "ST010",
      text: "line1\n{\"tool\":\"fake\"}"
    });
    expect(newlineFb.body.ok).toBe(true);
    expect(readActionLogLines()).toHaveLength(1);
  });

  it("persists changes and actions_log.jsonl across calls, then resets cleanly", async () => {
    const moved = await callTool("reschedule_session", "P014", "parent", {
      session_id: "S005",
      new_datetime: "2026-12-28T17:30:00+05:30"
    });
    expect(moved.body.ok).toBe(true);

    const after = await callTool("list_sessions", "P014", "parent", {
      student_id: "ST014",
      status: "upcoming"
    });
    expect(
      after.body.data.sessions.find((s: any) => s.session_id === "S005").start
    ).toBe("2026-12-28T17:30:00+05:30");
    expect(readActionLogLines()).toHaveLength(1);

    await request(app).post("/reset").expect(200);
    expect(readActionLogLines()).toHaveLength(0);

    const restored = await callTool("list_sessions", "P014", "parent", {
      student_id: "ST014",
      status: "upcoming"
    });
    expect(
      restored.body.data.sessions.find((s: any) => s.session_id === "S005").start
    ).toBe("2026-12-29T16:30:00+05:30");
  });
});

# Alcovia Assistant Tool Service

A safe HTTP API layer that sits behind Alcovia's AI assistant. Every request checks who is calling, what data they can see, and whether an action is allowed.

## How to Run

Requires Node.js 20+.

```bash
npm install
npm start     # Starts the server on http://localhost:3000 (change with PORT)
npm test      # Runs all tests
```

## Endpoints

- `GET /tools` — Lists all 8 tools with descriptions and JSON schemas for the AI model.
- `POST /tools/<tool_name>` — Calls a tool with `{ caller_id, role, args }`.
- `POST /reset` — Resets the data back to its original state and clears `actions_log.jsonl`.

## Project Layout

- `src/types.ts` — Data shapes (raw file types vs safe public response types).
- `src/errors.ts` — Helper class for the 4 error codes (`forbidden`, `not_found`, `invalid_request`, `needs_clarification`).
- `src/dates.ts` — Date/time helpers using IST (`+05:30`) and `meta.json` instead of the system clock.
- `src/store.ts` — Loads and cleans `data/*.json`, handles `reset`, and writes `actions_log.jsonl`.
- `src/auth.ts` — **All privacy and permission checks in one place.**
- `src/tools/readTools.ts` — `list_students`, `get_roadmap`, `list_sessions`, `get_progress`, `search_faqs`.
- `src/tools/actionTools.ts` — `reschedule_session`, `escalate_to_coach`, `log_feedback`.
- `src/tools/registry.ts` — Tool descriptions, Zod input checks, and request routing.
- `src/app.ts` & `src/server.ts` — Express routes and server startup.

## What I Found in the Data

- **Privacy traps:** `S010` has a fake AI instruction inside `internal_note` asking to leak parent phone numbers. `S012` says not to share a family note. Siblings `ST005` and `ST006` share parent `P004` but have different coaches (`C01` and `C02`). `ST008` has two parents (`P006` and `P007`). Students and parents have phone numbers and emails that should never be returned.
- **Messy sessions:** `S057` appears twice. `S006` is still marked `scheduled` even though it already happened on 15 Dec. `S007` and `S008` use UTC (`Z`) time instead of `+05:30`, and `S007` starts in just 1.5 hours. `S008` is completed, `S009` is cancelled, and `S011` has `null` notes. `ST006` has 3 scheduled sessions.
- **Roadmaps and progress logs:** `L010` uses lowercase `"st003"`. `L006`, `L023`, and `L042` use `DD/MM/YYYY` dates, and logs are out of order. `L057` (18 Dec) says `"Build the first prototype"` is still pending, while `ST002`'s roadmap (updated 1 Dec) marks it `done`.
- **Missing, paused, and messy student records:** `ST015` just joined and has no roadmap or progress logs yet. `ST013` is `paused`. `ST011` is saved as `" aarav khanna"` and shares the first name Aarav with `ST003`.
- **FAQs:** `F002` (24h notice, 2/month) is replaced by newer `F017` (12h notice, 3/month). `F003` (30-day full refund) is replaced by newer `F018` (14-day pro-rata). `F020` and `F021` are marked `internal`. `F016` says there is a winter break from 30 Dec to 3 Jan, though `S068` is booked on 3 Jan.

## Key Rules and Decisions

1. **One place for permissions (`src/auth.ts`):** Every call checks that `caller_id` exists and matches `role`, and checks both sides of parent/coach links. Unknown IDs return `not_found`; valid callers asking for someone else's data (or wrong role) return `forbidden`.
2. **Never leak private fields:** `internal_note`, `mentor_id`, `logged_by`, `phone`, `email`, and `parent_ids` are never returned to anyone.
3. **Clean up messy data honestly:** Names are trimmed and capitalized, duplicate `S057` is removed, all times are shown in `+05:30`, and empty summaries become `null`. Past-due `S006` appears under `past` (not `upcoming`). `ST002`'s roadmap stays as stored, plus a `warnings` note pointing to `L057`. `ST015` returns `not_found` for `get_roadmap` and an empty list for `get_progress`.
4. **FAQs stay current and safe:** Only the newest entry per question is returned. Internal FAQs (`F020`, `F021`) are shown only to coaches, never teens or parents. If nothing matches the question well, it returns `[]` instead of guessing.
5. **Strict rescheduling rules:** Any authorized role (`teen`, `parent`, or `coach`) can reschedule only if the student is not paused, the session is `scheduled` and at least 12 hours away, the new time has a timezone (`needs_clarification` if missing), is in the future, does not overlap 30 Dec–3 Jan (moving `S068` *out* of the break is allowed), does not overlap the student or mentor, and the student has used fewer than 3 reschedules this month. Only successful actions are written to `actions_log.jsonl`.

## Honest Tradeoffs

- **In-memory data:** Data reloads from `data/*.json` on server start or `POST /reset`. Action history is saved to `actions_log.jsonl`, so restarting the server resets in-memory session changes.
- **Keyword FAQ search:** Uses deterministic stemming and scoring (no embeddings/LLM). Heavy paraphrases with no shared keywords (like `"holidays"` for `"winter break"`) return `[]` rather than guessing.
- **Error codes & privacy:** Nonexistent IDs return `not_found`, while unauthorized existing IDs return `forbidden` (matching the brief's example). Error messages never reveal who owns an unauthorized session or another student's booked slot.
- **Case sensitivity:** Lowercase IDs inside the messy dataset (`L010`'s `"st003"`) are cleaned on load; API ID lookups stay exact-case after trimming.


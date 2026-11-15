import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * #305: the family agent's LLM-backed cron jobs (digests + inbox poll) only register when
 * PA_SCHEDULER_ENABLED is on; deadline reminders (no LLM) always register.
 */
const schedule = vi.hoisted(() => vi.fn());
vi.mock("node-cron", () => ({ default: { schedule } }));
vi.mock("../src/modules/family/family-agent.service.js", () => ({ runFamilyAgentForAllHouseholds: vi.fn() }));
vi.mock("../src/modules/family/deadline-reminder.service.js", () => ({ sendDeadlineReminders: vi.fn() }));
vi.mock("../src/modules/family/email-ingest.service.js", () => ({ pollHouseholdInboxForAllHouseholds: vi.fn() }));

import { env } from "../src/config/env.js";
import { startFamilyAgentScheduler } from "../src/modules/family/family-agent.scheduler.js";

const original = env.PA_SCHEDULER_ENABLED;

afterEach(() => {
  env.PA_SCHEDULER_ENABLED = original;
  schedule.mockClear();
});

describe("family agent scheduler", () => {
  it("is off by default", () => {
    expect(original).toBe(false);
  });

  it("registers only the deadline-reminder job when PA_SCHEDULER_ENABLED is off", () => {
    env.PA_SCHEDULER_ENABLED = false;
    startFamilyAgentScheduler();
    expect(schedule.mock.calls.map((c) => c[0])).toEqual(["7 8 * * *"]);
  });

  it("registers the digest and inbox-poll jobs when PA_SCHEDULER_ENABLED is on", () => {
    env.PA_SCHEDULER_ENABLED = true;
    startFamilyAgentScheduler();
    expect(schedule.mock.calls.map((c) => c[0])).toEqual(["7 8 * * *", "0 19 * * 0", "3 7 * * 1", "32 6 * * 2-6", "0 5 * * *"]);
  });
});

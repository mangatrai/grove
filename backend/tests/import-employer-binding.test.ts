import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import request from "supertest";

import { sqlStmt } from "./pg-stmt.js";
import { ripplingPayslipText } from "./fixtures/rippling-payslip-text.js";

/**
 * Import workspace employer binding: the session GET tells the UI which employers apply to each file and
 * whether one is required, using the same owner rule as the parser. A payslip saved without an employer
 * for a multi-employer owner is skipped at parse, never silently imported.
 */
vi.mock("../src/modules/imports/profiles/pdf-text.js", async (importOriginal) => {
  const mod = await importOriginal<typeof import("../src/modules/imports/profiles/pdf-text.js")>();
  return { ...mod, extractPdfText: vi.fn(mod.extractPdfText) };
});

import { buildApp } from "../src/app.js";
import { extractPdfText } from "../src/modules/imports/profiles/pdf-text.js";

const app = buildApp();
const OWNER_RIPPLING_EMPLOYER = "e2000000-0000-4000-8000-0000000000a1";
const OWNER_IBM_EMPLOYER = "e2000000-0000-4000-8000-0000000000a2";
const SPOUSE_EMPLOYER = "e2000000-0000-4000-8000-0000000000b1";
const SPOUSE_PROFILE_ID = "70000000-0000-0000-0000-000000000002";
const SEED_BOA_CHECKING = "40000000-0000-0000-0000-000000000001";

let token: string;
let ownerProfileId: string;
const savedEmployers = new Map<string, string | null>();

type SessionFile = {
  id: string;
  file_name: string;
  employer_id: string | null;
  employer_required: boolean;
  employer_options: Array<{ id: string; displayName: string; parserProfileId: string | null }>;
};

function uniquePdf(tag: string): Buffer {
  return Buffer.from(`%PDF-1.4 binding-test ${tag} ${Date.now()} ${Math.random()}`);
}

async function newSessionWithFile(fileName = "stub.pdf") {
  const sessionRes = await request(app).post("/imports/sessions").set("authorization", `Bearer ${token}`).send({ sourceType: "upload" });
  expect(sessionRes.status).toBe(201);
  const sessionId = sessionRes.body.session.id as string;
  const up = await request(app)
    .post(`/imports/sessions/${sessionId}/files`)
    .set("authorization", `Bearer ${token}`)
    .attach("files", uniquePdf(fileName), fileName);
  expect(up.status).toBe(201);
  return { sessionId, fileId: up.body.files[0].id as string };
}

async function sessionFile(sessionId: string, fileId: string): Promise<SessionFile> {
  const res = await request(app).get(`/imports/sessions/${sessionId}`).set("authorization", `Bearer ${token}`);
  expect(res.status).toBe(200);
  return (res.body.files as SessionFile[]).find((f) => f.id === fileId)!;
}

function bind(sessionId: string, fileId: string, body: Record<string, unknown>) {
  return request(app)
    .patch(`/imports/sessions/${sessionId}/files/${fileId}`)
    .set("authorization", `Bearer ${token}`)
    .send({ financialAccountId: SEED_BOA_CHECKING, parserProfileId: "rippling_payslip_pdf", ...body });
}

beforeAll(async () => {
  const login = await request(app).post("/auth/login").send({ email: "owner@example.com", password: "ChangeMe123!" });
  expect(login.status).toBe(200);
  token = login.body.token as string;

  const owner = await sqlStmt(
    `SELECT pp.id FROM person_profile pp JOIN app_user u ON u.id = pp.linked_user_id WHERE u.email = 'owner@example.com'`
  ).get<{ id: string }>();
  ownerProfileId = owner!.id;
  for (const id of [ownerProfileId, SPOUSE_PROFILE_ID]) {
    const row = await sqlStmt(`SELECT employers_json FROM person_profile WHERE id = ?`).get<{ employers_json: string | null }>(id);
    savedEmployers.set(id, row?.employers_json ?? null);
  }

  await sqlStmt(`UPDATE person_profile SET employers_json = ? WHERE id = ?`).run(
    JSON.stringify([
      { id: OWNER_RIPPLING_EMPLOYER, displayName: "Acme Corp", parserProfileId: "rippling_payslip_pdf" },
      { id: OWNER_IBM_EMPLOYER, displayName: "Example Inc", parserProfileId: "ibm_pay_contributions_pdf" }
    ]),
    ownerProfileId
  );
  await sqlStmt(`UPDATE person_profile SET employers_json = ? WHERE id = ?`).run(
    JSON.stringify([{ id: SPOUSE_EMPLOYER, displayName: "Spouse Co", parserProfileId: "rippling_payslip_pdf" }]),
    SPOUSE_PROFILE_ID
  );
});

afterAll(async () => {
  for (const [id, json] of savedEmployers) {
    await sqlStmt(`UPDATE person_profile SET employers_json = ? WHERE id = ?`).run(json, id);
  }
});

describe("Import session employer binding", () => {
  it("keeps a UTF-8 upload filename intact (en-dash)", async () => {
    const name = "Jun 1, 2026 – Jun 15, 2026 - PEO - Acme Corp.pdf";
    const { sessionId, fileId } = await newSessionWithFile(name);
    expect((await sessionFile(sessionId, fileId)).file_name).toBe(name);
  });

  it("lists the acting user's employers and requires one only once a payslip format is saved", async () => {
    const { sessionId, fileId } = await newSessionWithFile();
    const unbound = await sessionFile(sessionId, fileId);
    expect(unbound.employer_options.map((e) => e.id)).toEqual([OWNER_RIPPLING_EMPLOYER, OWNER_IBM_EMPLOYER]);
    expect(unbound.employer_required).toBe(false);

    // Account + payslip format saved without an employer (what the UI does before the user picks one).
    const partial = await bind(sessionId, fileId, { employerId: null });
    expect(partial.status).toBe(200);
    const pending = await sessionFile(sessionId, fileId);
    expect(pending).toMatchObject({ employer_id: null, employer_required: true });

    // Parse refuses it instead of guessing an employer.
    const parseRes = await request(app).post(`/imports/sessions/${sessionId}/parse`).set("authorization", `Bearer ${token}`).send({});
    expect(parseRes.status).toBe(409);
    expect(parseRes.body.skippedFiles).toContainEqual({ fileId, reason: "missing_employer_for_payslip" });
  });

  it("persists the picked employer and then parses", async () => {
    vi.mocked(extractPdfText).mockResolvedValueOnce(ripplingPayslipText({ payDate: "08/14/2026", payPeriod: "8/1/2026 - 8/15/2026" }));
    const { sessionId, fileId } = await newSessionWithFile();
    expect((await bind(sessionId, fileId, { employerId: OWNER_RIPPLING_EMPLOYER })).status).toBe(200);
    expect(await sessionFile(sessionId, fileId)).toMatchObject({ employer_id: OWNER_RIPPLING_EMPLOYER, employer_required: true });

    const parseRes = await request(app).post(`/imports/sessions/${sessionId}/parse`).set("authorization", `Bearer ${token}`).send({});
    expect(parseRes.status).toBe(200);
    expect(parseRes.body.parsedFiles).toBe(1);
  });

  it("rejects an employer that is not the file owner's, and leaves the saved binding untouched", async () => {
    const { sessionId, fileId } = await newSessionWithFile();
    const res = await bind(sessionId, fileId, {
      employerId: SPOUSE_EMPLOYER,
      ownerScope: "person",
      ownerPersonProfileId: ownerProfileId
    });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe("INVALID_EMPLOYER");
    const file = await sessionFile(sessionId, fileId);
    expect(file.employer_id).toBeNull();
  });

  it("uses the other parent's employers for a file that belongs to them", async () => {
    const { sessionId, fileId } = await newSessionWithFile();
    const res = await bind(sessionId, fileId, {
      employerId: SPOUSE_EMPLOYER,
      ownerScope: "person",
      ownerPersonProfileId: SPOUSE_PROFILE_ID
    });
    expect(res.status).toBe(200);
    const file = await sessionFile(sessionId, fileId);
    expect(file.employer_options.map((e) => e.id)).toEqual([SPOUSE_EMPLOYER]);
    // One employer → the parser doesn't require a pick, so neither does the UI.
    expect(file).toMatchObject({ employer_id: SPOUSE_EMPLOYER, employer_required: false });
  });
});

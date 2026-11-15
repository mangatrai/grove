import { describe, expect, it } from "vitest";

import { filesMissingEmployer } from "./employerGate";

describe("filesMissingEmployer", () => {
  it("blocks a required payslip whose employer is not saved", () => {
    expect(filesMissingEmployer([{ file_name: "stub.pdf", employer_id: null, employer_required: true }])).toEqual(["stub.pdf"]);
    expect(filesMissingEmployer([{ file_name: "stub.pdf", employer_id: "  ", employer_required: true }])).toEqual(["stub.pdf"]);
  });

  it("passes once the employer is saved", () => {
    expect(
      filesMissingEmployer([{ file_name: "stub.pdf", employer_id: "00000000-0000-4000-8000-000000000001", employer_required: true }])
    ).toEqual([]);
  });

  it("never blocks files that do not require an employer", () => {
    expect(
      filesMissingEmployer([
        { file_name: "bank.ofx", employer_id: null, employer_required: false },
        { file_name: "old-server.pdf", employer_id: null }
      ])
    ).toEqual([]);
  });
});

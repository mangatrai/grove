/** Server-provided employer fields on an import file row (`GET /imports/sessions/:id`). */
export type EmployerGateFile = {
  file_name: string;
  employer_id: string | null;
  /** Payslip profile and the file owner has more than one employer — the parser will skip the file without one. */
  employer_required?: boolean;
};

/**
 * Names of files that cannot be imported yet because their employer is not *saved*. Reads only persisted
 * server state: an on-screen pick whose save failed or is still in flight must not unlock Run import.
 */
export function filesMissingEmployer(files: EmployerGateFile[]): string[] {
  return files.filter((f) => f.employer_required === true && !f.employer_id?.trim()).map((f) => f.file_name);
}

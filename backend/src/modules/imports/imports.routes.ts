import { Router } from "express";
import multer from "multer";
import { z } from "zod";

import type { AuthenticatedRequest } from "../auth/auth.middleware.js";
import { requireAuth } from "../auth/auth.middleware.js";
import { qExec, qGet } from "../../db/query.js";
import {
  createImportSession,
  getSessionForHousehold,
  listFilesForSession,
  listImportSessionsForHousehold,
  listSessionDetail,
  persistSessionFiles,
  transitionSessionStatus,
  type ServiceFailure
} from "./import-session.service.js";
import {
  createHouseholdFinancialAccount,
  ensurePayslipImportBucketAccount,
  listHouseholdFinancialAccounts,
  updateHouseholdFinancialAccount,
  updateImportFileBinding,
  type BindingFailure
} from "./import-file-binding.service.js";
import { getImportSessionSummary } from "./session-summary.service.js";
import {
  rollbackImportSessionLedger,
  type RollbackImportSessionFailure
} from "./import-session-rollback.service.js";
import { canonicalizeImportSession } from "../canonical/canonical-ingest.service.js";
import { parseSessionImportFiles, type ParseFailure, type ParseColumnMapping } from "./import-parser.service.js";
import { reconcilePayslipAsyncImportSession } from "./payslip-async-import-reconcile.service.js";
import { createHouseholdCustomInstitution, deleteHouseholdCustomInstitution, listHouseholdCustomInstitutions } from "./household-institutions.service.js";
import { listUsInstitutionLabels } from "./institution-catalog.js";
import { upsertManualBalanceSnapshot } from "../reports/balance-sheet.service.js";
import { deleteImportSessionFile, type DeleteImportFileFailure } from "./import-file-delete.service.js";
import { isParserProfileId, PARSER_PROFILE_IDS } from "./profiles/profile-ids.js";
import { suggestAccountForOfx } from "./ofx-account-match.service.js";
import { getImportHistory, uploadAndImport } from "./import-upload.service.js";
import { log } from "../../logger.js";
import { listOwnerEmployers, PAYSLIP_PARSER_PROFILE_IDS } from "../payslip/payslip-employer-resolve.service.js";

/** 50 MB per file, max 20 files per upload request. Prevents memory-based DoS. */
/** `defParamCharset`: browsers send UTF-8 filenames; busboy's latin1 default mangles e.g. an en-dash. */
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 50 * 1024 * 1024, files: 20 },
  defParamCharset: "utf8"
});
const uploadSingle = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 25 * 1024 * 1024, files: 1 },
  defParamCharset: "utf8"
});

const createSessionSchema = z.object({
  sourceType: z.enum(["upload", "watch_folder"]).default("upload")
});

const sessionStatusSchema = z.object({
  status: z.enum(["created", "processing", "review", "finalized", "failed"])
});

/** Mapping validated again in `parseSessionImportFiles` for `generic_tabular` (allows INVALID_MAPPING from service). */
const parseSchema = z.object({
  mapping: z
    .object({
      date: z.string().optional(),
      amount: z.string().optional(),
      description: z.string().optional(),
      postingDate: z.string().optional(),
      referenceId: z.string().optional()
    })
    .optional(),
  sheetName: z.string().optional()
});

const fileBindingSchema = z.object({
  financialAccountId: z.string().min(1),
  parserProfileId: z.string().min(1).refine(isParserProfileId, "Unknown parser profile id"),
  employerId: z.union([z.string().uuid(), z.null()]).optional(),
  ownerScope: z.enum(["household", "person"]).optional(),
  ownerPersonProfileId: z.union([z.string().uuid(), z.null()]).optional()
});

const accountUpsertSchema = z.object({
  type: z.enum(["checking", "savings", "credit_card", "loan", "investment", "retirement", "payslip", "health", "education", "cash"]),
  subType: z.string().max(50).nullable().optional(),
  memo: z.string().max(500).nullable().optional(),
  liquidity: z.enum(["liquid", "semi_liquid", "restricted"]).nullable().optional(),
  institution: z.string().min(1).max(120),
  accountMask: z.union([z.string().max(20), z.null()]).optional(),
  ownerScope: z.enum(["household", "person"]).optional().default("household"),
  ownerPersonProfileId: z.union([z.string().uuid(), z.null()]).optional(),
  defaultParserProfileId: z.union([z.string().refine(isParserProfileId, "Unknown parser profile id"), z.null()]).optional(),
  /** Optional starting balance (only used on account creation, ignored on PATCH). */
  initialBalance: z.number().finite().optional().nullable(),
  initialBalanceDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().nullable(),
  status: z.enum(["active", "closed"]).optional()
});
const importUploadSchema = z
  .object({
    importType: z.enum(["bank", "payslip"]),
    financialAccountId: z.string().uuid().optional(),
    employerId: z.string().uuid().optional()
  })
  .superRefine((value, ctx) => {
    if (value.importType === "bank" && !value.financialAccountId) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["financialAccountId"],
        message: "financialAccountId is required for bank imports"
      });
    }
  });

function mapServiceFailureToStatus(failure: ServiceFailure): number {
  switch (failure.code) {
    case "NOT_FOUND":
      return 404;
    case "INVALID_TRANSITION":
    case "SESSION_CLOSED_FOR_UPLOAD":
      return 409;
    default:
      return 500;
  }
}

function mapRollbackFailureToStatus(failure: RollbackImportSessionFailure): number {
  switch (failure.code) {
    case "NOT_FOUND":
      return 404;
    default:
      return 500;
  }
}

function mapParseFailureToStatus(failure: ParseFailure): number {
  switch (failure.code) {
    case "NOT_FOUND":
      return 404;
    case "INVALID_MAPPING":
    case "MISSING_FILE_BINDING":
      return 400;
    case "NO_SUPPORTED_FILES":
      return 409;
    default:
      return 500;
  }
}

function mapBindingFailureToStatus(failure: BindingFailure): number {
  switch (failure.code) {
    case "NOT_FOUND":
      return 404;
    case "INVALID_ACCOUNT":
    case "INVALID_PROFILE":
    case "INVALID_EMPLOYER":
    case "EMPLOYER_PARSER_MISMATCH":
      return 400;
    default:
      return 500;
  }
}

function mapDeleteImportFileFailureToStatus(failure: DeleteImportFileFailure): number {
  switch (failure.code) {
    case "NOT_FOUND":
      return 404;
    case "SESSION_FINALIZED":
      return 409;
    default:
      return 500;
  }
}

export const importsRouter = Router();
importsRouter.use(requireAuth);

importsRouter.post("/upload", uploadSingle.single("file"), async (req: AuthenticatedRequest, res) => {
  const file = req.file;
  if (!file || !file.buffer?.length) {
    res.status(400).json({ message: "No file provided", code: "MISSING_FILE" });
    return;
  }

  const parsed = importUploadSchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    res.status(400).json({ message: "Invalid payload", issues: parsed.error.issues });
    return;
  }

  const { householdId, userId } = req.authUser!;
  const payload = parsed.data;

  const result =
    payload.importType === "bank"
      ? await uploadAndImport({
          importType: "bank",
          householdId,
          userId,
          file,
          financialAccountId: payload.financialAccountId!
        })
      : await uploadAndImport({
          importType: "payslip",
          householdId,
          userId,
          file,
          employerId: payload.employerId
        });

  if (!result.ok) {
    if (result.code === "DUPLICATE_PAYSLIP") {
      res.status(409).json({ code: result.code, message: result.message });
      return;
    }
    if (result.code === "PROFILE_INFERENCE_FAILED" || result.code === "PARSE_FAILED") {
      res.status(422).json({ code: result.code, message: result.message });
      return;
    }
    if (result.code === "UNSUPPORTED_PARSER" || result.code === "LLM_API_NOT_CONFIGURED" || result.code === "LLM_CANONICAL_VALIDATION_FAILED" || result.code === "LLM_EXTRACTION_FAILED" || result.code === "EMPLOYER_REQUIRED" || result.code === "INVALID_EMPLOYER") {
      res.status(422).json({ code: result.code, message: result.message });
      return;
    }
    res.status(422).json({ code: result.code, message: result.message });
    return;
  }

  if (result.data.type === "payslip") {
    res.status(201).json(result.data);
    return;
  }
  res.status(200).json(result.data);
});

importsRouter.get("/history", async (req: AuthenticatedRequest, res) => {
  const { householdId } = req.authUser!;
  const items = await getImportHistory(householdId);
  res.status(200).json({ items });
});

importsRouter.post("/sessions", async (req: AuthenticatedRequest, res) => {
  const parsed = createSessionSchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    res.status(400).json({ message: "Invalid payload", issues: parsed.error.issues });
    return;
  }

  const { householdId, userId, role, personProfileId } = req.authUser!;

  // Members must be linked to a household profile before they can import.
  if (role === "member" && !personProfileId) {
    res.status(403).json({ message: "Your account is not linked to a household profile." });
    return;
  }

  const created = await createImportSession(householdId, parsed.data.sourceType, userId);

  res.status(201).json({
    session: {
      id: created.id,
      householdId,
      sourceType: parsed.data.sourceType,
      status: created.status
    }
  });
});

importsRouter.get("/sessions", async (req: AuthenticatedRequest, res) => {
  const { householdId, userId, role } = req.authUser!;
  // Members only see their own sessions; owners/admins see all.
  const sessions = await listImportSessionsForHousehold(householdId, 40, role === "member" ? userId : undefined);
  res.status(200).json({ sessions });
});

importsRouter.post(
  "/sessions/:sessionId/files",
  upload.array("files"),
  async (req: AuthenticatedRequest, res) => {
    const files = req.files as Express.Multer.File[] | undefined;
    if (!files || files.length === 0) {
      res.status(400).json({ message: "No files provided" });
      return;
    }

    const { householdId, userId, role } = req.authUser!;

    // For members: verify they own this session.
    if (role === "member") {
      const session = await getSessionForHousehold(req.params.sessionId, householdId);
      if (!session) {
        res.status(404).json({ message: "Import session not found" });
        return;
      }
      if (session.created_by_user_id !== userId) {
        res.status(403).json({ message: "You can only upload files to your own import sessions." });
        return;
      }
    }

    const result = await persistSessionFiles(req.params.sessionId, householdId, files);
    if (!result.ok) {
      res.status(mapServiceFailureToStatus(result)).json({
        message: result.message,
        code: result.code,
        ...(result.from !== undefined ? { from: result.from } : {}),
        ...(result.to !== undefined ? { to: result.to } : {})
      });
      return;
    }

    res.status(201).json({ files: result.data.files, skipped: result.data.skipped });
  }
);

importsRouter.patch("/sessions/:sessionId/status", async (req: AuthenticatedRequest, res) => {
  const parsed = sessionStatusSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ message: "Invalid payload", issues: parsed.error.issues });
    return;
  }

  const { householdId, userId, role } = req.authUser!;

  if (role === "member") {
    const session = await getSessionForHousehold(req.params.sessionId, householdId);
    if (!session) {
      res.status(404).json({ message: "Import session not found" });
      return;
    }
    if (session.created_by_user_id !== userId) {
      res.status(403).json({ message: "You can only update your own import sessions." });
      return;
    }
  }

  const result = await transitionSessionStatus(req.params.sessionId, householdId, parsed.data.status);

  if (!result.ok) {
    res.status(mapServiceFailureToStatus(result)).json({
      message: result.message,
      code: result.code,
      ...(result.from !== undefined ? { from: result.from } : {}),
      ...(result.to !== undefined ? { to: result.to } : {})
    });
    return;
  }

  res.status(200).json({ sessionId: result.data.sessionId, status: result.data.status });
});

importsRouter.get("/accounts", async (req: AuthenticatedRequest, res) => {
  const { householdId, userId, role, personProfileId } = req.authUser!;
  await ensurePayslipImportBucketAccount(householdId, userId, personProfileId);
  const includeClosedAccounts = req.query.includeClosedAccounts === "true";
  const memberPersonProfileId = role === "member" ? personProfileId : null;
  const accounts = await listHouseholdFinancialAccounts(householdId, { includeClosedAccounts, memberPersonProfileId });
  res.status(200).json({ accounts });
});

importsRouter.post("/accounts", async (req: AuthenticatedRequest, res) => {
  const parsed = accountUpsertSchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    res.status(400).json({ message: "Invalid payload", issues: parsed.error.issues });
    return;
  }
  const { householdId, userId, role, personProfileId } = req.authUser!;

  // Members must own their accounts — scope is always "person" scoped to their profile.
  let ownerScope = parsed.data.ownerScope;
  let ownerPersonProfileId = parsed.data.ownerPersonProfileId ?? null;
  if (role === "member") {
    if (!personProfileId) {
      res.status(403).json({ message: "Your account is not linked to a household profile." });
      return;
    }
    ownerScope = "person";
    ownerPersonProfileId = personProfileId;
  } else {
    if (ownerScope === "person" && !ownerPersonProfileId) {
      res.status(400).json({ message: "ownerPersonProfileId is required when ownerScope=person" });
      return;
    }
    if (ownerPersonProfileId) {
      const ok = await qGet<{ ok: number }>(
        `SELECT 1 AS ok FROM person_profile WHERE id = ? AND household_id = ?`,
        ownerPersonProfileId,
        householdId
      );
      if (!ok) {
        res.status(400).json({ message: "Owner person profile not found for household" });
        return;
      }
    }
  }

  const created = await createHouseholdFinancialAccount({
    householdId,
    ownerUserId: userId,
    type: parsed.data.type,
    subType: parsed.data.subType ?? null,
    memo: parsed.data.memo ?? null,
    liquidity: parsed.data.liquidity ?? null,
    institution: parsed.data.institution,
    accountMask: parsed.data.accountMask ?? null,
    ownerScope,
    ownerPersonProfileId,
    defaultParserProfileId: parsed.data.defaultParserProfileId ?? null
  });
  if (parsed.data.initialBalance != null && Number.isFinite(parsed.data.initialBalance)) {
    const today = new Date().toISOString().slice(0, 10);
    const asOfDate = parsed.data.initialBalanceDate ?? today;
    await upsertManualBalanceSnapshot(householdId, {
      financialAccountId: created.id,
      asOfDate,
      amount: parsed.data.initialBalance,
      currency: "USD"
    });
  }
  res.status(201).json({ id: created.id });
});

importsRouter.patch("/accounts/:accountId", async (req: AuthenticatedRequest, res) => {
  const params = z.object({ accountId: z.string().uuid() }).safeParse(req.params);
  if (!params.success) {
    res.status(400).json({ message: "Invalid account id", issues: params.error.issues });
    return;
  }
  const parsed = accountUpsertSchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    res.status(400).json({ message: "Invalid payload", issues: parsed.error.issues });
    return;
  }
  const { householdId, userId, role, personProfileId } = req.authUser!;

  // Members may only edit accounts they created.
  if (role === "member") {
    const acct = await qGet<{ owner_user_id: string | null }>(
      `SELECT owner_user_id FROM financial_account WHERE id = ? AND household_id = ?`,
      params.data.accountId,
      householdId
    );
    if (!acct) {
      res.status(404).json({ message: "Financial account not found" });
      return;
    }
    if (acct.owner_user_id !== userId) {
      res.status(403).json({ message: "You can only edit accounts you created." });
      return;
    }
  } else {
    if (parsed.data.ownerScope === "person" && !parsed.data.ownerPersonProfileId) {
      res.status(400).json({ message: "ownerPersonProfileId is required when ownerScope=person" });
      return;
    }
    if (parsed.data.ownerPersonProfileId) {
      const personOk = await qGet<{ ok: number }>(
        `SELECT 1 AS ok FROM person_profile WHERE id = ? AND household_id = ?`,
        parsed.data.ownerPersonProfileId,
        householdId
      );
      if (!personOk) {
        res.status(400).json({ message: "Owner person profile not found for household" });
        return;
      }
    }
  }

  // Members always keep their account scoped to themselves.
  const ownerScope = role === "member" ? "person" : parsed.data.ownerScope;
  const ownerPersonProfileId = role === "member" ? (personProfileId ?? null) : (parsed.data.ownerPersonProfileId ?? null);

  const ok = await updateHouseholdFinancialAccount({
    accountId: params.data.accountId,
    householdId,
    type: parsed.data.type,
    subType: parsed.data.subType ?? null,
    memo: parsed.data.memo ?? null,
    liquidity: parsed.data.liquidity ?? null,
    institution: parsed.data.institution,
    accountMask: parsed.data.accountMask ?? null,
    ownerScope,
    ownerPersonProfileId,
    defaultParserProfileId: parsed.data.defaultParserProfileId ?? null,
    status: parsed.data.status
  });
  if (!ok) {
    res.status(404).json({ message: "Financial account not found" });
    return;
  }
  res.status(200).json({ updated: true });
});

importsRouter.get("/parser-profiles", (_req, res) => {
  res.status(200).json({ profiles: PARSER_PROFILE_IDS });
});

importsRouter.get("/institutions", async (req: AuthenticatedRequest, res) => {
  const catalog = listUsInstitutionLabels();
  const custom = await listHouseholdCustomInstitutions(req.authUser!.householdId);
  res.status(200).json({ catalog, custom });
});

const customInstitutionBodySchema = z.object({
  displayName: z.string().min(2).max(120)
});

importsRouter.post("/institutions/custom", async (req: AuthenticatedRequest, res) => {
  const parsed = customInstitutionBodySchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    res.status(400).json({ message: "Invalid payload", issues: parsed.error.issues });
    return;
  }
  const result = await createHouseholdCustomInstitution(
    req.authUser!.householdId,
    parsed.data.displayName,
    req.authUser!.userId
  );
  if (!result.ok) {
    if (result.code === "DUPLICATE") {
      res.status(409).json({ message: "That institution name is already saved for your household." });
      return;
    }
    res.status(400).json({ message: "Invalid institution name" });
    return;
  }
  res.status(201).json({ id: result.id });
});

importsRouter.delete("/institutions/custom/:id", async (req: AuthenticatedRequest, res) => {
  const { householdId, userId, role } = req.authUser!;
  const result = await deleteHouseholdCustomInstitution(householdId, req.params.id, { userId, role });
  if (!result.ok) {
    res.status(result.code === "FORBIDDEN" ? 403 : 404).json({ message: result.code === "FORBIDDEN" ? "You can only delete institutions you added." : "Institution not found." });
    return;
  }
  res.status(204).send();
});

importsRouter.patch(
  "/sessions/:sessionId/files/:fileId",
  async (req: AuthenticatedRequest, res) => {
    const { householdId, userId, role, personProfileId } = req.authUser!;
    /** Every rejected binding is logged: a silently failed save left payslip files without an employer in prod. */
    const reject = (status: number, body: Record<string, unknown>) => {
      log.error("[Import binding] file binding rejected", {
        status,
        code: body.code ?? null,
        message: body.message,
        sessionId: req.params.sessionId,
        fileId: req.params.fileId,
        role,
        parserProfileId: (req.body as { parserProfileId?: unknown } | undefined)?.parserProfileId ?? null,
        employerSent: Boolean((req.body as { employerId?: unknown } | undefined)?.employerId),
        ownerScope: (req.body as { ownerScope?: unknown } | undefined)?.ownerScope ?? null,
        ownerPersonProfileId: (req.body as { ownerPersonProfileId?: unknown } | undefined)?.ownerPersonProfileId ?? null
      });
      res.status(status).json(body);
    };

    const parsed = fileBindingSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      reject(400, { message: "Invalid payload", issues: parsed.error.issues });
      return;
    }

    if (role === "member") {
      // Must own the session.
      const session = await getSessionForHousehold(req.params.sessionId, householdId);
      if (!session) {
        reject(404, { message: "Import session not found" });
        return;
      }
      if (session.created_by_user_id !== userId) {
        reject(403, { message: "You can only modify your own import sessions." });
        return;
      }
      // Must bind to an account they own.
      if (!personProfileId) {
        reject(403, { message: "Your account is not linked to a household profile." });
        return;
      }
      const acct = await qGet<{ owner_person_profile_id: string | null }>(
        `SELECT owner_person_profile_id FROM financial_account WHERE id = ? AND household_id = ?`,
        parsed.data.financialAccountId,
        householdId
      );
      if (!acct) {
        reject(400, { message: "Financial account not found", code: "INVALID_ACCOUNT" });
        return;
      }
      if (acct.owner_person_profile_id !== personProfileId) {
        reject(403, { message: "You can only bind files to your own financial accounts." });
        return;
      }
    }

    const result = await updateImportFileBinding(
      req.params.sessionId,
      req.params.fileId,
      householdId,
      userId,
      {
        financialAccountId: parsed.data.financialAccountId,
        parserProfileId: parsed.data.parserProfileId,
        employerId: parsed.data.employerId,
        ownerScope: parsed.data.ownerScope,
        ownerPersonProfileId: parsed.data.ownerPersonProfileId
      }
    );

    if (!result.ok) {
      reject(mapBindingFailureToStatus(result), { message: result.message, code: result.code });
      return;
    }

    res.status(200).json({ fileId: req.params.fileId, updated: true });
  }
);

importsRouter.delete("/sessions/:sessionId/files/:fileId", async (req: AuthenticatedRequest, res) => {
  const { householdId, userId, role } = req.authUser!;

  if (role === "member") {
    const session = await getSessionForHousehold(req.params.sessionId, householdId);
    if (!session) {
      res.status(404).json({ message: "Import session not found" });
      return;
    }
    if (session.created_by_user_id !== userId) {
      res.status(403).json({ message: "You can only modify your own import sessions." });
      return;
    }
  }

  const result = await deleteImportSessionFile(req.params.sessionId, req.params.fileId, householdId);
  if (!result.ok) {
    res.status(mapDeleteImportFileFailureToStatus(result)).json({
      message: result.message,
      code: result.code
    });
    return;
  }
  res.status(200).json({ fileId: req.params.fileId, deleted: true });
});

importsRouter.get("/sessions/:sessionId/summary", async (req: AuthenticatedRequest, res) => {
  const { householdId, userId, role } = req.authUser!;

  if (role === "member") {
    const session = await getSessionForHousehold(req.params.sessionId, householdId);
    if (!session || session.created_by_user_id !== userId) {
      res.status(404).json({ message: "Import session not found" });
      return;
    }
  }

  const summary = await getImportSessionSummary(req.params.sessionId, householdId);
  if (!summary) {
    res.status(404).json({ message: "Import session not found" });
    return;
  }
  res.status(200).json(summary);
});

importsRouter.get("/sessions/:sessionId", async (req: AuthenticatedRequest, res) => {
  const { householdId, userId, role } = req.authUser!;
  const session = await listSessionDetail(req.params.sessionId, householdId);
  if (!session) {
    res.status(404).json({ message: "Import session not found" });
    return;
  }

  // Members can only read their own sessions.
  if (role === "member" && session.created_by_user_id !== userId) {
    res.status(404).json({ message: "Import session not found" });
    return;
  }

  const rows = await listFilesForSession(session.id);
  // Employer choices + requirement per file, from the persisted owner — the exact rule the parser enforces,
  // so the UI asks for an employer exactly when parse would otherwise skip the file.
  const employersByOwner = new Map<string, Awaited<ReturnType<typeof listOwnerEmployers>>>();
  const files = [];
  for (const f of rows) {
    const ownerKey = f.owner_person_profile_id ?? "";
    let employers = employersByOwner.get(ownerKey);
    if (!employers) {
      employers = await listOwnerEmployers(householdId, userId, f.owner_person_profile_id);
      employersByOwner.set(ownerKey, employers);
    }
    files.push({
      ...f,
      employer_options: employers.map((e) => ({ id: e.id, displayName: e.displayName, parserProfileId: e.parserProfileId ?? null })),
      employer_required: PAYSLIP_PARSER_PROFILE_IDS.has(f.parser_profile_id ?? "") && employers.length > 1
    });
  }

  res.status(200).json({
    session: {
      id: session.id,
      householdId: session.household_id,
      sourceType: session.source_type,
      status: session.status,
      startedAt: session.started_at,
      finalizedAt: session.finalized_at
    },
    files
  });
});

importsRouter.post("/sessions/:sessionId/parse", async (req: AuthenticatedRequest, res) => {
  const parsed = parseSchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    res.status(400).json({ message: "Invalid payload", issues: parsed.error.issues });
    return;
  }

  const { householdId, userId, role } = req.authUser!;

  if (role === "member") {
    const session = await getSessionForHousehold(req.params.sessionId, householdId);
    if (!session) {
      res.status(404).json({ message: "Import session not found" });
      return;
    }
    if (session.created_by_user_id !== userId) {
      res.status(403).json({ message: "You can only parse your own import sessions." });
      return;
    }
  }

  const result = await parseSessionImportFiles(
    req.params.sessionId,
    householdId,
    userId,
    {
      mapping: parsed.data.mapping as ParseColumnMapping | undefined,
      sheetName: parsed.data.sheetName
    }
  );

  if (!result.ok) {
    const status = mapParseFailureToStatus(result);
    res.status(status).json({
      message: result.message,
      code: result.code,
      ...(result.skippedFiles && result.skippedFiles.length > 0 ? { skippedFiles: result.skippedFiles } : {})
    });
    return;
  }

  res.status(200).json(result.data);
});

importsRouter.post("/sessions/:sessionId/reconcile-payslip-async", async (req: AuthenticatedRequest, res) => {
  const { householdId, userId, role } = req.authUser!;

  if (role === "member") {
    const session = await getSessionForHousehold(req.params.sessionId, householdId);
    if (!session) {
      res.status(404).json({ message: "Import session not found" });
      return;
    }
    if (session.created_by_user_id !== userId) {
      res.status(403).json({ message: "You can only reconcile your own import sessions." });
      return;
    }
  }

  const force = req.query.force === "1" || req.query.force === "true";
  try {
    const data = await reconcilePayslipAsyncImportSession(req.params.sessionId, householdId, { force });
    res.status(200).json(data);
  } catch (e) {
    if (e instanceof Error && e.message === "Import session not found") {
      res.status(404).json({ message: e.message });
      return;
    }
    throw e;
  }
});

importsRouter.post("/sessions/:sessionId/canonicalize", async (req: AuthenticatedRequest, res) => {
  const { householdId, userId, role } = req.authUser!;

  if (role === "member") {
    const session = await getSessionForHousehold(req.params.sessionId, householdId);
    if (!session) {
      res.status(404).json({ message: "Import session not found" });
      return;
    }
    if (session.created_by_user_id !== userId) {
      res.status(403).json({ message: "You can only canonicalize your own import sessions." });
      return;
    }
  }

  const result = await canonicalizeImportSession(req.params.sessionId, householdId, userId);
  if (!result.ok) {
    if (result.code === "NOT_FOUND") {
      res.status(404).json({ message: result.message, code: result.code });
      return;
    }
    if (result.code === "NO_RAW_ROWS") {
      res.status(409).json({ message: result.message, code: result.code });
      return;
    }
    res.status(500).json({ message: "Unexpected canonicalize error" });
    return;
  }

  await qExec(
    `UPDATE import_session
       SET stats_json = ?
     WHERE id = ? AND household_id = ?`,
    JSON.stringify({
      addedCount: result.data.inserted,
      duplicateCount: result.data.duplicates
    }),
    req.params.sessionId,
    householdId
  );

  res.status(200).json(result.data);
});

importsRouter.post("/sessions/:sessionId/undo-import", async (req: AuthenticatedRequest, res) => {
  const { householdId, userId, role } = req.authUser!;

  if (role === "member") {
    const session = await getSessionForHousehold(req.params.sessionId, householdId);
    if (!session) {
      res.status(404).json({ message: "Import session not found" });
      return;
    }
    if (session.created_by_user_id !== userId) {
      res.status(403).json({ message: "You can only undo your own import sessions." });
      return;
    }
  }

  const result = await rollbackImportSessionLedger(req.params.sessionId, householdId);
  if (!result.ok) {
    res.status(mapRollbackFailureToStatus(result)).json({
      message: result.message,
      code: result.code
    });
    return;
  }

  res.status(200).json(result.data);
});

/**
 * OFX/QFX/QBO account suggestion:
 * GET /imports/sessions/:sessionId/files/:fileId/ofx-suggestion
 * Returns account match suggestion based on OFX header metadata stored in confidence_summary.
 */
importsRouter.get("/sessions/:sessionId/files/:fileId/ofx-suggestion", async (req: AuthenticatedRequest, res) => {
  const file = await qGet<{ confidence_summary: string | null }>(
    `SELECT f.confidence_summary
       FROM import_file f
       JOIN import_session s ON s.id = f.session_id
       WHERE f.id = ? AND f.session_id = ? AND s.household_id = ?`,
    req.params.fileId,
    req.params.sessionId,
    req.authUser!.householdId
  );
  if (!file) {
    res.status(404).json({ message: "Import file not found" });
    return;
  }

  type OfxMetaSnippet = { acctId?: string; acctType?: string; institution?: string; ledgerBalance?: number | null; ledgerBalanceDate?: string | null };
  let ofxMeta: OfxMetaSnippet | null = null;
  try {
    const cs = JSON.parse(file.confidence_summary ?? "{}") as { ofxMeta?: OfxMetaSnippet };
    ofxMeta = cs.ofxMeta ?? null;
  } catch {
    // malformed JSON — treat as no meta
  }

  const suggestion = await suggestAccountForOfx(
    req.authUser!.householdId,
    ofxMeta?.acctId ?? null,
    ofxMeta?.acctType ?? null,
    ofxMeta?.institution ?? null,
    typeof ofxMeta?.ledgerBalance === "number" ? ofxMeta.ledgerBalance : null,
    ofxMeta?.ledgerBalanceDate ?? null
  );

  res.status(200).json(suggestion);
});

const ofxConfirmSchema = z.object({
  fileId: z.string().uuid(),
  financialAccountId: z.string().uuid(),
  ownerScope: z.enum(["household", "person"]).optional().default("household"),
  ownerPersonProfileId: z.union([z.string().uuid(), z.null()]).optional()
});

/**
 * OFX/QFX/QBO one-shot import confirm (CR-071):
 * POST /imports/sessions/:sessionId/ofx-confirm
 * Binds the file, runs parse, then canonicalizes. Returns canonicalize result.
 */
importsRouter.post("/sessions/:sessionId/ofx-confirm", async (req: AuthenticatedRequest, res) => {
  const parsed = ofxConfirmSchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    res.status(400).json({ message: "Invalid payload", issues: parsed.error.flatten() });
    return;
  }

  const { fileId, financialAccountId, ownerScope, ownerPersonProfileId } = parsed.data;
  const sessionId = req.params.sessionId;
  const { householdId, userId, role, personProfileId } = req.authUser!;

  if (role === "member") {
    const session = await getSessionForHousehold(sessionId, householdId);
    if (!session) {
      res.status(404).json({ message: "Import session not found" });
      return;
    }
    if (session.created_by_user_id !== userId) {
      res.status(403).json({ message: "You can only confirm your own import sessions." });
      return;
    }
    if (!personProfileId) {
      res.status(403).json({ message: "Your account is not linked to a household profile." });
      return;
    }
    const acct = await qGet<{ owner_person_profile_id: string | null }>(
      `SELECT owner_person_profile_id FROM financial_account WHERE id = ? AND household_id = ?`,
      financialAccountId,
      householdId
    );
    if (!acct) {
      res.status(400).json({ message: "Financial account not found", code: "INVALID_ACCOUNT" });
      return;
    }
    if (acct.owner_person_profile_id !== personProfileId) {
      res.status(403).json({ message: "You can only bind files to your own financial accounts." });
      return;
    }
  }

  // Bind the file to the account.
  const bindResult = await updateImportFileBinding(sessionId, fileId, householdId, userId, {
    financialAccountId,
    parserProfileId: "ofx_transactions",
    ownerScope,
    ownerPersonProfileId: ownerScope === "person" ? (ownerPersonProfileId ?? null) : null
  });
  if (!bindResult.ok) {
    res.status(mapBindingFailureToStatus(bindResult)).json({
      message: bindResult.message,
      code: bindResult.code
    });
    return;
  }

  // Parse all bound files in the session.
  const parseResult = await parseSessionImportFiles(sessionId, householdId, userId, {});
  if (!parseResult.ok) {
    res.status(mapParseFailureToStatus(parseResult)).json({
      message: parseResult.message,
      code: parseResult.code,
      ...(parseResult.skippedFiles?.length ? { skippedFiles: parseResult.skippedFiles } : {})
    });
    return;
  }

  // Canonicalize.
  const canonResult = await canonicalizeImportSession(sessionId, householdId, userId);
  if (!canonResult.ok) {
    if (canonResult.code === "NOT_FOUND") {
      res.status(404).json({ message: canonResult.message, code: canonResult.code });
      return;
    }
    if (canonResult.code === "NO_RAW_ROWS") {
      res.status(409).json({ message: canonResult.message, code: canonResult.code });
      return;
    }
    res.status(500).json({ message: "Unexpected canonicalize error" });
    return;
  }

  await qExec(
    `UPDATE import_session
       SET stats_json = ?
     WHERE id = ? AND household_id = ?`,
    JSON.stringify({
      addedCount: canonResult.data.inserted,
      duplicateCount: canonResult.data.duplicates
    }),
    sessionId,
    householdId
  );

  res.status(200).json({
    parsedFiles: parseResult.data.parsedFiles,
    parsedRows: parseResult.data.parsedRows,
    ...canonResult.data
  });
});

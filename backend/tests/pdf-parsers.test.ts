import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { parseBoaEStatementFromText } from "../src/modules/imports/profiles/boa-estatement-pdf.js";
import { parseMarcusOnlineSavingsFromText } from "../src/modules/imports/profiles/marcus-online-savings-pdf.js";
import { parseWealthfrontFromText } from "../src/modules/imports/profiles/wealthfront-investment-pdf.js";
import { reconcileAgainstStatementBalances } from "../src/modules/imports/session-summary.service.js";
import {
  parseCurrentYtdPair,
  parseIbmPayslipFromText,
  payslipPdfExtractLooksUnusable
} from "../src/modules/payslip/profiles/ibm-payslip-pdf.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

describe("BoA eStatement PDF text parser", () => {
  it("extracts deposits, ATM, and other subtractions", () => {
    const snippet = `
Deposits and other additions
Date \tDescription \tAmount
02/25/26 \tWealthfront \tDES:EDI PYMNTS
20,000.00
03/15/26 \tInterest Earned \t0.50
Total deposits and other additions \t$20,000.50

ATM and debit card subtractions
Date \tDescription \tAmount
03/05/26 \tCHECKCARD 0305 ACME WIRELESS \t-100.00
Total ATM and debit card subtractions \t-$100.00

Other subtractions
Date \tDescription \tAmount
03/05/26 \tACME BANK DES:TRANSFER \t-10,000.00
Total other subtractions \t-$10,000.00
`;
    const rows = parseBoaEStatementFromText(snippet);
    expect(rows.length).toBe(4);
    expect(rows[0]!.amount).toBe(20000);
    expect(rows[0]!.description).toContain("Wealthfront");
    expect(rows[1]!.amount).toBe(0.5);
    expect(rows[2]!.amount).toBe(-100);
    expect(rows[3]!.amount).toBe(-10000);
  });
});

describe("IBM payslip PDF text parser (Pay and Contributions summary)", () => {
  it("marks long non-semantic pdf-parse output as unusable (no money, no payroll words)", () => {
    const garbage = `${"@\u0007\u0001".repeat(80)}BIB8@BIB9`;
    expect(garbage.length).toBeGreaterThan(120);
    expect(payslipPdfExtractLooksUnusable(garbage)).toBe(true);
  });

  it("parses Current and YTD from fixture text", () => {
    const text = readFileSync(path.join(__dirname, "fixtures", "ibm-payslip-sample.txt"), "utf8");
    const parsed = parseIbmPayslipFromText(text);
    expect(parsed).not.toBeNull();
    expect(parsed!.payPeriodStart).toBe("2025-01-01");
    expect(parsed!.payPeriodEnd).toBe("2025-01-15");
    expect(parsed!.payDate).toBe("2025-01-16");
    expect(parsed!.hoursOrDaysCurrent).toBe("80.00");
    expect(parsed!.grossPayCurrent).toBe(5000);
    expect(parsed!.grossPayYtd).toBe(10000);
    expect(parsed!.preTaxDeductionsCurrent).toBe(500);
    expect(parsed!.employeeTaxesCurrent).toBe(1200);
    expect(parsed!.postTaxDeductionsCurrent).toBe(100);
    expect(parsed!.netPayCurrent).toBe(3200);
    expect(parsed!.netPayYtd).toBe(6400);
  });

  it("parseCurrentYtdPair reads last two money columns on a line", () => {
    expect(parseCurrentYtdPair("Gross Pay    1,234.56    9,876.54")).toEqual({
      current: 1234.56,
      ytd: 9876.54
    });
  });

  it("parses golden Feb-style IBM summary (section-bounded Current/YTD)", () => {
    const text = readFileSync(path.join(__dirname, "fixtures", "ibm-payslip-feb-regular.txt"), "utf8");
    const parsed = parseIbmPayslipFromText(text);
    expect(parsed).not.toBeNull();
    expect(parsed!.payPeriodStart).toBe("2026-02-16");
    expect(parsed!.payPeriodEnd).toBe("2026-02-28");
    expect(parsed!.payDate).toBe("2026-02-27");
    expect(parsed!.hoursOrDaysCurrent).toBe("80.00");
    expect(parsed!.grossPayCurrent).toBe(8000);
    expect(parsed!.grossPayYtd).toBe(40000);
    expect(parsed!.preTaxDeductionsCurrent).toBe(1000);
    expect(parsed!.preTaxDeductionsYtd).toBe(15000);
    expect(parsed!.employeeTaxesCurrent).toBe(2500);
    expect(parsed!.employeeTaxesYtd).toBe(12500);
    expect(parsed!.postTaxDeductionsCurrent).toBe(800);
    expect(parsed!.postTaxDeductionsYtd).toBe(7000);
    expect(parsed!.netPayCurrent).toBe(3700);
    expect(parsed!.netPayYtd).toBe(15000);
  });

  it("parses IBM SuccessFactors PDF extract (label line separate from Current/YTD amounts)", () => {
    const text = `
Employee Name:
02/16/2026-02/28/2026
Pay and Contributions Statement
INTERNATIONAL BUSINESS MACHINES CORPORATION
Net Payment:
Pay Period:
3,700.00
Current
YTD
Hours/Days Worked
80.00
336.00
Gross Pay
8,000.00
40,000.00
Post Tax Deductions
1,000.00
15,000.00
3,700.00
7,400.00
Net Pay
Payment Information
Pay Date
02/27/2026
3,700.00USD
`;
    const parsed = parseIbmPayslipFromText(text);
    expect(parsed).not.toBeNull();
    expect(parsed!.payPeriodStart).toBe("2026-02-16");
    expect(parsed!.payPeriodEnd).toBe("2026-02-28");
    expect(parsed!.payDate).toBe("2026-02-27");
    expect(parsed!.grossPayCurrent).toBe(8000);
    expect(parsed!.grossPayYtd).toBe(40000);
    expect(parsed!.netPayCurrent).toBe(3700);
  });

  it("maps Other Deductions to post-tax when Post-Tax label is absent", () => {
    const text = `
01/01/2026-01/15/2026
Gross Pay
5,000.00
10,000.00
Other Deductions
50.00
100.00
4,000.00
8,000.00
Net Pay
`;
    const parsed = parseIbmPayslipFromText(text);
    expect(parsed).not.toBeNull();
    expect(parsed!.postTaxDeductionsCurrent).toBe(50);
    expect(parsed!.postTaxDeductionsYtd).toBe(100);
  });

  it("accepts alternate labels (total earnings, pay begin / end dates)", () => {
    const text = `
Pay Begin Date: 01/01/2025
Pay End Date: 01/15/2025
Payment Date: 01/16/2025
Current    YTD
Total Earnings    5,000.00    10,000.00
Net Pay    3,200.00    6,400.00
`;
    const parsed = parseIbmPayslipFromText(text);
    expect(parsed).not.toBeNull();
    expect(parsed!.payPeriodStart).toBe("2025-01-01");
    expect(parsed!.payPeriodEnd).toBe("2025-01-15");
    expect(parsed!.payDate).toBe("2025-01-16");
    expect(parsed!.grossPayCurrent).toBe(5000);
    expect(parsed!.netPayCurrent).toBe(3200);
  });
});

describe("Marcus online savings PDF text parser", () => {
  const snippet = `
ACCOUNT ACTIVITY
Date \tDescription \tCredits \tDebits \tBalance
02/01/2026 \tBeginning Balance \t$5,000.00
02/05/2026 \tACH Withdrawal ACME MORTGAGE \t$500.00 \t$4,500.00
02/28/2026 \tInterest Paid \t$10.00 \t$4,510.00
02/28/2026 \tEnding Balance \t$4,510.00
Streamline your savings growth
`;

  it("parses ACCOUNT ACTIVITY rows with debits and interest", () => {
    const { rows } = parseMarcusOnlineSavingsFromText(snippet);
    expect(rows.length).toBe(2);
    expect(rows[0]!.amount).toBe(-500);
    expect(rows[1]!.amount).toBe(10);
  });

  it("outputs ISO dates (YYYY-MM-DD), not MM/DD/YYYY", () => {
    const { rows } = parseMarcusOnlineSavingsFromText(snippet);
    expect(rows[0]!.txn_date).toBe("2026-02-05");
    expect(rows[1]!.txn_date).toBe("2026-02-28");
  });

  it("extracts ending balance for balance snapshot", () => {
    const { statementBalances } = parseMarcusOnlineSavingsFromText(snippet);
    expect(statementBalances).not.toBeNull();
    expect(statementBalances!.ending).toBe(4510);
    expect(statementBalances!.asOfEnd).toBe("2026-02-28");
  });

  it("does not emit a row for Ending Balance or Beginning Balance", () => {
    const { rows } = parseMarcusOnlineSavingsFromText(snippet);
    const descs = rows.map((r) => r.description);
    expect(descs.every((d) => !/balance/i.test(d))).toBe(true);
  });

  // pdf-parse does not understand columnar layout. When an ACH deposit description
  // wraps within its cell, pdf-parse emits the date+partial-desc on one line and
  // the amounts on the next line — with no amounts on the first line.
  // This simulates the actual pdf-parse output for a Marcus statement with two
  // ACH deposits whose descriptions wrap, plus a single-line Interest Paid row.
  const wrappedSnippet = `
Statement Period 03/01/2026 to 03/31/2026
Beginning Balance $500.00
Ending Balance $8,505.00

ACCOUNT ACTIVITY
DateDescriptionCreditsDebitsBalance
03/31/2026 Interest Paid $5.00 $8,505.00
03/20/2026 ACH Deposit Internet transfer from ACME BANK, N.A. DDA
$3,000.00 $8,500.00
account ****************0000
03/10/2026 ACH Deposit Internet transfer from ACME BANK, N.A. DDA
$5,000.00 $5,500.00
account ****************0000
03/31/2026 Ending Balance $8,505.00
Streamline your savings growth
`;

  it("parses ACH deposits whose descriptions wrap onto the next line", () => {
    const { rows } = parseMarcusOnlineSavingsFromText(wrappedSnippet);
    expect(rows.length).toBe(3);
    const achRows = rows.filter((r) => /ACH Deposit/i.test(r.description));
    expect(achRows.length).toBe(2);
    expect(achRows[0]!.amount).toBe(3000);
    expect(achRows[0]!.txn_date).toBe("2026-03-20");
    expect(achRows[1]!.amount).toBe(5000);
    expect(achRows[1]!.txn_date).toBe("2026-03-10");
  });

  it("parses interest paid alongside wrapped ACH deposits", () => {
    const { rows } = parseMarcusOnlineSavingsFromText(wrappedSnippet);
    const interest = rows.find((r) => /Interest Paid/i.test(r.description));
    expect(interest).toBeDefined();
    expect(interest!.amount).toBe(5);
    expect(interest!.txn_date).toBe("2026-03-31");
  });

  it("extracts ending balance and period dates from the SUMMARY block (no date prefix)", () => {
    const { statementBalances } = parseMarcusOnlineSavingsFromText(wrappedSnippet);
    expect(statementBalances).not.toBeNull();
    expect(statementBalances!.ending).toBe(8505);
    expect(statementBalances!.beginning).toBe(500);
    expect(statementBalances!.asOfEnd).toBe("2026-03-31");
    expect(statementBalances!.asOfStart).toBe("2026-03-01");
  });

  it("does not emit rows for wrapped Beginning Balance or Ending Balance lines", () => {
    const { rows } = parseMarcusOnlineSavingsFromText(wrappedSnippet);
    const descs = rows.map((r) => r.description);
    expect(descs.every((d) => !/balance/i.test(d))).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Wealthfront Cash Account PDF parser
// ---------------------------------------------------------------------------

// Fictional February statement mirroring real pdf-parse output structure (all figures invented).
// Sections separated by headers, amounts already signed. 50,000.00 + 200 − 20,000 + 100 = 30,300.00.
const WEALTHFRONT_FEB_TEXT = `ACCOUNT INFORMATIONTest UserIndividual Cash Account - TOD
ACCOUNT NUMBERSWealthfront: XXXXXXXX
Monthly Statement for February 1 - 28, 2026Real Estate Savings Account
I. HoldingsII. Account Activity
February 1, 2026
Starting Balance
$50,000.00
February 28, 2026
Ending Balance
$30,300.00

II. Account Activity Deposits/Credits to Wealthfront Brokerage Withdrawals/Debits from Wealthfront Brokerage Transfer between Wealthfront and Program Banks
3

Date
Method
Status
Amount
2/5/2026
ACH
Received
$100.00
2/15/2026
ACH
Received
$100.00
Total
$200.00
Date
Method
Status
Amount
2/25/2026
ACH
Disbursed
-$20,000.00
Total
-$20,000.00
Date
Method
Amount
2/5/2026
Transfer to Program Banks
-$100.00
2/15/2026
Transfer to Program Banks
-$100.00
2/25/2026
Transfer from Program Banks
$20,000.00
INTEREST
4

Date
Method
Amount
Total
$19,800.00
Date
Interest Period
Amount
2/1/2026
January 2026
$100.00
Total
$100.00
Balance and Interest Rate Details
Date
Amount
APR
APY
1/1/2026
$50,000.00
3.00%
3.05%
`;

// Fictional March statement (RTP/FedNow + footnote mid-row; transfers table continued after the INTEREST title).
// 30,300.00 + 200 − 15,000 + 50 = 15,550.00.
const WEALTHFRONT_MAR_TEXT = `Monthly Statement for March 1 - 31, 2026Real Estate Savings Account
I. HoldingsII. Account Activity
March 1, 2026
Starting Balance
$30,300.00
March 31, 2026
Ending Balance
$15,550.00

II. Account Activity Deposits/Credits to Wealthfront Brokerage Withdrawals/Debits from Wealthfront Brokerage Transfer between Wealthfront and Program Banks
4

Date
Method
Status
Amount
3/5/2026
ACH
Received
$100.00
3/15/2026
ACH
Received
$100.00
Total
$200.00
Date
Method
Status
Amount
3/2/2026
RTP/FedNow
3
Disbursed
-$10,000.00
3/25/2026
RTP/FedNow
Disbursed
-$5,000.00
Total
-$15,000.00
Date
Method
Amount
3/2/2026
Transfer from Program Banks
$10,000.00
3/5/2026
Transfer to Program Banks
-$100.00
INTEREST
5

Date
Method
Amount
3/15/2026
Transfer to Program Banks
-$100.00
3/25/2026
Transfer from Program Banks
$5,000.00
Total
$14,800.00
Date
Interest Period
Amount
3/1/2026
February 2026
$50.00
Total
$50.00
Balance and Interest Rate Details
`;

// Fictional statement mirroring the pdf-parse layout introduced late 2026: the deposits table gained an Initiator
// column ("--" when none), the transfers table continues across a page break, and Miscellaneous Credits follows the
// daily balance table. 10,000.00 + 4,100 − 5,000 + 250 + 50 = 9,400.00.
const WEALTHFRONT_INITIATOR_TEXT = `Monthly Statement for June 1 - 30, 2026Real Estate Savings Account
I. HoldingsII. Account Activity
June 1, 2026
Starting Balance
$10,000.00
June 30, 2026
Ending Balance
$9,400.00

II. Account Activity Deposits/Credits to Wealthfront Brokerage Withdrawals/Debits from Wealthfront Brokerage Transfer between Wealthfront and Program Banks
4

Date
Method
Status
Initiator
Amount
6/2/2026
ACH
Received
--
$100.00
6/15/2026
ACH Direct Deposit
Received
PEO  ACME CORP
$1,000.00
6/18/2026
ACH
Received
--
$2,000.00
6/30/2026
ACH Direct Deposit
Received
PEO  ACME CORP
$1,000.00
Total
$4,100.00
Date
Method
Status
Amount
6/10/2026
RTP/FedNow
3
Disbursed
-$5,000.00
Total
-$5,000.00
Date
Method
Amount
6/2/2026
Transfer to Program Banks
-$100.00
Test User  |  Real Estate Savings Account  |  June 1 - 30, 2026
Page 3 of 9

INTEREST
5

Date
Method
Amount
6/10/2026
Transfer from Program Banks
$5,000.00
6/15/2026
Transfer to Program Banks
-$1,000.00
Total
$3,900.00
Date
Interest Period
Amount
6/1/2026
May 2026
$250.00
Total
$250.00
Balance and Interest Rate Details
Date
Amount
APR
APY
5/1/2026
$9,000.00
3.00%
3.05%
Test User  |  Real Estate Savings Account  |  June 1 - 30, 2026
Page 6 of 9

Miscellaneous Credits
6

Date
Description
Amount
6/20/2026
Referral bonus
$50.00
Total
$50.00
6. This Miscellaneous Credits section relates to cash credits applied to your account by Wealthfront.
Test User  |  Real Estate Savings Account  |  June 1 - 30, 2026
Page 7 of 9

Disclosures Cash Account is offered by Wealthfront Brokerage LLC.
`;

describe("Wealthfront Cash Account PDF parser", () => {
  describe("February 2026 statement", () => {
    const { rows, statementBalances } = parseWealthfrontFromText(WEALTHFRONT_FEB_TEXT);

    it("emits 3 transaction rows (2 deposits, 1 withdrawal, 1 interest)", () => {
      // deposits: 2/5 and 2/15; withdrawal: 2/25; interest: 2/1
      expect(rows).toHaveLength(4);
    });

    it("parses deposit amounts as positive", () => {
      const deposits = rows.filter((r) => r.amount > 0 && r.description.includes("Deposit"));
      expect(deposits).toHaveLength(2);
      expect(deposits[0]!.amount).toBe(100.0);
      expect(deposits[1]!.amount).toBe(100.0);
    });

    it("parses withdrawal amount as negative", () => {
      const withdrawals = rows.filter((r) => r.amount < 0);
      expect(withdrawals).toHaveLength(1);
      expect(withdrawals[0]!.amount).toBe(-20000.0);
      expect(withdrawals[0]!.description).toMatch(/withdrawal/i);
    });

    it("parses interest as positive with period in description", () => {
      const interest = rows.find((r) => r.description.startsWith("Interest"));
      expect(interest).toBeDefined();
      expect(interest!.amount).toBe(100.0);
      expect(interest!.description).toBe("Interest - January 2026");
    });

    it("skips program-bank transfer rows", () => {
      const transfers = rows.filter((r) => r.description.toLowerCase().includes("program bank"));
      expect(transfers).toHaveLength(0);
    });

    it("outputs ISO dates", () => {
      expect(rows[0]!.txn_date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(rows.find((r) => r.description.startsWith("Interest"))!.txn_date).toBe("2026-02-01");
    });

    it("extracts ending balance and date", () => {
      expect(statementBalances).not.toBeNull();
      expect(statementBalances!.ending).toBe(30300.0);
      expect(statementBalances!.asOfEnd).toBe("2026-02-28");
    });
    it("reconciles starting + rows to ending balance", () => {
      const { diagnostics } = parseWealthfrontFromText(WEALTHFRONT_FEB_TEXT);
      expect(diagnostics.reconciliation.status).toBe("ok");
      expect(diagnostics.unrecognizedHeaders).toEqual([]);
    });
  });

  describe("March 2026 statement (RTP/FedNow + footnote mid-row)", () => {
    const { rows, statementBalances } = parseWealthfrontFromText(WEALTHFRONT_MAR_TEXT);

    it("emits 4 rows (2 deposits, 2 withdrawals, 1 interest)", () => {
      expect(rows).toHaveLength(5);
    });

    it("handles RTP/FedNow withdrawal with mid-row footnote", () => {
      const rtp = rows.filter((r) => r.description.includes("RTP/FedNow"));
      expect(rtp).toHaveLength(2);
      expect(rtp[0]!.amount).toBe(-10000.0);
      expect(rtp[1]!.amount).toBe(-5000.0);
    });

    it("parses interest correctly (February 2026 period)", () => {
      const interest = rows.find((r) => r.description.startsWith("Interest"));
      expect(interest!.amount).toBe(50.0);
      expect(interest!.description).toBe("Interest - February 2026");
    });

    it("extracts March ending balance", () => {
      expect(statementBalances!.ending).toBe(15550.0);
      expect(statementBalances!.asOfEnd).toBe("2026-03-31");
    });

    it("reconciles starting + rows to ending balance", () => {
      const { diagnostics } = parseWealthfrontFromText(WEALTHFRONT_MAR_TEXT);
      expect(diagnostics.reconciliation.status).toBe("ok");
    });
  });

  describe("Initiator column layout (deposits table: Date/Method/Status/Initiator/Amount)", () => {
    const { rows, diagnostics } = parseWealthfrontFromText(WEALTHFRONT_INITIATOR_TEXT);

    it("parses all deposits, the withdrawal, interest and the misc credit (transfers skipped)", () => {
      expect(rows.map((r) => [r.txn_date, r.amount])).toEqual([
        ["2026-06-02", 100],
        ["2026-06-15", 1000],
        ["2026-06-18", 2000],
        ["2026-06-30", 1000],
        ["2026-06-10", -5000],
        ["2026-06-01", 250],
        ["2026-06-20", 50]
      ]);
    });

    it("keeps Initiator out of the method and appends it only when present", () => {
      const descs = rows.map((r) => r.description);
      expect(descs[0]).toBe("ACH Deposit");
      expect(descs[1]).toBe("ACH Direct Deposit - PEO ACME CORP");
      expect(descs[2]).toBe("ACH Deposit");
      expect(descs[4]).toBe("RTP/FedNow Withdrawal");
      expect(descs[5]).toBe("Interest - May 2026");
      expect(descs[6]).toBe("Wealthfront Credit - Referral bonus");
      expect(rows[1]!.source_row.initiator).toBe("PEO ACME CORP");
      expect(rows[1]!.source_row.status).toBe("Received");
    });

    it("ignores page furniture between a continued transfers table", () => {
      expect(rows.some((r) => /program bank|page|\|/i.test(r.description))).toBe(false);
    });

    it("classifies every header and reconciles to the ending balance", () => {
      expect(diagnostics.sections.map((s) => s.kind)).toEqual([
        "activity",
        "activity",
        "transfers_skip",
        "transfers_skip",
        "interest",
        "misc_credits"
      ]);
      expect(diagnostics.unrecognizedHeaders).toEqual([]);
      expect(diagnostics.reconciliation).toEqual({
        status: "ok",
        beginning: 10000,
        ending: 9400,
        netActivity: -600,
        expectedEnding: 9400,
        variance: 0
      });
    });
  });

  describe("unrecognized table header", () => {
    const text = WEALTHFRONT_INITIATOR_TEXT.replace(
      "Date\nMethod\nStatus\nInitiator\nAmount",
      "Date\nMethod\nState\nInitiator\nAmount"
    );
    const { rows, diagnostics } = parseWealthfrontFromText(text);

    it("drops rows under the unknown header but reports them and flags the reconciliation mismatch", () => {
      expect(rows.filter((r) => r.description.includes("Deposit"))).toHaveLength(0);
      expect(diagnostics.unrecognizedHeaders).toEqual([["Method", "State", "Initiator"]]);
      expect(diagnostics.rowsInUnrecognizedSections).toBe(4);
      expect(diagnostics.reconciliation.status).toBe("mismatch");
      expect(diagnostics.reconciliation.variance).toBe(4100);
    });
  });

  describe("statement without balances", () => {
    it("reports insufficient_data instead of a reconciliation verdict", () => {
      const text = WEALTHFRONT_INITIATOR_TEXT.replace(/June 1, 2026\nStarting Balance\n\$10,000\.00\n/, "");
      const { diagnostics } = parseWealthfrontFromText(text);
      expect(diagnostics.reconciliation.status).toBe("insufficient_data");
      expect(diagnostics.reconciliation.variance).toBeNull();
    });
  });
});

describe("reconcileAgainstStatementBalances (import session summary fallback)", () => {
  const summary = (profile: string, beginning: number | null, ending: number | null) =>
    JSON.stringify({ stage: "parsed", profile, statementBalances: { beginning, ending } });

  it("passes when rows net starting → ending for an opted-in profile", () => {
    const r = reconcileAgainstStatementBalances(summary("wealthfront_investment_pdf", 10000, 9400), -600);
    expect(r).toMatchObject({ available: true, status: "ok", variance: 0, expectedClosingBalance: 9400 });
  });

  it("flags a mismatch when a table was dropped", () => {
    const r = reconcileAgainstStatementBalances(summary("wealthfront_investment_pdf", 10000, 9400), -4700);
    expect(r).toMatchObject({ available: true, status: "mismatch", variance: 4100 });
  });

  it("returns null for profiles that are not opted in, missing balances, or bad JSON", () => {
    expect(reconcileAgainstStatementBalances(summary("boa_estatement_pdf", 10000, 9400), -600)).toBeNull();
    expect(reconcileAgainstStatementBalances(summary("wealthfront_investment_pdf", null, 9400), -600)).toBeNull();
    expect(reconcileAgainstStatementBalances("{not json", -600)).toBeNull();
    expect(reconcileAgainstStatementBalances(null, -600)).toBeNull();
  });
});

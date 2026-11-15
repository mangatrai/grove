import { test, expect, request as playwrightRequest } from '@playwright/test';
import { loginAsTestUser, TEST_USER_EMAIL, TEST_USER_PASSWORD } from './helpers/auth';

/**
 * Import workspace: a payslip whose owner has two employers. Run import must wait until the employer is
 * *saved* — an on-screen pick whose save fails reverts instead of unlocking the import (prod bug: files
 * reached parse with employer_id NULL and were skipped). Head binds a payslip account owned by another
 * profile (seed "Alex Owner"), so the employer list must be the owner's, not the signed-in user's.
 * Needs `npm run db:reset:dev` first (sets employers on the seeded owner profile).
 */
const API = 'http://localhost:4000';
const OWNER_PROFILE_ID = '70000000-0000-0000-0000-000000000001';
const INSTITUTION = 'E2E Two Employer Payroll';
/** Payslip accounts are relabelled from employers on create — the picker shows this, not INSTITUTION. */
let accountLabel = '';

async function apiToken(email: string, password: string): Promise<string> {
  const ctx = await playwrightRequest.newContext();
  const res = await ctx.post(`${API}/auth/login`, { data: { email, password } });
  expect(res.ok()).toBeTruthy();
  const token = (await res.json()).token as string;
  await ctx.dispose();
  return token;
}

test.describe('Import workspace payslip employer binding', () => {
  test.beforeAll(async () => {
    const ownerToken = await apiToken('owner@example.com', 'ChangeMe123!');
    const e2eToken = await apiToken(TEST_USER_EMAIL, TEST_USER_PASSWORD);
    const ctx = await playwrightRequest.newContext();
    const profile = await ctx.patch(`${API}/household/profile`, {
      headers: { authorization: `Bearer ${ownerToken}` },
      data: {
        employers: [
          { id: 'e3000000-0000-4000-8000-0000000000a1', displayName: 'Acme Corp', parserProfileId: 'rippling_payslip_pdf' },
          { id: 'e3000000-0000-4000-8000-0000000000a2', displayName: 'Example Inc', parserProfileId: 'ibm_pay_contributions_pdf' }
        ]
      }
    });
    expect(profile.ok()).toBeTruthy();
    const account = await ctx.post(`${API}/imports/accounts`, {
      headers: { authorization: `Bearer ${e2eToken}` },
      data: { type: 'payslip', institution: INSTITUTION, ownerScope: 'person', ownerPersonProfileId: OWNER_PROFILE_ID }
    });
    expect(account.status()).toBe(201);
    const accountId = (await account.json()).id as string;
    const list = await ctx.get(`${API}/imports/accounts`, { headers: { authorization: `Bearer ${e2eToken}` } });
    const accounts = (await list.json()).accounts as Array<{ id: string; institution: string }>;
    accountLabel = accounts.find((a) => a.id === accountId)!.institution;
    await ctx.dispose();
  });

  test('Run import waits for a saved employer; a failed save reverts the pick', async ({ page }) => {
    await loginAsTestUser(page);
    await page.getByRole('button', { name: 'Import' }).first().click();
    await page.getByRole('button', { name: 'New import session' }).click();

    await page.locator('input[name="files"]').setInputFiles({
      name: 'stub.pdf',
      mimeType: 'application/pdf',
      buffer: Buffer.from(`%PDF-1.4 e2e binding ${Date.now()} ${Math.random()}`)
    });

    await page.getByRole('button', { name: 'Account for stub.pdf' }).click();
    await page.getByLabel('Account for stub.pdf search').fill(accountLabel);
    await page.locator('.hs-picker__parents').getByRole('button', { name: accountLabel }).first().hover();
    await page.locator('.hs-picker__children').getByRole('button', { name: accountLabel }).first().click();

    const employer = page.getByRole('textbox', { name: 'Employer for stub.pdf' });
    const runImport = page.getByRole('button', { name: 'Run import' });
    await expect(employer).toBeVisible({ timeout: 15000 });
    await expect(employer).toHaveValue('— choose employer —');
    await expect(runImport).toBeDisabled();
    await expect(page.getByText(/Choose employer for payslip file\(s\) before running import: stub\.pdf/)).toBeVisible();

    // The server rejects the save → the dropdown must go back to blank and Run import stay locked.
    await page.route('**/imports/sessions/*/files/*', async (route) => {
      if (route.request().method() === 'PATCH') {
        await route.fulfill({ status: 400, json: { message: 'Employer not found in household settings', code: 'INVALID_EMPLOYER' } });
        return;
      }
      await route.continue();
    });
    await employer.click();
    await page.getByRole('option', { name: 'Acme Corp' }).click();
    await expect(page.getByText(/Couldn’t save this file’s binding/)).toBeVisible();
    await expect(employer).toHaveValue('— choose employer —');
    await expect(runImport).toBeDisabled();
    await page.unroute('**/imports/sessions/*/files/*');

    // A real save unlocks it.
    await employer.click();
    await page.getByRole('option', { name: 'Acme Corp' }).click();
    await expect(employer).toHaveValue('Acme Corp');
    await expect(runImport).toBeEnabled();
  });
});

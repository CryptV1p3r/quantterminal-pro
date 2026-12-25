import { expect, test } from '@playwright/test';

/** What the sign-in says about an address before it sends a token there. */
test('asks before it sends a token over the network without encryption', async ({ page }) => {
  const asked: string[] = [];
  await page.route('http://192.0.2.7:8710/**', (route) => {
    asked.push(route.request().url());
    return route.fulfill({ status: 401, headers: { 'Access-Control-Allow-Origin': '*' }, contentType: 'application/json', body: '{"detail":"test"}' });
  });
  await page.goto('/');
  await page.getByTestId('oms-menu').click();
  await page.getByTestId('oms-token').fill('test-token-0123456789');
  // This computer and an encrypted address: nothing to ask.
  await expect(page.getByTestId('oms-plain-http')).toHaveCount(0);
  await page.getByTestId('oms-url').fill('https://192.0.2.7:8710');
  await expect(page.getByTestId('oms-sign-in')).toBeEnabled();
  await expect(page.getByTestId('oms-plain-http')).toHaveCount(0);

  await page.getByTestId('oms-url').fill('http://192.0.2.7:8710');
  await expect(page.getByTestId('oms-sign-in')).toBeDisabled();
  await page.getByTestId('oms-plain-http').getByRole('checkbox').check();
  // Another address asks again.
  await page.getByTestId('oms-url').fill('http://192.0.2.8:8710');
  await expect(page.getByTestId('oms-sign-in')).toBeDisabled();
  await page.getByTestId('oms-url').fill('http://192.0.2.7:8710');
  await expect(page.getByTestId('oms-plain-http').getByRole('checkbox')).toBeChecked();
  expect(asked).toEqual([]);
  await page.getByTestId('oms-sign-in').click();
  await expect(page.getByTestId('oms-error')).toBeVisible();
  expect(asked.length).toBeGreaterThan(0);
});

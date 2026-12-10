import { type Page, expect, test } from "@playwright/test";
import { connectFixture } from "./connect";

// The row details panel: select a row in the grid, open the panel three
// ways, read the values (JSON formatted from its own text), copy them, and
// filter the columns and values. On the fixture's table t (scripts/e2e.sh).

const db = process.env.QUEL_E2E_DB ?? "/tmp/quel-e2e.db";
const doc = '{"n":1.10,"big":12345678901234567890,"tags":["x","y"]}';

async function write(page: Page, sql: string) {
  await page.getByLabel("SQL editor").click();
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.insertText(sql);
}

const grid = (page: Page) => page.getByRole("grid", { name: "Result" });
// A data row by its 1-based number (aria-rowindex counts the header as 1).
const row = (page: Page, n: number) => grid(page).locator(`[role="row"][aria-rowindex="${n + 1}"]`);
const details = (page: Page) => page.getByRole("complementary", { name: "Row details" });
const field = (page: Page, name: string) => details(page).getByRole("group", { name, exact: true });
// Every field shown: the filter's input group is a group too, but unnamed.
const fields = (page: Page) => details(page).locator('[role="group"][aria-label]');

test("shows, copies and filters the selected row's values", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await connectFixture(page, db);
  await write(page, `select id, name, '${doc}' as doc, null as gone from t where id <= 3 order by id;`);
  await page.keyboard.press("ControlOrMeta+Enter");
  await expect(page.getByRole("gridcell", { name: "customer 3", exact: true })).toBeVisible();

  // A click selects; the panel stays closed.
  await row(page, 2).click();
  await expect(row(page, 2)).toHaveAttribute("aria-selected", "true");
  await expect(details(page)).toHaveCount(0);

  // The toggle opens it on the selected row.
  await page.getByRole("button", { name: "Row details" }).click();
  await expect(details(page)).toContainText("Row 2 of 3");
  await expect(field(page, "name")).toContainText("customer 2");
  const docText = await field(page, "doc").innerText();
  expect(docText).toContain('"n": 1.10,\n');
  expect(docText).toContain('"big": 12345678901234567890,\n');
  await expect(field(page, "gone")).toContainText("NULL");
  await expect(field(page, "gone").getByRole("button", { name: "Copy gone" })).toBeDisabled();

  // The toggle took focus: click the row again, then ↓.
  await row(page, 2).click();
  await page.keyboard.press("ArrowDown");
  await expect(details(page)).toContainText("Row 3 of 3");
  await expect(field(page, "name")).toContainText("customer 3");

  // A value copies as stored; the row as JSON.
  await field(page, "doc").hover();
  await field(page, "doc").getByRole("button", { name: "Copy doc" }).click();
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(doc);
  await details(page).getByRole("button", { name: "Copy row as JSON" }).click();
  await expect
    .poll(async () => JSON.parse(await page.evaluate(() => navigator.clipboard.readText())))
    .toEqual({ id: 3, name: "customer 3", doc, gone: null });

  // The filter matches column names.
  const filter = details(page).getByLabel("Filter columns and values");
  await filter.fill("na");
  await expect(fields(page)).toHaveCount(1);
  await expect(field(page, "name")).toBeVisible();
  await expect(field(page, "name").locator("mark")).toHaveCount(0);

  // And values, JSON as the panel shows it: formatted, so "n": 1.1 finds
  // the stored "n":1.10. The match is highlighted inside the JSON.
  await filter.fill("TAGS");
  await expect(fields(page)).toHaveCount(1);
  await expect(field(page, "doc").locator("mark")).toHaveText("tags");
  await filter.fill('"n": 1.1');
  await expect(fields(page)).toHaveCount(1);
  // It spans several colored tokens, so it is several marks.
  await expect.poll(async () => (await field(page, "doc").locator("mark").allInnerTexts()).join("")).toBe('"n": 1.1');

  // A plain value matches too; NULL never does.
  await filter.fill("customer 3");
  await expect(fields(page)).toHaveCount(1);
  await expect(field(page, "name").locator("mark")).toHaveText("customer 3");
  await filter.fill("null");
  await expect(fields(page)).toHaveCount(0);
  await expect(details(page)).toContainText("No columns or values match.");

  // The ✕ shows while there is text (spaces too), empties the field and
  // leaves the cursor in it. Escape empties it and keeps the panel.
  const clear = details(page).getByRole("button", { name: "Clear filter" });
  await clear.click();
  await expect(filter).toHaveValue("");
  await expect(filter).toBeFocused();
  await expect(clear).toHaveCount(0);
  await expect(fields(page)).toHaveCount(4);
  await filter.fill("  ");
  await expect(clear).toBeVisible();
  await filter.fill("name");
  await expect(fields(page)).toHaveCount(1);
  await page.keyboard.press("Escape");
  await expect(filter).toHaveValue("");
  await expect(filter).toBeFocused();
  await expect(fields(page)).toHaveCount(4);

  // The key closes it, even from the editor, and leaves the text alone.
  const sql = await page.getByLabel("SQL editor").innerText();
  await page.getByLabel("SQL editor").click();
  await page.keyboard.press("ControlOrMeta+i");
  await expect(details(page)).toHaveCount(0);
  await expect(page.getByLabel("SQL editor")).toHaveText(sql);

  // A double-click opens it on that row.
  await row(page, 1).dblclick();
  await expect(details(page)).toContainText("Row 1 of 3");

  // It follows the result tab and the editor tab.
  const resultTabs = page.getByRole("tablist", { name: "Results" }).getByRole("tab");
  await resultTabs.first().click();
  await expect(details(page)).toContainText("Select a row to see its values.");
  await resultTabs.nth(1).click();
  await expect(details(page)).toContainText("Row 1 of 3");
  await page.getByRole("button", { name: "New tab" }).click();
  await expect(details(page)).toContainText("Select a row to see its values.");
  await page.getByRole("tablist", { name: "Editor tabs" }).getByRole("tab").first().click();
  await expect(details(page)).toContainText("Row 1 of 3");
});

test("Enter on the selected row opens the panel, and only opens it", async ({ page }) => {
  await connectFixture(page, db);
  await write(page, "select id, name from t where id <= 3 order by id;");
  await page.keyboard.press("ControlOrMeta+Enter");
  await expect(page.getByRole("gridcell", { name: "customer 3", exact: true })).toBeVisible();

  // No selected row: Enter does nothing.
  await page.keyboard.press("ControlOrMeta+r");
  await expect(grid(page)).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(details(page)).toHaveCount(0);

  await row(page, 2).click();
  await page.keyboard.press("Enter");
  await expect(details(page)).toContainText("Row 2 of 3");
  await expect(grid(page)).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(details(page)).toContainText("Row 3 of 3");
  await page.keyboard.press("Enter");
  await expect(details(page)).toContainText("Row 3 of 3");
  await page.keyboard.press("ControlOrMeta+i");
  await expect(details(page)).toHaveCount(0);
});

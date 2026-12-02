import { expect, test, type Page } from "./fixtures.ts";

// Tandem Next (#52), the sprint test build on port 4318, names itself and stays silent: the real Tandem polls the
// same repos and already notifies. The server says which one it is in /api/version (`instance`, `build`).
const asNext = (page: Page, build: number | null = 7) =>
  page.route("**/api/version", (route) => route.fulfill({ json: { running: null, built: null, head: null, pending: false, reason: null, instance: "next", build } }));

const permission = (page: Page, value: string) => page.addInitScript((v) => Object.defineProperty(Notification, "permission", { get: () => v, configurable: true }), value);

test("the real Tandem keeps its name and has no build badge", async ({ page }) => {
  await permission(page, "default");
  await page.goto("/");
  await expect(page.getByTestId("waiting")).toBeVisible();
  await expect(page.locator(".brand")).toHaveText("Tandem");
  await expect(page.getByTestId("next-build")).toHaveCount(0);
  await expect(page).toHaveTitle("Tandem");
  await expect(page.getByRole("navigation", { name: "Views" }).getByRole("button", { name: "Enable notifications" })).toBeVisible();
});

test("Tandem Next names itself with its build in the sidebar and the tab, and offers no notifications", async ({ page }) => {
  await permission(page, "default");
  await asNext(page);
  await page.goto("/");
  await expect(page.locator(".brand")).toContainText("Tandem Next");
  await expect(page.getByTestId("next-build")).toHaveText("Build 7");
  await expect(page).toHaveTitle("Tandem Next");
  await expect(page.getByRole("button", { name: "Enable notifications" })).toHaveCount(0);
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await expect(page.getByTestId("settings-notifications")).toContainText("Tandem Next sends no notifications");
  await expect(page.getByTestId("notifications-state")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Enable notifications" })).toHaveCount(0);
});

test("the real Tandem keeps the page's own title, e.g. the static demo's", async ({ page }) => {
  // the demo build ships "Tandem · demo" in its index.html; the app must not overwrite it
  await page.route("**/", async (route) => {
    const res = await route.fetch();
    await route.fulfill({ response: res, body: (await res.text()).replace(/<title>[^<]*<\/title>/, "<title>Tandem · demo</title>") });
  });
  await page.goto("/");
  await expect(page.getByTestId("waiting")).toBeVisible();
  await expect(page.locator(".brand")).toHaveText("Tandem");
  await expect(page).toHaveTitle("Tandem · demo");
});

test("Tandem Next without a build number shows the name only", async ({ page }) => {
  await asNext(page, null);
  await page.goto("/");
  await expect(page.locator(".brand")).toHaveText("Tandem Next");
  await expect(page.getByTestId("next-build")).toHaveCount(0);
});

test("Tandem Next raises no notification for a new wait, even when the browser allows them", async ({ page, request }) => {
  const snap = await (await request.get("/api/board")).json();
  const target = snap.cards.find((c: { waiting: unknown }) => c.waiting);
  const before = { ...snap, cards: snap.cards.filter((c: { key: string }) => c.key !== target.key) };
  let full = false;
  await page.addInitScript(() => {
    const w = window as unknown as { __notes: string[] };
    w.__notes = [];
    class FakeNotification {
      static permission = "granted";
      onclick: (() => void) | null = null;
      constructor(title: string) {
        w.__notes.push(title);
      }
    }
    Object.defineProperty(window, "Notification", { value: FakeNotification });
  });
  await asNext(page);
  let streams = 0;
  await page.route("**/api/events*", (route) => {
    streams++;
    return route.fulfill({ contentType: "text/event-stream", body: `retry: 200\nevent: board\ndata: ${JSON.stringify(full ? snap : before)}\n\n` });
  });
  await page.goto("/");
  await expect(page.getByTestId("next-build")).toHaveText("Build 7");
  full = true; // the next reconnect brings a new wait
  const seen = streams;
  await expect.poll(() => streams).toBeGreaterThan(seen + 1);
  await expect(page.getByText(target.title).first()).toBeVisible(); // the new wait reached the page
  expect(await page.evaluate(() => (window as unknown as { __notes: string[] }).__notes)).toEqual([]);
});

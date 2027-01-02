// Offline check of the actual mobile shell. Uses a disposable browser profile,
// a pinned synthetic certificate, and the same TLS/SQLite rig as the Node tests.
import * as NodeAssert from "node:assert/strict";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import { startTrial } from "../apps/sine/src/bot/harness.ts";
import { botFor } from "../apps/sine/src/bot/domain.ts";
import * as NodeModule from "node:module";
import * as NodeTest from "node:test";
import * as NodePath from "node:path";
import { privatePort } from "../apps/sine/src/remote/listener.ts";
import { rig, cert, dns } from "./remote-fixture.mjs";

const { chromium } = NodeModule.createRequire(new URL("../apps/web/package.json", import.meta.url))(
  "playwright",
);
const desktop = process.env.SINE_TEST_DESKTOP === "1";
NodeTest.test(
  (desktop ? "desktop" : "mobile") +
    " PWA • pairing, offline resync, dispatch, refusal, backoff, re-review and revocation",
  { timeout: 60000 },
  async (t) => {
    const r = rig(t);
    const first = await r.enable();
    const origin = `https://${dns}:${privatePort}`;
    const pin = NodeCrypto.createHash("sha256")
      .update(
        new NodeCrypto.X509Certificate(cert).publicKey.export({ type: "spki", format: "der" }),
      )
      .digest("base64");
    // A fresh non-incognito profile lets Chrome evaluate installability. Playwright deletes it on close.
    const context = await chromium.launchPersistentContext("", {
      channel: "chrome",
      headless: true,
      args: [
        "--disable-background-networking",
        "--no-proxy-server",
        "--host-resolver-rules=MAP " + dns + " 127.0.0.1:" + r.port + ", MAP * ~NOTFOUND",
        "--ignore-certificate-errors-spki-list=" + pin,
      ],
      locale: "zh-CN",
      timezoneId: "Asia/Shanghai",
      isMobile: !desktop,
      hasTouch: !desktop,
      viewport: desktop ? { width: 1440, height: 900 } : { width: 390, height: 844 },
      deviceScaleFactor: desktop ? 1 : 2,
    });
    t.after(() => context.close());
    const page = await context.newPage();
    page.setDefaultTimeout(7500);
    const errors = [],
      routes = [];
    page.on("pageerror", (err) => errors.push(err.name));
    page.on("console", (msg) => {
      if (/content.security.policy/iu.test(msg.text())) errors.push("CSP");
    });
    context.on("request", (req) => {
      const u = new URL(req.url());
      NodeAssert.equal(u.origin, origin);
      if (u.hash || u.searchParams.has("token")) errors.push("unsafe address");
      if (u.pathname.startsWith("/remote-approval/v1/")) routes.push([req.method(), u.pathname]);
    });
    await page.clock.setFixedTime(r.f.now);
    const capture = async (name, surface = page) => {
      const fit = await surface.evaluate(() => document.documentElement.scrollWidth <= innerWidth);
      NodeAssert.ok(fit);
      if (process.env.SINE_TEST_SCREENSHOTS)
        await surface.screenshot({
          path: NodePath.join(process.env.SINE_TEST_SCREENSHOTS, name + ".png"),
        });
    };
    const e = r.f.engine();
    r.f.binding.model_id = "gpt-5.4";
    const botId = e.configure({
      name: "发布协调",
      slug: "release",
      model: "gpt-5.4",
      provider: "codex",
      files: false,
    });
    const send = () =>
      e.dispatch({
        botId,
        key: NodeCrypto.randomUUID(),
        prompt: "对照本周发布清单，整理已通过的验收项，标注仍需人工核对的部分。",
      });
    const old = send();
    // A cookie from another service on this host has no port boundary.
    await context.addCookies([{ name: "unrelated", value: "ambient", url: origin, secure: true }]);
    for (const invalid of [
      "ABCD2345EFG0",
      "ABCD2345EFGI",
      first.code + "\n",
      "abcd2345efgh",
      first.code + "A",
    ]) {
      await page.goto(origin + "/#pair=" + encodeURIComponent(invalid));
      await page.waitForFunction(() => location.hash === "");
      NodeAssert.equal(await page.locator("#code").inputValue(), "");
      await page.goto("about:blank");
    }
    const opening = await page.goto(origin + "/#pair=" + first.code);
    NodeAssert.equal(opening.status(), 200);
    NodeAssert.equal(await opening.request().headerValue("cookie"), "unrelated=ambient");
    const find = (selector) => page.locator(selector);
    await find("#pair-form button").waitFor();
    NodeAssert.equal(page.url(), origin + "/");
    NodeAssert.equal(await find("#code").inputValue(), first.code);
    const exchange = page.waitForRequest(
      (req) => req.url() === origin + "/remote-approval/v1/pair/exchange",
    );
    await find("#pair-form button").click();
    NodeAssert.equal(await (await exchange).headerValue("cookie"), null);
    await find(".approve").waitFor();
    NodeAssert.ok(await page.evaluate(() => window.isSecureContext));
    NodeAssert.equal(
      await page.evaluate(async () => Boolean((await navigator.serviceWorker.ready).active)),
      true,
    );
    const cdp = await context.newCDPSession(page);
    const { installabilityErrors } = await cdp.send("Page.getInstallabilityErrors");
    NodeAssert.deepEqual(
      installabilityErrors.map((issue) => issue.errorId),
      [],
    );
    await cdp.detach();
    NodeAssert.equal(await page.evaluate(() => localStorage.length + sessionStorage.length), 0);
    NodeAssert.deepEqual(await page.evaluate(() => caches.keys()), []);
    NodeAssert.ok(!(await page.content()).includes(first.code));
    NodeAssert.ok(!(await page.content()).includes(r.f.ticket().token));
    await find(".approve").click();
    await find("dialog").waitFor();
    await context.setOffline(true);
    await page.getByText("已断线", { exact: false }).waitFor();
    NodeAssert.equal(await find(".approve").count(), 0);
    NodeAssert.equal(await find("dialog").isVisible(), false);
    e.cancel(old);
    await context.setOffline(false);
    await page.getByText("此设备暂无可见待办", { exact: false }).waitFor();
    NodeAssert.equal(await find(".approve").count(), 0);
    const id = send();
    await find(".approve").waitFor();
    await capture(desktop ? "Desktop" : "Mobile");
    await find(".approve").click();
    NodeAssert.equal(r.f.sent.length, 0);
    await find("#commit").click();
    await page.getByText("此设备暂无可见待办", { exact: false }).waitFor();
    NodeAssert.equal(r.f.sent.length, 1);
    NodeAssert.equal(r.f.job(id).status, "completed");
    await page.getByText("已批准一次", { exact: false }).waitFor();
    await find("[data-page=dispatch]").click();
    await find("#bot").selectOption(botId);
    await find("#prompt").fill("为下一次例会准备三个讨论提纲。");
    const backoff = (route) =>
      route.fulfill({
        status: 429,
        headers: { "Retry-After": "1", "Cache-Control": "no-store" },
        json: { issue: "请求过于频繁。" },
      });
    await capture("Dispatch");
    await page.route("**/v1/jobs", backoff, { times: 1 });
    const began = performance.now();
    await find("#job-form button").click();
    await page.getByText("请求频繁", { exact: false }).first().waitFor();
    NodeAssert.ok(await find("#job-form button").isDisabled());
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
    await page.waitForFunction(() => !document.querySelector("#job-form button").disabled);
    NodeAssert.ok(performance.now() - began >= 980);
    NodeAssert.equal(await find("#prompt").inputValue(), "为下一次例会准备三个讨论提纲。");
    NodeAssert.equal(routes.filter(([, path]) => path.endsWith("/jobs")).length, 1);
    await find("#job-form button").click();
    await find(".reject").waitFor();
    await find(".reject").click();
    await find("#commit").click();
    await page.getByText("此设备暂无可见待办", { exact: false }).waitFor();
    NodeAssert.equal(r.f.sent.length, 1);
    await find("[data-page=activity]").click();
    if (desktop) {
      const requests = find("#activity .picker button");
      NodeAssert.equal(await requests.count(), 3);
      await requests.filter({ hasText: id.slice(0, 8) }).click();
      NodeAssert.equal(await find("#jobs article").count(), 1);
    } else {
      NodeAssert.equal(await find("#jobs article").count(), 3);
    }
    await find(".tag.completed").waitFor();
    await capture("Activity");
    await find("[data-page=inbox]").click();
    const stale = send();
    await find(".approve").click();
    const binding = r.f.binding;
    r.refresh = async () => {
      r.f.binding = undefined;
    };
    await find("#commit").click();
    await page.getByText("请求无效或状态已变化", { exact: false }).waitFor();
    await page.getByText("此设备暂无可见待办", { exact: false }).waitFor();
    NodeAssert.equal(r.f.job(stale).status, "blocked");
    NodeAssert.equal(r.f.sent.length, 1);
    NodeAssert.doesNotMatch(await find("#notice").textContent(), /已批准/u);
    await capture("Revoked");
    r.f.binding = binding;
    r.refresh = async () => {};
    // Force the first submission and next read to back off in the real UI.
    // The independent HTTPS test drives the actual per-device quota.
    const limited = send();
    await find(".approve").click();
    await page.route("**/approvals/*/decide", backoff, { times: 1 });
    await find("#commit").click();
    await page.getByText("请求频繁", { exact: false }).first().waitFor();
    NodeAssert.equal(await find(".approve").count(), 0);
    NodeAssert.equal(await find("#pairing").isVisible(), false);
    NodeAssert.equal(r.f.job(limited).status, "needs_approval");
    await capture("Backoff");
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
    await find(".approve").waitFor();
    NodeAssert.equal(r.f.sent.length, 1);
    NodeAssert.equal(r.f.job(limited).status, "needs_approval");
    await page.route("**/v1/inbox", backoff, { times: 1 });
    e.cancel(limited);
    await page.getByText("请求频繁", { exact: false }).first().waitFor();
    await page.getByText("此设备暂无可见待办", { exact: false }).waitFor();
    NodeAssert.equal(await find("#pairing").isVisible(), false);
    NodeAssert.equal(r.f.sent.length, 1);
    const reviewer = e.configure({
      name: "日程助理",
      slug: "calendar",
      model: "gpt-5.4",
      provider: "codex",
      files: true,
    });
    const trial = startTrial(e, {
      botId: reviewer,
      generation: 1,
      key: NodeCrypto.randomUUID(),
      once: true,
      draft: "- 校对议程\n- 校对议程",
    });
    const root = e.s.get("SELECT root_job_id id FROM harness_trials WHERE trial_id=?", trial).id;
    await e.active.get(root);
    await find(".approve").waitFor();
    const library = NodePath.join(e.s.vault(botFor(e.s, reviewer)), "EXPERIENCE.md");
    const local = "只保留在本机的既有经验\n";
    NodeFS.writeFileSync(library, local, { mode: 0o600 });
    await find(".approve").click();
    await find("#commit").click();
    await page.getByText("旧审批已失效", { exact: false }).waitFor();
    NodeAssert.match(await find("#tickets h2").textContent(), /已变化.*重新确认/u);
    NodeAssert.doesNotMatch(await find("#tickets").textContent(), /只保留在本机/u);
    NodeAssert.match(await find("#tickets pre").textContent(), /重复 1→0/u);
    NodeAssert.doesNotMatch(await find("#notice").textContent(), /已批准/u);
    await capture("ReReview");
    await find(".reject").click();
    await find("#commit").click();
    await page.getByText("此设备暂无可见待办", { exact: false }).waitFor();
    NodeAssert.equal(NodeFS.readFileSync(library, "utf8"), local);
    NodeAssert.equal(r.f.sent.length, 1);
    const compact = await context.browser().newPage({
      viewport: { width: 320, height: 640 },
      deviceScaleFactor: 2,
      isMobile: true,
      hasTouch: true,
      colorScheme: "dark",
      locale: "zh-CN",
      timezoneId: "Asia/Shanghai",
    });
    compact.setDefaultTimeout(7500);
    await compact.clock.setFixedTime(r.f.now);
    const second = await r.manage("createPairSession");
    await compact.goto(origin);
    await compact.locator("#pair-form button").waitFor();
    await capture("Pairing", compact);
    await compact.locator("#code").fill(second.pair.code.toLowerCase());
    await compact.locator("#pair-form button").click();
    await compact.getByText("此设备暂无可见待办", { exact: false }).waitFor();
    await compact.locator("[data-page=activity]").click();
    const completed = compact.locator(".tag.completed");
    await completed.first().waitFor();
    NodeAssert.equal(await completed.count(), 4);
    await capture("Compact", compact);
    await compact.clock.setFixedTime(r.f.now + 16 * 60 * 1000);
    await compact.evaluate(() => window.dispatchEvent(new Event("online")));
    await compact.locator("#pair-form").waitFor();
    NodeAssert.equal(await compact.locator("#jobs article").count(), 0);
    await compact.close();
    // Keep the same paired page through both layout boundaries. Selection is
    // presentation only. The sole decision must still bind to the shown ticket.
    await page.setViewportSize({ width: 1280, height: 800 });
    await find("[data-page=dispatch]").click();
    await find("#bot").selectOption(botId);
    const draft = "周一例会提纲";
    await find("#prompt").fill(draft);
    await find("[data-page=inbox]").click();
    const firstJob = send();
    const secondJob = e.dispatch({
      botId: reviewer,
      key: NodeCrypto.randomUUID(),
      prompt: "请核对会议安排。",
    });
    const picker = find("#inbox .picker");
    const selected = picker.locator("[aria-current]");
    await picker.locator("button").nth(1).waitFor();
    await selected.focus();
    const before = await selected.textContent();
    await page.keyboard.press("ArrowDown");
    NodeAssert.notEqual(await selected.textContent(), before);
    NodeAssert.equal(await find("#tickets .approve").count(), 1);
    const chosen = (await selected.textContent()).includes(firstJob.slice(0, 8))
      ? firstJob
      : secondJob;
    const other = chosen === firstJob ? secondJob : firstJob;
    const current = () => find("#tickets .time").textContent();
    NodeAssert.ok((await current()).includes(chosen.slice(0, 8)));
    await capture("Wide");
    const reads = routes.length;
    await find(".approve").click();
    await find("dialog").waitFor();
    await page.setViewportSize({ width: 863, height: 594 });
    await picker.waitFor({ state: "hidden" });
    NodeAssert.equal(await find("dialog").isVisible(), false);
    NodeAssert.equal(r.f.job(chosen).status, "needs_approval");
    NodeAssert.equal(await find("#tickets .approve").count(), 2);
    await page.setViewportSize({ width: 864, height: 594 });
    await selected.waitFor();
    NodeAssert.ok((await current()).includes(chosen.slice(0, 8)));
    await capture("Boundary");
    await find("[data-page=activity]").click();
    await find("#activity .picker button").first().waitFor();
    await capture("ActivityWide");
    await find("[data-page=dispatch]").click();
    NodeAssert.equal(await find("#prompt").inputValue(), draft);
    NodeAssert.equal(await find("#bot").inputValue(), botId);
    await find("[data-page=inbox]").click();
    NodeAssert.equal(routes.length, reads);
    await selected.focus();
    await page.keyboard.press("Tab");
    NodeAssert.equal(await page.evaluate(() => document.activeElement.matches(".reject")), true);
    await page.keyboard.press("Enter");
    await page.keyboard.press("Escape");
    NodeAssert.equal(r.f.job(chosen).status, "needs_approval");
    await find(".reject").click();
    await find("#commit").click();
    await page.getByText("已拒绝本次请求。").waitFor();
    await find("#tickets .approve").waitFor();
    NodeAssert.notEqual(r.f.job(chosen).status, "needs_approval");
    NodeAssert.equal(r.f.job(other).status, "needs_approval");
    NodeAssert.ok((await current()).includes(other.slice(0, 8)));
    await find(".approve").click();
    await find("dialog").waitFor();
    const device = (await r.manage("listDevices")).devices[0];
    NodeAssert.ok((await find("#session").textContent()).includes(device.id.slice(0, 6)));
    await r.manage("revokeDevice", { deviceId: device.id });
    await find("#pair-form button").waitFor();
    NodeAssert.equal(await find("#code").inputValue(), "");
    NodeAssert.equal(await find("#prompt").inputValue(), "");
    NodeAssert.equal(await find(".picker button, .approve, dialog[open]").count(), 0);
    NodeAssert.ok(!(await page.content()).includes(other.slice(0, 8)));
    NodeAssert.equal(r.f.sent.length, 1);
    NodeAssert.equal(
      routes.filter(([method, path]) => method === "POST" && path.endsWith("/decide")).length,
      7,
    );
    NodeAssert.equal(routes.filter(([, path]) => path.endsWith("/jobs")).length, 2);
    NodeAssert.deepEqual(errors, []);
  },
);

import * as NodeAssert from "node:assert/strict";
import * as NodeCrypto from "node:crypto";
import * as NodeTest from "node:test";
import { approveLive, fixture, settings } from "./bot-fixture.mjs";
import { actionsFor, authorized } from "../apps/sine/src/bot/domain.ts";
import { assertAction } from "../apps/sine/src/bot/ledger.ts";
import { canLink, canTrigger } from "../apps/sine/src/bot/taskLinks.ts";
import { editLink, sendTurn } from "../apps/sine/src/bot/workbench.ts";

const turn = (f, prompt, previous = "", botId = f.botId) => ({
  key: NodeCrypto.randomUUID(),
  generation: 1,
  botId,
  prompt,
  previous,
});

async function complete(f, p, reply) {
  const e = f.engine();
  const id = sendTurn(e, p);
  f.receipt = { ...f.receipt, reply };
  await approveLive(e, id);
  NodeAssert.equal(f.job(id).status, "completed");
  return id;
}

NodeTest.test(
  "revoking only the included upstream source permission blocks approval, send, and recovery while preserving frozen input",
  async (t) => {
    const f = fixture(t),
      e = f.engine();
    const other = e.configure({ ...settings, slug: "peer", name: "其他" });
    const src = await complete(f, turn(f, "来源", "", other), "来源密文");
    const dst = await complete(f, turn(f, "本轨原文"), "独立答复");
    editLink(e, src, dst, false);

    const next = sendTurn(e, turn(f, "请续写", dst));
    const frozenPrompt = f.job(next).input_prompt;
    const ticket = e.snapshot().tickets.find((row) => row.jobId === next);
    NodeAssert.ok(ticket);
    NodeAssert.match(frozenPrompt, /来源密文/);
    NodeAssert.equal(authorized(e.s, f.job(next), f.provider), true);
    const scope = JSON.parse(f.job(next).scope_json);
    NodeAssert.equal(scope.taskRefs.length, 1);
    NodeAssert.equal(scope.taskRefs[0].job_id, src);
    NodeAssert.equal(scope.taskRefs[0].bot_id, other);
    NodeAssert.equal(scope.taskRefs[0].auth_generation, 1);

    // Change only the upstream bot's permission tier (bumps auth_generation).
    e.configure({ ...settings, slug: "peer", name: "其他", files: false }, other, 1);
    NodeAssert.equal(authorized(e.s, f.job(next), f.provider), false);

    const result = e.decide({ ticketId: ticket.id, token: ticket.token, decision: "approve" });
    NodeAssert.equal(result.outcome, "revoked");
    NodeAssert.equal(f.job(next).status, "blocked");
    NodeAssert.equal(
      e.s.get("SELECT status FROM approval_tickets WHERE ticket_id=?", ticket.id).status,
      "revoked",
    );
    NodeAssert.equal(f.job(next).input_prompt, frozenPrompt);
    NodeAssert.equal(f.sent.length, 2);

    // Recovery also blocks a pending ticket whose included upstream source lost permission.
    const other2 = e.configure({ ...settings, slug: "peer2", name: "其他二" });
    const src2 = await complete(f, turn(f, "恢复来源", "", other2), "待撤权摘要");
    const dst2 = await complete(f, turn(f, "恢复目标"), "恢复答复");
    editLink(e, src2, dst2, false);
    const pendingRecover = sendTurn(e, turn(f, "待恢复续写", dst2));
    const recoverPrompt = f.job(pendingRecover).input_prompt;
    const recoverTicket = e.snapshot().tickets.find((row) => row.jobId === pendingRecover);
    NodeAssert.ok(recoverTicket);
    e.configure({ ...settings, slug: "peer2", name: "其他二", files: false }, other2, 1);
    await f.restart();
    NodeAssert.equal(f.job(pendingRecover).status, "blocked");
    NodeAssert.equal(
      f.engine().s.get("SELECT status FROM approval_tickets WHERE ticket_id=?", recoverTicket.id)
        .status,
      "revoked",
    );
    NodeAssert.equal(f.job(pendingRecover).input_prompt, recoverPrompt);
    NodeAssert.equal(f.sent.length, 4);
  },
);

NodeTest.test(
  "revoking an included source account or summary after approval stops outbound execution",
  async (t) => {
    const f = fixture(t),
      e = f.engine();
    const other = e.configure({ ...settings, slug: "peer", name: "其他" });
    const src = await complete(f, turn(f, "来源", "", other), "原始摘要");
    const dst = await complete(f, turn(f, "本轨原文"), "独立答复");
    editLink(e, src, dst, false);

    // Outbound send blocked when source account stamp changes after approval.
    const next = sendTurn(e, turn(f, "核对发送", dst));
    const ticket = e.snapshot().tickets.find((row) => row.jobId === next);
    NodeAssert.ok(ticket);
    const frozenPrompt = f.job(next).input_prompt;
    const approved = e.decide({ ticketId: ticket.id, token: ticket.token, decision: "approve" });
    NodeAssert.equal(approved.outcome, "approved");

    e.s.run("UPDATE bots SET account_stamp='B' WHERE bot_id=?", other);
    NodeAssert.equal(authorized(e.s, f.job(next), f.provider), false);
    const action = actionsFor(e.s, next)[0];
    NodeAssert.throws(() =>
      e.s.tx(() => assertAction(e.s, f.job(next), f.provider, action, "provider.send")),
    );
    await e.active.get(next);
    NodeAssert.equal(f.job(next).status, "blocked");
    NodeAssert.equal(f.job(next).input_prompt, frozenPrompt);
    NodeAssert.equal(f.sent.length, 2);

    // Restore account stamp, then tamper summary digest.
    e.s.run("UPDATE bots SET account_stamp='A' WHERE bot_id=?", other);
    NodeAssert.equal(authorized(e.s, f.job(next), f.provider), true);
    e.s.run("UPDATE job_runs SET summary_md='被篡改摘要' WHERE job_id=?", src);
    NodeAssert.equal(authorized(e.s, f.job(next), f.provider), false);
  },
);

NodeTest.test(
  "removing a link alone preserves the frozen ticket, but revoking the source permission afterwards rejects it",
  async (t) => {
    const f = fixture(t),
      e = f.engine();
    const other = e.configure({ ...settings, slug: "peer", name: "其他" });
    const src = await complete(f, turn(f, "来源", "", other), "已冻结来源");
    const dst = await complete(f, turn(f, "本轨原文"), "独立答复");
    editLink(e, src, dst, false);

    const next = sendTurn(e, turn(f, "请续写", dst));
    const frozenPrompt = f.job(next).input_prompt;
    const ticket = e.snapshot().tickets.find((row) => row.jobId === next);
    NodeAssert.ok(ticket);

    // Removing the link alone does not invalidate the frozen turn.
    editLink(e, src, dst, true);
    NodeAssert.equal(f.job(next).input_prompt, frozenPrompt);
    NodeAssert.equal(authorized(e.s, f.job(next), f.provider), true);

    // Subsequent permission revocation must still reject the ticket.
    e.configure({ ...settings, slug: "peer", name: "其他", files: false }, other, 1);
    NodeAssert.equal(authorized(e.s, f.job(next), f.provider), false);
    const result = e.decide({ ticketId: ticket.id, token: ticket.token, decision: "approve" });
    NodeAssert.equal(result.outcome, "revoked");
    NodeAssert.equal(f.job(next).status, "blocked");
    NodeAssert.equal(f.job(next).input_prompt, frozenPrompt);
    NodeAssert.equal(f.sent.length, 2);
  },
);

NodeTest.test(
  "unincluded upstream sources omitted for budget or unsafe truncation are not bound and do not block approval when revoked",
  async (t) => {
    const f = fixture(t),
      e = f.engine();
    const otherIncluded = e.configure({ ...settings, slug: "inc", name: "纳入" });
    const otherBudget = e.configure({ ...settings, slug: "bud", name: "预算" });
    const otherTrunc = e.configure({ ...settings, slug: "trc", name: "截断" });

    const s1 = await complete(f, turn(f, "来源一", "", otherIncluded), "甲短");
    const s2 = await complete(f, turn(f, "来源二", "", otherTrunc), "a" + "\u0301".repeat(400));
    const s3 = await complete(f, turn(f, "来源三", "", otherBudget), "丙".repeat(150));
    const dst = await complete(f, turn(f, "上问"), "上答");
    for (const src of [s1, s2, s3]) editLink(e, src, dst, false);

    const tightMsg = "紧".repeat(3960);
    const next = sendTurn(e, turn(f, tightMsg, dst));
    const prompt = f.job(next).input_prompt;
    NodeAssert.ok(prompt.includes("纳入"));
    NodeAssert.ok(prompt.includes("略去（预算）"));
    NodeAssert.ok(prompt.includes("略去（无法安全截断）"));

    const scope = JSON.parse(f.job(next).scope_json);
    NodeAssert.deepEqual(
      scope.taskRefs.map((ref) => ref.job_id),
      [s1],
    );

    // Revoking permissions and archiving unincluded sources must not reject this ticket.
    e.configure({ ...settings, slug: "bud", name: "预算", files: false }, otherBudget, 1);
    e.setStatus({ botId: otherTrunc, generation: 1, status: "archived" });
    NodeAssert.equal(authorized(e.s, f.job(next), f.provider), true);

    await approveLive(e, next);
    NodeAssert.equal(f.job(next).status, "completed");
    NodeAssert.equal(f.sent.length, 5);
  },
);

NodeTest.test(
  "canLink and canTrigger keep independent strict semantics for cycles and 4-upstream caps",
  async (t) => {
    const f = fixture(t),
      e = f.engine();
    const sources = [];
    for (const n of ["甲", "乙", "丙", "丁", "戊"]) {
      sources.push(await complete(f, turn(f, "源" + n), "答" + n));
    }
    const dst = await complete(f, turn(f, "目标"), "目标答");
    const child = await complete(f, turn(f, "续写", dst), "续写答");

    for (const src of sources.slice(0, 4)) editLink(e, src, dst, false);
    NodeAssert.equal(canLink(e.s.db, sources[4], dst), false);
    NodeAssert.equal(canTrigger(e.s, sources[4], dst), false);
    // Reverse link through history (dst -> child) must be rejected by both checks.
    NodeAssert.equal(canLink(e.s.db, child, dst), false);
    NodeAssert.equal(canTrigger(e.s, child, dst), false);
    NodeAssert.equal(canLink(e.s.db, "", dst), false);
    NodeAssert.equal(canTrigger(e.s, "", dst), false);
    NodeAssert.equal(canLink(e.s.db, dst, dst), false);
    NodeAssert.equal(canTrigger(e.s, dst, dst), false);
  },
);

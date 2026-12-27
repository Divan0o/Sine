import * as NodeAssert from "node:assert/strict";
import * as NodeCrypto from "node:crypto";
import * as NodeTest from "node:test";
import { approveLive, fixture, settings } from "./bot-fixture.mjs";
import { recent } from "../apps/sine/src/bot/projections.ts";
import { editLink, historyOf, sendTurn } from "../apps/sine/src/bot/workbench.ts";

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
  "4096 UTF-16 units require an explicit body-only continuation and keep its ancestry",
  async (t) => {
    const f = fixture(t),
      e = f.engine();
    const parent = await complete(f, turn(f, "上一问"), "上一个答复");
    const message = "一".repeat(4094) + "🎹";
    NodeAssert.equal(message.length, 4096);
    const p = turn(f, message, parent);
    NodeAssert.throws(() => sendTurn(e, p));
    NodeAssert.throws(() => sendTurn(e, { ...p, prompt: message + "二", bodyOnly: true }));
    NodeAssert.throws(() =>
      sendTurn(e, { ...p, prompt: "一".repeat(4095) + "\ud801", bodyOnly: true }),
    );
    NodeAssert.equal(e.s.get("SELECT count(*) n FROM job_runs").n, 1);
    const bodyOnly = { ...p, bodyOnly: true };
    const id = sendTurn(e, bodyOnly);
    NodeAssert.equal(f.job(id).input_prompt, message);
    NodeAssert.equal(f.ticket().prompt, message);
    NodeAssert.equal(f.sent.length, 1);
    NodeAssert.equal(sendTurn(e, bodyOnly), id);
    NodeAssert.throws(() => sendTurn(e, p));
    NodeAssert.deepEqual(
      historyOf(e, id).map((x) => x.message),
      ["上一问", message],
    );
    await approveLive(e, id);
    NodeAssert.equal(f.sent.length, 2);
  },
);

NodeTest.test(
  "a full history and four linked receipts fit without cutting graphemes or the new body",
  async (t) => {
    const f = fixture(t),
      e = f.engine();
    const sources = [];
    for (const n of ["甲", "乙", "丙", "丁", "戊"]) {
      const reply = "来源" + n + "资".repeat(380) + "🎹尾";
      sources.push(await complete(f, turn(f, "整理" + n), reply));
    }
    let parent = "";
    for (const n of ["旧", "一", "二", "三", "四"]) {
      const message = "问题" + n + "问".repeat(188) + "🎹尾";
      const reply = "答复" + n + "答".repeat(252) + "e\u0301尾";
      parent = await complete(f, turn(f, message, parent), reply);
    }
    for (const source of sources.slice(0, 4)) editLink(e, source, parent, false);
    NodeAssert.throws(() => editLink(e, sources[4], parent, false));
    const next = sendTurn(e, turn(f, "新正文", parent));
    const actual = f.ticket().prompt;
    NodeAssert.equal(actual, f.job(next).input_prompt);
    NodeAssert.ok(actual.isWellFormed());
    NodeAssert.ok(actual.length <= 4096);
    NodeAssert.ok(actual.endsWith("新正文"));
    NodeAssert.doesNotMatch(actual, /问题旧|来源戊|\ufffd|答e(?!\u0301)/u);
    for (const word of [
      "问题一",
      "问题二",
      "问题三",
      "问题四",
      "来源甲",
      "来源乙",
      "来源丙",
      "来源丁",
    ])
      NodeAssert.ok(actual.includes(word), word);
    NodeAssert.equal(f.sent.length, 10);
    const long = "续".repeat(3600) + "🎹";
    const shortened = sendTurn(e, turn(f, long, parent));
    const rendered = f.job(shortened).input_prompt;
    NodeAssert.ok(rendered.length <= 4096);
    NodeAssert.ok(rendered.endsWith(long));
    NodeAssert.ok(rendered.isWellFormed());
    NodeAssert.equal(historyOf(e, shortened).at(-1).message, long);
    NodeAssert.equal(f.sent.length, 10);
  },
);

NodeTest.test(
  "links on a pending turn do not change its consent and apply only to the next explicit follow-up",
  async (t) => {
    const f = fixture(t),
      e = f.engine();
    const upstream = await complete(f, turn(f, "第一份"), "上游的上游");
    const source = await complete(f, turn(f, "第二份"), "直接来源");
    editLink(e, upstream, source, false);
    const dest = sendTurn(e, turn(f, "待批收件人"));
    const ticket = () => e.s.get("SELECT * FROM approval_tickets WHERE job_id=?", dest);
    const before = ticket(),
      prompt = f.job(dest).input_prompt;
    editLink(e, source, dest, false);
    NodeAssert.deepEqual(ticket(), before);
    NodeAssert.equal(f.job(dest).input_prompt, prompt);
    NodeAssert.equal(f.sent.length, 2);
    NodeAssert.throws(() => sendTurn(e, turn(f, "尚未批准", dest)));
    f.receipt = { ...f.receipt, reply: "草案" };
    await approveLive(e, dest);
    const next = sendTurn(e, turn(f, "请续写", dest));
    NodeAssert.match(f.ticket().prompt, /直接来源/);
    NodeAssert.doesNotMatch(f.ticket().prompt, /上游的上游/);
    const queued = f.job(next).input_prompt;
    editLink(e, source, dest, true);
    NodeAssert.equal(f.job(next).input_prompt, queued);
    NodeAssert.equal(f.ticket().prompt, queued);
    NodeAssert.equal(f.sent.length, 3);
  },
);

for (const reason of ["archive", "missing receipt"]) {
  NodeTest.test(
    "a linked source with " + reason + " cannot silently change a follow-up",
    async (t) => {
      const f = fixture(t),
        e = f.engine();
      const other = e.configure({ ...settings, slug: "peer", name: "其他" });
      const src = await complete(f, turn(f, "来源", "", other), "失效素材");
      const dst = await complete(f, turn(f, "本轨原文"), "独立答复");
      editLink(e, src, dst, false);
      if (reason === "archive") e.setStatus({ botId: other, generation: 1, status: "archived" });
      else e.s.run("UPDATE action_executions SET receipt_json=NULL WHERE job_id=?", src);
      const p = turn(f, "新的正文", dst);
      NodeAssert.throws(() => sendTurn(e, p));
      NodeAssert.equal(e.s.get("SELECT count(*) n FROM job_runs").n, 2);
      const only = sendTurn(e, { ...p, bodyOnly: true });
      NodeAssert.equal(f.job(only).input_prompt, p.prompt);
      NodeAssert.equal(historyOf(e, only)[0].id, dst);
      editLink(e, src, dst, true);
      NodeAssert.throws(() => editLink(e, src, dst, false));
      const next = sendTurn(e, turn(f, "断开后续写", dst));
      NodeAssert.match(f.job(next).input_prompt, /独立答复/);
      NodeAssert.doesNotMatch(f.job(next).input_prompt, /失效素材/);
      NodeAssert.equal(historyOf(e, src)[0].reply, "失效素材");
      NodeAssert.equal(f.sent.length, 2);
    },
  );
}

NodeTest.test(
  "history pages retain the selected ancestry and do not send the previous screen of messages",
  async (t) => {
    const f = fixture(t),
      e = f.engine();
    const chain = [];
    let branch;
    for (let i = 0; i < 22; i++) {
      const p = turn(f, "第" + i + "问", chain.at(-1));
      chain.push(await complete(f, p, "第" + i + "答"));
      if (i === 6) branch = await complete(f, turn(f, "其他分支", chain[2]), "不在主分支");
    }
    NodeAssert.throws(() => historyOf(e, chain.at(-1), branch));
    NodeAssert.throws(() => historyOf(e, chain.at(-1), undefined, 65));
    const newest = historyOf(e, chain.at(-1));
    NodeAssert.deepEqual(
      newest.map((x) => x.id),
      chain.slice(-20),
    );
    const older = historyOf(e, chain.at(-1), newest[0].id, 20);
    NodeAssert.deepEqual(
      older.map((x) => x.id),
      chain.slice(0, 2),
    );
    NodeAssert.deepEqual(historyOf(e, chain.at(-1), older[0].id, 20), []);
    const next = sendTurn(e, turn(f, "最后一问", chain.at(-1)));
    const prompt = f.job(next).input_prompt;
    NodeAssert.doesNotMatch(prompt, /第17问|其他分支|不在主分支/);
    for (let i = 18; i <= 21; i++) NodeAssert.ok(prompt.includes("第" + i + "问"));
  },
);

NodeTest.test(
  "an unverified reply in the ancestry cannot be reused as reviewed text",
  async (t) => {
    const f = fixture(t),
      e = f.engine();
    const first = await complete(f, turn(f, "原始问题"), "真实回执");
    const parent = await complete(f, turn(f, "补充问题", first), "补充答复");
    e.s.run("UPDATE job_runs SET summary_md='被改过的历史答复' WHERE job_id=?", first);
    const p = turn(f, "保留正文", parent);
    NodeAssert.throws(() => sendTurn(e, p));
    const id = sendTurn(e, { ...p, bodyOnly: true });
    NodeAssert.equal(f.ticket().prompt, p.prompt);
    NodeAssert.equal(historyOf(e, id).at(-1).message, p.prompt);
    NodeAssert.equal(f.sent.length, 2);
  },
);

NodeTest.test(
  "upstream links outside the recent snapshot keep authoritative sourceStatus without body",
  async (t) => {
    const f = fixture(t),
      e = f.engine();
    const other = e.configure({ ...settings, slug: "peer", name: "其他" });
    const src = await complete(f, turn(f, "来源", "", other), "离线来源正文");
    for (let i = 0; i < 33; i++) await complete(f, turn(f, "填充" + i, "", other), "答" + i);
    const dst = await complete(f, turn(f, "本轨原文"), "独立答复");
    editLink(e, src, dst, false);
    const after = await complete(f, turn(f, "下游任务"), "下游答复");
    editLink(e, dst, after, false);

    const check = () => {
      const snap = recent(e.s);
      NodeAssert.equal(
        snap.jobs.some((j) => j.id === src),
        false,
      );
      const dstView = snap.jobs.find((j) => j.id === dst);
      NodeAssert.ok(dstView);
      const inEdge = dstView.connections.find((c) => c.id === src);
      const outEdge = dstView.connections.find((c) => c.id === after);
      NodeAssert.ok(inEdge);
      NodeAssert.ok(outEdge);
      NodeAssert.deepEqual(Object.keys(inEdge).sort(), ["id", "input", "shortId", "sourceStatus"]);
      NodeAssert.equal(Boolean(inEdge.input), true);
      NodeAssert.equal(inEdge.shortId, "#T-001");
      NodeAssert.equal(Boolean(outEdge.input), false);
      NodeAssert.equal(Object.hasOwn(outEdge, "sourceStatus"), false);
      return inEdge.sourceStatus;
    };

    NodeAssert.equal(check(), "available");
    e.s.run("UPDATE job_runs SET summary_md='被改写' WHERE job_id=?", src);
    NodeAssert.equal(check(), "unverified");
    e.s.run("UPDATE job_runs SET summary_md='离线来源正文' WHERE job_id=?", src);
    NodeAssert.equal(check(), "available");
    e.setStatus({ botId: other, generation: 1, status: "archived" });
    NodeAssert.equal(check(), "stale");
  },
);

NodeTest.test(
  "assembled prompt lists each upstream shortId as included, truncated, or omitted with reason",
  async (t) => {
    const f = fixture(t),
      e = f.engine();
    const s1 = await complete(f, turn(f, "来源一"), "甲短");
    const s2 = await complete(f, turn(f, "来源二"), "乙".repeat(420));
    const s3 = await complete(f, turn(f, "来源三"), "丙".repeat(150));
    const s4 = await complete(f, turn(f, "来源四"), "a" + "\u0301".repeat(400));
    const parent = await complete(f, turn(f, "上问"), "上答");
    for (const src of [s1, s2, s3, s4]) editLink(e, src, parent, false);

    const normalId = sendTurn(e, turn(f, "核对审批", parent));
    const normal = e.snapshot().tickets.find((ticket) => ticket.jobId === normalId).prompt;
    NodeAssert.equal(normal, f.job(normalId).input_prompt);
    NodeAssert.ok(normal.length <= 4096);
    NodeAssert.ok(normal.isWellFormed());
    NodeAssert.ok(normal.endsWith("核对审批"));
    NodeAssert.ok(
      normal.includes(
        "上游：#T-001 纳入，#T-002 裁剪（超长），#T-003 纳入，#T-004 略去（无法安全截断）",
      ),
    );

    const midMsg = "中".repeat(3760);
    const midId = sendTurn(e, turn(f, midMsg, parent));
    const mid = e.snapshot().tickets.find((ticket) => ticket.jobId === midId).prompt;
    NodeAssert.equal(mid, f.job(midId).input_prompt);
    NodeAssert.ok(mid.length <= 4096);
    NodeAssert.ok(mid.isWellFormed());
    NodeAssert.ok(mid.endsWith(midMsg));
    NodeAssert.ok(
      mid.includes(
        "上游：#T-001 纳入，#T-002 裁剪（超长），#T-003 裁剪（预算），#T-004 略去（无法安全截断）",
      ),
    );

    const tightMsg = "紧".repeat(3860);
    const tightId = sendTurn(e, turn(f, tightMsg, parent));
    const tight = e.snapshot().tickets.find((ticket) => ticket.jobId === tightId).prompt;
    NodeAssert.equal(tight, f.job(tightId).input_prompt);
    NodeAssert.ok(tight.length <= 4096);
    NodeAssert.ok(tight.isWellFormed());
    NodeAssert.ok(tight.endsWith(tightMsg));
    NodeAssert.ok(
      tight.includes(
        "上游：#T-001 纳入，#T-002 裁剪（超长），#T-003 略去（预算），#T-004 略去（预算）",
      ),
    );
  },
);

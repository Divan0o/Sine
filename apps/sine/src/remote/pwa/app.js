const $ = (selector) => document.querySelector(selector);
const link = $("#link"),
  pairing = $("#pairing"),
  workspace = $("#workspace");
const issuedCode = /^[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{12}$/u;
const code = $("#code"),
  bot = $("#bot"),
  prompt = $("#prompt"),
  dialog = $("#confirm");
{
  const bootstrap = new URLSearchParams(location.hash.slice(1)).get("pair");
  history.replaceState(null, "", "/");
  if (issuedCode.test(bootstrap)) code.value = bootstrap;
}
if ("serviceWorker" in navigator)
  void navigator.serviceWorker.register("/worker.js").catch(() => {});

let grant, sync, retry, expiry, ticketExpiry, pending, lastJob, approvedJob;
let retryAt = 0;
let sending = false,
  online = false;
const states = {
  queued: "已排队",
  running: "进行中",
  blocked: "已暂停",
  needs_approval: "待审批",
  needs_verification: "待核对",
  completed: "已完成",
  failed: "未完成",
  cancelled: "已取消",
  expired: "已过期",
};
const time = (ms) =>
  new Date(ms).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false });
function node(tag, value, style) {
  const item = document.createElement(tag);
  item.textContent = value;
  if (style) item.className = style;
  return item;
}
function notice(message = "", jobId) {
  approvedJob = jobId;
  $("#notice").textContent = message;
  $("#notice").hidden = !message;
}
function page(name) {
  notice();
  for (const tab of document.querySelectorAll("nav button")) {
    const show = tab.dataset.page === name;
    $("#" + tab.dataset.page).hidden = !show;
    if (show) tab.setAttribute("aria-current", "page");
    else tab.removeAttribute("aria-current");
  }
  window.scrollTo(0, 0);
  $("#" + name + " .picker [aria-current]")?.scrollIntoView({ block: "nearest" });
}
for (const tab of document.querySelectorAll("nav button"))
  tab.addEventListener("click", () => page(tab.dataset.page));
function buttons() {
  $("#pair-form button").disabled = sending;
  $("#job-form button").disabled = !online || sending || !bot.value || !prompt.value.trim();
  for (const button of document.querySelectorAll(".decision button"))
    button.disabled = !online || sending;
}
function invalidate(label) {
  online = false;
  link.textContent = label;
  link.classList.remove("online");
  clearTimeout(ticketExpiry);
  pending = undefined;
  dialog.close();
  inbox.update([], "连接恢复后会重新核对待办。");
  activity.update([], "连接恢复后会重新核对任务。");
  $("#confirm h2").textContent = $("#confirm p").textContent = "";
  $("#count").textContent = "";
  buttons();
}
function pause(label) {
  sync?.abort();
  sync = undefined;
  clearTimeout(retry);
  invalidate(label);
}
function forget() {
  pause("尚未配对");
  clearTimeout(expiry);
  grant = lastJob = undefined;
  retryAt = 0;
  inbox.reset();
  activity.reset();
  $("#session").textContent = "";
  workspace.hidden = true;
  pairing.hidden = false;
  prompt.value = code.value = "";
  bot.replaceChildren();
  $("#length").textContent = "0 / 2048";
  notice("授权已失效，请在 Mac 上生成新的配对码。");
}
function retryDelay(raw) {
  const value = raw?.trim() ?? "";
  const seconds = /^\d+$/u.test(value) ? Number(value) : 0;
  return Number.isSafeInteger(seconds) && seconds >= 1 && seconds <= 60 ? seconds * 1000 : 60000;
}
function defer(error) {
  retryAt = Math.max(retryAt, performance.now() + error.retryDelay);
}
async function request(path, body, signal, stream = false) {
  const headers = {};
  if (body) headers["Content-Type"] = "application/json";
  if (path !== "pair/exchange") {
    headers.Authorization = "Bearer " + grant.token;
    headers["X-Sine-Nonce"] = Date.now() + "." + crypto.randomUUID();
  }
  const response = await fetch("/remote-approval/v1/" + path, {
    method: body ? "POST" : "GET",
    body: body ? JSON.stringify(body) : undefined,
    headers,
    signal: stream ? signal : AbortSignal.any([signal, AbortSignal.timeout(18000)]),
    cache: "no-store",
    credentials: "omit",
    redirect: "error",
    mode: "same-origin",
  });
  if (!response.ok) {
    if (response.status === 401 || response.status === 403) throw new Error("denied");
    if (response.status === 429)
      throw Object.assign(new Error("limited"), {
        retryDelay: retryDelay(response.headers.get("Retry-After")),
      });
    throw new Error("refused");
  }
  return stream ? response.body.getReader() : response.json();
}

function jobSummary(job) {
  const card = node("article", "", "summary");
  const title = node("div", "", "meta");
  title.append(
    node("span", "", "avatar"),
    node("strong", job.bot),
    node("span", states[job.status], "tag " + job.status),
  );
  card.append(title);
  if (job.status === "needs_verification") {
    card.append(
      node("h2", "外部结果待核对"),
      node("p", "没有自动重发。请在 Mac 的 Needs You 中核对实际结果。"),
    );
  }
  card.append(node("small", "任务 " + job.id.slice(0, 8) + " · " + time(job.updatedAt) + " 更新"));
  return card;
}
function ask(ticket, decision) {
  if (!online || sending || ticket.expiresAt <= Date.now()) return reconnect();
  pending = { ticket, decision };
  const approve = decision === "approve";
  $("#confirm h2").textContent = approve ? ticket.title + "？" : "拒绝这次请求？";
  $("#confirm p").textContent =
    ticket.bot +
    " · " +
    (approve
      ? ticket.model
        ? "将以上完整文字发送到 " + ticket.model + "，可能消耗模型额度。"
        : "仅授权刚刚核对的这一次操作。"
      : "本次操作将停止，拒绝后无法撤销。");
  $("#commit").textContent = approve ? "确认批准" : "确认拒绝";
  dialog.showModal();
  $("#back").focus();
}
function review(ticket) {
  const card = $("#review").content.firstElementChild.cloneNode(true);
  const risk = card.querySelector(".risk");
  risk.textContent = ticket.risk === "L3" ? "L3 · 外发" : "L2 · 受控";
  if (ticket.risk === "L3") risk.classList.add("high");
  card.querySelector("strong").textContent = ticket.bot;
  card.querySelector("h2").textContent = ticket.title;
  card.querySelector(".target").textContent = ticket.model
    ? ticket.model + " · 仅本次文字，可能消耗额度"
    : ticket.revision
      ? ticket.conflict
        ? "旧审批已失效，请核对基于最新版本的新增内容"
        : "请核对以下完整改动或操作"
      : "仅在本机可用";
  card.querySelector("pre").textContent = ticket.detail;
  card.querySelector(".time").textContent =
    "任务 " + ticket.jobId.slice(0, 8) + " · " + time(ticket.expiresAt) + " 前有效";
  if (ticket.revision) {
    card.querySelector(".approve").addEventListener("click", () => ask(ticket, "approve"));
    card.querySelector(".reject").addEventListener("click", () => ask(ticket, "reject"));
  } else card.querySelector(".decision").remove();
  return card;
}
const wide = matchMedia("(min-width: 54rem)");
function collection(selector) {
  const detail = $(selector);
  const list = detail.previousElementSibling;
  let rows = [],
    selected,
    empty;
  const card = (row) => (row.jobId ? review(row) : jobSummary(row));
  function select(button, interactive = false) {
    const old = list.querySelector("[aria-current]");
    if (old === button) return;
    if (old) {
      old.tabIndex = -1;
      old.removeAttribute("aria-current");
    }
    button.tabIndex = 0;
    button.setAttribute("aria-current", "true");
    const row = rows[Number(button.value)];
    selected = row.id;
    detail.replaceChildren(card(row));
    if (interactive && detail.getBoundingClientRect().top < 0)
      detail.scrollIntoView({ block: "start" });
  }
  list.addEventListener("click", (event) => {
    const button = event.target.closest("button");
    if (button) select(button, true);
  });
  list.addEventListener("keydown", (event) => {
    if (event.isComposing || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey)
      return;
    const button = event.target;
    const next = {
      ArrowDown: button.nextElementSibling ?? list.firstElementChild,
      ArrowUp: button.previousElementSibling ?? list.lastElementChild,
      Home: list.firstElementChild,
      End: list.lastElementChild,
    };
    if (!Object.hasOwn(next, event.key)) return;
    event.preventDefault();
    select(next[event.key], true);
    next[event.key].focus();
  });
  function render() {
    list.hidden = !wide.matches || !rows.length;
    list.replaceChildren();
    if (!rows.length) {
      detail.replaceChildren(node("p", empty, "empty"));
    } else if (list.hidden) {
      detail.replaceChildren(...rows.map(card));
    } else {
      const buttons = rows.map((row, index) => {
        const button = node("button", "");
        button.tabIndex = -1;
        button.value = String(index);
        button.append(
          node("strong", row.bot),
          node("span", row.title ?? states[row.status]),
          node(
            "small",
            "任务 " +
              (row.jobId ?? row.id).slice(0, 8) +
              " · " +
              (row.jobId ? time(row.expiresAt) + " 前有效" : time(row.updatedAt) + " 更新"),
          ),
        );
        return button;
      });
      list.replaceChildren(...buttons);
      const current = buttons[rows.findIndex((row) => row.id === selected)] ?? buttons[0];
      select(current);
      current.scrollIntoView({ block: "nearest" });
    }
  }
  wide.addEventListener("change", () => {
    if (!rows.length) return;
    // Changing layout replaces the reviewed card. Require a fresh confirmation.
    if (dialog.open) {
      pending = undefined;
      dialog.close();
    }
    render();
  });
  return {
    update(items, message) {
      rows = items;
      empty = message;
      render();
    },
    reset() {
      selected = undefined;
    },
  };
}
const inbox = collection("#tickets");
const activity = collection("#jobs");

function paint(snapshot) {
  const tasks = snapshot.jobs.filter((job) => job.status === "needs_verification");
  const tickets = snapshot.tickets.filter((ticket) => ticket.expiresAt > Date.now());
  // A committed approval can later conflict at the file boundary. Supersede
  // its notice only for the same job, even if events arrived before the POST.
  if (
    approvedJob &&
    (tickets.some((item) => item.jobId === approvedJob) ||
      snapshot.jobs.some(
        (item) =>
          item.id === approvedJob && !["running", "queued", "completed"].includes(item.status),
      ))
  )
    notice();
  const cards = [...tasks, ...tickets];
  $("#count").textContent = String(cards.length);
  inbox.update(cards, "此设备暂无可见待办。项目请求请在 Mac 上查看。");
  activity.update(snapshot.jobs, "此设备暂无可见任务。");
  const selection = bot.value;
  bot.replaceChildren(...snapshot.bots.map((b) => new Option(b.name, b.id)));
  if (!snapshot.bots.length) bot.add(new Option("暂无可用的 Bot", ""));
  if (selection) bot.value = selection;
  if (selection && !bot.value && snapshot.bots.length) {
    bot.add(new Option("请重新选择 Bot", "", false, true), 0);
    bot.selectedIndex = 0;
  }
  clearTimeout(ticketExpiry);
  if (tickets.length)
    ticketExpiry = setTimeout(
      reconnect,
      Math.max(1, Math.min(...tickets.map((t) => t.expiresAt)) - Date.now()),
    );
  online = true;
  link.textContent = "私网已连接";
  link.classList.add("online");
  buttons();
}

async function follow(controller) {
  const signal = controller.signal;
  let snapshot = await request("inbox", null, signal);
  const reader = await request(
    "events?daemon_epoch=" + snapshot.daemon_epoch + "&after_seq=" + snapshot.cursor_seq,
    null,
    signal,
    true,
  );
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let buffer = "";
  try {
    while (!signal.aborted) {
      const watchdog = setTimeout(() => controller.abort(), 22000);
      let part;
      try {
        part = await reader.read();
      } finally {
        clearTimeout(watchdog);
      }
      if (part.done || signal.aborted) break;
      buffer += decoder.decode(part.value, { stream: true });
      while (buffer.includes("\n")) {
        const end = buffer.indexOf("\n");
        const frame = JSON.parse(buffer.slice(0, end));
        buffer = buffer.slice(end + 1);
        if (controller !== sync || signal.aborted) return;
        if (frame.resync_required || frame.daemon_epoch !== snapshot.daemon_epoch)
          return reconnect();
        if (frame.cursor_seq > snapshot.cursor_seq) {
          // One snapshot covers the entire gap. Never merge a partial set of buttons.
          invalidate("正在同步");
          snapshot = await request("inbox", null, signal);
          if (controller !== sync || signal.aborted) return;
          if (
            snapshot.daemon_epoch !== frame.daemon_epoch ||
            snapshot.cursor_seq < frame.cursor_seq
          )
            return reconnect();
        }
        if (!online) paint(snapshot);
      }
    }
  } finally {
    void reader.cancel().catch(() => {});
  }
}
function reconnect() {
  if (!grant || document.hidden) return;
  if (grant.expiresAt <= Date.now()) return forget();
  const remaining = retryAt - performance.now();
  if (remaining > 0) {
    pause("请求频繁 · 稍后自动刷新");
    retry = setTimeout(reconnect, Math.ceil(remaining));
    return;
  }
  retryAt = 0;
  pause("正在同步");
  const controller = (sync = new AbortController());
  void follow(controller)
    .catch((error) => {
      if (controller !== sync) return;
      if (error.message === "denied") forget();
      if (error.message === "limited") defer(error);
    })
    .finally(() => {
      if (!grant || controller !== sync || document.hidden) return;
      if (retryAt > 0) return reconnect();
      pause("已断线 · 正在重连");
      retry = setTimeout(reconnect, 2500);
    });
}
window.addEventListener("online", reconnect);
window.addEventListener("offline", () => {
  if (grant) pause("已断线 · 等待网络");
});
window.addEventListener("pagehide", () => {
  code.value = "";
  if (grant) forget();
});
document.addEventListener("visibilitychange", () => {
  if (!grant) return;
  if (document.hidden) pause("已暂停");
  else reconnect();
});

$("#pair-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  if (sending) return;
  const value = code.value.toUpperCase().replace(/[ -]/gu, "");
  if (!issuedCode.test(value)) return notice("请输入 Mac 上显示的 12 位配对码。");
  sending = true;
  buttons();
  notice();
  try {
    grant = await request("pair/exchange", { code: value }, AbortSignal.timeout(15000));
    expiry = setTimeout(forget, Math.max(0, grant.expiresAt - Date.now()));
    $("#session").textContent =
      "设备 " + grant.device + " · 授权至 " + time(grant.expiresAt) + " · 关闭页面需重新配对";
    code.value = "";
    pairing.hidden = true;
    workspace.hidden = false;
    page("inbox");
    reconnect();
  } catch {
    code.value = "";
    notice("配对未完成。请检查私网连接并在 Mac 上核对配对码。");
  } finally {
    sending = false;
    buttons();
  }
});

async function submit(path, body) {
  if (sending || !online || !grant) return;
  const session = grant;
  sending = true;
  buttons();
  notice();
  try {
    const { outcome, jobId } = await request(path, body, AbortSignal.timeout(18000));
    if (session !== grant) return;
    if (path === "jobs") {
      lastJob = undefined;
      prompt.value = "";
      $("#length").textContent = "0 / 2048";
      page("inbox");
      notice(
        outcome === "needs_approval"
          ? "已派单，请核对待审批内容。"
          : outcome === "blocked"
            ? "任务已暂停，请在 Mac 上核对原账号和模型。"
            : "请在动态中核对任务状态。",
      );
    } else if (outcome === "approved" && body.decision === "approve") {
      notice("已批准一次，请在动态中查看执行结果。", jobId);
    } else if (outcome === "rejected" && body.decision === "reject") {
      notice("已拒绝本次请求。");
    } else {
      notice("未收到确认，未自动重发。请先核对任务动态。");
    }
  } catch (error) {
    if (session !== grant) return;
    if (error.message === "denied") return forget();
    if (error.message === "limited") {
      defer(error);
      return notice("本次请求未受理，不会自动重发。恢复后请先核对任务动态。");
    }
    notice(
      error.message === "refused"
        ? "请求无效或状态已变化，请核对最新内容。"
        : "未收到确认，未自动重发。请先核对任务动态。",
    );
  } finally {
    sending = false;
    if (grant === session) reconnect();
    buttons();
  }
}
$("#back").addEventListener("click", () => {
  pending = undefined;
  dialog.close();
});
dialog.addEventListener("cancel", () => {
  pending = undefined;
});
$("#commit").addEventListener("click", () => {
  const choice = pending;
  dialog.close();
  pending = undefined;
  if (!choice || !online || choice.ticket.expiresAt <= Date.now()) return reconnect();
  void submit("approvals/" + choice.ticket.id + "/decide", {
    revision: choice.ticket.revision,
    decision: choice.decision,
  });
});
prompt.addEventListener("input", () => {
  $("#length").textContent = prompt.value.length + " / 2048";
  buttons();
});
bot.addEventListener("change", buttons);
$("#job-form").addEventListener("submit", (event) => {
  event.preventDefault();
  const value = prompt.value.trim();
  if (!bot.value || !value || !online || sending) return;
  if (lastJob?.botId !== bot.value || lastJob.prompt !== value)
    lastJob = { botId: bot.value, prompt: value, key: crypto.randomUUID() };
  void submit("jobs", lastJob);
});

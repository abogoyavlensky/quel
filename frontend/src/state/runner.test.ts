import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ClosedTab, FetchResult, RunResult, SavedTab, SavedWorkspace } from "@/lib/types";
import type { RunPolicy } from "@/sql/guard";
import type { RowsResult } from "./store";

const api = vi.hoisted(() => ({
  connect: vi.fn(),
  cancelConnect: vi.fn(),
  closeDb: vi.fn(),
  run: vi.fn(),
  fetchPage: vi.fn(),
  cancel: vi.fn(),
  closeResult: vi.fn(),
  closeSession: vi.fn(),
  loadWorkspace: vi.fn(),
  saveWorkspace: vi.fn(),
  closeTab: vi.fn(),
  reopenTab: vi.fn(),
  selectedProfile: vi.fn(),
  selectProfile: vi.fn(),
}));
vi.mock("@/lib/api", () => api);

const toasts = vi.hoisted(() => ({ error: vi.fn(), success: vi.fn(), info: vi.fn(), dismiss: vi.fn() }));
vi.mock("@/lib/notify", () => ({ notify: toasts }));

const clipboard = vi.hoisted(() => ({ copyText: vi.fn() }));
vi.mock("@/lib/clipboard", () => clipboard);
const save = vi.hoisted(() => ({ saveChunks: vi.fn() }));
vi.mock("@/lib/save", () => save);

// The editor's text per tab (texts, set by a test or by seed), else input.
const editor = vi.hoisted(() => ({
  input: { text: "", selection: { from: 0, to: 0 } },
  texts: {} as Record<string, string>,
  seeds: {} as Record<string, { text: string; from: number; to: number }>,
  dropped: [] as string[],
}));
vi.mock("@/editor/states", () => ({
  currentInput: (id: string) =>
    id in editor.texts ? { text: editor.texts[id], selection: { from: 0, to: 0 } } : editor.input,
  dropState: (id: string) => editor.dropped.push(id),
  seed: (id: string, text: string, sel: { from: number; to: number }) => {
    editor.texts[id] = text;
    editor.seeds[id] = { text, ...sel };
  },
}));

const { metaKeys, queryClient } = await import("@/lib/query");
const { store, initialState, newWorkspace, activeTabOf, updateTab, updateWorkspace, MESSAGES } = await import("./store");
const runner = await import("./runner");
const { split } = await import("@/sql/split");

const rows = (n: number, start = 1) => Array.from({ length: n }, (_, i) => [start + i]);
const rowsResult = (n: number, hasMore: boolean): RunResult => ({
  columns: [{ name: "id", type: "INT4" }],
  rows: rows(n),
  "has-more": hasMore,
  "update-count": null,
  "elapsed-ms": 5,
});
const update = (count: number): RunResult => ({
  columns: [],
  rows: [],
  "has-more": false,
  "update-count": count,
  "elapsed-ms": 3,
});
const page = (n: number, hasMore: boolean, closed = false): FetchResult => ({
  rows: rows(n, 1000),
  "has-more": hasMore,
  closed,
});

// A promise and the fns that settle it, to hold a call open.
function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const ws = (id = "p1") => store.getState().workspaces[id];
const tab = (id = "p1") => activeTabOf(ws(id));
const tabId = (id = "p1") => ws(id).activeTab;
const stmts = (sql: string) => split(sql);
// The tab's i-th result, which must have rows.
function rowsAt(i: number, t = tab()): RowsResult {
  const r = t.results[i];
  if (r?.kind !== "rows") throw new Error(`result ${i} has no rows: ${r?.kind}`);
  return r;
}

beforeEach(() => {
  for (const f of Object.values(api)) f.mockReset();
  toasts.error.mockReset();
  toasts.success.mockReset();
  toasts.info.mockReset();
  toasts.dismiss.mockReset();
  clipboard.copyText.mockReset();
  save.saveChunks.mockReset();
  api.closeResult.mockResolvedValue(undefined);
  api.closeSession.mockResolvedValue(undefined);
  api.closeDb.mockResolvedValue(undefined);
  api.cancel.mockResolvedValue({ canceled: true });
  api.cancelConnect.mockResolvedValue({ canceled: true });
  api.closeTab.mockResolvedValue(null);
  api.saveWorkspace.mockResolvedValue(undefined);
  api.selectProfile.mockResolvedValue(undefined);
  api.loadWorkspace.mockResolvedValue({ tabs: [], "active-tab": null, "next-tab-number": 1, closed: [] });
  editor.input = { text: "", selection: { from: 0, to: 0 } };
  editor.dropped = [];
  editor.texts = {};
  editor.seeds = {};
  // Two profiles, both connected; p1 is the one on screen.
  store.setState(
    {
      ...initialState(),
      selected: "p1",
      workspaces: {
        p1: { ...newWorkspace("p1"), status: "connected", connId: "c1" },
        p2: { ...newWorkspace("p2"), status: "connected", connId: "c2" },
      },
    },
    true,
  );
});

describe("runStatements", () => {
  it("makes one active result tab for a select", async () => {
    api.run.mockResolvedValue(rowsResult(500, true));
    await runner.runStatements(tabId(), stmts("select 1"));
    const t = tab();
    expect(t.results).toHaveLength(1);
    expect(rowsAt(0, t).cursor).toBe("open");
    expect(rowsAt(0, t).rows).toHaveLength(500);
    expect(t.active).toBe(t.results[0].id);
    expect(t.runningQueryId).toBeNull();
    expect(api.run).toHaveBeenCalledWith("c1", tabId(), t.results[0].id, "select 1");
    expect(t.messages[0]).toMatchObject({ kind: "rows", sql: "select 1" });
  });

  it("shows a running tab until the reply fills it", async () => {
    const reply = deferred<RunResult>();
    api.run.mockReturnValueOnce(reply.promise);
    const running = runner.runStatements(tabId(), stmts("select 1"));
    const [r] = tab().results;
    expect(r).toMatchObject({ kind: "running", sql: "select 1" });
    expect(tab().active).toBe(r.id);
    expect(tab().runningQueryId).toBe(r.id);
    reply.resolve(rowsResult(3, false));
    await running;
    expect(rowsAt(0).id).toBe(r.id);
    expect(tab().active).toBe(r.id);
  });

  it("shows a statement with no rows in its tab", async () => {
    api.run.mockResolvedValue(update(1));
    await runner.runStatements(tabId(), stmts("insert into t values (1)"));
    const t = tab();
    expect(t.results).toEqual([
      { kind: "update", id: t.active, sql: "insert into t values (1)", pinned: false, text: "1 row affected", elapsedMs: 3 },
    ]);
    expect(t.messages.at(-1)).toMatchObject({ kind: "update" });
  });

  it("says Done for a statement with no update count", async () => {
    api.run.mockResolvedValue({ ...update(0), "update-count": null });
    await runner.runStatements(tabId(), stmts("create table x (a int)"));
    expect(tab().results[0]).toMatchObject({ kind: "update", text: "Done" });
  });

  it("gives every statement of a script a tab, the last one active", async () => {
    api.run
      .mockResolvedValueOnce(rowsResult(1, false))
      .mockResolvedValueOnce(update(2))
      .mockResolvedValueOnce(rowsResult(1, false));
    await runner.runStatements(tabId(), stmts("select 1; update t set x = 1; select 2"));
    const t = tab();
    expect(t.results.map((r) => r.kind)).toEqual(["rows", "update", "rows"]);
    expect([rowsAt(0, t).cursor, rowsAt(2, t).cursor]).toEqual(["done", "done"]);
    expect(t.messages.map((m) => m.kind)).toEqual(["rows", "update", "rows"]);
    expect(t.messages[1].text).toBe("2 rows affected");
    expect(t.active).toBe(t.results[2].id);
  });

  it("moves focus from a pinned result to the run, which leaves its rows alone", async () => {
    api.run.mockResolvedValueOnce(rowsResult(3, false));
    await runner.runStatements(tabId(), stmts("select 1"));
    const pinned = rowsAt(0);
    runner.pin(tabId(), pinned.id);
    const reply = deferred<RunResult>();
    api.run.mockReturnValueOnce(reply.promise);
    const running = runner.runStatements(tabId(), stmts("select 2"));
    expect(tab().active).toBe(tab().results[1].id);
    reply.resolve(rowsResult(1, false));
    await running;
    expect(rowsAt(0).rows).toEqual(pinned.rows);
    expect(rowsAt(0).pinned).toBe(true);
  });

  it("keeps a pin set while the statement runs", async () => {
    const reply = deferred<RunResult>();
    api.run.mockReturnValueOnce(reply.promise);
    const running = runner.runStatements(tabId(), stmts("select 1"));
    runner.pin(tabId(), tab().results[0].id);
    reply.resolve(rowsResult(1, false));
    await running;
    expect(rowsAt(0).pinned).toBe(true);
  });

  it("leaves a user on the tab they picked mid-script, until a statement fails", async () => {
    const second = deferred<RunResult>();
    const third = deferred<RunResult>();
    api.run
      .mockResolvedValueOnce(rowsResult(1, false))
      .mockReturnValueOnce(second.promise)
      .mockReturnValueOnce(third.promise);
    const running = runner.runStatements(tabId(), stmts("select 1; select 2; select 3"));
    await vi.waitFor(() => expect(api.run).toHaveBeenCalledTimes(2));
    const first = tab().results[0].id;
    runner.selectResult(tabId(), first);
    second.resolve(rowsResult(1, false));
    await vi.waitFor(() => expect(api.run).toHaveBeenCalledTimes(3));
    expect(tab().active).toBe(first);
    third.reject(new Error("boom"));
    await running;
    expect(tab().results[2]).toMatchObject({ kind: "error", text: "boom" });
    expect(tab().active).toBe(tab().results[2].id);
  });

  it("leaves a user on Messages mid-script", async () => {
    const second = deferred<RunResult>();
    api.run.mockResolvedValueOnce(rowsResult(1, false)).mockReturnValueOnce(second.promise);
    const running = runner.runStatements(tabId(), stmts("select 1; select 2; select 3"));
    await vi.waitFor(() => expect(api.run).toHaveBeenCalledTimes(2));
    runner.selectResult(tabId(), MESSAGES);
    api.run.mockResolvedValueOnce(rowsResult(1, false));
    second.resolve(rowsResult(1, false));
    await running;
    expect(tab().active).toBe(MESSAGES);
  });

  it("closing the running tab cancels the run and stops the script", async () => {
    const reply = deferred<RunResult>();
    api.run.mockReturnValueOnce(reply.promise);
    const running = runner.runStatements(tabId(), stmts("select 1; select 2"));
    const id = tab().results[0].id;
    runner.closeResult(tabId(), id);
    expect(api.cancel).toHaveBeenCalledWith(id);
    expect(tab().results).toHaveLength(0);
    reply.reject(new Error("Query canceled."));
    await running;
    expect(api.run).toHaveBeenCalledTimes(1);
    expect(tab().results).toHaveLength(0);
    expect(tab().active).toBe(MESSAGES);
    expect(tab().messages.at(-1)).toMatchObject({ kind: "canceled" });
    expect(tab().runningQueryId).toBeNull();
  });

  it("closes the cursor of a reply whose tab was closed", async () => {
    const reply = deferred<RunResult>();
    api.run.mockReturnValueOnce(reply.promise);
    const running = runner.runStatements(tabId(), stmts("select 1"));
    const id = tab().results[0].id;
    runner.closeResult(tabId(), id);
    reply.resolve(rowsResult(500, true));
    await running;
    expect(api.closeResult).toHaveBeenCalledWith(id);
    expect(tab().results).toHaveLength(0);
  });

  it("closes all results, kept ones too, and their open cursors", async () => {
    api.run.mockResolvedValueOnce(rowsResult(1, false)).mockResolvedValueOnce(rowsResult(500, true));
    await runner.runStatements(tabId(), stmts("select 1; select 2"));
    const [done, open] = tab().results.map((r) => r.id);
    runner.pin(tabId(), done);
    runner.pin(tabId(), open);
    const messages = tab().messages;
    runner.newTab();
    const second = tabId();
    api.run.mockResolvedValueOnce(rowsResult(500, true));
    await runner.runStatements(second, stmts("select 3"));
    const other = tab().results[0].id;
    const first = ws().tabs[0].id;

    runner.closeAllResults(first);
    expect(ws().tabs[0]).toMatchObject({ results: [], active: MESSAGES, messages });
    expect(api.closeResult.mock.calls).toEqual([[open]]);
    expect(api.cancel).not.toHaveBeenCalled();
    // The other editor tab keeps its results.
    expect(tab().results.map((r) => r.id)).toEqual([other]);
    expect(tab().active).toBe(other);

    runner.closeAllResults(first);
    expect(api.closeResult).toHaveBeenCalledTimes(1);
  });

  it("closing all results cancels the run and stops its script", async () => {
    const second = deferred<RunResult>();
    api.run.mockResolvedValueOnce(rowsResult(500, true)).mockReturnValueOnce(second.promise);
    const running = runner.runStatements(tabId(), stmts("select 1; select 2; select 3"));
    await vi.waitFor(() => expect(api.run).toHaveBeenCalledTimes(2));
    const runningId = tab().results[1].id;
    runner.closeAllResults(tabId());
    expect(api.cancel.mock.calls).toEqual([[runningId]]);
    expect(tab().results).toHaveLength(0);
    // The cancel came too late: the reply's cursor closes, and no tab is back.
    second.resolve(rowsResult(500, true));
    await running;
    expect(api.closeResult).toHaveBeenCalledWith(runningId);
    expect(api.run).toHaveBeenCalledTimes(2);
    expect(tab()).toMatchObject({ results: [], active: MESSAGES, runningQueryId: null, stopping: false });
  });

  it("replaces unpinned results and keeps pinned ones, closed", async () => {
    api.run.mockResolvedValue(rowsResult(500, true));
    await runner.runStatements(tabId(), stmts("select 1"));
    const pinned = tab().results[0].id;
    runner.pin(tabId(), pinned);
    await runner.runStatements(tabId(), stmts("select 2"));
    const unpinned = tab().results[1].id;
    await runner.runStatements(tabId(), stmts("select 3"));
    const t = tab();
    expect(t.results.map((r) => r.id)).toEqual([pinned, t.results[1].id]);
    expect(t.results[1].id).not.toBe(unpinned);
    expect(rowsAt(0, t).cursor).toBe("closed");
    expect(api.closeResult).toHaveBeenCalledWith(unpinned);
    expect(api.closeResult).not.toHaveBeenCalledWith(pinned);
  });

  it("stops a script at the first error and shows it", async () => {
    api.run.mockResolvedValueOnce(rowsResult(1, false)).mockRejectedValueOnce(new Error("no such table: nope"));
    await runner.runStatements(tabId(), stmts("select 1; select * from nope; select 3"));
    const t = tab();
    expect(api.run).toHaveBeenCalledTimes(2);
    expect(t.messages.at(-1)).toMatchObject({ kind: "error", text: "no such table: nope" });
    expect(t.results.map((r) => r.kind)).toEqual(["rows", "error"]);
    expect(t.results[1]).toMatchObject({ sql: "select * from nope", text: "no such table: nope" });
    expect(t.active).toBe(t.results[1].id);
    expect(t.runningQueryId).toBeNull();
  });

  it("stops a script after a cancelled statement", async () => {
    const first = deferred<RunResult>();
    api.run.mockReturnValueOnce(first.promise);
    const running = runner.runStatements(tabId(), stmts("select 1; select 2"));
    runner.cancel(tabId());
    expect(tab().stopping).toBe(true);
    expect(api.cancel).toHaveBeenCalledWith(tab().runningQueryId);
    first.reject(new Error("Query canceled."));
    await running;
    expect(api.run).toHaveBeenCalledTimes(1);
    expect(tab().messages.at(-1)).toMatchObject({ kind: "canceled" });
    expect(tab().results).toEqual([
      { kind: "canceled", id: tab().active, sql: "select 1", pinned: false, text: "Query canceled." },
    ]);
    expect(tab().stopping).toBe(false);
  });

  it("keeps the outcome of a statement that finished before Stop, and sends no more", async () => {
    const first = deferred<RunResult>();
    api.run.mockReturnValueOnce(first.promise);
    const running = runner.runStatements(tabId(), stmts("select 1; select 2"));
    runner.cancel(tabId());
    first.resolve(rowsResult(2, false));
    await running;
    expect(api.run).toHaveBeenCalledTimes(1);
    expect(rowsAt(0).rows).toHaveLength(2);
    expect(tab().results).toHaveLength(1);
  });

  it("ignores a run while one is in flight", async () => {
    const first = deferred<RunResult>();
    api.run.mockReturnValueOnce(first.promise);
    const running = runner.runStatements(tabId(), stmts("select 1"));
    await runner.runStatements(tabId(), stmts("select 2"));
    expect(api.run).toHaveBeenCalledTimes(1);
    first.resolve(rowsResult(1, false));
    await running;
  });

  it("does nothing on a disconnected profile", async () => {
    store.setState((s) => ({ workspaces: { ...s.workspaces, p1: { ...ws(), status: "disconnected", connId: null } } }));
    await runner.runStatements(tabId(), stmts("select 1"));
    expect(api.run).not.toHaveBeenCalled();
  });

  it("closes an earlier result's cursor when the script runs on", async () => {
    api.run.mockResolvedValueOnce(rowsResult(500, true)).mockResolvedValueOnce(update(1));
    await runner.runStatements(tabId(), stmts("select 1; delete from t"));
    expect(rowsAt(0).cursor).toBe("closed");
  });

  it("does not open a cursor for a profile disconnected meanwhile", async () => {
    const first = deferred<RunResult>();
    api.run.mockReturnValueOnce(first.promise);
    const running = runner.runStatements(tabId(), stmts("select 1"));
    await runner.disconnectProfile("p1");
    first.resolve(rowsResult(500, true));
    await running;
    expect(rowsAt(0).cursor).toBe("closed");
  });

  it("keeps the running tab active when an earlier result closes", async () => {
    const second = deferred<RunResult>();
    api.run.mockResolvedValueOnce(rowsResult(1, false)).mockReturnValueOnce(second.promise);
    const running = runner.runStatements(tabId(), stmts("select 1; update t set x = 1"));
    await vi.waitFor(() => expect(api.run).toHaveBeenCalledTimes(2));
    runner.closeResult(tabId(), tab().results[0].id);
    expect(tab().active).toBe(tab().results[0].id);
    second.resolve(update(1));
    await running;
    expect(tab().results.map((r) => r.kind)).toEqual(["update"]);
    expect(tab().active).toBe(tab().results[0].id);
  });

  it("caps the messages log", async () => {
    api.run.mockResolvedValue(update(0));
    for (let i = 0; i < 510; i++) await runner.runStatements(tabId(), stmts("delete from t"));
    expect(tab().messages).toHaveLength(500);
  });
});

describe("a lost connection", () => {
  const lostErr = (lost: Record<string, unknown>) =>
    Object.assign(new Error("The connection to the database was lost (broken pipe)"), {
      cause: {
        "query-id": "q",
        lost: { "not-run": true, reconnected: true, page: false, canceled: false, error: "broken pipe", ...lost },
      },
    });

  it("is a notice with Run again for the rest of the script, and a toast", async () => {
    api.run.mockResolvedValueOnce(rowsResult(1, false)).mockRejectedValueOnce(lostErr({}));
    await runner.runStatements(tabId(), stmts("select 1; select 2; select 3"));
    const m = tab().messages.at(-1)!;
    expect(m).toMatchObject({ kind: "lost", sql: "select 2", lost: { notRun: true, error: "broken pipe" } });
    expect(m.rerun?.map((s) => s.text)).toEqual(["select 2", "select 3"]);
    expect(runner.canRerunLost(tab(), m.id)).toBe(true);
    // The statement's result tab shows it, and is the one on screen.
    const r = tab().results.at(-1)!;
    expect(r).toMatchObject({ kind: "lost", sql: "select 2", messageId: m.id, lost: { notRun: true } });
    expect(tab().active).toBe(r.id);
    expect(toasts.info).toHaveBeenCalledWith(
      "Query 1: connection restored.",
      expect.objectContaining({ id: `lost-${tabId()}`, action: expect.objectContaining({ label: "Run again" }) }),
    );
  });

  it("keeps a result's name when it becomes a notice", async () => {
    const reply = deferred<RunResult>();
    api.run.mockReturnValueOnce(reply.promise);
    const running = runner.runStatements(tabId(), stmts("select 2"));
    runner.renameResult(tabId(), tab().results[0].id, "Orders");
    reply.reject(lostErr({}));
    await running;
    expect(tab().results[0]).toMatchObject({ kind: "lost", title: "Orders" });
  });

  it("Run again runs the rest, and the run dismisses the toast", async () => {
    api.run.mockRejectedValueOnce(lostErr({}));
    await runner.runStatements(tabId(), stmts("select 2; select 3"));
    const { onClick } = toasts.info.mock.calls[0][1].action;
    api.run.mockResolvedValue(rowsResult(1, false));
    toasts.dismiss.mockReset();
    await onClick();
    await vi.waitFor(() => expect(api.run).toHaveBeenCalledTimes(3));
    expect(api.run.mock.calls.slice(1).map((c) => c[3])).toEqual(["select 2", "select 3"]);
    expect(toasts.dismiss).toHaveBeenCalledWith(`lost-${tabId()}`);
  });

  it("Run again shows hidden results", async () => {
    api.run.mockRejectedValueOnce(lostErr({}));
    await runner.runStatements(tabId(), stmts("select 2"));
    const lostId = tab().messages.at(-1)!.id;
    api.run.mockResolvedValue(rowsResult(1, false));
    store.setState({ resultsHidden: true });
    await runner.rerunLost(tabId(), lostId);
    expect(store.getState().resultsHidden).toBe(false);
  });

  it("a stale Run again does nothing", async () => {
    api.run.mockRejectedValueOnce(lostErr({}));
    await runner.runStatements(tabId(), stmts("select 2"));
    const lostId = tab().messages.at(-1)!.id;
    api.run.mockResolvedValue(rowsResult(1, false));
    await runner.runStatements(tabId(), stmts("select 9"));
    expect(runner.canRerunLost(tab(), lostId)).toBe(false);
    await runner.rerunLost(tabId(), lostId);
    expect(api.run).toHaveBeenCalledTimes(2);
  });

  it("offers no Run again when the statement may have completed", async () => {
    api.run.mockRejectedValueOnce(lostErr({ "not-run": false }));
    await runner.runStatements(tabId(), stmts("insert into t values (1)"));
    const m = tab().messages.at(-1)!;
    expect(m.kind).toBe("lost");
    expect(m.rerun).toBeUndefined();
    expect(toasts.info.mock.calls[0][1].action).toBeUndefined();
  });

  it("is an error when reconnecting failed", async () => {
    api.run.mockRejectedValueOnce(lostErr({ reconnected: false }));
    await runner.runStatements(tabId(), stmts("select 1"));
    expect(tab().messages.at(-1)).toMatchObject({ kind: "error" });
    expect(toasts.info).not.toHaveBeenCalled();
  });

  it("is a cancel when the user canceled", async () => {
    const e = lostErr({ canceled: true, "not-run": false });
    e.message = "Query canceled. The connection to the database was lost";
    api.run.mockRejectedValueOnce(e);
    await runner.runStatements(tabId(), stmts("select 1"));
    expect(tab().messages.at(-1)).toMatchObject({ kind: "canceled" });
  });

  it("is a notice without Run again on a page read", async () => {
    api.run.mockResolvedValueOnce(rowsResult(500, true));
    await runner.runStatements(tabId(), stmts("select * from t"));
    const resultId = tab().results[0].id;
    api.fetchPage.mockRejectedValueOnce(lostErr({ "not-run": false, page: true }));
    await runner.fetchMore(tabId(), resultId);
    const m = tab().messages.at(-1)!;
    expect(m).toMatchObject({ kind: "lost", lost: { page: true } });
    expect(m.rerun).toBeUndefined();
  });
});

describe("run policy", () => {
  const withPolicy = (policy: RunPolicy) =>
    store.setState({
      profiles: [
        {
          id: "p1",
          name: "Prod",
          engine: "postgres",
          host: "h",
          port: 5432,
          database: null,
          user: null,
          "ssl-mode": "prefer",
          path: null,
          color: "red",
          "run-policy": policy,
          "has-password": false,
        },
      ],
    });
  // Let the runner reach its question.
  const settle = () => new Promise((r) => setTimeout(r, 0));

  it("shows hidden results for a read-only refusal", async () => {
    withPolicy("read-only");
    store.setState({ resultsHidden: true });
    await runner.runStatements(tabId(), stmts("delete from t"));
    expect(store.getState().resultsHidden).toBe(false);
  });

  it("shows hidden results once the question is answered Yes, not before", async () => {
    withPolicy("writes");
    api.run.mockResolvedValue(update(1));
    store.setState({ resultsHidden: true });
    const running = runner.runStatements(tabId(), stmts("delete from t"));
    await settle();
    expect(store.getState().resultsHidden).toBe(true);
    runner.answerRunConfirm(true);
    await running;
    expect(store.getState().resultsHidden).toBe(false);
  });

  it("leaves results hidden on No", async () => {
    withPolicy("writes");
    store.setState({ resultsHidden: true });
    const running = runner.runStatements(tabId(), stmts("delete from t"));
    await settle();
    runner.answerRunConfirm(false);
    await running;
    expect(store.getState().resultsHidden).toBe(true);
  });

  it("read-only refuses a script with a write, sending nothing", async () => {
    withPolicy("read-only");
    api.run.mockResolvedValueOnce(rowsResult(1, false));
    await runner.runStatements(tabId(), stmts("select 1"));
    const before = tab();
    api.run.mockClear();
    await runner.runStatements(tabId(), stmts("select 1; delete from t"));
    expect(api.run).not.toHaveBeenCalled();
    const t = tab();
    expect(t.messages.at(-1)).toMatchObject({ kind: "error", sql: "delete from t" });
    const text = t.messages.at(-1)?.text;
    expect(text).toContain("Prod is read-only");
    expect(toasts.error).toHaveBeenCalledWith(text, { id: "run-refused" });
    expect(t.results).toEqual(before.results);
    expect(t.active).toBe(before.active);
    expect(t.runningQueryId).toBeNull();
    expect(store.getState().runConfirm).toBeNull();
  });

  it("asks before changes, and runs everything on Yes", async () => {
    withPolicy("writes");
    api.run.mockResolvedValue(update(1));
    const running = runner.runStatements(tabId(), stmts("select 1; delete from t"));
    await settle();
    expect(api.run).not.toHaveBeenCalled();
    expect(store.getState().runConfirm).toEqual({
      profileId: "p1",
      reason: "writes",
      statements: ["delete from t"],
      total: 2,
    });
    runner.answerRunConfirm(true);
    await running;
    expect(store.getState().runConfirm).toBeNull();
    expect(api.run.mock.calls.map((c) => c[3])).toEqual(["select 1", "delete from t"]);
  });

  it("runs nothing on No", async () => {
    withPolicy("writes");
    const running = runner.runStatements(tabId(), stmts("delete from t"));
    await settle();
    runner.answerRunConfirm(false);
    await running;
    expect(api.run).not.toHaveBeenCalled();
    expect(tab().messages).toHaveLength(0);
    expect(store.getState().runConfirm).toBeNull();
  });

  it("runs nothing when the profile disconnected while asking", async () => {
    withPolicy("always");
    const running = runner.runStatements(tabId(), stmts("select 1"));
    await settle();
    store.setState((s) => ({ workspaces: { ...s.workspaces, p1: { ...ws(), status: "disconnected", connId: null } } }));
    runner.answerRunConfirm(true);
    await running;
    expect(api.run).not.toHaveBeenCalled();
  });

  it("drops another run while asking, even one that would not ask", async () => {
    withPolicy("writes");
    api.run.mockResolvedValue(update(1));
    const running = runner.runStatements(tabId(), stmts("delete from t"));
    await settle();
    await runner.runStatements(tabId(), stmts("select 1"));
    expect(api.run).not.toHaveBeenCalled();
    expect(store.getState().runConfirm?.statements).toEqual(["delete from t"]);
    runner.answerRunConfirm(true);
    await running;
    expect(api.run).toHaveBeenCalledTimes(1);
  });

  it("never asks with Never ask", async () => {
    withPolicy("never");
    api.run.mockResolvedValue(update(1));
    await runner.runStatements(tabId(), stmts("drop table t"));
    expect(api.run).toHaveBeenCalledTimes(1);
    expect(store.getState().runConfirm).toBeNull();
  });
});

describe("hidden results", () => {
  beforeEach(() => store.setState({ resultsHidden: true }));
  const hidden = () => store.getState().resultsHidden;

  it("show again when a run starts", async () => {
    api.run.mockResolvedValue(rowsResult(1, false));
    editor.input = { text: "select 1", selection: { from: 0, to: 0 } };
    await runner.runCurrent("statement");
    expect(hidden()).toBe(false);
  });

  it("show again for a run refused while not connected", async () => {
    await runner.disconnectProfile("p1");
    await runner.runCurrent("statement");
    expect(hidden()).toBe(false);
  });

  it("stay hidden with nothing to run", async () => {
    editor.input = { text: "  ", selection: { from: 0, to: 0 } };
    await runner.runCurrent("statement");
    expect(api.run).not.toHaveBeenCalled();
    expect(hidden()).toBe(true);
  });

  it("stay hidden when the tab is already running", async () => {
    const held = deferred<RunResult>();
    api.run.mockReturnValueOnce(held.promise);
    const running = runner.runStatements(tabId(), stmts("select 1"));
    store.setState({ resultsHidden: true });
    await runner.runStatements(tabId(), stmts("select 2"));
    expect(hidden()).toBe(true);
    held.resolve(rowsResult(1, false));
    await running;
    expect(hidden()).toBe(true);
  });
});

describe("row details", () => {
  it("selects a row on one result only", async () => {
    api.run.mockResolvedValueOnce(rowsResult(3, false)).mockResolvedValueOnce(rowsResult(3, false));
    await runner.runStatements(tabId(), stmts("select 1; select 2"));
    const [r1, r2] = [rowsAt(0), rowsAt(1)];
    expect(r1.selectedRow).toBeNull();
    runner.selectRow(tabId(), r1.id, 2);
    expect([rowsAt(0).selectedRow, rowsAt(1).selectedRow]).toEqual([2, null]);
    expect(r2.selectedRow).toBeNull();
  });

  it("starts a new run's results unselected and keeps a pinned one's selection", async () => {
    api.run.mockResolvedValue(rowsResult(3, false));
    await runner.runStatements(tabId(), stmts("select 1"));
    const pinned = tab().results[0].id;
    runner.selectRow(tabId(), pinned, 1);
    runner.pin(tabId(), pinned);
    await runner.runStatements(tabId(), stmts("select 2"));
    runner.selectRow(tabId(), tab().results[1].id, 0);
    await runner.runStatements(tabId(), stmts("select 3"));
    expect([rowsAt(0).selectedRow, rowsAt(1).selectedRow]).toEqual([1, null]);
  });

  it("toggles the panel, and opening leaves it open", () => {
    expect(store.getState().rowDetails).toBe(false);
    runner.toggleRowDetails();
    expect(store.getState().rowDetails).toBe(true);
    runner.openRowDetails();
    expect(store.getState().rowDetails).toBe(true);
    runner.toggleRowDetails();
    expect(store.getState().rowDetails).toBe(false);
    runner.openRowDetails();
    expect(store.getState().rowDetails).toBe(true);
  });
});

describe("runCurrent", () => {
  it("runs the statement under the cursor of the active tab", async () => {
    api.run.mockResolvedValue(rowsResult(1, false));
    editor.input = { text: "select 1;\nselect 2;", selection: { from: 12, to: 12 } };
    await runner.runCurrent("statement");
    expect(api.run).toHaveBeenCalledTimes(1);
    expect(api.run.mock.calls[0][3]).toBe("select 2");
  });

  it("runs the whole script", async () => {
    api.run.mockResolvedValue(rowsResult(1, false));
    editor.input = { text: "select 1;\nselect 2;", selection: { from: 0, to: 0 } };
    await runner.runCurrent("script");
    expect(api.run).toHaveBeenCalledTimes(2);
  });

  it("runs in the selected workspace", async () => {
    api.run.mockResolvedValue(rowsResult(1, false));
    editor.input = { text: "select 1", selection: { from: 0, to: 0 } };
    runner.selectProfile("p2");
    await runner.runCurrent("statement");
    expect(api.run).toHaveBeenCalledWith("c2", tabId("p2"), expect.any(String), "select 1");
  });

  it("sends nothing on a disconnected profile and marks the run refused until a connect", async () => {
    await runner.disconnectProfile("p1");
    expect(ws().runRefused).toBe(false);
    api.connect.mockResolvedValueOnce({ "conn-id": "c3", engine: "sqlite", label: "P1" });
    editor.input = { text: "select 1", selection: { from: 0, to: 0 } };
    await runner.runCurrent("statement");
    expect(api.run).not.toHaveBeenCalled();
    expect(ws().runRefused).toBe(true);
    expect(toasts.error).toHaveBeenCalledWith(
      "The profile isn't connected.",
      expect.objectContaining({ id: "not-connected" }),
    );
    await runner.connectProfile("p1");
    expect(toasts.dismiss).toHaveBeenCalledWith("not-connected");
    expect(ws().status).toBe("connected");
    expect(ws().runRefused).toBe(false);
  });

  it("drops a run while the profile connects", async () => {
    await runner.disconnectProfile("p1");
    const opening = deferred<{ "conn-id": string; engine: string; label: string }>();
    api.connect.mockReturnValueOnce(opening.promise);
    const connecting = runner.connectProfile("p1");
    await vi.waitFor(() => expect(ws().status).toBe("connecting"));
    editor.input = { text: "select 1", selection: { from: 0, to: 0 } };
    await runner.runCurrent("statement");
    expect(api.run).not.toHaveBeenCalled();
    expect(ws().runRefused).toBe(false);
    expect(toasts.error).not.toHaveBeenCalled();
    opening.resolve({ "conn-id": "c3", engine: "sqlite", label: "P1" });
    await connecting;
  });
});

describe("fetchMore", () => {
  async function openResult() {
    api.run.mockResolvedValue(rowsResult(500, true));
    await runner.runStatements(tabId(), stmts("select * from t"));
    return tab().results[0].id;
  }

  it("appends pages until done", async () => {
    const id = await openResult();
    api.fetchPage.mockResolvedValueOnce(page(500, true)).mockResolvedValueOnce(page(200, false));
    await runner.fetchMore(tabId(), id);
    expect(rowsAt(0).rows).toHaveLength(1000);
    expect(rowsAt(0).cursor).toBe("open");
    await runner.fetchMore(tabId(), id);
    expect(rowsAt(0).rows).toHaveLength(1200);
    expect(rowsAt(0).cursor).toBe("done");
    await runner.fetchMore(tabId(), id);
    expect(api.fetchPage).toHaveBeenCalledTimes(2);
  });

  it("marks a result the server closed", async () => {
    const id = await openResult();
    api.fetchPage.mockResolvedValue(page(0, false, true));
    await runner.fetchMore(tabId(), id);
    expect(rowsAt(0).cursor).toBe("closed");
  });

  it("caps the rows it loads and closes the cursor", async () => {
    const id = await openResult();
    api.fetchPage.mockResolvedValue(page(500, true));
    await runner.fetchMore(tabId(), id, 800);
    const r = rowsAt(0);
    expect(r.rows).toHaveLength(800);
    expect(r.cursor).toBe("capped");
    expect(api.closeResult).toHaveBeenCalledWith(id);
  });

  it("caps a final page too", async () => {
    const id = await openResult();
    api.fetchPage.mockResolvedValue({ ...page(400, false) });
    await runner.fetchMore(tabId(), id, 800);
    const r = rowsAt(0);
    expect(r.rows).toHaveLength(800);
    expect(r.cursor).toBe("capped");
  });

  it("does not reopen a result whose profile disconnected during the fetch", async () => {
    const id = await openResult();
    const p = deferred<FetchResult>();
    api.fetchPage.mockReturnValueOnce(p.promise);
    const fetching = runner.fetchMore(tabId(), id);
    await runner.disconnectProfile("p1");
    p.resolve(page(500, true));
    await fetching;
    expect(rowsAt(0).cursor).toBe("closed");
  });

  it("reads one page at a time", async () => {
    const id = await openResult();
    const p = deferred<FetchResult>();
    api.fetchPage.mockReturnValueOnce(p.promise);
    const first = runner.fetchMore(tabId(), id);
    expect(rowsAt(0).fetching).toBe(true);
    expect(tab().runningQueryId).toBe(id);
    await runner.fetchMore(tabId(), id);
    expect(api.fetchPage).toHaveBeenCalledTimes(1);
    p.resolve(page(10, true));
    await first;
    expect(rowsAt(0).fetching).toBe(false);
    expect(tab().runningQueryId).toBeNull();
  });

  it("logs a failed page and closes the result", async () => {
    const id = await openResult();
    api.fetchPage.mockRejectedValue(new Error("Query canceled."));
    await runner.fetchMore(tabId(), id);
    expect(rowsAt(0).cursor).toBe("closed");
    expect(tab().messages.at(-1)).toMatchObject({ kind: "canceled" });
  });
});

describe("loadAll", () => {
  async function openResult() {
    api.run.mockResolvedValue(rowsResult(500, true));
    await runner.runStatements(tabId(), stmts("select * from t"));
    return tab().results[0].id;
  }

  it("fetches until done and has every page's rows", async () => {
    const id = await openResult();
    api.fetchPage.mockResolvedValueOnce(page(500, true)).mockResolvedValueOnce(page(200, false));
    expect(await runner.loadAll(tabId(), id)).toBe(true);
    expect(rowsAt(0).rows).toHaveLength(1200);
    expect(rowsAt(0).cursor).toBe("done");
    expect(api.fetchPage).toHaveBeenCalledTimes(2);
  });

  it("is true with no fetch for a done result", async () => {
    api.run.mockResolvedValue(rowsResult(3, false));
    await runner.runStatements(tabId(), stmts("select 1"));
    expect(await runner.loadAll(tabId(), tab().results[0].id)).toBe(true);
    expect(api.fetchPage).not.toHaveBeenCalled();
  });

  it("is false when a page fails", async () => {
    const id = await openResult();
    api.fetchPage.mockResolvedValueOnce(page(500, true)).mockRejectedValueOnce(new Error("boom"));
    expect(await runner.loadAll(tabId(), id)).toBe(false);
    expect(rowsAt(0).cursor).toBe("closed");
  });

  it("is false, without spinning, when another statement is running in the tab", async () => {
    const id = await openResult();
    updateTab(tabId(), (t) => ({ ...t, runningQueryId: "other" }));
    expect(await runner.loadAll(tabId(), id)).toBe(false);
    expect(api.fetchPage).not.toHaveBeenCalled();
  });

  it("is false when the workspace is not connected, without spinning", async () => {
    const id = await openResult();
    store.setState((s) => ({
      workspaces: { ...s.workspaces, p1: { ...s.workspaces.p1, status: "disconnected", connId: null } },
    }));
    expect(await runner.loadAll(tabId(), id)).toBe(false);
    expect(api.fetchPage).not.toHaveBeenCalled();
  });

  it("is false for a result or tab that is gone", async () => {
    const id = await openResult();
    expect(await runner.loadAll(tabId(), "nope")).toBe(false);
    expect(await runner.loadAll("nope", id)).toBe(false);
  });

  it("waits out a page already in flight and goes on to done", async () => {
    const id = await openResult();
    const p = deferred<FetchResult>();
    api.fetchPage.mockReturnValueOnce(p.promise).mockResolvedValueOnce(page(200, false));
    const inFlight = runner.fetchMore(tabId(), id);
    const loading = runner.loadAll(tabId(), id);
    expect(api.fetchPage).toHaveBeenCalledTimes(1);
    p.resolve(page(500, true));
    await inFlight;
    expect(await loading).toBe(true);
    expect(rowsAt(0).rows).toHaveLength(1200);
    expect(rowsAt(0).cursor).toBe("done");
  });

  it("is true when the cursor ends capped", async () => {
    const id = await openResult();
    api.fetchPage.mockResolvedValue(page(500, true));
    expect(await runner.loadAll(tabId(), id, 800)).toBe(true);
    expect(tab().results[0]).toMatchObject({ cursor: "capped" });
    expect(rowsAt(0).rows).toHaveLength(800);
  });

  it("is false when the result is closed while loading", async () => {
    const id = await openResult();
    const p = deferred<FetchResult>();
    api.fetchPage.mockReturnValueOnce(p.promise);
    const loading = runner.loadAll(tabId(), id);
    await runner.disconnectProfile("p1");
    p.resolve(page(500, true));
    expect(await loading).toBe(false);
    expect(rowsAt(0).cursor).toBe("closed");
  });
});

describe("exportResult", () => {
  async function openResult(n = 3, hasMore = false) {
    api.run.mockResolvedValue(rowsResult(n, hasMore));
    await runner.runStatements(tabId(), stmts("select * from t"));
    return tab().results[0].id;
  }

  it("copies the loaded rows in the chosen format", async () => {
    const id = await openResult();
    clipboard.copyText.mockResolvedValue(true);
    await runner.exportResult(tabId(), id, "copy");
    expect(clipboard.copyText).toHaveBeenCalledWith("id\r\n1\r\n2\r\n3\r\n");
    expect(toasts.success).toHaveBeenCalledWith("Copied 3 rows as CSV");
  });

  it("uses the format and separator from the store", async () => {
    const id = await openResult();
    runner.setExport({ format: "markdown" });
    clipboard.copyText.mockResolvedValue(true);
    await runner.exportResult(tabId(), id, "copy");
    expect(clipboard.copyText).toHaveBeenCalledWith("| id |\n| ---: |\n| 1 |\n| 2 |\n| 3 |\n");
    expect(toasts.success).toHaveBeenCalledWith("Copied 3 rows as Markdown");
  });

  it("loads the rest of an open result first", async () => {
    const id = await openResult(500, true);
    api.fetchPage.mockResolvedValueOnce(page(2, false));
    clipboard.copyText.mockResolvedValue(true);
    await runner.exportResult(tabId(), id, "copy");
    expect(clipboard.copyText.mock.calls[0][0].split("\r\n")).toHaveLength(1 + 502 + 1);
    expect(toasts.success).toHaveBeenCalledWith("Copied 502 rows as CSV");
  });

  it("exports nothing when the rest could not be loaded", async () => {
    const id = await openResult(500, true);
    api.fetchPage.mockRejectedValueOnce(new Error("boom"));
    await runner.exportResult(tabId(), id, "copy");
    expect(clipboard.copyText).not.toHaveBeenCalled();
    expect(toasts.error).toHaveBeenCalledWith("Export stopped: not all rows could be loaded.");
  });

  it("says so when a capped result goes out", async () => {
    const id = await openResult(500, true);
    api.fetchPage.mockResolvedValue(page(500, true));
    clipboard.copyText.mockResolvedValue(true);
    await runner.exportResult(tabId(), id, "copy", 800);
    expect(toasts.success).toHaveBeenCalledWith("Copied the first 800 rows as CSV");
  });

  it("says so when a result closed before the click goes out", async () => {
    const id = await openResult(500, true);
    await runner.disconnectProfile("p1");
    clipboard.copyText.mockResolvedValue(true);
    await runner.exportResult(tabId(), id, "copy");
    expect(api.fetchPage).not.toHaveBeenCalled();
    expect(toasts.success).toHaveBeenCalledWith("Copied the 500 loaded rows as CSV");
  });

  it("toasts a failed copy", async () => {
    const id = await openResult();
    clipboard.copyText.mockResolvedValue(false);
    await runner.exportResult(tabId(), id, "copy");
    expect(toasts.error).toHaveBeenCalledWith("Couldn't copy to the clipboard.");
    expect(toasts.success).not.toHaveBeenCalled();
  });

  it("saves under a stamped file name and toasts the path", async () => {
    const id = await openResult();
    runner.setExport({ format: "json" });
    save.saveChunks.mockResolvedValue("/tmp/result.json");
    await runner.exportResult(tabId(), id, "save");
    const [filename, format, chunks] = save.saveChunks.mock.calls[0];
    expect(filename).toMatch(/^result-\d{4}-\d{2}-\d{2}-\d{4}\.json$/);
    expect(format).toBe("json");
    const text = [...(chunks as Iterable<{ text: string }>)].map((c) => c.text).join("");
    expect(JSON.parse(text)).toEqual([{ id: 1 }, { id: 2 }, { id: 3 }]);
    expect(toasts.success).toHaveBeenCalledWith("Saved 3 rows to /tmp/result.json");
  });

  it("toasts a browser download without a path", async () => {
    const id = await openResult(1);
    save.saveChunks.mockResolvedValue("download");
    await runner.exportResult(tabId(), id, "save");
    expect(toasts.success).toHaveBeenCalledWith("Saved 1 row as CSV");
  });

  it("says nothing for a canceled save", async () => {
    const id = await openResult();
    save.saveChunks.mockResolvedValue(null);
    await runner.exportResult(tabId(), id, "save");
    expect(toasts.success).not.toHaveBeenCalled();
    expect(toasts.error).not.toHaveBeenCalled();
  });

  it("toasts a failed save", async () => {
    const id = await openResult();
    save.saveChunks.mockRejectedValue(new Error("disk full"));
    await runner.exportResult(tabId(), id, "save");
    expect(toasts.error).toHaveBeenCalledWith("Couldn't save the export: disk full");
  });

  it("shows how far a save has come", async () => {
    const id = await openResult();
    const saved = deferred<string>();
    save.saveChunks.mockImplementation((_f, _x, _c, onRows: (rows: number) => void) => {
      onRows(2);
      return saved.promise;
    });
    const exporting = runner.exportResult(tabId(), id, "save");
    await vi.waitFor(() => expect(save.saveChunks).toHaveBeenCalled());
    expect(tab().exporting).toEqual({ action: "save", rows: 2, total: 3 });
    saved.resolve("/tmp/result.csv");
    await exporting;
    expect(tab().exporting).toBeNull();
  });

  it("shows how far a copy has come", async () => {
    const id = await openResult();
    const copied = deferred<boolean>();
    clipboard.copyText.mockReturnValue(copied.promise);
    const exporting = runner.exportResult(tabId(), id, "copy");
    await vi.waitFor(() => expect(clipboard.copyText).toHaveBeenCalled());
    expect(tab().exporting).toEqual({ action: "copy", rows: 3, total: 3 });
    copied.resolve(true);
    await exporting;
    expect(tab().exporting).toBeNull();
  });

  it.each([
    ["a canceled save", () => save.saveChunks.mockResolvedValue(null)],
    ["a failed save", () => save.saveChunks.mockRejectedValue(new Error("disk full"))],
  ])("stops showing progress after %s", async (_, arrange) => {
    const id = await openResult();
    arrange();
    await runner.exportResult(tabId(), id, "save");
    expect(tab().exporting).toBeNull();
  });

  it("stops showing progress after a failed copy", async () => {
    const id = await openResult();
    clipboard.copyText.mockResolvedValue(false);
    await runner.exportResult(tabId(), id, "copy");
    expect(tab().exporting).toBeNull();
  });

  it("stops showing progress after a load that stopped", async () => {
    const id = await openResult(500, true);
    api.fetchPage.mockRejectedValueOnce(new Error("boom"));
    await runner.exportResult(tabId(), id, "copy");
    expect(tab().exporting).toBeNull();
  });

  it("cancels a save and says so", async () => {
    const id = await openResult();
    let signal: AbortSignal | undefined;
    const saved = deferred<null>();
    save.saveChunks.mockImplementation((_f, _x, _c, _r, s: AbortSignal) => {
      signal = s;
      return saved.promise;
    });
    const exporting = runner.exportResult(tabId(), id, "save");
    await vi.waitFor(() => expect(save.saveChunks).toHaveBeenCalled());
    expect(signal?.aborted).toBe(false);
    runner.cancelExport(tabId());
    expect(signal?.aborted).toBe(true);
    saved.resolve(null);
    await exporting;
    expect(toasts.info).toHaveBeenCalledWith("Export canceled.");
    expect(toasts.success).not.toHaveBeenCalled();
    expect(tab().exporting).toBeNull();
  });

  it("keeps a save that finished before the cancel reached it", async () => {
    const id = await openResult();
    const saved = deferred<string>();
    save.saveChunks.mockReturnValue(saved.promise);
    const exporting = runner.exportResult(tabId(), id, "save");
    await vi.waitFor(() => expect(save.saveChunks).toHaveBeenCalled());
    runner.cancelExport(tabId());
    saved.resolve("/tmp/result.csv");
    await exporting;
    expect(toasts.success).toHaveBeenCalledWith("Saved 3 rows to /tmp/result.csv");
    expect(toasts.info).not.toHaveBeenCalled();
  });

  it("cancels the load before an export, leaving the cursor open", async () => {
    const id = await openResult(500, true);
    const p = deferred<ReturnType<typeof page>>();
    api.fetchPage.mockReturnValueOnce(p.promise);
    const exporting = runner.exportResult(tabId(), id, "copy");
    runner.cancelExport(tabId());
    p.resolve(page(500, true));
    await exporting;
    expect(api.fetchPage).toHaveBeenCalledTimes(1);
    expect(rowsAt(0).cursor).toBe("open");
    expect(clipboard.copyText).not.toHaveBeenCalled();
    expect(toasts.info).toHaveBeenCalledWith("Export canceled.");
    expect(toasts.error).not.toHaveBeenCalled();
    expect(tab().exporting).toBeNull();
  });

  it("does nothing to cancel with no export", () => {
    expect(() => runner.cancelExport(tabId())).not.toThrow();
  });

  it("a tab back from a failed close can export again", async () => {
    const id = await openResult();
    const tid = tabId();
    runner.newTab();
    runner.selectTab(tid);
    const saved = deferred<string>();
    save.saveChunks.mockReturnValue(saved.promise);
    const exporting = runner.exportResult(tid, id, "save");
    await vi.waitFor(() => expect(save.saveChunks).toHaveBeenCalled());
    const closed = deferred<null>();
    api.closeTab.mockReturnValueOnce(closed.promise);
    const closing = runner.closeTab(tid);
    // The export ends while the tab is gone, then the close fails.
    saved.resolve("/tmp/result.csv");
    await exporting;
    closed.reject(new Error("no"));
    await closing;
    expect(ws().tabs.find((t) => t.id === tid)?.exporting).toBeNull();
  });

  it("exports one result of a tab at a time, from the click on", async () => {
    const id = await openResult(500, true);
    const p = deferred<ReturnType<typeof page>>();
    api.fetchPage.mockReturnValueOnce(p.promise);
    clipboard.copyText.mockResolvedValue(true);
    const exporting = runner.exportResult(tabId(), id, "copy");
    // Loading: reserved, with nothing to report yet.
    expect(tab().exporting).toEqual({ action: "copy", rows: null, total: 0 });
    await runner.exportResult(tabId(), id, "save");
    expect(save.saveChunks).not.toHaveBeenCalled();
    p.resolve(page(2, false));
    await exporting;
    expect(toasts.success).toHaveBeenCalledWith("Copied 502 rows as CSV");
    expect(tab().exporting).toBeNull();
  });
});

describe("exportFilename", () => {
  it("stamps local time", () => {
    expect(runner.exportFilename("csv", new Date(2026, 9, 31, 7, 5))).toBe("result-2026-10-31-0705.csv");
    expect(runner.exportFilename("markdown", new Date(2026, 0, 2, 23, 59))).toBe("result-2026-01-02-2359.md");
  });
});

describe("tabs", () => {
  it("opens numbered tabs and makes the new one active", () => {
    runner.newTab();
    runner.newTab();
    const w = ws();
    expect(w.tabs.map((t) => t.title)).toEqual(["Query 1", "Query 2", "Query 3"]);
    expect(w.activeTab).toBe(w.tabs[2].id);
    expect(ws("p2").tabs).toHaveLength(1);
  });

  it("closing a tab closes its session and its editor state", async () => {
    runner.newTab();
    const id = tabId();
    await runner.closeTab(id);
    expect(api.closeSession).toHaveBeenCalledWith("c1", id);
    expect(editor.dropped).toEqual([id]);
    expect(ws().tabs).toHaveLength(1);
    expect(ws().activeTab).toBe(ws().tabs[0].id);
  });

  it("closing a tab of a disconnected profile closes no session", async () => {
    await runner.disconnectProfile("p1");
    const id = tabId();
    await runner.closeTab(id);
    expect(api.closeSession).not.toHaveBeenCalled();
    expect(editor.dropped).toEqual([id]);
  });

  it("closing the last tab opens a fresh one", async () => {
    const id = tabId();
    await runner.closeTab(id);
    const w = ws();
    expect(w.tabs).toHaveLength(1);
    expect(w.tabs[0].id).not.toBe(id);
    expect(w.activeTab).toBe(w.tabs[0].id);
  });

  it("a script stops when its tab closes, and its late reply is dropped", async () => {
    const id = tabId();
    const first = deferred<RunResult>();
    api.run.mockReturnValueOnce(first.promise);
    const running = runner.runStatements(id, stmts("select 1; select 2"));
    await runner.closeTab(id);
    first.resolve(rowsResult(1, false));
    await running;
    expect(api.run).toHaveBeenCalledTimes(1);
    expect(ws().tabs.find((t) => t.id === id)).toBeUndefined();
  });

  it("closing a result closes its cursor", async () => {
    api.run.mockResolvedValue(rowsResult(500, true));
    await runner.runStatements(tabId(), stmts("select 1"));
    const id = tab().results[0].id;
    runner.closeResult(tabId(), id);
    expect(api.closeResult).toHaveBeenCalledWith(id);
    expect(tab().results).toHaveLength(0);
    expect(tab().active).toBe(MESSAGES);
  });
});

describe("workspaces", () => {
  it("two connected profiles run independently", async () => {
    api.run.mockResolvedValue(rowsResult(500, true));
    await runner.runStatements(tabId("p1"), stmts("select 1"));
    await runner.runStatements(tabId("p2"), stmts("select 2"));
    expect(api.run.mock.calls.map((c) => [c[0], c[1]])).toEqual([
      ["c1", tabId("p1")],
      ["c2", tabId("p2")],
    ]);
    expect(tab("p1").results[0].sql).toBe("select 1");
    expect(tab("p2").results[0].sql).toBe("select 2");
  });

  it("disconnecting one profile closes only its database and results", async () => {
    api.run.mockResolvedValue(rowsResult(500, true));
    await runner.runStatements(tabId("p1"), stmts("select 1"));
    await runner.runStatements(tabId("p2"), stmts("select 2"));
    const p1Tab = tabId("p1");
    await runner.disconnectProfile("p1");
    expect(api.closeDb).toHaveBeenCalledWith("c1");
    expect(api.closeDb).toHaveBeenCalledTimes(1);
    expect(ws("p1")).toMatchObject({ status: "disconnected", connId: null, error: null });
    expect(tabId("p1")).toBe(p1Tab);
    expect(rowsAt(0, tab("p1")).cursor).toBe("closed");
    expect(ws("p2")).toMatchObject({ status: "connected", connId: "c2" });
    expect(rowsAt(0, tab("p2")).cursor).toBe("open");
  });

  it("selecting a profile loads its workspace, remembers it, and never connects", async () => {
    await runner.selectProfile("p3");
    expect(store.getState().selected).toBe("p3");
    expect(api.loadWorkspace).toHaveBeenCalledWith("p3");
    expect(api.selectProfile).toHaveBeenCalledWith("p3");
    expect(ws("p3")).toMatchObject({ status: "disconnected", connId: null });
    expect(api.connect).not.toHaveBeenCalled();
  });

  it("connecting keeps the selection and sets the connection", async () => {
    const opened = deferred<{ "conn-id": string; engine: "postgres"; label: string; "profile-id": string }>();
    api.connect.mockReturnValue(opened.promise);
    const connecting = runner.connectProfile("p3");
    await vi.waitFor(() => expect(ws("p3")?.status).toBe("connecting"));
    await runner.connectProfile("p3");
    opened.resolve({ "conn-id": "c3", engine: "postgres", label: "P3", "profile-id": "p3" });
    await connecting;
    expect(api.connect).toHaveBeenCalledTimes(1);
    expect(ws("p3")).toMatchObject({ status: "connected", connId: "c3", error: null });
    expect(store.getState().selected).toBe("p1");
  });

  it("a failed connect stays disconnected and says why", async () => {
    api.connect.mockRejectedValue(new Error("password authentication failed"));
    await runner.connectProfile("p3");
    expect(ws("p3")).toMatchObject({
      status: "disconnected",
      connId: null,
      error: "password authentication failed",
    });
  });

  it("connecting a connected profile does nothing", async () => {
    await runner.connectProfile("p1");
    expect(api.connect).not.toHaveBeenCalled();
  });
});

const saved = (over: Partial<SavedWorkspace> = {}): SavedWorkspace => ({
  tabs: [],
  "active-tab": null,
  "next-tab-number": 1,
  closed: [],
  ...over,
});
const savedTab = (id: string, body: string, over: Partial<SavedTab> = {}): SavedTab => ({
  id,
  title: `T ${id}`,
  body,
  pinned: false,
  "sel-from": 0,
  "sel-to": 0,
  ...over,
});
const closedTab = (id: string, at: number): ClosedTab => ({ id, title: `T ${id}`, body: `select ${id}`, "closed-at": at });

describe("loading a workspace", () => {
  it("restores the saved tabs, seeded, with the active one and the closed list", async () => {
    api.loadWorkspace.mockResolvedValue(
      saved({
        tabs: [savedTab("a", "select 1", { pinned: true, "sel-from": 2, "sel-to": 4 }), savedTab("b", "select 2")],
        "active-tab": "b",
        "next-tab-number": 5,
        closed: [closedTab("z", 2)],
      }),
    );
    const w = await runner.ensureWorkspace("p3");
    expect(w.tabs.map((t) => [t.id, t.title, t.pinned])).toEqual([
      ["a", "T a", true],
      ["b", "T b", false],
    ]);
    expect(w).toMatchObject({ activeTab: "b", nextTabNumber: 5, loadError: null, status: "disconnected" });
    expect(w.closed.map((c) => c.id)).toEqual(["z"]);
    expect(editor.seeds.a).toEqual({ text: "select 1", from: 2, to: 4 });
    expect(ws("p3")).toBe(w);
  });

  it("loads once however many ask, and falls back to the first tab", async () => {
    const held = deferred<SavedWorkspace>();
    api.loadWorkspace.mockReturnValue(held.promise);
    const one = runner.ensureWorkspace("p3");
    const two = runner.ensureWorkspace("p3");
    held.resolve(saved({ tabs: [savedTab("a", "x")], "active-tab": "gone", "next-tab-number": 2 }));
    expect(await one).toBe(await two);
    expect(api.loadWorkspace).toHaveBeenCalledTimes(1);
    expect(ws("p3").activeTab).toBe("a");
  });

  it("nothing saved gives one fresh tab, numbered on", async () => {
    api.loadWorkspace.mockResolvedValueOnce(saved()).mockResolvedValueOnce(saved({ "next-tab-number": 4 }));
    const fresh = await runner.ensureWorkspace("p3");
    expect(fresh.tabs.map((t) => t.title)).toEqual(["Query 1"]);
    expect(fresh.nextTabNumber).toBe(2);
    const later = await runner.ensureWorkspace("p4");
    expect(later.tabs.map((t) => t.title)).toEqual(["Query 4"]);
    expect(later.nextTabNumber).toBe(5);
  });

  it("a new DuckDB scratch profile's first tab shows how to query a file", async () => {
    const duck = (id: string, path: string) => ({
      id,
      name: id,
      engine: "duckdb" as const,
      host: null,
      port: null,
      database: null,
      user: null,
      "ssl-mode": null,
      path,
      color: "none" as const,
      "run-policy": "never" as const,
      "has-password": false,
    });
    store.setState({ profiles: [duck("mem", ":memory:"), duck("file", "/x.duckdb"), duck("used", ":memory:")] });
    api.loadWorkspace
      .mockResolvedValueOnce(saved())
      .mockResolvedValueOnce(saved())
      .mockResolvedValueOnce(saved({ "next-tab-number": 3 }));
    const mem = await runner.ensureWorkspace("mem");
    expect(editor.seeds[mem.tabs[0].id].text).toBe(runner.DUCKDB_SCRATCH_STARTER);
    expect(runner.DUCKDB_SCRATCH_STARTER).toContain("from '/path/to/data.csv'");
    const file = await runner.ensureWorkspace("file");
    expect(editor.seeds[file.tabs[0].id]).toBeUndefined();
    // Its tabs were all closed once: no starter again.
    const used = await runner.ensureWorkspace("used");
    expect(editor.seeds[used.tabs[0].id]).toBeUndefined();
  });

  it("a failed load is marked, never saved, and can be retried", async () => {
    vi.useFakeTimers();
    try {
      api.loadWorkspace.mockRejectedValueOnce(new Error("disk I/O error"));
      await runner.selectProfile("p3");
      expect(ws("p3").loadError).toBe("disk I/O error");
      runner.newTab();
      await runner.closeTab(ws("p3").tabs[0].id);
      await vi.advanceTimersByTimeAsync(2000);
      expect(api.saveWorkspace).not.toHaveBeenCalled();
      expect(api.closeTab).not.toHaveBeenCalled();
      api.loadWorkspace.mockResolvedValueOnce(saved({ tabs: [savedTab("a", "x")] }));
      await runner.retryLoad("p3");
      expect(ws("p3")).toMatchObject({ loadError: null, activeTab: "a" });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("retrying a failed load", () => {
  it("keeps a connection opened meanwhile", async () => {
    api.loadWorkspace.mockRejectedValueOnce(new Error("disk I/O error"));
    await runner.ensureWorkspace("p3");
    api.connect.mockResolvedValue({ "conn-id": "c3", engine: "postgres", label: "P3", "profile-id": "p3" });
    await runner.connectProfile("p3");
    api.loadWorkspace.mockResolvedValueOnce(saved({ tabs: [savedTab("a", "x")] }));
    await runner.retryLoad("p3");
    expect(ws("p3")).toMatchObject({ loadError: null, status: "connected", connId: "c3", activeTab: "a" });
    expect(api.closeDb).not.toHaveBeenCalled();
  });
});

describe("retrying twice at once", () => {
  it("loads once and keeps the tabs' text", async () => {
    api.loadWorkspace.mockRejectedValueOnce(new Error("disk I/O error"));
    await runner.ensureWorkspace("p3");
    const held = deferred<SavedWorkspace>();
    api.loadWorkspace.mockReturnValueOnce(held.promise);
    const one = runner.retryLoad("p3");
    const two = runner.retryLoad("p3");
    held.resolve(saved({ tabs: [savedTab("a", "select a")] }));
    await Promise.all([one, two]);
    expect(api.loadWorkspace).toHaveBeenCalledTimes(2);
    expect(editor.dropped).not.toContain("a");
    expect(ws("p3").activeTab).toBe("a");
  });
});

describe("the selected profile", () => {
  it("is saved one write at a time, the last click winning", async () => {
    const first = deferred<void>();
    api.selectProfile.mockReturnValueOnce(first.promise);
    void runner.selectProfile("p2");
    await vi.waitFor(() => expect(api.selectProfile).toHaveBeenCalledTimes(1));
    void runner.selectProfile("p3");
    void runner.selectProfile("p1");
    first.resolve();
    await vi.waitFor(() => expect(api.selectProfile).toHaveBeenCalledTimes(2));
    await new Promise((r) => setTimeout(r, 10));
    expect(api.selectProfile.mock.calls.map((c) => c[0])).toEqual(["p2", "p1"]);
  });
});

describe("saving", () => {
  it("each tab change schedules a save of its workspace", async () => {
    vi.useFakeTimers();
    try {
      runner.newTab();
      await vi.advanceTimersByTimeAsync(800);
      expect(api.saveWorkspace).toHaveBeenCalledTimes(1);
      expect(api.saveWorkspace.mock.calls[0][0]).toBe("p1");
      expect(api.saveWorkspace.mock.calls[0][1].tabs).toHaveLength(2);
      runner.selectTab(ws().tabs[0].id);
      await vi.advanceTimersByTimeAsync(800);
      expect(api.saveWorkspace).toHaveBeenCalledTimes(2);
      expect(api.saveWorkspace.mock.calls[1][1]["active-tab"]).toBe(ws().tabs[0].id);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("closing and reopening", () => {
  it("keeps the text typed just before closing, even for a tab never saved", async () => {
    runner.newTab();
    const id = tabId();
    editor.texts[id] = "select typed";
    api.closeTab.mockResolvedValue(closedTab(id, 5));
    await runner.closeTab(id);
    expect(api.closeTab).toHaveBeenCalledWith("p1", { id, title: "Query 2", body: "select typed" });
    expect(ws().closed.map((c) => c.id)).toEqual([id]);
    expect(api.closeSession).toHaveBeenCalledWith("c1", id);
  });

  it("a pending save goes first, and the close waits for it", async () => {
    vi.useFakeTimers();
    try {
      const order: string[] = [];
      api.saveWorkspace.mockImplementation(async () => void order.push("save"));
      api.closeTab.mockImplementation(async () => (order.push("close"), null));
      runner.newTab();
      await runner.closeTab(tabId());
      expect(order).toEqual(["save", "close"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a blank tab is not kept", async () => {
    const id = tabId();
    await runner.closeTab(id);
    expect(ws().closed).toEqual([]);
  });

  it("a failed close puts the tab back with its text, and the queue goes on", async () => {
    runner.newTab();
    runner.newTab();
    const [, id] = ws().tabs.map((t) => t.id);
    editor.texts[id] = "keep me";
    api.closeTab.mockRejectedValueOnce(new Error("disk full"));
    await runner.closeTab(id);
    expect(ws().tabs.map((t) => t.id)[1]).toBe(id);
    expect(editor.seeds[id]).toMatchObject({ text: "keep me" });
    expect(toasts.error).toHaveBeenCalledWith("Could not close the tab: disk full");
    expect(api.closeSession).not.toHaveBeenCalled();
    api.closeTab.mockResolvedValueOnce(closedTab(id, 9));
    await runner.closeTab(id);
    expect(ws().tabs.map((t) => t.id)).not.toContain(id);
    expect(ws().closed.map((c) => c.id)).toEqual([id]);
  });

  it("a failed close of a running tab cancels the run and restores its results", async () => {
    api.run.mockResolvedValueOnce(rowsResult(500, true));
    await runner.runStatements(tabId(), stmts("select 1"));
    const id = tabId();
    const held = deferred<RunResult>();
    api.run.mockReturnValueOnce(held.promise);
    const script = runner.runStatements(id, stmts("select 2; select 3"));
    const running = tab().runningQueryId;
    runner.renameResult(id, running!, "Second");
    api.closeTab.mockRejectedValueOnce(new Error("disk full"));
    await runner.closeTab(id);
    expect(api.cancel).toHaveBeenCalledWith(running);
    expect(ws().tabs.map((t) => t.id)).toEqual([id]);
    // The number the stand-in took is not handed out again.
    expect(ws().nextTabNumber).toBe(3);
    expect(tab().id).toBe(id);
    expect(tab()).toMatchObject({ runningQueryId: null, stopping: false });
    const canceled = { kind: "canceled", sql: "select 2", text: "Query canceled.", title: "Second" };
    expect(tab().results).toMatchObject([canceled]);
    expect(tab().messages).toHaveLength(1);
    // The script's late reply is dropped, and it runs nothing more.
    held.resolve(rowsResult(1, false));
    await script;
    expect(api.run).toHaveBeenCalledTimes(2);
    expect(tab().results).toMatchObject([canceled]);
    expect(tab().runningQueryId).toBeNull();
  });

  it("a failed close during a page load closes that result", async () => {
    api.run.mockResolvedValueOnce(rowsResult(500, true));
    await runner.runStatements(tabId(), stmts("select 1"));
    const id = tabId();
    const resultId = tab().results[0].id;
    const page = deferred<FetchResult>();
    api.fetchPage.mockReturnValueOnce(page.promise);
    const loading = runner.fetchMore(id, resultId);
    api.closeTab.mockRejectedValueOnce(new Error("disk full"));
    await runner.closeTab(id);
    expect(tab().results[0]).toMatchObject({ cursor: "closed", fetching: false, rows: expect.any(Array) });
    expect(api.closeResult).toHaveBeenCalledWith(resultId);
    page.resolve({ rows: rows(500, 501), "has-more": true, closed: false });
    await loading;
    expect(rowsAt(0).rows).toHaveLength(500);
    expect(rowsAt(0).cursor).toBe("closed");
  });

  it("a save before the close has run still lists the tab, with its last text", async () => {
    vi.useFakeTimers();
    try {
      runner.newTab();
      const id = tabId();
      editor.texts[id] = "select latest";
      const closing = deferred<ClosedTab>();
      api.closeTab.mockReturnValue(closing.promise);
      const closed = runner.closeTab(id);
      await vi.advanceTimersByTimeAsync(0);
      // The pending save went first, the tab in it.
      const first = api.saveWorkspace.mock.calls[0][1];
      expect(first.tabs.find((t: { id: string }) => t.id === id)).toMatchObject({ body: "select latest" });
      closing.resolve(closedTab(id, 4));
      await closed;
      await vi.advanceTimersByTimeAsync(800);
      const after = api.saveWorkspace.mock.calls.at(-1)![1];
      expect(after.tabs.map((t: { id: string }) => t.id)).not.toContain(id);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a pinned tab is not closed", async () => {
    const id = tabId();
    updateTab(id, (t) => ({ ...t, pinned: true }));
    await runner.closeTab(id);
    expect(ws().tabs.map((t) => t.id)).toEqual([id]);
    expect(toasts.info).toHaveBeenCalledWith("Unpin the tab to close it.", { id: "unpin-to-close" });
    expect(api.closeTab).not.toHaveBeenCalled();
  });

  it("reopen right after close waits for the close, then reopens that tab", async () => {
    runner.newTab();
    const id = tabId();
    editor.texts[id] = "select 9";
    const closing = deferred<ClosedTab>();
    api.closeTab.mockReturnValue(closing.promise);
    api.reopenTab.mockResolvedValue(savedTab("new-id", "select 9", { title: "Query 2" }));
    const closed = runner.closeTab(id);
    const reopened = runner.reopenTab();
    await Promise.resolve();
    expect(api.reopenTab).not.toHaveBeenCalled();
    closing.resolve(closedTab(id, 7));
    await Promise.all([closed, reopened]);
    expect(api.reopenTab).toHaveBeenCalledWith("p1", id);
    expect(ws().closed).toEqual([]);
    expect(ws().tabs.at(-1)).toMatchObject({ id: "new-id", title: "Query 2", pinned: false });
    expect(ws().activeTab).toBe("new-id");
    expect(editor.seeds["new-id"]).toMatchObject({ text: "select 9" });
  });

  it("reopens a chosen entry; a failure puts it back in the list", async () => {
    updateWorkspace("p1", (w) => ({ ...w, closed: [closedTab("x", 3), closedTab("y", 2)] }));
    api.reopenTab.mockRejectedValueOnce(new Error("gone"));
    await runner.reopenTab("y");
    expect(ws().closed.map((c) => c.id)).toEqual(["x", "y"]);
    expect(toasts.error).toHaveBeenCalledWith("Could not reopen the tab: gone");
    api.reopenTab.mockResolvedValueOnce(savedTab("n", "select y"));
    await runner.reopenTab("y");
    expect(ws().closed.map((c) => c.id)).toEqual(["x"]);
    expect(ws().activeTab).toBe("n");
  });

  it("with nothing closed, reopen does nothing", async () => {
    await runner.reopenTab();
    expect(api.reopenTab).not.toHaveBeenCalled();
  });
});

describe("rename a result", () => {
  // A run of sql whose reply is held; the running result's id.
  function held(sql = "select 1") {
    const reply = deferred<RunResult>();
    api.run.mockReturnValueOnce(reply.promise);
    const running = runner.runStatements(tabId(), stmts(sql));
    return { reply, running, id: tab().results[0].id };
  }

  it("names a result, trimmed", async () => {
    api.run.mockResolvedValueOnce(rowsResult(1, false));
    await runner.runStatements(tabId(), stmts("select 1"));
    runner.renameResult(tabId(), tab().results[0].id, "  Orders  ");
    expect(tab().results[0].title).toBe("Orders");
  });

  it("a blank name gives back the statement", async () => {
    api.run.mockResolvedValueOnce(rowsResult(1, false));
    await runner.runStatements(tabId(), stmts("select 1"));
    const id = tab().results[0].id;
    runner.renameResult(tabId(), id, "Orders");
    runner.renameResult(tabId(), id, "   ");
    expect("title" in tab().results[0]).toBe(false);
  });

  it("does nothing for a result that is gone", () => {
    const before = tab();
    expect(() => runner.renameResult(tabId(), "gone", "Orders")).not.toThrow();
    expect(tab()).toBe(before);
  });

  it("keeps the name given while running when rows come", async () => {
    const { reply, running, id } = held();
    runner.renameResult(tabId(), id, "Orders");
    reply.resolve(rowsResult(1, false));
    await running;
    expect(rowsAt(0)).toMatchObject({ id, title: "Orders" });
  });

  it("keeps the name when an update count comes", async () => {
    const { reply, running, id } = held("update t set x = 1");
    runner.renameResult(tabId(), id, "Fix");
    reply.resolve(update(2));
    await running;
    expect(tab().results[0]).toMatchObject({ kind: "update", title: "Fix" });
  });

  it("keeps the name on an error and on a cancel", async () => {
    let h = held();
    runner.renameResult(tabId(), h.id, "Bad");
    h.reply.reject(new Error("no such table"));
    await h.running;
    expect(tab().results[0]).toMatchObject({ kind: "error", title: "Bad" });
    h = held();
    runner.renameResult(tabId(), h.id, "Stopped");
    h.reply.reject(new Error("Query canceled."));
    await h.running;
    expect(tab().results[0]).toMatchObject({ kind: "canceled", title: "Stopped" });
  });

  it("keeps the name across a pin and, kept, across the next run", async () => {
    api.run.mockResolvedValueOnce(rowsResult(1, false));
    await runner.runStatements(tabId(), stmts("select 1"));
    const id = tab().results[0].id;
    runner.renameResult(tabId(), id, "Kept");
    runner.pin(tabId(), id);
    api.run.mockResolvedValueOnce(rowsResult(1, false));
    await runner.runStatements(tabId(), stmts("select 2"));
    expect(tab().results.map((r) => r.title)).toEqual(["Kept", undefined]);
  });
});

describe("rename and pin", () => {
  it("renames a tab; a blank name keeps the old one", () => {
    const id = tabId();
    runner.renameTab(id, "  Orders  ");
    expect(tab().title).toBe("Orders");
    runner.renameTab(id, "   ");
    expect(tab().title).toBe("Orders");
  });

  it("pinned tabs come first, in the order they were pinned", () => {
    runner.newTab();
    runner.newTab();
    runner.newTab();
    const [a, b, c, d] = ws().tabs.map((t) => t.id);
    runner.togglePin(c);
    runner.togglePin(a);
    expect(ws().tabs.map((t) => t.id)).toEqual([c, a, b, d]);
    expect(ws().tabs.map((t) => t.pinned)).toEqual([true, true, false, false]);
    // Unpinned, it goes first among the unpinned.
    runner.togglePin(c);
    expect(ws().tabs.map((t) => t.id)).toEqual([a, c, b, d]);
    expect(ws().tabs.map((t) => t.pinned)).toEqual([true, false, false, false]);
    // Unpinning takes the hint to unpin away.
    runner.togglePin(a);
    expect(toasts.dismiss).toHaveBeenCalledWith("unpin-to-close");
    runner.togglePin(a);
    // A new tab goes last, after the pinned ones.
    runner.newTab();
    expect(ws().tabs[4].pinned).toBe(false);
  });

  it("rename and pin schedule a save", async () => {
    vi.useFakeTimers();
    try {
      runner.renameTab(tabId(), "Orders");
      runner.togglePin(tabId());
      await vi.advanceTimersByTimeAsync(800);
      expect(api.saveWorkspace).toHaveBeenCalledTimes(1);
      expect(api.saveWorkspace.mock.calls[0][1].tabs[0]).toMatchObject({ title: "Orders", pinned: true });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("cached structure", () => {
  const cached = (connId: string) => queryClient.getQueryData(metaKeys.schemas(connId));
  const fill = (connId: string) => queryClient.setQueryData(metaKeys.schemas(connId), [{ name: "main", default: true }]);

  it("goes when the profile disconnects, and only its own", async () => {
    fill("c1");
    fill("c2");
    await runner.disconnectProfile("p1");
    expect(cached("c1")).toBeUndefined();
    expect(cached("c2")).toBeDefined();
    queryClient.clear();
  });

  it("goes when closing the database fails too", async () => {
    fill("c1");
    api.closeDb.mockRejectedValue(new Error("gone"));
    await runner.disconnectProfile("p1");
    expect(cached("c1")).toBeUndefined();
    expect(ws().error).toBe("gone");
  });

  it("stays after DDL: refresh is manual", async () => {
    fill("c1");
    const invalidate = vi.spyOn(queryClient, "invalidateQueries");
    api.run.mockResolvedValue(update(0));
    await runner.runStatements(tabId(), stmts("create table t (x int)"));
    expect(invalidate).not.toHaveBeenCalled();
    expect(queryClient.getQueryState(metaKeys.schemas("c1"))?.isInvalidated).toBe(false);
    invalidate.mockRestore();
    queryClient.clear();
  });

  it("keeps the tree's open nodes per workspace, across a disconnect", async () => {
    runner.setTreeExpanded("p1", ["a", "b"]);
    expect(ws().treeExpanded).toEqual(["a", "b"]);
    expect(ws("p2").treeExpanded).toBeNull();
    await runner.disconnectProfile("p1");
    expect(ws().treeExpanded).toEqual(["a", "b"]);
  });
});

describe("cancelConnect", () => {
  type Opened = { "conn-id": string; engine: string; label: string };
  const opened = (id: string): Opened => ({ "conn-id": id, engine: "postgres", label: "P1" });

  async function startConnect() {
    await runner.disconnectProfile("p1");
    const opening = deferred<Opened>();
    api.connect.mockReturnValueOnce(opening.promise);
    const connecting = runner.connectProfile("p1");
    await vi.waitFor(() => expect(ws().status).toBe("connecting"));
    const attemptId = api.connect.mock.calls.at(-1)![1] as string;
    return { opening, connecting, attemptId };
  }

  it("is not connected at once, and cancels the attempt the connect was given", async () => {
    const { attemptId, opening, connecting } = await startConnect();
    expect(attemptId).toEqual(expect.any(String));
    runner.cancelConnect("p1");
    expect(ws().status).toBe("disconnected");
    expect(ws().error).toBeNull();
    expect(api.cancelConnect).toHaveBeenCalledWith(attemptId);
    opening.reject(new Error("Connecting canceled."));
    await connecting;
  });

  it("closes a connection that lands after the cancel", async () => {
    const { opening, connecting } = await startConnect();
    runner.cancelConnect("p1");
    opening.resolve(opened("late"));
    await connecting;
    expect(api.closeDb).toHaveBeenCalledWith("late");
    expect(ws().status).toBe("disconnected");
    expect(ws().connId).toBeNull();
  });

  it("shows no error for a connect that fails after the cancel", async () => {
    const { opening, connecting } = await startConnect();
    runner.cancelConnect("p1");
    opening.reject(new Error("Connecting canceled."));
    await connecting;
    expect(ws().status).toBe("disconnected");
    expect(ws().error).toBeNull();
  });

  it("a connect after a cancel is a new attempt, and only it counts", async () => {
    const first = await startConnect();
    runner.cancelConnect("p1");
    const second = deferred<Opened>();
    api.connect.mockReturnValueOnce(second.promise);
    const connecting = runner.connectProfile("p1");
    await vi.waitFor(() => expect(ws().status).toBe("connecting"));
    const secondId = api.connect.mock.calls.at(-1)![1];
    expect(secondId).not.toBe(first.attemptId);
    first.opening.resolve(opened("old"));
    await first.connecting;
    expect(api.closeDb).toHaveBeenCalledWith("old");
    expect(ws().status).toBe("connecting");
    second.resolve(opened("new"));
    await connecting;
    expect(ws().status).toBe("connected");
    expect(ws().connId).toBe("new");
  });

  it("does nothing unless the profile is connecting", () => {
    runner.cancelConnect("p1");
    expect(ws().status).toBe("connected");
    expect(api.cancelConnect).not.toHaveBeenCalled();
  });
});

describe("sortResult", () => {
  // Rows [id, name]: ids 3, 1, 2, so a sort shows.
  async function threeRows(hasMore = false) {
    api.run.mockResolvedValue({
      columns: [
        { name: "id", type: "INT4" },
        { name: "name", type: "TEXT" },
      ],
      rows: [
        [3, "c"],
        [1, "a"],
        [2, "b"],
      ],
      "has-more": hasMore,
      "update-count": null,
      "elapsed-ms": 1,
    });
    await runner.runStatements(tabId(), stmts("select * from t"));
    return tab().results[0].id;
  }
  const ids = () => rowsAt(0).rows.map((r) => r[0]);

  it("cycles ascending, descending and the order the rows came in", async () => {
    const id = await threeRows();
    await runner.sortResult(tabId(), id, 0);
    expect(ids()).toEqual([1, 2, 3]);
    expect(rowsAt(0).sort).toEqual({ column: 0, dir: "asc" });
    await runner.sortResult(tabId(), id, 0);
    expect(ids()).toEqual([3, 2, 1]);
    await runner.sortResult(tabId(), id, 0);
    expect(ids()).toEqual([3, 1, 2]);
    expect(rowsAt(0).sort).toBeNull();
    expect(rowsAt(0).unsorted).toBeNull();
  });

  it("keeps the selected row selected", async () => {
    const id = await threeRows();
    runner.selectRow(tabId(), id, 0); // id 3
    await runner.sortResult(tabId(), id, 0);
    expect(rowsAt(0).selectedRow).toBe(2);
    await runner.sortResult(tabId(), id, 0);
    expect(rowsAt(0).selectedRow).toBe(0);
    await runner.sortResult(tabId(), id, 0);
    expect(rowsAt(0).selectedRow).toBe(0);
  });

  it("clears the find bar's current match", async () => {
    const id = await threeRows();
    runner.openFind(tabId(), id);
    runner.setFind(tabId(), id, { search: "a" });
    runner.setFind(tabId(), id, { current: { row: 1, col: 1 } });
    await runner.sortResult(tabId(), id, 1);
    expect(rowsAt(0).find).toMatchObject({ open: true, search: "a", current: null });
  });

  it("loads the rest of an open result first, under the tab's lock", async () => {
    api.run.mockResolvedValue(rowsResult(500, true));
    await runner.runStatements(tabId(), stmts("select * from t"));
    const id = tab().results[0].id;
    const p = deferred<FetchResult>();
    api.fetchPage.mockReturnValueOnce(p.promise);
    const sorting = runner.sortResult(tabId(), id, 0);
    expect(tab().exporting).toEqual({ action: "sort", rows: null, total: 0 });
    p.resolve(page(200, false));
    await sorting;
    expect(tab().exporting).toBeNull();
    expect(rowsAt(0).cursor).toBe("done");
    expect(rowsAt(0).rows).toHaveLength(700);
    expect(rowsAt(0).rows[0][0]).toBe(1);
    await runner.sortResult(tabId(), id, 0);
    expect(rowsAt(0).rows[0][0]).toBe(1199);
  });

  it("sorts nothing when the load is canceled, and says so", async () => {
    const id = await threeRows(true);
    const p = deferred<FetchResult>();
    api.fetchPage.mockReturnValueOnce(p.promise);
    const sorting = runner.sortResult(tabId(), id, 0);
    runner.cancelExport(tabId());
    p.resolve(page(500, true));
    await sorting;
    expect(rowsAt(0).cursor).toBe("open");
    expect(rowsAt(0).sort).toBeNull();
    expect(toasts.info).toHaveBeenCalledWith("Sort canceled.");
    expect(tab().exporting).toBeNull();
  });

  it("sorts nothing when the rest cannot be loaded, then sorts what it holds", async () => {
    const id = await threeRows(true);
    api.fetchPage.mockRejectedValueOnce(new Error("boom"));
    await runner.sortResult(tabId(), id, 0);
    expect(rowsAt(0).cursor).toBe("closed");
    expect(rowsAt(0).sort).toBeNull();
    expect(toasts.error).toHaveBeenCalledWith("Sort stopped: not all rows could be loaded.");
    await runner.sortResult(tabId(), id, 0);
    expect(ids()).toEqual([1, 2, 3]);
  });

  it("does nothing while the tab exports", async () => {
    const id = await threeRows();
    updateTab(tabId(), (t) => ({ ...t, exporting: { action: "copy", rows: null, total: 0 } }));
    await runner.sortResult(tabId(), id, 0);
    expect(ids()).toEqual([3, 1, 2]);
  });

  it("sorts a capped result as it is", async () => {
    const id = await threeRows();
    updateTab(tabId(), (t) => ({
      ...t,
      results: t.results.map((r) => (r.kind === "rows" ? { ...r, cursor: "capped" } : r)),
    }));
    await runner.sortResult(tabId(), id, 1);
    expect(ids()).toEqual([1, 2, 3]);
    expect(api.fetchPage).not.toHaveBeenCalled();
  });
});

describe("find state", () => {
  async function result() {
    api.run.mockResolvedValue(rowsResult(3, false));
    await runner.runStatements(tabId(), stmts("select * from t"));
    return tab().results[0].id;
  }

  it("opens with an empty query, and again with the old one", async () => {
    const id = await result();
    expect(rowsAt(0).find).toBeNull();
    runner.openFind(tabId(), id);
    expect(rowsAt(0).find).toEqual({
      open: true,
      search: "",
      caseSensitive: false,
      wholeWord: false,
      regexp: false,
      current: null,
    });
    runner.setFind(tabId(), id, { search: "x", regexp: true });
    runner.closeFind(tabId(), id);
    expect(rowsAt(0).find).toMatchObject({ open: false, search: "x", regexp: true });
    runner.openFind(tabId(), id);
    expect(rowsAt(0).find).toMatchObject({ open: true, search: "x", regexp: true });
  });

  it("forgets the current match when the query or a toggle changes", async () => {
    const id = await result();
    runner.openFind(tabId(), id);
    runner.setFind(tabId(), id, { current: { row: 1, col: 0 } });
    expect(rowsAt(0).find?.current).toEqual({ row: 1, col: 0 });
    runner.setFind(tabId(), id, { caseSensitive: true });
    expect(rowsAt(0).find?.current).toBeNull();
    runner.setFind(tabId(), id, { current: { row: 2, col: 0 } });
    runner.setFind(tabId(), id, { search: "2" });
    expect(rowsAt(0).find?.current).toBeNull();
  });

  it("leaves a result that is gone alone", async () => {
    await result();
    runner.openFind(tabId(), "nope");
    runner.setFind(tabId(), "nope", { search: "x" });
    runner.closeFind(tabId(), "nope");
    expect(rowsAt(0).find).toBeNull();
  });
});

describe("moveResult", () => {
  async function three() {
    api.run.mockResolvedValue(rowsResult(1, false));
    await runner.runStatements(tabId(), stmts("select 1; select 2; select 3"));
    return tab().results.map((r) => r.id);
  }

  it("moves a result to an index, and leaves the shown one alone", async () => {
    const [a, b, c] = await three();
    runner.selectResult(tabId(), b);
    runner.moveResult(tabId(), c, 0);
    expect(tab().results.map((r) => r.id)).toEqual([c, a, b]);
    expect(tab().active).toBe(b);
  });

  it("clamps an index past the end", async () => {
    const [a, b, c] = await three();
    runner.moveResult(tabId(), a, 99);
    expect(tab().results.map((r) => r.id)).toEqual([b, c, a]);
  });

  it("changes nothing for the same index or a result that is gone", async () => {
    const [, b] = await three();
    const before = tab();
    runner.moveResult(tabId(), b, 1);
    runner.moveResult(tabId(), "gone", 0);
    expect(tab()).toBe(before);
  });

  it("keeps the new order of kept results across a run", async () => {
    const [a, b, c] = await three();
    for (const id of [a, b, c]) runner.pin(tabId(), id);
    runner.moveResult(tabId(), c, 0);
    await runner.runStatements(tabId(), stmts("select 4"));
    const ids = tab().results.map((r) => r.id);
    expect(ids.slice(0, 3)).toEqual([c, a, b]);
    expect(ids).toHaveLength(4);
  });
});

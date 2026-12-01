/** Checks owner-only permanent deletion, file cleanup, and failures without touching live records. */
import test from "node:test";
import assert from "node:assert/strict";
import { setup } from "./helpers.mjs";
const owner = { userId: "purge-owner", email: "owner@purge.example", displayName: "Owner" };
const other = { userId: "purge-other", email: "other@purge.example", displayName: "Other" };
const member = { userId: "purge-member", email: "member@purge.example", displayName: "Member" };
const draft = {
  client: "Sample client",
  email: "client@purge.example",
  phone: "+19155550100",
  dueDate: "2027-01-10",
  notes: "Private note",
  items: [{ description: "Work", quantity: 1, unitPrice: 20 }],
};
async function prepare() {
  const h = setup({ databaseFiles: true });
  const register = async (user) =>
    (
      await (
        await h.call(user, "/auth/register", {
          method: "POST",
          body: { name: user.displayName, businessName: user.displayName + " business" },
        })
      ).json()
    ).businessId;
  const business = await register(owner),
    second = await register(other);
  const create = async (user = owner, b = business) =>
    await (await h.call(user, "/invoices", { business: b, method: "POST", body: draft })).json();
  const invoice = await create();
  const post = (id, action, body = {}, user = owner, b = business) =>
    h.call(user, `/invoices/${id}/${action}`, { business: b, method: "POST", body });
  const attach = async (id, user = owner, b = business) => {
    const form = new FormData();
    form.append("file", new Blob(["a".repeat(150000)]), "sample.txt");
    const r = await post(id, "attachments", form, user, b);
    assert.equal(r.status, 201);
  };
  const count = (table) => h.sqlite.prepare(`SELECT count(*) AS n FROM ${table}`).get().n;
  return { ...h, business, second, invoice, create, post, attach, count };
}
test("permanent deletion requires Trash, confirmation and membership, and business access", async () => {
  const h = await prepare();
  try {
    const { invoice: i, post } = h;
    assert.equal((await post(i.id, "purge", { confirmed: true })).status, 404);
    assert.equal((await post(i.id, "delete")).status, 200);
    assert.equal((await post(i.id, "purge", { confirmed: false })).status, 400);
    h.sqlite
      .prepare("INSERT INTO memberships(id,business,user_id,role) VALUES(?,?,?,?)")
      .run("member", h.business, member.userId, "MEMBER");
    assert.equal((await post(i.id, "purge", { confirmed: false }, member)).status, 400);
    assert.equal((await post(i.id, "purge", { confirmed: true }, other, h.second)).status, 404);
    assert.equal(h.count("invoices"), 1);
    assert.equal((await post(i.id, "restore")).status, 200);
    assert.equal((await post(i.id, "purge", { confirmed: true })).status, 404);
    await post(i.id, "delete");
    assert.equal((await post(i.id, "purge", { confirmed: true }, member)).status, 200);
    assert.equal(h.count("invoices"), 0);
  } finally {
    h.sqlite.close();
  }
});
test("permanent deletion removes only this invoice, its attachment chunks, and notification history", async () => {
  const h = await prepare();
  try {
    const i = h.invoice,
      j = await h.create(other, h.second);
    await h.attach(i.id);
    await h.attach(j.id, other, h.second);
    h.sqlite
      .prepare(
        "INSERT INTO notifications(id,owner,invoice,recipient,status,payload,created_at) VALUES(?,?,?,?,?,?,?)",
      )
      .run(
        "notice",
        h.business,
        i.id,
        owner.email,
        "PENDING_SETUP",
        "{}",
        new Date().toISOString(),
      );
    assert.equal(h.count("file_chunks"), 4);
    await h.post(i.id, "delete");
    const r = await h.post(i.id, "purge", { confirmed: true });
    assert.equal(r.status, 200);
    assert.equal(h.count("invoices"), 1);
    assert.equal(h.count("clients"), 2);
    assert.equal(h.count("attachments"), 1);
    assert.equal(h.count("file_objects"), 1);
    assert.equal(h.count("file_chunks"), 2);
    assert.equal(h.count("notifications"), 0);
    assert.equal((await h.post(i.id, "restore")).status, 404);
    assert.equal((await h.post(i.id, "purge", { confirmed: true })).status, 404);
    const listing = await (
      await h.call(other, `/invoices/${j.id}/attachments`, { business: h.second })
    ).json();
    const download = await h.call(
      other,
      `/invoices/${j.id}/attachments/${listing[0].id}/download`,
      { business: h.second },
    );
    assert.equal((await download.text()).length, 150000);
  } finally {
    h.sqlite.close();
  }
});
test("a file cleanup database failure rolls back the invoice and all attachments", async () => {
  const h = await prepare();
  try {
    await h.attach(h.invoice.id);
    await h.post(h.invoice.id, "delete");
    h.sqlite.exec(
      "CREATE TRIGGER block_cleanup BEFORE DELETE ON file_objects BEGIN SELECT RAISE(ABORT,'test cleanup failure'); END;",
    );
    assert.equal((await h.post(h.invoice.id, "purge", { confirmed: true })).status, 500);
    assert.equal(h.count("invoices"), 1);
    assert.equal(h.count("attachments"), 1);
    assert.equal(h.count("file_objects"), 1);
    assert.equal(h.count("file_chunks"), 2);
    h.sqlite.exec("DROP TRIGGER block_cleanup");
    assert.equal((await h.post(h.invoice.id, "restore")).status, 200);
  } finally {
    h.sqlite.close();
  }
});
test("a restore racing with purge keeps the invoice and its files", async () => {
  const h = await prepare();
  try {
    await h.attach(h.invoice.id);
    await h.post(h.invoice.id, "delete");
    const batch = h.db.batch.bind(h.db);
    let first = true;
    h.db.batch = async (statements) => {
      if (first) {
        first = false;
        h.sqlite
          .prepare("UPDATE invoices SET deleted=0,version=version+1 WHERE id=?")
          .run(h.invoice.id);
      }
      return batch(statements);
    };
    assert.equal((await h.post(h.invoice.id, "purge", { confirmed: true })).status, 409);
    assert.equal(h.count("invoices"), 1);
    assert.equal(h.count("attachments"), 1);
    assert.equal(h.count("file_chunks"), 2);
  } finally {
    h.sqlite.close();
  }
});
test("unsupported attachment storage leaves the invoice and files untouched", async () => {
  const h = setup();
  try {
    const business = (
      await (
        await h.call(owner, "/auth/register", {
          method: "POST",
          body: { name: "Owner", businessName: "Object storage" },
        })
      ).json()
    ).businessId;
    const invoice = await (
      await h.call(owner, "/invoices", { business, method: "POST", body: draft })
    ).json();
    const form = new FormData();
    form.append("file", new Blob(["keep me"]), "keep.txt");
    assert.equal(
      (
        await h.call(owner, `/invoices/${invoice.id}/attachments`, {
          business,
          method: "POST",
          body: form,
        })
      ).status,
      201,
    );
    await h.call(owner, `/invoices/${invoice.id}/delete`, { business, method: "POST", body: {} });
    assert.equal(
      (
        await h.call(owner, `/invoices/${invoice.id}/purge`, {
          business,
          method: "POST",
          body: { confirmed: true },
        })
      ).status,
      409,
    );
    const listing = await (await h.call(owner, `/invoices/trash`, { business })).json();
    assert.equal(listing.length, 1);
    assert.equal(listing[0].attachmentCount, 1);
  } finally {
    h.sqlite.close();
  }
});
test("an upload already in progress cannot recreate attachment records after purge", async () => {
  const h = await prepare();
  const original = h.db.prepare.bind(h.db);
  try {
    let intercepted = false;
    h.db.prepare = (sql) => {
      const stmt = original(sql);
      if (!sql.startsWith("INSERT INTO attachments")) return stmt;
      return {
        bind(...args) {
          const bound = stmt.bind(...args);
          const run = bound.run.bind(bound);
          bound.run = async () => {
            if (!intercepted) {
              intercepted = true;
              await h.post(h.invoice.id, "delete");
              assert.equal((await h.post(h.invoice.id, "purge", { confirmed: true })).status, 200);
            }
            return run();
          };
          return bound;
        },
      };
    };
    const form = new FormData();
    form.append("file", new Blob(["late file"]), "late.txt");
    const response = await h.post(h.invoice.id, "attachments", form);
    assert.equal(response.status, 409);
    assert.equal(h.count("invoices"), 0);
    assert.equal(h.count("attachments"), 0);
    assert.equal(h.count("file_objects"), 0);
    assert.equal(h.count("file_chunks"), 0);
  } finally {
    h.sqlite.close();
  }
});

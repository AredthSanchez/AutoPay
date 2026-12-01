/** Checks confirmed team-member client removal without erasing invoice history. */
import test from "node:test";
import assert from "node:assert/strict";
import { setup } from "./helpers.mjs";
const owner = { userId: "client-owner", email: "owner@example.com", displayName: "Owner" };
const member = { userId: "client-member", email: "member@example.com", displayName: "Member" };
const other = { userId: "client-other", email: "other@example.com", displayName: "Other" };
const profile = {
  name: "Sample Client",
  email: "client@example.com",
  phone: "+19155550100",
  address: "Example address",
  contactName: "Contact",
  website: "",
  notes: "Client note",
};
const draft = {
  client: profile.name,
  email: profile.email,
  phone: profile.phone,
  dueDate: "2027-01-10",
  notes: "Invoice note",
  items: [{ description: "Work", quantity: 1, unitPrice: 25 }],
};
async function prepare() {
  const h = setup({ databaseFiles: true });
  const register = async (user) =>
    (
      await (
        await h.call(user, "/auth/register", {
          method: "POST",
          body: { name: user.displayName, businessName: user.displayName },
        })
      ).json()
    ).businessId;
  const business = await register(owner),
    second = await register(other);
  h.sqlite
    .prepare("INSERT INTO memberships(id,business,user_id,role) VALUES(?,?,?,?)")
    .run("member", business, member.userId, "MEMBER");
  const create = async (user = owner, b = business) =>
    await (await h.call(user, "/clients", { business: b, method: "POST", body: profile })).json();
  const client = await create();
  const remove = (id = client.id, user = member, b = business, body = { confirmed: true }) =>
    h.call(user, `/clients/${encodeURIComponent(id)}/delete`, {
      business: b,
      method: "POST",
      body,
    });
  const list = async (b = business, user = owner) =>
    (await h.call(user, "/clients", { business: b })).json();
  return { ...h, business, second, client, create, remove, list };
}
test("any member can delete a confirmed client only within their business", async () => {
  const h = await prepare();
  try {
    const secondClient = await h.create(other, h.second);
    assert.equal(
      (await h.remove(h.client.id, member, h.business, { confirmed: false })).status,
      400,
    );
    assert.equal((await h.remove(h.client.id, other, h.second)).status, 404);
    assert.equal((await h.remove(h.client.id, other, h.business)).status, 403);
    h.sqlite
      .prepare("UPDATE clients SET bank_cipher=?,bank_last4=? WHERE id=?")
      .run("protected details", "1234", h.client.id);
    assert.equal((await h.remove()).status, 200);
    assert.deepEqual(await h.list(), []);
    assert.equal(h.sqlite.prepare("SELECT * FROM clients WHERE id=?").get(h.client.id), undefined);
    assert.equal((await h.remove()).status, 404);
    assert.equal((await h.list(h.second, other))[0].id, secondClient.id);
  } finally {
    h.sqlite.close();
  }
});
test("client removal preserves invoice notes and files without recreating the client", async () => {
  const h = await prepare();
  try {
    const invoice = await (
      await h.call(owner, "/invoices", { business: h.business, method: "POST", body: draft })
    ).json();
    const form = new FormData();
    form.append("file", new Blob(["invoice document"]), "document.txt");
    assert.equal(
      (
        await h.call(owner, `/invoices/${invoice.id}/attachments`, {
          business: h.business,
          method: "POST",
          body: form,
        })
      ).status,
      201,
    );
    assert.equal((await h.remove()).status, 200);
    assert.deepEqual(await h.list(), []);
    const saved = await (
      await h.call(member, `/invoices/${invoice.id}`, { business: h.business })
    ).json();
    assert.equal(saved.notes, draft.notes);
    assert.equal(saved.client, profile.name);
    const files = await (
      await h.call(member, `/invoices/${invoice.id}/attachments`, { business: h.business })
    ).json();
    const download = await h.call(
      member,
      `/invoices/${invoice.id}/attachments/${files[0].id}/download`,
      { business: h.business },
    );
    assert.equal(await download.text(), "invoice document");
    assert.equal(
      (await h.call(member, "/invoices", { business: h.business, method: "POST", body: draft }))
        .status,
      201,
    );
    assert.deepEqual(await h.list(), []);
    const recreated = await h.create();
    assert.notEqual(recreated.id, h.client.id);
    assert.equal((await h.list()).length, 1);
    assert.equal(
      h.sqlite.prepare("SELECT count(*) AS n FROM deleted_clients WHERE business=?").get(h.business)
        .n,
      0,
    );
  } finally {
    h.sqlite.close();
  }
});
test("clients derived from legacy invoices can also be deleted", async () => {
  const h = await prepare();
  try {
    await h.call(owner, "/invoices", { business: h.business, method: "POST", body: draft });
    h.sqlite.prepare("DELETE FROM clients WHERE owner=?").run(h.business);
    const inferred = (await h.list())[0];
    assert.equal(inferred.id, profile.email);
    assert.equal((await h.remove(inferred.id)).status, 200);
    assert.deepEqual(await h.list(), []);
    assert.equal(
      h.sqlite.prepare("SELECT count(*) AS n FROM invoices WHERE owner=?").get(h.business).n,
      1,
    );
  } finally {
    h.sqlite.close();
  }
});
test("failed client cleanup rolls back the deletion marker and retains the profile", async () => {
  const h = await prepare();
  try {
    h.sqlite.exec(
      "CREATE TRIGGER block_client_delete BEFORE DELETE ON clients BEGIN SELECT RAISE(ABORT,'test delete failure'); END;",
    );
    assert.equal((await h.remove()).status, 500);
    assert.equal((await h.list()).length, 1);
    assert.equal(h.sqlite.prepare("SELECT count(*) AS n FROM deleted_clients").get().n, 0);
  } finally {
    h.sqlite.close();
  }
});

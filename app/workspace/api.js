/**
 * Sends requests from the screens to the server to load and save invoices, clients, and business
 * settings. Includes the selected business and the current login token with each request.
 * Also handles file uploads and downloads, and turns server errors into messages the screens can
 * display.
 */
export const backend = true;
let currentBusiness = "";
let accessTokenProvider = async () => null;
export const setAccessTokenProvider = (provider) => {
  accessTokenProvider = provider;
};
// Ask for the current login token before sending a request, so an automatically
// renewed login keeps working.
export async function authorizedHeaders(headers = {}) {
  const token = await accessTokenProvider();
  return { ...headers, ...(token ? { Authorization: "Bearer " + token } : {}) };
}
export const setBusiness = (id) => {
  currentBusiness = id;
};
export async function request(path, body) {
  const response = await fetch("/api" + path, {
    credentials: "same-origin",
    cache: "no-store",
    method: body === undefined ? "GET" : "POST",
    headers: await authorizedHeaders({
      "X-AutoPay-Business": currentBusiness,
      ...(body === undefined
        ? {}
        : { "Content-Type": "application/json", "X-AutoPay-Request": "1" }),
    }),
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!response.ok) {
    const data = await response.json().catch(() => ({}));
    const error = Error(data.error || "Unable to complete this request.");
    error.status = response.status;
    throw error;
  }
  return response.json();
}
export const api = {
  list: () => request("/invoices"),
  trash: () => request("/invoices/trash"),
  clients: () => request("/clients"),
  session: () => request("/session"),
  createClient: (d) => request("/clients", d),
  create: (d) => request("/invoices", d),
  notes: (id, notes) => request(`/invoices/${id}/notes`, { notes }),
  update: (id, d) => {
    const { number, status, paymentDate, paymentMethod, checkNumber, ...invoice } = d;
    return request(`/invoices/${id}/edit`, {
      invoice,
      number,
      status,
      paymentDate: paymentDate || null,
      paymentMethod: paymentMethod || null,
      checkNumber: checkNumber || "",
    });
  },
  paymentDetails: (id, paymentMethod, checkNumber) =>
    request(`/invoices/${id}/payment-details`, { paymentMethod, checkNumber }),
  action: (id, action, outcome) =>
    request(`/invoices/${id}/${action}`, { outcome, authorized: action === "call" }),
  delete: (id) => request(`/invoices/${id}/delete`, {}),
  purge: (id) => request(`/invoices/${id}/purge`, { confirmed: true }),
  restore: (id) => request(`/invoices/${id}/restore`, {}),
  attachments: (id) => request(`/invoices/${id}/attachments`),
  // The browser labels the parts of this file upload itself. Setting that label here would
  // leave out information needed to read the file.
  async attach(id, file) {
    const data = new FormData();
    data.append("file", file);
    const r = await fetch(`/api/invoices/${id}/attachments`, {
      method: "POST",
      credentials: "same-origin",
      headers: await authorizedHeaders({
        "X-AutoPay-Request": "1",
        "X-AutoPay-Business": currentBusiness,
      }),
      body: data,
    });
    if (!r.ok) {
      const d = await r.json().catch(() => ({}));
      throw Error(d.error || "Upload failed.");
    }
    return r.json();
  },
  // Request the file with login token first. A normal download link cannot add that proof, so
  // it would fail the server's access check.
  async download(id, file) {
    const r = await fetch(`/api/invoices/${id}/attachments/${file.id}/download`, {
      credentials: "same-origin",
      headers: await authorizedHeaders({ "X-AutoPay-Business": currentBusiness }),
    });
    if (!r.ok) throw Error("Attachment unavailable.");
    return r.blob();
  },
  removeAttachment: (id, fid) => request(`/invoices/${id}/attachments/${fid}/remove`, {}),
  reset: () => {
    throw Error("Business records cannot be reset as sample data.");
  },
};
api.deleteClient = (id) =>
  request("/clients/" + encodeURIComponent(id) + "/delete", { confirmed: true });
api.updateClient = (id, d) => request("/clients/" + id, d);
api.bank = (id) => request("/clients/" + id + "/bank");
api.saveBank = (id, d) => request("/clients/" + id + "/bank", d);

api.flag = (id, flagged) => request(`/invoices/${id}/flag`, { flagged });

api.recordPayment = (id, payment) => request(`/invoices/${id}/record-payment`, payment);

// Storage for notes and alerts.
// SupabaseStore: shared by the whole team (configured in assets/config.js).
// LocalStore:    fallback that keeps data in this browser only.

function supaHeaders(key) {
  const h = { apikey: key, "Content-Type": "application/json" };
  if (key.startsWith("eyJ")) h.Authorization = `Bearer ${key}`; // legacy anon JWT
  return h;
}

export class SupabaseStore {
  constructor(url, key) {
    this.base = url.replace(/\/+$/, "") + "/rest/v1";
    this.headers = supaHeaders(key);
    this.shared = true;
  }
  async req(path, { method = "GET", body, prefer } = {}) {
    const headers = { ...this.headers };
    if (prefer) headers.Prefer = prefer;
    const res = await fetch(this.base + path, { method, headers, body: body ? JSON.stringify(body) : undefined });
    if (!res.ok) {
      let msg = res.statusText;
      try { msg = (await res.json()).message || msg; } catch {}
      throw new Error(`Supabase ${res.status}: ${msg}`);
    }
    return res.status === 204 ? null : res.json();
  }
  listNotes() { return this.req("/notes?select=*&order=created_at.desc&limit=2000"); }
  async addNote(n) { return (await this.req("/notes", { method: "POST", body: n, prefer: "return=representation" }))[0]; }
  deleteNote(id) { return this.req(`/notes?id=eq.${id}`, { method: "DELETE" }); }
  listAlerts() { return this.req("/alerts?select=*&order=created_at.desc&limit=2000"); }
  async addAlert(a) { return (await this.req("/alerts", { method: "POST", body: a, prefer: "return=representation" }))[0]; }
  async updateAlert(id, patch) {
    return (await this.req(`/alerts?id=eq.${id}`, { method: "PATCH", body: patch, prefer: "return=representation" }))[0];
  }
  deleteAlert(id) { return this.req(`/alerts?id=eq.${id}`, { method: "DELETE" }); }
}

export class LocalStore {
  constructor() { this.shared = false; }
  _get(k) { try { return JSON.parse(localStorage.getItem(k)) || []; } catch { return []; } }
  _set(k, v) { localStorage.setItem(k, JSON.stringify(v)); }
  _id() { const n = (+localStorage.getItem("simfund.seq") || 0) + 1; localStorage.setItem("simfund.seq", n); return n; }
  async listNotes() { return this._get("simfund.notes").sort((a, b) => b.created_at.localeCompare(a.created_at)); }
  async addNote(n) {
    const rec = { ...n, id: this._id(), created_at: new Date().toISOString() };
    this._set("simfund.notes", [rec, ...this._get("simfund.notes")]);
    return rec;
  }
  async deleteNote(id) { this._set("simfund.notes", this._get("simfund.notes").filter((n) => n.id !== id)); }
  async listAlerts() { return this._get("simfund.alerts").sort((a, b) => b.created_at.localeCompare(a.created_at)); }
  async addAlert(a) {
    const rec = { notify_email: true, active: true, acknowledged: false, triggered_at: null, triggered_price: null,
      ...a, id: this._id(), created_at: new Date().toISOString() };
    this._set("simfund.alerts", [rec, ...this._get("simfund.alerts")]);
    return rec;
  }
  async updateAlert(id, patch) {
    let out;
    this._set("simfund.alerts", this._get("simfund.alerts").map((a) => (a.id === id ? (out = { ...a, ...patch }) : a)));
    return out;
  }
  async deleteAlert(id) { this._set("simfund.alerts", this._get("simfund.alerts").filter((a) => a.id !== id)); }
}

export function makeStore() {
  const c = window.TRACKER_CONFIG || {};
  if (c.supabaseUrl && c.supabaseKey) return new SupabaseStore(c.supabaseUrl, c.supabaseKey);
  return new LocalStore();
}

// Same rule the GitHub Action uses (scripts/check_alerts.py).
export function alertHit(alert, q) {
  if (!q) return false;
  const th = Number(alert.threshold);
  switch (alert.kind) {
    case "above": return q.price != null && q.price >= th;
    case "below": return q.price != null && q.price <= th;
    case "day_up": return q.change_pct != null && q.change_pct >= th;
    case "day_down": return q.change_pct != null && q.change_pct <= -th;
  }
  return false;
}

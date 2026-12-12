import { useEffect, useState, type FormEvent } from "react";
import { api, ApiError } from "../api";
import FilterBox, { matchesQuery } from "../components/FilterBox";
import NumberInput from "../components/NumberInput";
import { formatDate, money } from "../lib/format";
import { usePageVisible } from "../lib/pageVisibility";
import type { BankerPayment, BankerPaymentDirection } from "../types";

/**
 * Banker module: a plain record of payments received and paid. Nothing here
 * posts to the ledger; the rows are only listed on this page.
 */
export default function BankerPaymentsPage() {
  const [rows, setRows] = useState<BankerPayment[]>([]);
  const [query, setQuery] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const [direction, setDirection] = useState<BankerPaymentDirection>("DONE");
  const [date, setDate] = useState(() => new Date().toISOString().slice(0, 10));
  const [counterparty, setCounterparty] = useState("");
  const [amount, setAmount] = useState(0);
  const [notes, setNotes] = useState("");

  const pageVisible = usePageVisible();

  async function refresh(): Promise<void> {
    try {
      setRows(await api.bankerPayments());
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Failed to load banker payments.");
    }
  }

  useEffect(() => {
    void refresh();
  }, [pageVisible]);

  async function submit(event: FormEvent): Promise<void> {
    event.preventDefault();
    setError(null);
    setNotice(null);
    if (!counterparty.trim()) {
      setError("Enter who the money was received from or paid to.");
      return;
    }
    if (!(amount > 0)) {
      setError("Enter an amount greater than zero.");
      return;
    }
    setBusy(true);
    try {
      await api.createBankerPayment({
        direction,
        date,
        counterparty: counterparty.trim(),
        amount,
        notes: notes.trim() || null,
      });
      setNotice(`Saved ${direction === "DONE" ? "payment done" : "payment received"}.`);
      setCounterparty("");
      setAmount(0);
      setNotes("");
      await refresh();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Failed to save the payment.");
    } finally {
      setBusy(false);
    }
  }

  async function remove(row: BankerPayment): Promise<void> {
    if (
      !window.confirm(
        `Delete the ${row.direction === "DONE" ? "payment to" : "receipt from"} ${row.counterparty} for ${money(row.amount)}?`,
      )
    ) {
      return;
    }
    setError(null);
    setNotice(null);
    try {
      await api.deleteBankerPayment(row.id);
      await refresh();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Failed to delete the payment.");
    }
  }

  const visible = rows.filter((row) =>
    matchesQuery(query, [
      formatDate(row.payment_date),
      row.direction === "DONE" ? "Paid" : "Received",
      row.counterparty,
      row.amount,
      row.notes,
    ]),
  );

  return (
    <>
      <form className="card" onSubmit={submit}>
        <h2 style={{ marginTop: 0 }}>Record a payment</h2>
        <div className="row" style={{ flexWrap: "wrap", alignItems: "flex-end" }}>
          <div>
            <label>Type</label>
            <select
              value={direction}
              onChange={(e) => setDirection(e.target.value as BankerPaymentDirection)}
            >
              <option value="DONE">Payment done</option>
              <option value="RECEIVED">Payment received</option>
            </select>
          </div>
          <div>
            <label>Date</label>
            <input type="date" value={date} onChange={(e) => setDate(e.target.value)} />
          </div>
          <div style={{ flex: 1, minWidth: 180 }}>
            <label>{direction === "DONE" ? "Paid to" : "Received from"}</label>
            <input
              value={counterparty}
              onChange={(e) => setCounterparty(e.target.value)}
              placeholder="Name"
            />
          </div>
          <div>
            <label>Amount</label>
            <NumberInput value={amount} onChange={(e) => setAmount(Number(e.target.value) || 0)} />
          </div>
          <div style={{ flex: 1, minWidth: 180 }}>
            <label>Notes</label>
            <input value={notes} onChange={(e) => setNotes(e.target.value)} placeholder="Optional" />
          </div>
          <button className="primary" type="submit" disabled={busy}>
            Save
          </button>
        </div>
        <p className="sub" style={{ marginBottom: 0 }}>
          These entries are display only — they do not affect accounts, balances or reports.
        </p>
        {error && <div className="error" style={{ marginTop: 12 }}>{error}</div>}
        {notice && (
          <div className="badge" style={{ display: "inline-block", marginTop: 12 }}>
            {notice}
          </div>
        )}
      </form>

      <div className="card">
        <div className="row" style={{ alignItems: "center" }}>
          <h2 style={{ flex: 1, margin: 0 }}>
            Payments <span className="badge">{visible.length} of {rows.length}</span>
          </h2>
          <FilterBox value={query} onChange={setQuery} />
        </div>
        <table>
          <thead>
            <tr>
              <th>Date</th>
              <th>Type</th>
              <th>Received from / Paid to</th>
              <th className="num">Amount</th>
              <th>Notes</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {visible.map((row) => (
              <tr key={row.id}>
                <td>{formatDate(row.payment_date)}</td>
                <td>
                  <span className="badge">{row.direction === "DONE" ? "Paid" : "Received"}</span>
                </td>
                <td>{row.counterparty}</td>
                <td className="num">{money(row.amount)}</td>
                <td>{row.notes ?? "—"}</td>
                <td>
                  <button type="button" onClick={() => void remove(row)}>
                    Delete
                  </button>
                </td>
              </tr>
            ))}
            {visible.length === 0 && !error && (
              <tr>
                <td colSpan={6}>
                  {rows.length === 0 ? "No banker payments yet." : "No banker payments match this filter."}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </>
  );
}

import { useEffect, useState, type CSSProperties, type FormEvent, type ReactNode } from "react";
import { api, ApiError } from "../api";
import NumberInput from "../components/NumberInput";
import SearchableSelect from "../components/SearchableSelect";
import FilterBox, { matchesQuery } from "../components/FilterBox";
import { saveBlob } from "../lib/download";
import { moneySide, sideOf, type Side } from "../lib/format";
import { usePageVisible } from "../lib/pageVisibility";
import type { Account, AccountType, PartyBalance } from "../types";

const ACCOUNT_TYPES: AccountType[] = ["ASSET", "LIABILITY", "EQUITY", "REVENUE", "EXPENSE"];

const TYPE_LABELS: Record<AccountType, string> = {
  ASSET: "Assets",
  LIABILITY: "Liabilities",
  EQUITY: "Equity",
  REVENUE: "Revenue",
  EXPENSE: "Expenses",
};

function byCode(a: Account, b: Account): number {
  return a.account_code.localeCompare(b.account_code, undefined, { numeric: true });
}

interface Draft {
  accountCode: string;
  accountName: string;
  accountType: AccountType;
  parentAccountId: number | null;
  /** Magnitude only — the Dr/Cr choice below decides the stored sign. */
  openingAmount: number;
  openingSide: Side;
  accountSubtype: string;
  isActive: boolean;
}

const EMPTY_DRAFT: Draft = {
  accountCode: "",
  accountName: "",
  accountType: "ASSET",
  parentAccountId: null,
  openingAmount: 0,
  openingSide: "Dr",
  accountSubtype: "",
  isActive: true,
};

function message(err: unknown, fallback: string): string {
  return err instanceof ApiError ? err.message : fallback;
}

/** Normal side of an account type: assets/expenses are debit, the rest credit. */
function normalSide(type: AccountType): Side {
  return type === "ASSET" || type === "EXPENSE" ? "Dr" : "Cr";
}

/**
 * A stored opening balance is in the account's own normal sign (a liability's
 * credit is positive), so the side comes from the account type, not the sign.
 */
function openingSide(account: Account): Side | "" {
  const debitPositive =
    account.account_type === "ASSET" || account.account_type === "EXPENSE"
      ? account.opening_balance
      : -account.opening_balance;
  return sideOf(debitPositive);
}

/** Type band row style shared by the account-type sections and the Parties band. */
const SECTION_STYLE: CSSProperties = {
  background: "var(--accent-soft)",
  fontWeight: 700,
  textTransform: "uppercase",
  letterSpacing: "0.05em",
  fontSize: 12,
  opacity: 0.8,
};

/**
 * One party sub-ledger row. `rails` is how deep the row sits in the tree: the
 * control account's depth + 1 beneath an account, or 0 in the top Parties band.
 */
function partyRow(party: PartyBalance, rails: number): ReactNode {
  return (
    <tr key={`party-${party.partyId}`} className="coa-row coa-l3">
      <td style={{ whiteSpace: "nowrap" }} title={`Party code: ${party.code}`}>
        <span className="coa-code">
          {Array.from({ length: rails }, (_, index) => (
            <span key={index} className="coa-rail" />
          ))}
          {rails > 0 && <span className="coa-elbow">└</span>}
          {party.code}
        </span>
      </td>
      <td>
        {party.name}
        <span className="badge" style={{ marginLeft: 6, opacity: 0.7 }}>
          party
        </span>
      </td>
      <td>{party.partyType}</td>
      <td>—</td>
      <td className="num" title="Closing balance of this party's ledger">
        {party.balance === 0 ? "—" : moneySide(party.balance)}
      </td>
      <td>
        <span className="badge">{party.isActive ? "Active" : "Inactive"}</span>
      </td>
      <td />
    </tr>
  );
}

export default function AccountsPage() {
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [parties, setParties] = useState<PartyBalance[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [showInactive, setShowInactive] = useState(false);
  const [activeType, setActiveType] = useState<"all" | AccountType>("all");
  const [query, setQuery] = useState("");

  const [draft, setDraft] = useState<Draft>(EMPTY_DRAFT);
  const [editing, setEditing] = useState<Account | null>(null);
  const [busy, setBusy] = useState(false);
  const [printing, setPrinting] = useState(false);

  // Starts empty, so the tree opens collapsed to its roots.
  const [expanded, setExpanded] = useState<Set<number>>(new Set());
  const [partiesOpen, setPartiesOpen] = useState(false);
  const [adding, setAdding] = useState(false);
  const [addParent, setAddParent] = useState<Account | null>(null);
  const [addName, setAddName] = useState("");
  const [addType, setAddType] = useState<AccountType>("ASSET");

  async function refresh(): Promise<void> {
    try {
      const [accountList, partyList] = await Promise.all([
        api.accounts(!showInactive),
        api.partyBalances(),
      ]);
      setAccounts(accountList);
      setParties(partyList);
    } catch (err) {
      setError(message(err, "Failed to load accounts."));
    }
  }

  const pageVisible = usePageVisible();

  useEffect(() => {
    void refresh();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [showInactive, pageVisible]);

  function set<K extends keyof Draft>(key: K, value: Draft[K]): void {
    setDraft((current) => ({ ...current, [key]: value }));
  }

  // Escape closes whichever dialog is open.
  useEffect(() => {
    if (!pageVisible || (!editing && !adding)) return;
    function onKey(event: KeyboardEvent) {
      if (event.key === "Escape") (editing ? cancel() : closeAdd());
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [editing, adding, pageVisible]);

  function startEdit(account: Account): void {
    setEditing(account);
    setError(null);
    setNotice(null);
    setDraft({
      accountCode: account.account_code,
      accountName: account.account_name,
      accountType: account.account_type,
      parentAccountId: account.parent_account_id,
      openingAmount: Math.abs(account.opening_balance),
      openingSide: openingSide(account) || normalSide(account.account_type),
      accountSubtype: account.account_subtype ?? "",
      isActive: account.is_active === 1,
    });
  }

  function cancel(): void {
    setEditing(null);
    setDraft(EMPTY_DRAFT);
    setError(null);
    void refresh();
  }

  async function submit(event: FormEvent): Promise<void> {
    event.preventDefault();
    if (!editing) return;
    setError(null);
    setNotice(null);
    if (!draft.accountName.trim()) {
      setError("Account name is required.");
      return;
    }
    setBusy(true);
    try {
      await api.updateAccount(editing.id, {
        accountName: draft.accountName.trim(),
        openingBalance:
          draft.openingSide === normalSide(draft.accountType)
            ? Math.abs(draft.openingAmount)
            : -Math.abs(draft.openingAmount),
        parentAccountId: draft.parentAccountId,
        isActive: draft.isActive,
      });
      setNotice(`Updated ${editing.account_code}.`);
      cancel();
    } catch (err) {
      setError(message(err, "Failed to save the account."));
    } finally {
      setBusy(false);
    }
  }

  // --- add dialog ---------------------------------------------------------
  function openAdd(parent: Account | null): void {
    setAddParent(parent);
    setAddType(parent?.account_type ?? "ASSET");
    setAddName("");
    setAdding(true);
    setError(null);
    setNotice(null);
  }

  function closeAdd(): void {
    setAdding(false);
    setAddParent(null);
    setAddName("");
  }

  async function submitAdd(event: FormEvent): Promise<void> {
    event.preventDefault();
    setError(null);
    setNotice(null);
    if (!addName.trim()) {
      setError("Account name is required.");
      return;
    }
    setBusy(true);
    try {
      const created = await api.createAccount({
        accountCode: "",
        accountName: addName.trim(),
        accountType: addParent?.account_type ?? addType,
        parentAccountId: addParent?.id ?? null,
      });
      if (addParent) setExpanded((current) => new Set(current).add(addParent.id));
      setNotice(`Created ${created.account_code} — ${created.account_name}.`);
      closeAdd();
      await refresh();
    } catch (err) {
      setError(message(err, "Failed to add the account."));
    } finally {
      setBusy(false);
    }
  }

  function toggle(id: number): void {
    setExpanded((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  // --- hierarchy ---------------------------------------------------------
  // Parties are sub-ledgers of Accounts Receivable / Payable: they are listed
  // under the account they are linked to, at the account's balance column.
  const partiesByAccount = new Map<number, PartyBalance[]>();
  for (const party of parties) {
    const list = partiesByAccount.get(party.accountId) ?? [];
    list.push(party);
    partiesByAccount.set(party.accountId, list);
  }
  const partyMatches = (party: PartyBalance): boolean =>
    matchesQuery(query, [party.code, party.name, party.partyType]);

  // Parties are ordered by how much they move the ledger (largest balance
  // first), then by name, so the accounts that matter sit at the top.
  for (const list of partiesByAccount.values()) {
    list.sort(
      (a, b) => Math.abs(b.balance) - Math.abs(a.balance) || a.name.localeCompare(b.name),
    );
  }

  const visibleAccountIds = new Set(accounts.map((account) => account.id));
  // Zero-balance parties have no control account to sit under, and neither do
  // parties whose control account is hidden. Both go in the top Parties band so
  // the chart never drops a party.
  const balancedParties = parties
    .filter(
      (party) =>
        (party.accountId === 0 || !visibleAccountIds.has(party.accountId)) && partyMatches(party),
    )
    .sort((a, b) => a.name.localeCompare(b.name));
  // Same rule as account rows: a search always reveals its matches.
  const showParties = Boolean(query) || partiesOpen;

  // Filtering happens before the tree is built, so a matching child whose
  // parent is hidden simply surfaces as a root under its type section. An
  // account whose party matches the filter stays visible to carry that party.
  // Search the code the table shows (the tree display code), not the stored
  // account_code the cleanup renumbering left behind.
  const visibleAccounts = query
    ? accounts.filter(
        (account) =>
          matchesQuery(query, [
            account.display_code ?? account.account_code,
            account.account_name,
            account.account_type,
            account.account_subtype,
          ]) || (partiesByAccount.get(account.id) ?? []).some(partyMatches),
      )
    : accounts;
  const accountsById = new Map(visibleAccounts.map((account) => [account.id, account]));
  const childrenByParent = new Map<number, Account[]>();
  for (const account of visibleAccounts) {
    const parentId = account.parent_account_id;
    if (parentId == null || !accountsById.has(parentId)) continue;
    const list = childrenByParent.get(parentId) ?? [];
    list.push(account);
    childrenByParent.set(parentId, list);
  }
  for (const list of childrenByParent.values()) list.sort(byCode);

  const roots = visibleAccounts
    .filter(
      (account) =>
        account.parent_account_id == null || !accountsById.has(account.parent_account_id),
    )
    .sort(byCode);

  function subtreeIds(rootId: number): Set<number> {
    const ids = new Set<number>();
    const stack = [rootId];
    while (stack.length > 0) {
      const id = stack.pop() as number;
      for (const child of childrenByParent.get(id) ?? []) {
        if (ids.has(child.id)) continue;
        ids.add(child.id);
        stack.push(child.id);
      }
    }
    return ids;
  }

  /** Print the whole chart — every type, inactive accounts marked, parties
   * under their control account — whatever the tab, search or hidden filter is. */
  async function printCoa(): Promise<void> {
    setError(null);
    setNotice(null);
    setPrinting(true);
    try {
      saveBlob(await api.chartOfAccountsPdf(), "chart-of-accounts.pdf");
    } catch (err) {
      setError(message(err, "Failed to print the chart of accounts."));
    } finally {
      setPrinting(false);
    }
  }

  async function deactivate(account: Account): Promise<void> {
    setError(null);
    setNotice(null);
    try {
      await api.deactivateAccount(account.id);
      setNotice(`Deactivated ${account.account_code}.`);
      await refresh();
    } catch (err) {
      setError(message(err, "Failed to deactivate the account."));
    }
  }

  async function remove(account: Account): Promise<void> {
    if (
      !window.confirm(
        `Permanently delete ${account.account_code} ${account.account_name}? This cannot be undone.`,
      )
    ) {
      return;
    }
    setError(null);
    setNotice(null);
    try {
      await api.deleteAccount(account.id);
      setNotice(`Deleted ${account.account_code}.`);
      await refresh();
    } catch (err) {
      setError(message(err, "Failed to delete the account."));
    }
  }

  // Parents must be same-type, active, not the account itself nor one of its
  // descendants.
  const editingSubtree = editing ? subtreeIds(editing.id) : new Set<number>();
  const parentOptions = accounts.filter(
    (account) =>
      account.account_type === draft.accountType &&
      account.id !== editing?.id &&
      !editingSubtree.has(account.id) &&
      account.is_active === 1,
  );

  /** One tree row per account, indented by depth, children under their parent. */
  function treeRows(account: Account, depth: number): ReactNode[] {
    const children = childrenByParent.get(account.id) ?? [];
    const childParties = (partiesByAccount.get(account.id) ?? []).filter(partyMatches);
    const hasChildren = children.length > 0 || childParties.length > 0;
    // A search always reveals its matches, so collapse only applies to the full list.
    const open = Boolean(query) || expanded.has(account.id);
    const rows: ReactNode[] = [
      <tr key={account.id} className={`coa-row coa-l${Math.min(depth + 1, 3)}`}>
        <td style={{ whiteSpace: "nowrap" }} title={`Internal code: ${account.account_code}`}>
          {hasChildren ? (
            <button
              type="button"
              className="coa-toggle"
              aria-expanded={open}
              title={open ? "Collapse" : "Expand"}
              onClick={() => toggle(account.id)}
            >
              {open ? "▾" : "▸"}
            </button>
          ) : (
            <span className="coa-toggle-spacer" />
          )}
          <span className="coa-code">
            {Array.from({ length: depth }, (_, index) => (
              <span key={index} className="coa-rail" />
            ))}
            {depth > 0 && <span className="coa-elbow">└</span>}
            {account.display_code ?? account.account_code}
          </span>
        </td>
        <td style={children.length > 0 ? { fontWeight: 600 } : undefined}>
          {account.account_name}
          {children.length > 0 && (
            <span className="badge" style={{ marginLeft: 6, opacity: 0.7 }}>
              header
            </span>
          )}
        </td>
        <td>{account.account_type}</td>
        <td>{account.account_subtype ?? "—"}</td>
        <td className="num">
          {account.opening_balance === 0
            ? "—"
            : moneySide(account.opening_balance, openingSide(account))}
        </td>
        <td>
          <span className="badge">
            {account.is_active ? "Active" : "Inactive"}
            {account.is_system_account ? " · system" : ""}
          </span>
        </td>
        <td style={{ whiteSpace: "nowrap" }}>
          <button
            type="button"
            onClick={() => openAdd(account)}
            title={`Add a child account under ${account.account_name}`}
          >
            +
          </button>{" "}
          <button onClick={() => startEdit(account)}>Edit</button>{" "}
          {account.is_active === 1 && account.is_system_account === 0 && (
            <button onClick={() => void deactivate(account)}>Deactivate</button>
          )}{" "}
          {account.can_delete === true && (
            <button
              onClick={() => void remove(account)}
              title="Delete permanently — safe: no journal entries, links or sub-accounts."
            >
              Delete
            </button>
          )}
        </td>
      </tr>,
    ];
    if (!open) return rows;
    for (const child of children) rows.push(...treeRows(child, depth + 1));
    for (const party of childParties) rows.push(partyRow(party, depth + 1));
    return rows;
  }

  const formFields = (
    <>
      <div className="row" style={{ flexWrap: "wrap", alignItems: "flex-end" }}>
        <div>
          <label>Code</label>
          <input value={draft.accountCode} disabled />
        </div>
        <div>
          <label>Name</label>
          <input value={draft.accountName} onChange={(e) => set("accountName", e.target.value)} />
        </div>
        <div>
          <label>Parent account</label>
          <SearchableSelect
            value={draft.parentAccountId == null ? "" : String(draft.parentAccountId)}
            onChange={(next) => set("parentAccountId", next ? Number(next) : null)}
            placeholder="None"
            emptyText="No matching account"
            options={[
              { value: "", label: "None" },
              ...parentOptions.map((account) => ({
                value: String(account.id),
                label: `${account.account_code} — ${account.account_name}`,
              })),
            ]}
          />
        </div>
        <div>
          <label>Opening balance</label>
          <div style={{ display: "flex", gap: 6 }}>
            <NumberInput
              step="0.01"
              value={draft.openingAmount}
              onChange={(e) => set("openingAmount", Number(e.target.value))}
              style={{ width: 110 }}
            />
            <SearchableSelect
              value={draft.openingSide}
              onChange={(next) => set("openingSide", next as Side)}
              placeholder="Side"
              options={[
                { value: "Dr", label: "Dr" },
                { value: "Cr", label: "Cr" },
              ]}
            />
          </div>
        </div>
        <div>
          <label>Status</label>
          <SearchableSelect
            value={draft.isActive ? "1" : "0"}
            onChange={(next) => set("isActive", next === "1")}
            disabled={editing?.is_system_account === 1}
            placeholder="Status"
            options={[
              { value: "1", label: "Active" },
              { value: "0", label: "Inactive" },
            ]}
          />
        </div>
        <button className="primary" type="submit" disabled={busy}>
          Save changes
        </button>
        <button type="button" onClick={cancel}>
          Cancel
        </button>
      </div>
      <p style={{ opacity: 0.7, fontSize: 12 }}>
        A non-zero opening balance is stored on the account and counts toward its balance. Pick
        Dr or Cr to place it on either side; nothing is taken from another account, so enter
        the matching side yourself if needed.
      </p>
    </>
  );

  return (
    <>
      <div className="card">
        <div className="row" style={{ alignItems: "flex-end" }}>
          <h2 style={{ flex: 1, margin: 0 }}>Chart of Accounts</h2>
          <FilterBox value={query} onChange={setQuery} placeholder="Search code, name, type…" />
          <button
            type="button"
            onClick={() => void printCoa()}
            disabled={printing}
            title="Download the full chart of accounts as a PDF"
          >
            {printing ? "Preparing…" : "Print PDF"}
          </button>
          <button className="primary" type="button" onClick={() => openAdd(null)}>
            + Add account
          </button>
          <div>
            <label style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
              <input
                type="checkbox"
                checked={showInactive}
                onChange={(e) => setShowInactive(e.target.checked)}
              />
              Show hidden
            </label>
          </div>
        </div>
        {error && <div className="error">{error}</div>}
        {notice && (
          <div className="badge" style={{ display: "inline-block" }}>
            {notice}
          </div>
        )}
        <div className="coa-tabs" role="tablist">
          {(["all", ...ACCOUNT_TYPES] as const).map((type) => (
            <button
              key={type}
              type="button"
              role="tab"
              aria-selected={activeType === type}
              className={activeType === type ? "active" : undefined}
              onClick={() => setActiveType(type)}
            >
              {type === "all" ? "All" : TYPE_LABELS[type]}
            </button>
          ))}
        </div>
        {parties.length > 0 && (
          <p style={{ opacity: 0.7, fontSize: 12, margin: "4px 0 8px" }}>
            Accounts Receivable and Payable list their parties beneath them, largest balance
            first, with each party&apos;s ledger balance in the Opening column. Parties with a
            zero net balance are listed under Parties at the top.
          </p>
        )}
        <table>
          <thead>
            <tr>
              <th>Code</th>
              <th>Name</th>
              <th>Type</th>
              <th>Subtype</th>
              <th className="num">Opening</th>
              <th>Status</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            {activeType === "all" && balancedParties.length > 0 && [
              <tr key="section-parties">
                <td colSpan={7} style={SECTION_STYLE}>
                  <button
                    type="button"
                    className="coa-toggle"
                    aria-expanded={showParties}
                    title={showParties ? "Collapse" : "Expand"}
                    onClick={() => setPartiesOpen((open) => !open)}
                  >
                    {showParties ? "▾" : "▸"}
                  </button>{" "}
                  Parties
                </td>
              </tr>,
              ...(showParties ? balancedParties.map((party) => partyRow(party, 0)) : []),
            ]}
            {ACCOUNT_TYPES.map((type) => {
              if (activeType !== "all" && activeType !== type) return null;
              const sectionRoots = roots.filter((account) => account.account_type === type);
              if (sectionRoots.length === 0) return null;
              return [
                <tr key={`section-${type}`}>
                  <td colSpan={7} style={SECTION_STYLE}>
                    {TYPE_LABELS[type]}
                  </td>
                </tr>,
                ...sectionRoots.flatMap((root) => treeRows(root, 0)),
              ];
            })}
            {roots.filter((account) => activeType === "all" || activeType === account.account_type)
              .length === 0 &&
              !error && (
                <tr>
                  <td colSpan={7}>No accounts.</td>
                </tr>
              )}
          </tbody>
        </table>
      </div>

      {editing && (
        <div
          className="modal-overlay"
          role="presentation"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) cancel();
          }}
        >
          <form className="modal" role="dialog" aria-modal="true" onSubmit={submit}>
            <h2>Edit account — {editing.account_code}</h2>
            {formFields}
          </form>
        </div>
      )}

      {adding && (
        <div
          className="modal-overlay"
          role="presentation"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) closeAdd();
          }}
        >
          <form className="modal" role="dialog" aria-modal="true" onSubmit={submitAdd}>
            <h2>Add account</h2>
            {addParent ? (
              <p style={{ marginTop: 0 }}>
                Under{" "}
                <strong>
                  {addParent.display_code ?? addParent.account_code} — {addParent.account_name}
                </strong>{" "}
                ({addParent.account_type})
              </p>
            ) : (
              <div className="row" style={{ marginBottom: 8 }}>
                <div>
                  <label>Type</label>
                  <SearchableSelect
                    value={addType}
                    onChange={(next) => setAddType(next as AccountType)}
                    placeholder="Type"
                    options={ACCOUNT_TYPES.map((type) => ({ value: type, label: type }))}
                  />
                </div>
              </div>
            )}
            <div>
              <label>Name</label>
              <input
                autoFocus
                value={addName}
                onChange={(e) => setAddName(e.target.value)}
                placeholder="Account name"
              />
            </div>
            <div className="row" style={{ justifyContent: "flex-end", marginTop: 12 }}>
              <button type="button" onClick={closeAdd}>
                Cancel
              </button>
              <button className="primary" type="submit" disabled={busy}>
                Add
              </button>
            </div>
          </form>
        </div>
      )}
    </>
  );
}
